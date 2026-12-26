#!/usr/bin/env node
/**
 * feature-list.mjs
 * Official Anthropic `feature_list.json` External Checklist + Blind-Review Signoff Harness
 * (Reference: Anthropic Engineering, "Effective Harnesses for Long-Running Agents").
 *
 * Unifies `feature_list.json` passing criteria (`steps`) with Stage 5 Dual-Axis Blind Review:
 *   1. Stage 1 (`--mode=init`) creates `feature_list.json` (`"passes": false`) and locks
 *      each item's `{ category, description, steps }` SHA-256 digest in `feature_list.lock.json`.
 *   2. Stage 3/4 (`--mode=pass --index <1..N>`) flips `"passes": true` after verifying `steps`.
 *   3. Stage 5 (`--mode=review --reviewer spec|standards --verdict PASS|FAIL [--failed-indices 1,3]`):
 *      - `Spec-Reviewer` audits every item's `description` + `steps` against the actual `git diff`
 *        (never trusting self-reported `passes: true`!). Any failed item in `--failed-indices`
 *        is automatically revoked back to `"passes": false` inside `feature_list.json`.
 *      - Records `review_signoff.json` bound to the SHA-256 `diffFingerprint` of `git diff <base>`.
 *        If any source/test line changes after review, the signoff automatically becomes stale.
 *   4. Stage 5 PR Gate (`--mode=verify`, invoked by `open-pr.mjs`):
 *      - Verifies `0` deleted/tampered checklist items, all items `"passes": true`, AND
 *        (when `review_signoff.json` exists or `requireReviewSignoff` is set) verifies both
 *        `Spec-Reviewer` and `Standards-Reviewer` stamped `PASS` on the exact current diff!
 */
import crypto from "node:crypto";
import fs from "node:fs";
import { pathToFileURL } from "node:url";
import path from "node:path";
import { execSync, spawnSync } from "node:child_process";
import { computeWorkspaceRunRoot, getRecordedBaseBranch } from "./jira-fetch.mjs";
import { ensureWorkflowAuthorization } from "./auth-guard.mjs";
import { isTestFile } from "./file-classify.mjs";

function getGitTop(repoDir) {
  try {
    const top = execSync("git rev-parse --show-toplevel", {
      cwd: repoDir,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    return fs.existsSync(top) ? fs.realpathSync(top) : top;
  } catch {
    return path.resolve(repoDir);
  }
}

function expandBaseCandidates(requested) {
  if (!requested) return ["origin/main", "main", "master", "HEAD"];
  const isDirectRef =
    requested === "HEAD" ||
    requested.startsWith("HEAD~") ||
    requested.startsWith("HEAD^") ||
    requested.startsWith("refs/") ||
    requested.startsWith("origin/") ||
    /^[0-9a-f]{7,40}$/i.test(requested);
  const primary = isDirectRef
    ? requested.startsWith("origin/")
      ? [requested, requested.slice("origin/".length)]
      : [requested]
    : [`origin/${requested}`, requested];
  return [...primary, "origin/main", "main", "master", "HEAD"];
}

function resolveBaseSha(gitTop, base = "") {
  const effectiveBase = getRecordedBaseBranch(gitTop, base) || "main";
  for (const cand of expandBaseCandidates(effectiveBase)) {
    if (!cand) continue;
    try {
      execSync(`git rev-parse --verify "${cand}"`, { cwd: gitTop, stdio: "ignore" });
      if (cand === "HEAD" || cand.startsWith("HEAD~") || cand.startsWith("HEAD^")) {
        return execSync(`git rev-parse "${cand}"`, { cwd: gitTop, encoding: "utf8" }).trim();
      }
      try {
        return execSync(`git merge-base "${cand}" HEAD`, {
          cwd: gitTop,
          encoding: "utf8",
          stdio: ["ignore", "pipe", "ignore"],
        }).trim();
      } catch {
        return execSync(`git rev-parse "${cand}"`, { cwd: gitTop, encoding: "utf8" }).trim();
      }
    } catch {}
  }
  return "HEAD";
}

function computeDiffPayload(repoDir, base = "", { committedOnly = false } = {}) {
  const gitTop = getGitTop(repoDir);
  const baseSha = resolveBaseSha(gitTop, base);
  const diffRange = committedOnly ? `${baseSha}..HEAD` : baseSha;
  let diffText = "";
  try {
    diffText = execSync(`git diff ${diffRange} --`, {
      cwd: gitTop,
      encoding: "utf8",
      maxBuffer: 32 * 1024 * 1024,
    });
  } catch {}
  let untrackedPayload = "";
  if (!committedOnly) {
    try {
      const untracked = execSync("git ls-files --others --exclude-standard", {
        cwd: gitTop,
        encoding: "utf8",
      })
        .split(/\r?\n/)
        .filter((f) => f && !/^(\.audit|\.agents|\.gradle|\.kotlin|\.idea|node_modules|build|dist|target|__pycache__)\/|\/build\//.test(f))
        .sort();
      for (const rel of untracked) {
        const abs = path.join(gitTop, rel);
        if (fs.existsSync(abs) && fs.statSync(abs).isFile()) {
          const buf = fs.readFileSync(abs);
          const h = crypto.createHash("sha256").update(buf).digest("hex");
          untrackedPayload += `\nUNTRACKED:${rel}:${h}`;
        }
      }
    } catch {}
  }
  return { baseSha, diffText, untrackedPayload };
}

const IGNORED_DIFF_DIR_RE =
  /^(\.audit|\.agents|\.gradle|\.kotlin|\.idea|node_modules|build|dist|target|__pycache__)\/|\/build\//;
const PURE_PROSE_EXT_RE = /\.(?:md|mdx|rst|adoc|drawio)$/i;
const PURE_PROSE_BASENAME_RE = /(^|\/)(?:README|CHANGELOG|CONTRIBUTING|LICENSE|NOTICE)(?:\.[a-z0-9]+)?$/i;

export function isProductionDiffFile(relPath) {
  const norm = String(relPath || "").replace(/\\/g, "/").trim();
  if (!norm) return false;
  if (IGNORED_DIFF_DIR_RE.test(norm)) return false;
  if (isTestFile(norm)) return false;
  if (PURE_PROSE_EXT_RE.test(norm)) return false;
  if (PURE_PROSE_BASENAME_RE.test(norm)) return false;
  if (/^docs\//i.test(norm)) return false;
  return true;
}

function computeProductionDiffPayload(repoDir, base = "", { committedOnly = false } = {}) {
  const gitTop = getGitTop(repoDir);
  const baseSha = resolveBaseSha(gitTop, base);
  const diffRange = committedOnly ? `${baseSha}..HEAD` : baseSha;

  let prodTracked = [];
  const nameRes = spawnSync("git", ["diff", "--name-only", "-z", diffRange, "--"], {
    cwd: gitTop,
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
  });
  if (!nameRes.error && nameRes.status === 0 && typeof nameRes.stdout === "string") {
    prodTracked = nameRes.stdout
      .split("\0")
      .filter((f) => isProductionDiffFile(f))
      .sort();
  }

  let diffText = "";
  if (prodTracked.length > 0) {
    const CHUNK_SIZE = 200;
    for (let i = 0; i < prodTracked.length; i += CHUNK_SIZE) {
      const chunk = prodTracked.slice(i, i + CHUNK_SIZE);
      const diffRes = spawnSync("git", ["diff", diffRange, "--", ...chunk], {
        cwd: gitTop,
        encoding: "utf8",
        maxBuffer: 32 * 1024 * 1024,
      });
      if (!diffRes.error && diffRes.status === 0 && typeof diffRes.stdout === "string") {
        diffText += diffRes.stdout;
      }
    }
  }

  let untrackedPayload = "";
  if (!committedOnly) {
    const lsRes = spawnSync("git", ["ls-files", "--others", "--exclude-standard", "-z"], {
      cwd: gitTop,
      encoding: "utf8",
      maxBuffer: 16 * 1024 * 1024,
    });
    if (!lsRes.error && lsRes.status === 0 && typeof lsRes.stdout === "string") {
      const untracked = lsRes.stdout
        .split("\0")
        .filter((f) => isProductionDiffFile(f))
        .sort();
      for (const rel of untracked) {
        const abs = path.join(gitTop, rel);
        try {
          if (fs.existsSync(abs) && fs.statSync(abs).isFile()) {
            const buf = fs.readFileSync(abs);
            const h = crypto.createHash("sha256").update(buf).digest("hex");
            untrackedPayload += `\nUNTRACKED:${rel}:${h}`;
          }
        } catch {}
      }
    }
  }

  return {
    baseSha,
    diffText,
    untrackedPayload,
    hasProductionDiff: prodTracked.length > 0 || Boolean(untrackedPayload),
  };
}

/**
 * Computes a SHA-256 fingerprint of production-only repository changes against `base`.
 * Excludes test files and pure prose documentation so test-only edits preserve runtime/UI evidence
 * while any 1-byte change to production code, drawables, resources, or configs invalidates it.
 */
export function computeProductionDiffFingerprint(repoDir, base = "", { committedOnly = false } = {}) {
  const { baseSha, diffText, untrackedPayload } = computeProductionDiffPayload(repoDir, base, { committedOnly });
  return crypto
    .createHash("sha256")
    .update(`PROD_BASE:${baseSha}\n${diffText}\n${untrackedPayload}`, "utf8")
    .digest("hex");
}

/**
 * Computes a base-SHA-independent SHA-256 fingerprint of the production-only net patch.
 */
export function computeProductionThreeDotFingerprint(repoDir, base = "", { committedOnly = false } = {}) {
  const { diffText, untrackedPayload } = computeProductionDiffPayload(repoDir, base, { committedOnly });
  return crypto
    .createHash("sha256")
    .update(`PROD_PATCH:\n${diffText}\n${untrackedPayload}`, "utf8")
    .digest("hex");
}

/**
 * Computes a commit-split-invariant SHA-256 fingerprint of the net repository diff against `base`.
 * Re-splitting identical code into atomic commits keeps the exact same fingerprint, whereas changing
 * even 1 byte of source or test code immediately invalidates stale review signoffs.
 */
export function computeRepoDiffFingerprint(repoDir, base = "", { committedOnly = false } = {}) {
  const { baseSha, diffText, untrackedPayload } = computeDiffPayload(repoDir, base, { committedOnly });
  return crypto
    .createHash("sha256")
    .update(`BASE:${baseSha}\n${diffText}\n${untrackedPayload}`, "utf8")
    .digest("hex");
}

/**
 * Computes a base-SHA-independent SHA-256 fingerprint of the three-dot net patch (`<base>...HEAD`
 * plus untracked files when not `committedOnly`). Clean upstream merges that do not alter a single
 * byte of this branch's diff preserve this fingerprint, while any 1-byte diff change invalidates it.
 */
export function computeThreeDotPatchFingerprint(repoDir, base = "", { committedOnly = false } = {}) {
  const { diffText, untrackedPayload } = computeDiffPayload(repoDir, base, { committedOnly });
  return crypto
    .createHash("sha256")
    .update(`PATCH:\n${diffText}\n${untrackedPayload}`, "utf8")
    .digest("hex");
}

const DETECT_SKIP_DIRS = new Set([
  ".git",
  ".audit",
  ".agents",
  ".gradle",
  ".kotlin",
  ".idea",
  "node_modules",
  "build",
  "dist",
  "target",
  "out",
  "Pods",
  "DerivedData",
  "oh_modules",
]);

const BUILD_MANIFEST_NAMES = new Set([
  "settings.gradle",
  "settings.gradle.kts",
  "build.gradle",
  "build.gradle.kts",
  "pom.xml",
  "package.json",
  "Cargo.toml",
  "go.mod",
  "pyproject.toml",
  "Package.swift",
  "Podfile",
  "hvigorfile.ts",
  "hvigorfile.js",
  "Makefile",
  "CMakeLists.txt",
]);

const PURE_DOC_FILE_RE = /\.(?:md|mdx|txt|rst|adoc|drawio|png|jpg|jpeg|svg|gif|pdf)$/i;

export function detectMobileClientRepo(gitTop) {
  let found = false;
  const walk = (dir, depth) => {
    if (found || depth > 3) return;
    let entries = [];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      if (found) return;
      const name = ent.name;
      if (
        name === "AndroidManifest.xml" ||
        name === "hvigorfile.ts" ||
        name === "hvigorfile.js" ||
        name === "module.json5" ||
        name.endsWith(".xcodeproj") ||
        name.endsWith(".xcworkspace")
      ) {
        found = true;
        return;
      }
      if (ent.isDirectory() && !DETECT_SKIP_DIRS.has(name)) {
        walk(path.join(dir, name), depth + 1);
      }
    }
  };
  walk(gitTop, 0);
  return found;
}

export function detectProjectBuildManifest(gitTop) {
  let found = false;
  const walk = (dir, depth) => {
    if (found || depth > 1) return;
    let entries = [];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      if (found) return;
      const name = ent.name;
      if (BUILD_MANIFEST_NAMES.has(name) || name.endsWith(".xcodeproj") || name.endsWith(".xcworkspace")) {
        found = true;
        return;
      }
      if (ent.isDirectory() && !DETECT_SKIP_DIRS.has(name)) {
        walk(path.join(dir, name), depth + 1);
      }
    }
  };
  walk(gitTop, 0);
  return found;
}

export function inspectChangedFilesAgainstBase(gitTop, base = "", { committedOnly = false } = {}) {
  const baseSha = resolveBaseSha(gitTop, base);
  const diffRange = committedOnly ? `${baseSha}..HEAD` : baseSha;
  const files = new Set();
  try {
    const tracked = execSync(`git diff --name-only ${diffRange} --`, {
      cwd: gitTop,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    })
      .split(/\r?\n/)
      .filter(Boolean);
    for (const f of tracked) files.add(f);
  } catch {}
  if (!committedOnly) {
    try {
      const untracked = execSync("git ls-files --others --exclude-standard", {
        cwd: gitTop,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
      })
        .split(/\r?\n/)
        .filter((f) => f && !/^(\.audit|\.agents|\.gradle|\.kotlin|\.idea|node_modules|build|dist|target|__pycache__)\/|\/build\//.test(f));
      for (const f of untracked) files.add(f);
    } catch {}
  }
  const fileList = [...files].sort();
  const hasCodeOrTestChanges = fileList.some((f) => isProductionDiffFile(f) || !PURE_DOC_FILE_RE.test(f));
  const hasProductionRuntimeChanges = fileList.some((f) => isProductionDiffFile(f));
  return { files: fileList, hasCodeOrTestChanges, hasProductionRuntimeChanges };
}

export function isEvidenceFresh(evidenceObj, validFingerprintsSet) {
  if (!evidenceObj || evidenceObj.ok !== true || !(validFingerprintsSet instanceof Set)) return false;
  const recorded = [
    evidenceObj.diffFingerprint,
    evidenceObj.threeDotPatchFingerprint,
    evidenceObj.committedDiffFingerprint,
    evidenceObj.committedThreeDotFingerprint,
  ].filter(Boolean);
  return recorded.some((fp) => validFingerprintsSet.has(fp));
}

function isRecordFingerprintsFresh(rec, validFingerprintsSet) {
  if (!rec || typeof rec !== "object" || !(validFingerprintsSet instanceof Set)) return false;
  const recorded = [
    rec.diffFingerprint,
    rec.threeDotPatchFingerprint,
    rec.committedDiffFingerprint,
    rec.committedThreeDotFingerprint,
  ].filter(Boolean);
  return recorded.some((fp) => validFingerprintsSet.has(fp));
}

export function isProductionEvidenceFresh(evidenceObj, validProdFpSet, validFullFpSet) {
  if (!evidenceObj || evidenceObj.ok !== true) return false;
  const recordedProd = [
    evidenceObj.productionDiffFingerprint,
    evidenceObj.productionThreeDotFingerprint,
    evidenceObj.committedProductionDiffFingerprint,
    evidenceObj.committedProductionThreeDotFingerprint,
  ].filter(Boolean);
  if (recordedProd.length > 0) {
    return validProdFpSet instanceof Set && recordedProd.some((fp) => validProdFpSet.has(fp));
  }
  return isEvidenceFresh(evidenceObj, validFullFpSet);
}

function isProductionRecordFresh(rec, validProdFpSet, validFullFpSet) {
  if (!rec || typeof rec !== "object") return false;
  const recordedProd = [
    rec.productionDiffFingerprint,
    rec.productionThreeDotFingerprint,
    rec.committedProductionDiffFingerprint,
    rec.committedProductionThreeDotFingerprint,
  ].filter(Boolean);
  if (recordedProd.length > 0) {
    return validProdFpSet instanceof Set && recordedProd.some((fp) => validProdFpSet.has(fp));
  }
  return isRecordFingerprintsFresh(rec, validFullFpSet);
}

function normalizeItemSource(rawSource, idx, { defaultSource } = {}) {
  const s = rawSource === undefined || rawSource === null ? "" : String(rawSource).trim().toLowerCase();
  if (!s) return defaultSource;
  if (s === "qa") return "qa";
  if (s === "ai-supplement" || s === "ai" || s === "supplement" || s === "supplementary") {
    return "ai-supplement";
  }
  if (s === "ai-e2e" || s === "e2e") return "ai-e2e";
  throw new Error(
    `Invalid feature_list item #${idx + 1} source '${rawSource}'. Expected "qa", "ai-supplement", or "ai-e2e".`
  );
}

function hashImmutableFields(item) {
  const payload = {
    category: String(item.category || "functional").trim(),
    description: String(item.description || "").trim(),
    steps: Array.isArray(item.steps) ? item.steps.map((s) => String(s).trim()) : [],
  };
  if (item.source !== undefined && String(item.source).trim() !== "") {
    payload.source = String(item.source).trim();
  }
  const canonical = JSON.stringify(payload);
  return crypto.createHash("sha256").update(canonical, "utf8").digest("hex");
}

export function resolveFeatureListPaths(repoDir, explicitIssueKey = "") {
  const gitTop = getGitTop(repoDir);
  const runRoot = computeWorkspaceRunRoot(gitTop);
  const statePath = path.join(runRoot, "state.json");
  let issueDir = "";
  let issueKey = explicitIssueKey;

  if (fs.existsSync(statePath)) {
    try {
      const st = JSON.parse(fs.readFileSync(statePath, "utf8"));
      if (!issueKey && st.activeIssueKey) issueKey = st.activeIssueKey;
      if (!explicitIssueKey && st.issueDir) issueDir = st.issueDir;
    } catch {}
  }

  if (!issueDir) {
    const safeKey = String(issueKey || "ACTIVE")
      .trim()
      .replace(/[^a-zA-Z0-9._-]+/g, "-");
    issueDir = path.join(runRoot, safeKey);
  }

  return {
    gitTop,
    runRoot,
    issueKey: issueKey || path.basename(issueDir),
    issueDir,
    listPath: path.join(issueDir, "feature_list.json"),
    lockPath: path.join(issueDir, "feature_list.lock.json"),
    signoffPath: path.join(issueDir, "review_signoff.json"),
    specSignoffPath: path.join(issueDir, "review_signoff.spec.json"),
    standardsSignoffPath: path.join(issueDir, "review_signoff.standards.json"),
    runtimeE2eEvidencePath: path.join(issueDir, "runtime_e2e_evidence.json"),
    buildTestEvidencePath: path.join(issueDir, "build_test_evidence.json"),
  };
}

export function initFeatureList({
  repo = process.cwd(),
  issueKey = "",
  items = [],
  qaSource = "",
  qaMissingConfirmed = false,
  enforceQaGate = false,
}) {
  if (!Array.isArray(items) || items.length === 0) {
    throw new Error("initFeatureList requires a non-empty array of items");
  }

  const paths = resolveFeatureListPaths(repo, issueKey);

  const normalized = items.map((raw, idx) => {
    const description = String(raw?.description || "").trim();
    if (!description) {
      throw new Error(`feature_list item #${idx + 1} is missing a non-empty "description"`);
    }
    const category = String(raw?.category || "functional").trim();
    const rawSteps = Array.isArray(raw?.steps)
      ? raw.steps
      : typeof raw?.steps === "string" && raw.steps.trim()
      ? [raw.steps.trim()]
      : ["Verify requirement end-to-end"];
    const steps = rawSteps.map((s) => String(s).trim()).filter(Boolean);
    const effectiveSteps = steps.length > 0 ? steps : ["Verify requirement end-to-end"];
    const source = normalizeItemSource(raw?.source, idx, {
      defaultSource: enforceQaGate ? "ai-supplement" : undefined,
    });

    if (source === "ai-e2e") {
      const manualQaRe = /\(\s*manual\s+qa\s*\)/i;
      if (manualQaRe.test(description) || effectiveSteps.some((s) => manualQaRe.test(s))) {
        throw new Error(
          `feature_list item #${idx + 1} has source "ai-e2e" and cannot be deferred to "(Manual QA)". ` +
            `End-to-end ai-e2e scenarios do not require committed automated E2E test code when the repo lacks an E2E suite, ` +
            `but MUST be executed in the running app before marking --mode=pass.`
        );
      }
    }

    return {
      category,
      ...(source ? { source } : {}),
      description,
      steps: effectiveSteps,
      passes: false,
    };
  });

  const qaCount = normalized.filter((x) => x.source === "qa").length;
  const supplementCount = normalized.filter((x) => x.source === "ai-supplement").length;
  const e2eCount = normalized.filter((x) => x.source === "ai-e2e").length;

  if (enforceQaGate && qaCount === 0 && !qaMissingConfirmed) {
    const err = new Error(
      'No QA-provided test points (source: "qa") were supplied. Stop with 0 code edits via sf-clarify to remind the user that no QA GitHub test link or QA test cases were found on the Jira ticket: ask them to provide the QA GitHub link/test cases now, or confirm proceeding with AI supplementary + executed E2E test points (then re-run feature-list.mjs --mode=init with --qa-missing-confirmed).'
    );
    err.code = "QA_TEST_POINTS_DECISION_REQUIRED";
    throw err;
  }

  let resolvedQaSource = String(qaSource || "").trim();
  if (!resolvedQaSource && qaCount > 0) {
    const jiraCtxPath = path.join(paths.issueDir, "jira-context.json");
    if (fs.existsSync(jiraCtxPath)) {
      try {
        const jiraCtx = JSON.parse(fs.readFileSync(jiraCtxPath, "utf8"));
        if (Array.isArray(jiraCtx?.qaGithubUrls) && jiraCtx.qaGithubUrls.length > 0) {
          resolvedQaSource = String(jiraCtx.qaGithubUrls[0] || "").trim();
        }
      } catch {}
    }
  }

  let qaTestMeta = null;
  if (qaCount > 0) {
    qaTestMeta = {
      qaStatus: "provided",
      qaSource: resolvedQaSource,
      qaCount,
      supplementCount,
      e2eCount,
    };
  } else if (qaMissingConfirmed) {
    qaTestMeta = {
      qaStatus: "missing-confirmed",
      qaSource: "",
      qaCount: 0,
      supplementCount,
      e2eCount,
    };
  }

  fs.mkdirSync(paths.issueDir, { recursive: true });

  const lockPayload = {
    createdAt: new Date().toISOString(),
    issueKey: paths.issueKey,
    count: normalized.length,
    ...(qaTestMeta ? { qaTestMeta } : {}),
    items: normalized.map((item, index) => ({
      index: index + 1,
      description: item.description,
      ...(item.source ? { source: item.source } : {}),
      sha256: hashImmutableFields(item),
    })),
  };

  fs.writeFileSync(paths.listPath, JSON.stringify(normalized, null, 2) + "\n", "utf8");
  fs.writeFileSync(paths.lockPath, JSON.stringify(lockPayload, null, 2) + "\n", "utf8");
  for (const p of [paths.signoffPath, paths.specSignoffPath, paths.standardsSignoffPath]) {
    if (fs.existsSync(p)) fs.unlinkSync(p);
  }

  const statePath = path.join(paths.runRoot, "state.json");
  let state = {};
  if (fs.existsSync(statePath)) {
    try {
      state = JSON.parse(fs.readFileSync(statePath, "utf8"));
    } catch {}
  }
  if (issueKey || !state.issueDir) state.issueDir = paths.issueDir;
  if (issueKey || !state.activeIssueKey) state.activeIssueKey = paths.issueKey;
  if (qaTestMeta) state.qaTestMeta = qaTestMeta;
  else delete state.qaTestMeta;
  fs.mkdirSync(paths.runRoot, { recursive: true });
  fs.writeFileSync(statePath, JSON.stringify(state, null, 2) + "\n", "utf8");

  return {
    ok: true,
    issueKey: paths.issueKey,
    listPath: paths.listPath,
    count: normalized.length,
    ...(qaTestMeta ? { qaTestMeta } : {}),
    items: normalized,
  };
}

/**
 * Flips `"passes": true` for 1-based `--index` (e.g. `1`, `2`, or `"1,2"`) without touching immutable fields.
 */
export function markFeaturePassed({
  repo = process.cwd(),
  issueKey = "",
  indices = [],
  enforceRuntimeGate = false,
  base = "",
  allowDirty = false,
}) {
  const paths = resolveFeatureListPaths(repo, issueKey);
  if (!fs.existsSync(paths.listPath)) {
    throw new Error(`No feature_list.json found at ${paths.listPath}`);
  }
  const list = JSON.parse(fs.readFileSync(paths.listPath, "utf8"));
  if (!Array.isArray(list)) {
    throw new Error(`Invalid feature_list.json format at ${paths.listPath}`);
  }

  const parsedIndices = [];
  for (const idx1 of indices) {
    const n = Number(idx1);
    if (!Number.isInteger(n) || n < 1 || n > list.length) {
      throw new Error(`Invalid 1-based item index '${idx1}' (valid range: 1..${list.length})`);
    }
    parsedIndices.push(n);
  }

  if (enforceRuntimeGate) {
    if (parsedIndices.length !== 1) {
      throw new Error(
        "[BATCH_PASS_FORBIDDEN] CLI '--mode=pass' requires a single '--index <k>' per invocation after verifying that specific checklist item."
      );
    }
    const k = parsedIndices[0];
    const item = list[k - 1];
    const kKey = String(k);
    const validFpSet = new Set([
      computeRepoDiffFingerprint(paths.gitTop, base, { committedOnly: false }),
      computeThreeDotPatchFingerprint(paths.gitTop, base, { committedOnly: false }),
    ]);
    const validProdFpSet = new Set([
      computeProductionDiffFingerprint(paths.gitTop, base, { committedOnly: false }),
      computeProductionThreeDotFingerprint(paths.gitTop, base, { committedOnly: false }),
    ]);
    if (allowDirty) {
      validFpSet.add(computeRepoDiffFingerprint(paths.gitTop, base, { committedOnly: true }));
      validFpSet.add(computeThreeDotPatchFingerprint(paths.gitTop, base, { committedOnly: true }));
      validProdFpSet.add(computeProductionDiffFingerprint(paths.gitTop, base, { committedOnly: true }));
      validProdFpSet.add(computeProductionThreeDotFingerprint(paths.gitTop, base, { committedOnly: true }));
    }
    let e2eEv = null;
    if (fs.existsSync(paths.runtimeE2eEvidencePath)) {
      try {
        e2eEv = JSON.parse(fs.readFileSync(paths.runtimeE2eEvidencePath, "utf8"));
      } catch {}
    }
    let btEv = null;
    if (fs.existsSync(paths.buildTestEvidencePath)) {
      try {
        btEv = JSON.parse(fs.readFileSync(paths.buildTestEvidencePath, "utf8"));
      } catch {}
    }
    if (item?.source === "ai-e2e") {
      if (!e2eEv || e2eEv.ok !== true) {
        throw new Error(
          "[CLIENT_RUNTIME_E2E_NOT_RUN] Missing runtime_e2e_evidence.json. Run real device/emulator E2E verification via 'node .audit/.runtime/scripts/verify-gate.mjs --kind runtime-e2e --repo . --index " +
            k +
            "' before marking an 'ai-e2e' item passed."
        );
      }
      if (!isProductionEvidenceFresh(e2eEv, validProdFpSet, validFpSet)) {
        throw new Error(
          "[CLIENT_RUNTIME_E2E_STALE_DIFF] Source files changed after runtime_e2e_evidence.json was recorded. Re-run 'node .audit/.runtime/scripts/verify-gate.mjs --kind runtime-e2e --repo . --index " +
            k +
            "' on the current code before marking --mode=pass."
        );
      }
      const itemEv = e2eEv?.verifiedItems?.[kKey];
      if (!itemEv || !isProductionRecordFresh(itemEv, validProdFpSet, validFpSet)) {
        throw new Error(
          `[ITEM_E2E_EVIDENCE_MISSING] Item #${k} ("${item?.description || ""}") has no dedicated runtime-e2e proof in runtime_e2e_evidence.json (verifiedItems["${k}"]). Run 'verify-gate.mjs --kind runtime-e2e --repo . --index ${k} --expect-text ...' specifically for item #${k}.`
        );
      }
    } else {
      const e2eItemOk =
        e2eEv?.ok === true &&
        isProductionEvidenceFresh(e2eEv, validProdFpSet, validFpSet) &&
        isProductionRecordFresh(e2eEv?.verifiedItems?.[kKey], validProdFpSet, validFpSet);
      const btItemOk =
        btEv?.ok === true &&
        isEvidenceFresh(btEv, validFpSet) &&
        isRecordFingerprintsFresh(btEv?.verifiedItems?.[kKey], validFpSet);
      if (!e2eItemOk && !btItemOk) {
        if (e2eEv?.verifiedItems?.[kKey] || btEv?.verifiedItems?.[kKey]) {
          throw new Error(
            `[ITEM_EVIDENCE_STALE_DIFF] Verification evidence for item #${k} is stale after source changes. Re-run 'verify-gate.mjs --index ${k}' on the current tree.`
          );
        }
        throw new Error(
          `[ITEM_EVIDENCE_MISSING] Item #${k} ("${item?.description || ""}") has no dedicated verification evidence for index ${k}. Run 'verify-gate.mjs --kind build-test --repo . --index ${k} -- <test command>' or 'verify-gate.mjs --kind runtime-e2e --repo . --index ${k} ...' before marking --mode=pass.`
        );
      }
    }
  }

  for (const n of parsedIndices) {
    list[n - 1].passes = true;
  }

  fs.writeFileSync(paths.listPath, JSON.stringify(list, null, 2) + "\n", "utf8");
  const passedCount = list.filter((x) => x && x.passes === true).length;
  return {
    ok: true,
    listPath: paths.listPath,
    passedCount,
    totalCount: list.length,
  };
}

/**
 * Records an authoritative Stage 5 Blind-Review Verdict (`spec` or `standards`) bound to `diffFingerprint`.
 * When `reviewer === "spec"` specifies `failedIndices` (1-based), those items in `feature_list.json` are
 * immediately revoked back to `"passes": false`, overriding any premature self-report from earlier stages!
 */
export function recordReviewVerdict({
  repo = process.cwd(),
  issueKey = "",
  reviewer,
  verdict,
  failedIndices = [],
  summary = "",
  base = "",
  committedOnly = false,
  enforceSubstantiveSummary = false,
}) {
  const role = String(reviewer || "").toLowerCase().trim();
  if (role !== "spec" && role !== "standards") {
    throw new Error(`recordReviewVerdict requires reviewer="spec"|"standards" (got '${reviewer}')`);
  }
  let normVerdict = String(verdict || "").toUpperCase().trim();
  if (normVerdict !== "PASS" && normVerdict !== "FAIL") {
    throw new Error(`recordReviewVerdict requires verdict="PASS"|"FAIL" (got '${verdict}')`);
  }
  const cleanSummary = String(summary || "").trim();
  if (
    enforceSubstantiveSummary &&
    normVerdict === "PASS" &&
    (cleanSummary.length < 15 || /^(?:lgtm|ok|pass|passed|looks good|all good|clean|verified)[.!]*$/i.test(cleanSummary))
  ) {
    throw new Error(
      "[REVIEW_SUMMARY_TOO_SHALLOW] A PASS review verdict requires a substantive --summary (>= 15 chars, not a trivial rubber-stamp)."
    );
  }

  const paths = resolveFeatureListPaths(repo, issueKey);
  fs.mkdirSync(paths.issueDir, { recursive: true });
  const curFingerprint = computeRepoDiffFingerprint(paths.gitTop, base, { committedOnly });
  const curThreeDotFingerprint = computeThreeDotPatchFingerprint(paths.gitTop, base, { committedOnly });
  const curProdFingerprint = computeProductionDiffFingerprint(paths.gitTop, base, { committedOnly });
  const curProdThreeDotFingerprint = computeProductionThreeDotFingerprint(paths.gitTop, base, { committedOnly });
  const hasProdChanges = inspectChangedFilesAgainstBase(paths.gitTop, base, {
    committedOnly: Boolean(committedOnly),
  }).hasProductionRuntimeChanges;

  const normalizedFailed = failedIndices
    .map((x) => Number(x))
    .filter((n) => Number.isInteger(n) && n >= 1);

  const revokedIndices = [];
  if (role === "spec" && fs.existsSync(paths.listPath)) {
    const list = JSON.parse(fs.readFileSync(paths.listPath, "utf8"));
    if (Array.isArray(list)) {
      for (const idx1 of normalizedFailed) {
        if (idx1 >= 1 && idx1 <= list.length) {
          list[idx1 - 1].passes = false;
          revokedIndices.push(idx1);
        }
      }
      if (revokedIndices.length > 0) {
        fs.writeFileSync(paths.listPath, JSON.stringify(list, null, 2) + "\n", "utf8");
        normVerdict = "FAIL";
      }
    }
    // Spec Reviewer cannot stamp PASS if feature_list.json itself still has unpassed or tampered items!
    if (normVerdict === "PASS") {
      const fl = verifyFeatureList({ repo, issueKey, requireReviewSignoff: false, skipSignoffCheck: true, base });
      if (!fl.ok) {
        normVerdict = "FAIL";
        summary = [summary, ...fl.violations].filter(Boolean).join(" | ");
      }
    }
  }

  const roleRecord = {
    diffFingerprint: curFingerprint,
    threeDotPatchFingerprint: curThreeDotFingerprint,
    productionDiffFingerprint: curProdFingerprint,
    productionThreeDotFingerprint: curProdThreeDotFingerprint,
    verdict: normVerdict,
    failedIndices: role === "spec" ? normalizedFailed : [],
    revokedIndices: role === "spec" ? revokedIndices : [],
    summary: String(summary || "").trim(),
    reviewedAt: new Date().toISOString(),
  };
  const rolePath = role === "spec" ? paths.specSignoffPath : paths.standardsSignoffPath;
  fs.writeFileSync(rolePath, JSON.stringify(roleRecord, null, 2) + "\n", "utf8");

  const readRoleIfFresh = (p, roleName) => {
    if (!fs.existsSync(p)) return null;
    try {
      const obj = JSON.parse(fs.readFileSync(p, "utf8"));
      if (!obj) return null;
      if (
        obj.diffFingerprint === curFingerprint ||
        (obj.threeDotPatchFingerprint && obj.threeDotPatchFingerprint === curThreeDotFingerprint)
      ) {
        return obj;
      }
      if (
        roleName === "spec" &&
        hasProdChanges === true &&
        obj.verdict === "PASS" &&
        ((obj.productionDiffFingerprint && obj.productionDiffFingerprint === curProdFingerprint) ||
          (obj.productionThreeDotFingerprint && obj.productionThreeDotFingerprint === curProdThreeDotFingerprint))
      ) {
        return obj;
      }
      return null;
    } catch {
      return null;
    }
  };
  const signoff = {
    diffFingerprint: curFingerprint,
    threeDotPatchFingerprint: curThreeDotFingerprint,
    productionDiffFingerprint: curProdFingerprint,
    productionThreeDotFingerprint: curProdThreeDotFingerprint,
    spec: readRoleIfFresh(paths.specSignoffPath, "spec"),
    standards: readRoleIfFresh(paths.standardsSignoffPath, "standards"),
  };
  fs.writeFileSync(paths.signoffPath, JSON.stringify(signoff, null, 2) + "\n", "utf8");

  return {
    ok: normVerdict === "PASS",
    reviewer: role,
    verdict: normVerdict,
    revokedIndices,
    diffFingerprint: curFingerprint,
    threeDotPatchFingerprint: curThreeDotFingerprint,
    productionDiffFingerprint: curProdFingerprint,
    productionThreeDotFingerprint: curProdThreeDotFingerprint,
    signoffPath: paths.signoffPath,
    signoff,
  };
}

function sha256File(filePath) {
  return crypto.createHash("sha256").update(fs.readFileSync(filePath)).digest("hex");
}

function discoverFigmaDirs(issueDir) {
  if (!issueDir || !fs.existsSync(issueDir)) return [];
  try {
    return fs
      .readdirSync(issueDir, { withFileTypes: true })
      .filter((ent) => ent.isDirectory() && ent.name.startsWith("figma-"))
      .map((ent) => path.join(issueDir, ent.name))
      .filter(
        (dir) =>
          fs.existsSync(path.join(dir, "ground_truth.png")) ||
          fs.existsSync(path.join(dir, "assets_manifest.json")) ||
          fs.existsSync(path.join(dir, "raw_v1.json"))
      )
      .sort();
  } catch {
    return [];
  }
}

function resolveFigmaDirPath(paths, figmaDir) {
  const raw = String(figmaDir || "").trim();
  if (!raw) throw new Error("recordFigmaReviewVerdict requires a non-empty figmaDir");
  if (path.isAbsolute(raw)) return raw;
  const fromGit = path.resolve(paths.gitTop, raw);
  if (fs.existsSync(fromGit)) return fromGit;
  const fromIssue = path.resolve(paths.issueDir, raw);
  if (fs.existsSync(fromIssue)) return fromIssue;
  return fromGit;
}

function validateFigmaWaiverEligibility(report) {
  if (!report || typeof report !== "object") {
    return {
      eligible: false,
      reason: "[FIGMA_UNWAIVABLE_DEFECT] Invalid or missing dual_gate_report.json payload.",
    };
  }
  const counts = report.counts || {};
  const failures = Array.isArray(report.failures) ? report.failures : [];

  if (Number(counts.snapshotSource || 0) > 0 || failures.some((f) => f?.gate === "snapshot_source")) {
    return {
      eligible: false,
      reason:
        "[FIGMA_UNWAIVABLE_DEFECT] Invalid snapshot source ([Snapshot:LiveScreencapForbidden], [Snapshot:MustColocateWithGroundTruth], or [Snapshot:MustUseRenderedPrefix]): live device/emulator screencaps, out-of-directory repository golden snapshots, and non-'rendered*.png' files are forbidden; write a dedicated full-height stateless component snapshot ('rendered.png' or 'rendered_<state>.png') directly inside the .audit/<issue>/figma-<nodeId>/ directory.",
    };
  }
  if (Number(counts.viewportAspect || 0) > 0 || failures.some((f) => f?.gate === "viewport_aspect")) {
    return {
      eligible: false,
      reason:
        "[FIGMA_UNWAIVABLE_DEFECT] Viewport truncation or aspect-ratio mismatch cannot be waived via PASS_WITH_NOTES.",
    };
  }
  if (Number(counts.customNonText || 0) > 0 || failures.some((f) => f?.gate === "custom_non_text")) {
    return {
      eligible: false,
      reason:
        "[FIGMA_UNWAIVABLE_DEFECT] Custom non-text content/assets outside registered repo components must pass 94% / 0.88; zero waiver allowed.",
    };
  }
  if (Number(counts.nonTextTiles || 0) > 0 || failures.some((f) => f?.gate === "non_text_tile")) {
    return {
      eligible: false,
      reason:
        "[FIGMA_UNWAIVABLE_DEFECT] Custom 4x8 non-text layout tiles outside registered repo components must pass 94% / 0.85; zero waiver allowed.",
    };
  }
  if (failures.length === 0 && Number(report.totalFail || 0) > 0) {
    return {
      eligible: false,
      reason:
        "[FIGMA_UNWAIVABLE_DEFECT] Missing structured failures[] details in dual_gate_report.json; cannot verify component-only eligibility.",
    };
  }
  for (const f of failures) {
    const diags = Array.isArray(f?.diagnostics) ? f.diagnostics : [];
    if (
      diags.some((d) =>
        /\[Text:Missing\]|\[1\.Presence\]|\[Viewport:AspectMismatch\]|\[Snapshot:LiveScreencapForbidden\]/.test(
          String(d || "")
        )
      )
    ) {
      return {
        eligible: false,
        reason:
          "[FIGMA_UNWAIVABLE_DEFECT] Missing text, blank/missing component, live screencap input, or viewport aspect mismatch cannot be waived via PASS_WITH_NOTES.",
      };
    }
    if (f?.gate !== "registered_component" && f?.gate !== "text_contract") {
      return {
        eligible: false,
        reason: `[FIGMA_UNWAIVABLE_DEFECT] Failure gate '${f?.gate || "unknown"}' is not eligible for component-only PASS_WITH_NOTES waiver.`,
      };
    }
    if (
      f?.gate === "registered_component" &&
      ((typeof f.px === "number" && f.px < 50) || (typeof f.ssim === "number" && f.ssim < 0.45))
    ) {
      return {
        eligible: false,
        reason: `[FIGMA_UNWAIVABLE_DEFECT] Registered component '${f?.label || f?.id || "unknown"}' fell below hard presence floor (px=${f.px}%, SSIM=${f.ssim}; min 50% / 0.45).`,
      };
    }
  }
  return { eligible: true };
}

/**
 * Records an independent Stage 2 Blind-Review Signoff (`PASS_WITH_NOTES` or `FAIL`) for a
 * `dual_gate_report.json` with residual component/font micro-diffs, cryptographically bound to
 * both `reportSha256` and the current repository `diffFingerprint`.
 */
export function recordFigmaReviewVerdict({
  repo = process.cwd(),
  issueKey = "",
  figmaDir = "",
  verdict = "",
  summary = "",
  base = "",
  committedOnly = false,
} = {}) {
  const paths = resolveFeatureListPaths(repo, issueKey);
  const absFigmaDir = resolveFigmaDirPath(paths, figmaDir);
  const reportFile = path.join(absFigmaDir, "dual_gate_report.json");
  if (!fs.existsSync(reportFile)) {
    throw new Error(`[FIGMA_DUAL_GATE_MISSING] Missing dual_gate_report.json at '${reportFile}'.`);
  }

  let report = null;
  try {
    report = JSON.parse(fs.readFileSync(reportFile, "utf8"));
  } catch (err) {
    throw new Error(`Failed to parse dual_gate_report.json at '${reportFile}': ${err.message}`);
  }
  const reportSha256 = sha256File(reportFile);

  const curFingerprint = computeRepoDiffFingerprint(paths.gitTop, base, { committedOnly });
  const curThreeDotFingerprint = computeThreeDotPatchFingerprint(paths.gitTop, base, { committedOnly });
  const curProdFingerprint = computeProductionDiffFingerprint(paths.gitTop, base, { committedOnly });
  const curProdThreeDotFingerprint = computeProductionThreeDotFingerprint(paths.gitTop, base, { committedOnly });
  const recordedProdFps = [
    report?.productionDiffFingerprint,
    report?.productionThreeDotFingerprint,
    report?.committedProductionDiffFingerprint,
    report?.committedProductionThreeDotFingerprint,
  ].filter(Boolean);
  const recordedFps = [
    report?.diffFingerprint,
    report?.threeDotPatchFingerprint,
    report?.committedDiffFingerprint,
    report?.committedThreeDotFingerprint,
  ].filter(Boolean);
  const reportFresh =
    recordedProdFps.length > 0
      ? recordedProdFps.includes(curProdFingerprint) || recordedProdFps.includes(curProdThreeDotFingerprint)
      : recordedFps.length === 0 || recordedFps.includes(curFingerprint) || recordedFps.includes(curThreeDotFingerprint);
  if (!reportFresh) {
    throw new Error(
      `[FIGMA_DUAL_GATE_STALE_DIFF] Cannot sign off stale dual_gate_report.json in '${path.basename(absFigmaDir)}': repository diff changed after verify_dual_gate.mjs ran.`
    );
  }

  const normVerdict = String(verdict || "").toUpperCase().trim();
  if (normVerdict !== "PASS_WITH_NOTES" && normVerdict !== "FAIL") {
    throw new Error(`recordFigmaReviewVerdict requires verdict="PASS_WITH_NOTES"|"FAIL" (got '${verdict}')`);
  }
  const cleanSummary = String(summary || "").trim();
  if (normVerdict === "PASS_WITH_NOTES" && cleanSummary.length < 15) {
    throw new Error(
      "recordFigmaReviewVerdict with verdict='PASS_WITH_NOTES' requires --summary (>= 15 chars) explaining why every residual failure in dual_gate_report.json is a genuine repository-component or font micro-diff."
    );
  }
  if (normVerdict === "PASS_WITH_NOTES") {
    const elig = validateFigmaWaiverEligibility(report);
    if (!elig.eligible) {
      throw new Error(elig.reason);
    }
  }

  const signoffFile = path.join(absFigmaDir, "figma_review_signoff.json");
  const signoffPayload = {
    verdict: normVerdict,
    reportSha256,
    diffFingerprint: curFingerprint,
    threeDotPatchFingerprint: curThreeDotFingerprint,
    productionDiffFingerprint: curProdFingerprint,
    productionThreeDotFingerprint: curProdThreeDotFingerprint,
    totalResidualFailures: Number(report?.totalFail || 0),
    summary: cleanSummary,
    reviewedAt: new Date().toISOString(),
  };
  fs.writeFileSync(signoffFile, JSON.stringify(signoffPayload, null, 2) + "\n", "utf8");

  return {
    ok: normVerdict === "PASS_WITH_NOTES",
    figmaDir: absFigmaDir,
    signoffPath: signoffFile,
    ...signoffPayload,
  };
}

export function verifyFeatureList({
  repo = process.cwd(),
  issueKey = "",
  requireReviewSignoff = false,
  skipSignoffCheck = false,
  base = "",
  allowDirty = false,
  enforceCliGates = false,
} = {}) {
  const paths = resolveFeatureListPaths(repo, issueKey);
  const hasList = fs.existsSync(paths.lockPath) || fs.existsSync(paths.listPath);
  const hasSignoff =
    fs.existsSync(paths.signoffPath) ||
    fs.existsSync(paths.specSignoffPath) ||
    fs.existsSync(paths.standardsSignoffPath);
  const figmaDirs = discoverFigmaDirs(paths.issueDir);
  let hasLiveFetchedFigmaScreen = false;
  const jiraCtxFile = path.join(paths.issueDir, "jira-context.json");
  if (fs.existsSync(jiraCtxFile)) {
    try {
      const jc = JSON.parse(fs.readFileSync(jiraCtxFile, "utf8"));
      if (Array.isArray(jc?.figmaTargets)) {
        hasLiveFetchedFigmaScreen = jc.figmaTargets.some(
          (t) => t && t.fetched === true && t.nodeType && t.nodeType !== "DOCUMENT"
        );
      }
    } catch {}
  }

  if (!hasList && !hasSignoff && !requireReviewSignoff && figmaDirs.length === 0 && !hasLiveFetchedFigmaScreen) {
    return {
      ok: true,
      present: false,
      itemsCount: 0,
      passedCount: 0,
      violations: [],
    };
  }

  const violations = [];
  let itemsCount = 0;
  let passedCount = 0;
  let hasAiE2eItem = false;
  let currentList = null;

  if (hasList) {
    if (!fs.existsSync(paths.listPath)) {
      violations.push(
        `[FEATURE_LIST_DELETED] External checklist '${paths.listPath}' was deleted after initialization. Restore it and verify every requirement.`
      );
      return { ok: false, present: true, itemsCount: 0, passedCount: 0, violations };
    }

    try {
      currentList = JSON.parse(fs.readFileSync(paths.listPath, "utf8"));
    } catch (err) {
      violations.push(`[FEATURE_LIST_CORRUPT_JSON] Failed to parse '${paths.listPath}': ${err.message}`);
      return { ok: false, present: true, itemsCount: 0, passedCount: 0, violations };
    }

    if (!Array.isArray(currentList)) {
      violations.push(`[FEATURE_LIST_INVALID] '${paths.listPath}' must remain a JSON array of feature items.`);
      return { ok: false, present: true, itemsCount: 0, passedCount: 0, violations };
    }

    itemsCount = currentList.length;

    if (fs.existsSync(paths.lockPath)) {
      let lock = null;
      try {
        lock = JSON.parse(fs.readFileSync(paths.lockPath, "utf8"));
      } catch {}
      if (lock && Array.isArray(lock.items)) {
        if (currentList.length !== lock.items.length) {
          violations.push(
            `[FEATURE_LIST_TAMPERED] Item count changed from ${lock.items.length} to ${currentList.length}. Deleting or merging checklist requirements is forbidden; only flip "passes" to true.`
          );
        } else {
          for (let i = 0; i < lock.items.length; i++) {
            const locked = lock.items[i];
            const cur = currentList[i] || {};
            const curHash = hashImmutableFields(cur);
            if (curHash !== locked.sha256) {
              violations.push(
                `[FEATURE_LIST_TAMPERED] Item #${i + 1} ("${locked.description}") had its category/source/description/steps modified. Per Anthropic feature_list.json rules, only the "passes" field may change.`
              );
            }
          }
        }
      }
    }

    for (let i = 0; i < currentList.length; i++) {
      const item = currentList[i];
      if (item && item.source === "ai-e2e") hasAiE2eItem = true;
      if (item && item.passes === true) {
        passedCount++;
      } else {
        violations.push(
          `[FEATURE_LIST_INCOMPLETE] Item #${i + 1} ("${item?.description || "unnamed"}") has "passes": false. Complete and verify its steps before opening a PR.`
        );
      }
    }
  }

  // Enforce Dual-Axis Blind Review Signoff when `review_signoff` exists or `requireReviewSignoff` is true
  if (!skipSignoffCheck && (hasSignoff || requireReviewSignoff)) {
    if (!hasSignoff) {
      violations.push(
        `[REVIEW_SIGNOFF_MISSING] Stage 5 Blind Review signoff ('review_signoff.json') is missing. Run both Spec-Reviewer and Standards-Reviewer before opening a PR.`
      );
    } else {
      const workingFingerprint = computeRepoDiffFingerprint(paths.gitTop, base, { committedOnly: false });
      const workingThreeDot = computeThreeDotPatchFingerprint(paths.gitTop, base, { committedOnly: false });
      const workingProdFingerprint = computeProductionDiffFingerprint(paths.gitTop, base, { committedOnly: false });
      const workingProdThreeDot = computeProductionThreeDotFingerprint(paths.gitTop, base, { committedOnly: false });
      const validFingerprints = allowDirty
        ? new Set([workingFingerprint, computeRepoDiffFingerprint(paths.gitTop, base, { committedOnly: true })])
        : new Set([workingFingerprint]);
      const validThreeDotFingerprints = allowDirty
        ? new Set([workingThreeDot, computeThreeDotPatchFingerprint(paths.gitTop, base, { committedOnly: true })])
        : new Set([workingThreeDot]);
      const validProdFingerprints = allowDirty
        ? new Set([workingProdFingerprint, computeProductionDiffFingerprint(paths.gitTop, base, { committedOnly: true })])
        : new Set([workingProdFingerprint]);
      const validProdThreeDotFingerprints = allowDirty
        ? new Set([
            workingProdThreeDot,
            computeProductionThreeDotFingerprint(paths.gitTop, base, { committedOnly: true }),
          ])
        : new Set([workingProdThreeDot]);
      const hasProdChanges = inspectChangedFilesAgainstBase(paths.gitTop, base, {
        committedOnly: Boolean(allowDirty),
      }).hasProductionRuntimeChanges;
      const readRole = (rolePath, fallbackKey) => {
        if (fs.existsSync(rolePath)) {
          try {
            return JSON.parse(fs.readFileSync(rolePath, "utf8"));
          } catch {}
        }
        if (fs.existsSync(paths.signoffPath)) {
          try {
            const m = JSON.parse(fs.readFileSync(paths.signoffPath, "utf8"));
            if (m?.[fallbackKey]) {
              return {
                diffFingerprint: m.diffFingerprint,
                threeDotPatchFingerprint: m.threeDotPatchFingerprint,
                productionDiffFingerprint: m.productionDiffFingerprint,
                productionThreeDotFingerprint: m.productionThreeDotFingerprint,
                ...m[fallbackKey],
              };
            }
          } catch {}
        }
        return null;
      };
      const isFreshRecord = (rec, roleName) => {
        if (!rec) return true;
        if (rec.diffFingerprint && validFingerprints.has(rec.diffFingerprint)) return true;
        if (rec.threeDotPatchFingerprint && validThreeDotFingerprints.has(rec.threeDotPatchFingerprint)) return true;
        if (
          roleName === "spec" &&
          hasProdChanges === true &&
          rec.verdict === "PASS" &&
          ((rec.productionDiffFingerprint && validProdFingerprints.has(rec.productionDiffFingerprint)) ||
            (rec.productionThreeDotFingerprint && validProdThreeDotFingerprints.has(rec.productionThreeDotFingerprint)))
        ) {
          return true;
        }
        return !rec.diffFingerprint && !rec.threeDotPatchFingerprint;
      };
      const specRec = readRole(paths.specSignoffPath, "spec");
      const stdRec = readRole(paths.standardsSignoffPath, "standards");
      const staleSpec = !isFreshRecord(specRec, "spec");
      const staleStd = !isFreshRecord(stdRec, "standards");

      if (staleSpec || staleStd) {
        if (!staleSpec && staleStd) {
          violations.push(
            "[REVIEW_SIGNOFF_STALE_DIFF] Test/non-production diff changed after Standards review (Spec-Reviewer PASS remains fresh because zero production files changed). Re-run Standards-Reviewer on the updated diff."
          );
        } else {
          violations.push(
            `[REVIEW_SIGNOFF_STALE_DIFF] Repository diff changed after the last blind review. Re-run ${
              staleSpec && staleStd ? "Spec-Reviewer and Standards-Reviewer" : "Spec-Reviewer"
            } on the updated diff.`
          );
        }
      } else {
        if (specRec?.verdict !== "PASS") {
          violations.push(
            `[SPEC_REVIEW_BLOCKED] Spec-Reviewer verdict is '${specRec?.verdict || "MISSING"}'${
              specRec?.summary ? `: ${specRec.summary}` : ""
            }.`
          );
        }
        if (stdRec?.verdict !== "PASS") {
          violations.push(
            `[STANDARDS_REVIEW_BLOCKED] Standards-Reviewer verdict is '${stdRec?.verdict || "MISSING"}'${
              stdRec?.summary ? `: ${stdRec.summary}` : ""
            }.`
          );
        }
      }
    }
  }

  // Enforce Figma Dual-Gate Verification whenever Figma screen targets or figma-* directories are present
  if (!skipSignoffCheck) {
    if (hasLiveFetchedFigmaScreen && figmaDirs.length === 0) {
      violations.push(
        "[FIGMA_DUAL_GATE_NOT_RUN] Ticket has fetched Figma screen target(s), but no .audit/<issue>/figma-* verification directory exists. Fetch Figma layout and run verify_dual_gate.mjs before opening a PR."
      );
    }
    if (figmaDirs.length > 0) {
      const workFp = computeRepoDiffFingerprint(paths.gitTop, base, { committedOnly: false });
      const work3Fp = computeThreeDotPatchFingerprint(paths.gitTop, base, { committedOnly: false });
      const curFp = allowDirty ? computeRepoDiffFingerprint(paths.gitTop, base, { committedOnly: true }) : workFp;
      const cur3Fp = allowDirty ? computeThreeDotPatchFingerprint(paths.gitTop, base, { committedOnly: true }) : work3Fp;
      const activeFps = [curFp, cur3Fp, workFp, work3Fp];
      const workProdFp = computeProductionDiffFingerprint(paths.gitTop, base, { committedOnly: false });
      const workProd3Fp = computeProductionThreeDotFingerprint(paths.gitTop, base, { committedOnly: false });
      const curProdFp = allowDirty
        ? computeProductionDiffFingerprint(paths.gitTop, base, { committedOnly: true })
        : workProdFp;
      const curProd3Fp = allowDirty
        ? computeProductionThreeDotFingerprint(paths.gitTop, base, { committedOnly: true })
        : workProd3Fp;
      const activeProdFps = [curProdFp, curProd3Fp, workProdFp, workProd3Fp];

      for (const figmaDir of figmaDirs) {
        const dirLabel = path.basename(figmaDir);
        const reportFile = path.join(figmaDir, "dual_gate_report.json");
        if (!fs.existsSync(reportFile)) {
          violations.push(
            `[FIGMA_DUAL_GATE_MISSING] Missing dual_gate_report.json in ${dirLabel}. The Main Agent must run verify_dual_gate.mjs personally before delivery.`
          );
          continue;
        }
        let report = null;
        try {
          report = JSON.parse(fs.readFileSync(reportFile, "utf8"));
        } catch (err) {
          violations.push(
            `[FIGMA_DUAL_GATE_FAILED] Failed to parse dual_gate_report.json in ${dirLabel}: ${err.message}`
          );
          continue;
        }
        const reportSha256 = sha256File(reportFile);
        const recordedProdFps = [
          report?.productionDiffFingerprint,
          report?.productionThreeDotFingerprint,
          report?.committedProductionDiffFingerprint,
          report?.committedProductionThreeDotFingerprint,
        ].filter(Boolean);
        const recordedFps = [
          report?.diffFingerprint,
          report?.threeDotPatchFingerprint,
          report?.committedDiffFingerprint,
          report?.committedThreeDotFingerprint,
        ].filter(Boolean);
        const reportFresh =
          recordedProdFps.length > 0
            ? activeProdFps.some((fp) => recordedProdFps.includes(fp))
            : recordedFps.length === 0 || activeFps.some((fp) => recordedFps.includes(fp));
        if (!reportFresh) {
          violations.push(
            `[FIGMA_DUAL_GATE_STALE_DIFF] Repository diff changed after verify_dual_gate.mjs ran in ${dirLabel}. Re-render the screenshot and re-run verify_dual_gate.mjs on the current code.`
          );
          continue;
        }
        if (report?.verdict === "PASS" && Number(report?.totalFail || 0) === 0) {
          continue;
        }
        const signoffFile = path.join(figmaDir, "figma_review_signoff.json");
        let signoffValid = false;
        let waiverRejectedReason = "";
        if (fs.existsSync(signoffFile)) {
          try {
            const signoff = JSON.parse(fs.readFileSync(signoffFile, "utf8"));
            const signoffProdFps = [
              signoff?.productionDiffFingerprint,
              signoff?.productionThreeDotFingerprint,
            ].filter(Boolean);
            const signoffFpFresh =
              signoffProdFps.length > 0
                ? activeProdFps.some((fp) => signoffProdFps.includes(fp))
                : signoff?.diffFingerprint === curFp ||
                  signoff?.threeDotPatchFingerprint === cur3Fp ||
                  signoff?.diffFingerprint === workFp ||
                  signoff?.threeDotPatchFingerprint === work3Fp;
            if (signoff?.verdict === "PASS_WITH_NOTES" && signoff?.reportSha256 === reportSha256 && signoffFpFresh) {
              const elig = validateFigmaWaiverEligibility(report);
              if (elig.eligible) {
                signoffValid = true;
              } else {
                waiverRejectedReason = elig.reason;
              }
            }
          } catch {}
        }
        if (waiverRejectedReason) {
          violations.push(waiverRejectedReason);
        } else if (!signoffValid) {
          violations.push(
            `[FIGMA_DUAL_GATE_FAILED] verify_dual_gate.mjs reported FAIL in ${dirLabel} (${report?.totalFail ?? "?"} failure(s)) without a fresh independent PASS_WITH_NOTES blind-review signoff.`
          );
        }
      }
    }

    // Enforce Client Runtime E2E & Build/Test Freshness Hard Gates
    const gateWorkFp = computeRepoDiffFingerprint(paths.gitTop, base, { committedOnly: false });
    const gateWork3Fp = computeThreeDotPatchFingerprint(paths.gitTop, base, { committedOnly: false });
    const validEvidenceFpSet = new Set([gateWorkFp, gateWork3Fp]);
    const validProdEvidenceFpSet = new Set([
      computeProductionDiffFingerprint(paths.gitTop, base, { committedOnly: false }),
      computeProductionThreeDotFingerprint(paths.gitTop, base, { committedOnly: false }),
    ]);
    if (allowDirty) {
      validEvidenceFpSet.add(computeRepoDiffFingerprint(paths.gitTop, base, { committedOnly: true }));
      validEvidenceFpSet.add(computeThreeDotPatchFingerprint(paths.gitTop, base, { committedOnly: true }));
      validProdEvidenceFpSet.add(computeProductionDiffFingerprint(paths.gitTop, base, { committedOnly: true }));
      validProdEvidenceFpSet.add(computeProductionThreeDotFingerprint(paths.gitTop, base, { committedOnly: true }));
    }
    const changedInfo = enforceCliGates
      ? inspectChangedFilesAgainstBase(paths.gitTop, base, { committedOnly: Boolean(allowDirty) })
      : { files: [], hasCodeOrTestChanges: false, hasProductionRuntimeChanges: false };

    let e2eEv = null;
    if (fs.existsSync(paths.runtimeE2eEvidencePath)) {
      try {
        e2eEv = JSON.parse(fs.readFileSync(paths.runtimeE2eEvidencePath, "utf8"));
      } catch {}
    }
    let btEv = null;
    if (fs.existsSync(paths.buildTestEvidencePath)) {
      try {
        btEv = JSON.parse(fs.readFileSync(paths.buildTestEvidencePath, "utf8"));
      } catch {}
    }

    const requireRuntimeE2e =
      hasAiE2eItem || (enforceCliGates && detectMobileClientRepo(paths.gitTop) && changedInfo.hasProductionRuntimeChanges);
    if (requireRuntimeE2e) {
      if (!e2eEv || e2eEv.ok !== true) {
        violations.push(
          "[CLIENT_RUNTIME_E2E_NOT_RUN] Missing runtime_e2e_evidence.json. Run real device/emulator E2E verification via 'node .audit/.runtime/scripts/verify-gate.mjs --kind runtime-e2e --repo .' before marking complete or opening a PR."
        );
      } else if (!isProductionEvidenceFresh(e2eEv, validProdEvidenceFpSet, validEvidenceFpSet)) {
        violations.push(
          "[CLIENT_RUNTIME_E2E_STALE_DIFF] Source files changed after runtime_e2e_evidence.json was recorded. Re-run 'verify-gate.mjs --kind runtime-e2e' on the current code."
        );
      }
    }

    const requireBuildTest =
      enforceCliGates && detectProjectBuildManifest(paths.gitTop) && changedInfo.hasCodeOrTestChanges;
    if (requireBuildTest) {
      if (!btEv || btEv.ok !== true) {
        violations.push(
          "[BUILD_TEST_NOT_RUN] Missing build_test_evidence.json. Execute the repository build and test suite via 'node .audit/.runtime/scripts/verify-gate.mjs --kind build-test --repo . -- <build/test command>' on the current code before opening a PR."
        );
      } else if (!isEvidenceFresh(btEv, validEvidenceFpSet)) {
        violations.push(
          "[BUILD_TEST_STALE_DIFF] Code or tests changed after build_test_evidence.json was recorded. Re-run 'verify-gate.mjs --kind build-test' on the current code."
        );
      }
    }

    if (enforceCliGates && hasList && Array.isArray(currentList)) {
      const e2eTopFresh =
        e2eEv?.ok === true && isProductionEvidenceFresh(e2eEv, validProdEvidenceFpSet, validEvidenceFpSet);
      const btTopFresh = btEv?.ok === true && isEvidenceFresh(btEv, validEvidenceFpSet);
      if (requireRuntimeE2e && e2eTopFresh) {
        for (let i = 0; i < currentList.length; i++) {
          const item = currentList[i];
          if (item?.source === "ai-e2e") {
            const kKey = String(i + 1);
            if (!isProductionRecordFresh(e2eEv?.verifiedItems?.[kKey], validProdEvidenceFpSet, validEvidenceFpSet)) {
              violations.push(
                `[ITEM_E2E_EVIDENCE_MISSING] Item #${i + 1} ("${item?.description || ""}") has no dedicated runtime-e2e proof in runtime_e2e_evidence.json (verifiedItems["${kKey}"]).`
              );
            }
          }
        }
      }
      if (requireBuildTest || requireRuntimeE2e) {
        for (let i = 0; i < currentList.length; i++) {
          const item = currentList[i];
          if (item?.passes !== true) continue;
          const kKey = String(i + 1);
          const e2eItemOk =
            e2eTopFresh && isProductionRecordFresh(e2eEv?.verifiedItems?.[kKey], validProdEvidenceFpSet, validEvidenceFpSet);
          const btItemOk = btTopFresh && isRecordFingerprintsFresh(btEv?.verifiedItems?.[kKey], validEvidenceFpSet);
          if (!e2eItemOk && !btItemOk) {
            violations.push(
              `[ITEM_EVIDENCE_MISSING] Item #${i + 1} ("${item?.description || ""}") is marked passed without dedicated per-item verification evidence (verifiedItems["${kKey}"]).`
            );
          }
        }
      }
    }
  }

  return {
    ok: violations.length === 0,
    present: true,
    listPath: paths.listPath,
    signoffPath: paths.signoffPath,
    itemsCount,
    passedCount,
    violations,
  };
}

function parseCliArgs(argv) {
  const args = {
    mode: "verify",
    repo: process.cwd(),
    issue: "",
    itemsJson: "",
    fromFile: "",
    index: "",
    reviewer: "",
    verdict: "",
    failedIndices: "",
    summary: "",
    base: "",
    figmaDir: "",
    requireReview: false,
    committedOnly: false,
    allowDirty: false,
    qaSource: "",
    qaMissingConfirmed: false,
  };
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith("--mode=")) args.mode = a.slice("--mode=".length);
    else if (a === "--mode" && argv[i + 1]) args.mode = argv[++i];
    else if (a === "--repo" && argv[i + 1]) args.repo = path.resolve(argv[++i]);
    else if (a === "--issue" && argv[i + 1]) args.issue = argv[++i];
    else if (a === "--items-json" && argv[i + 1]) args.itemsJson = argv[++i];
    else if (a === "--from-file" && argv[i + 1]) args.fromFile = path.resolve(argv[++i]);
    else if (a === "--index" && argv[i + 1]) args.index = argv[++i];
    else if (a === "--reviewer" && argv[i + 1]) args.reviewer = argv[++i];
    else if (a === "--verdict" && argv[i + 1]) args.verdict = argv[++i];
    else if (a === "--failed-indices" && argv[i + 1]) args.failedIndices = argv[++i];
    else if (a === "--summary" && argv[i + 1]) args.summary = argv[++i];
    else if (a === "--base" && argv[i + 1]) args.base = argv[++i];
    else if (a === "--figma-dir" && argv[i + 1]) args.figmaDir = argv[++i];
    else if (a === "--qa-source" && argv[i + 1]) args.qaSource = argv[++i];
    else if (a === "--qa-missing-confirmed") args.qaMissingConfirmed = true;
    else if (a === "--require-review") args.requireReview = true;
    else if (a === "--committed-only") args.committedOnly = true;
    else if (a === "--allow-dirty") {
      args.allowDirty = true;
      args.committedOnly = true;
    }
  }
  return args;
}

function isDirectCliRun(metaUrl) {
  const entry = process.argv[1];
  if (!entry || entry.startsWith("/$bunfs/")) return false;
  if (metaUrl === pathToFileURL(entry).href) return true;
  try {
    return metaUrl === pathToFileURL(fs.realpathSync(entry)).href;
  } catch {
    return false;
  }
}

if (isDirectCliRun(import.meta.url)) {
  const auth = ensureWorkflowAuthorization();
  if (!auth.ok) {
    process.stdout.write(
      `${JSON.stringify({ ok: false, stage: "WORKFLOW_AUTH_DENIED", error: auth.reason }, null, 2)}\n`
    );
    process.exitCode = 1;
  } else {
    const args = parseCliArgs(process.argv);
  if (args.mode === "init") {
    try {
      const rawJson = args.fromFile ? fs.readFileSync(args.fromFile, "utf8") : args.itemsJson;
      const items = JSON.parse(rawJson);
      const res = initFeatureList({
        repo: args.repo,
        issueKey: args.issue,
        items,
        qaSource: args.qaSource,
        qaMissingConfirmed: args.qaMissingConfirmed,
        enforceQaGate: true,
      });
      process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
    } catch (err) {
      if (err?.code === "QA_TEST_POINTS_DECISION_REQUIRED") {
        process.stdout.write(
          `${JSON.stringify(
            {
              ok: false,
              stage: "QA_TEST_POINTS_DECISION_REQUIRED",
              error: err.message,
            },
            null,
            2
          )}\n`
        );
        process.exitCode = 2;
      } else {
        process.stderr.write(`${JSON.stringify({ ok: false, error: err.message }, null, 2)}\n`);
        process.exitCode = 1;
      }
    }
  } else if (args.mode === "pass") {
    try {
      const indices = String(args.index || "")
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
      const res = markFeaturePassed({
        repo: args.repo,
        issueKey: args.issue,
        indices,
        enforceRuntimeGate: true,
        base: args.base,
        allowDirty: args.allowDirty || args.committedOnly,
      });
      process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
    } catch (err) {
      process.stderr.write(`${JSON.stringify({ ok: false, error: err.message }, null, 2)}\n`);
      process.exitCode = 1;
    }
  } else if (args.mode === "review") {
    try {
      const failedIndices = String(args.failedIndices || "")
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
      const res = recordReviewVerdict({
        repo: args.repo,
        issueKey: args.issue,
        reviewer: args.reviewer,
        verdict: args.verdict,
        failedIndices,
        summary: args.summary,
        base: args.base,
        committedOnly: args.committedOnly,
        enforceSubstantiveSummary: true,
      });
      process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
    } catch (err) {
      process.stderr.write(`${JSON.stringify({ ok: false, error: err.message }, null, 2)}\n`);
      process.exitCode = 1;
    }
  } else if (args.mode === "figma-review") {
    try {
      const res = recordFigmaReviewVerdict({
        repo: args.repo,
        issueKey: args.issue,
        figmaDir: args.figmaDir,
        verdict: args.verdict,
        summary: args.summary,
        base: args.base,
        committedOnly: args.committedOnly,
      });
      process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
    } catch (err) {
      process.stderr.write(`${JSON.stringify({ ok: false, error: err.message }, null, 2)}\n`);
      process.exitCode = 1;
    }
  } else if (args.mode === "show") {
    const paths = resolveFeatureListPaths(args.repo, args.issue);
    const stateFile = path.join(paths.runRoot, "state.json");
    const jiraFile = path.join(paths.issueDir, "jira-context.json");
    const readJsonIfExists = (p) => {
      if (!fs.existsSync(p)) return null;
      try {
        return JSON.parse(fs.readFileSync(p, "utf8"));
      } catch {
        return null;
      }
    };
    const stateObj = readJsonIfExists(stateFile);
    const lockObj = readJsonIfExists(paths.lockPath);
    const figmaGates = discoverFigmaDirs(paths.issueDir).map((dir) => {
      const report = readJsonIfExists(path.join(dir, "dual_gate_report.json"));
      const signoff = readJsonIfExists(path.join(dir, "figma_review_signoff.json"));
      return {
        dir: path.basename(dir),
        path: dir,
        reportPath: path.join(dir, "dual_gate_report.json"),
        reportExists: Boolean(report),
        verdict: report?.verdict || "MISSING",
        totalFail: report ? Number(report.totalFail || 0) : null,
        counts: report?.counts || null,
        evaluatedAt: report?.evaluatedAt || null,
        signoff: signoff
          ? {
              verdict: signoff.verdict,
              summary: signoff.summary,
              reviewedAt: signoff.reviewedAt,
            }
          : null,
      };
    });
    const showFpSet = new Set([
      computeRepoDiffFingerprint(paths.gitTop, args.base, { committedOnly: false }),
      computeThreeDotPatchFingerprint(paths.gitTop, args.base, { committedOnly: false }),
      computeRepoDiffFingerprint(paths.gitTop, args.base, { committedOnly: true }),
      computeThreeDotPatchFingerprint(paths.gitTop, args.base, { committedOnly: true }),
    ]);
    const showProdFpSet = new Set([
      computeProductionDiffFingerprint(paths.gitTop, args.base, { committedOnly: false }),
      computeProductionThreeDotFingerprint(paths.gitTop, args.base, { committedOnly: false }),
      computeProductionDiffFingerprint(paths.gitTop, args.base, { committedOnly: true }),
      computeProductionThreeDotFingerprint(paths.gitTop, args.base, { committedOnly: true }),
    ]);
    const e2eEv = readJsonIfExists(paths.runtimeE2eEvidencePath);
    const btEv = readJsonIfExists(paths.buildTestEvidencePath);
    const runtimeE2eGate = {
      evidencePath: paths.runtimeE2eEvidencePath,
      exists: Boolean(e2eEv),
      ok: Boolean(e2eEv?.ok),
      fresh: isProductionEvidenceFresh(e2eEv, showProdFpSet, showFpSet),
      platform: e2eEv?.platform || null,
      commands: e2eEv?.commands || [],
      observedUiTexts: e2eEv?.observedUiTexts || [],
      verifiedItems: e2eEv?.verifiedItems || {},
      verifiedAt: e2eEv?.verifiedAt || null,
    };
    const buildTestGate = {
      evidencePath: paths.buildTestEvidencePath,
      exists: Boolean(btEv),
      ok: Boolean(btEv?.ok),
      fresh: isEvidenceFresh(btEv, showFpSet),
      commands: btEv?.commands || [],
      verifiedItems: btEv?.verifiedItems || {},
      verifiedAt: btEv?.verifiedAt || null,
    };
    process.stdout.write(
      `${JSON.stringify(
        {
          ok: true,
          issueKey: paths.issueKey,
          issueDir: paths.issueDir,
          listPath: paths.listPath,
          state: stateObj,
          jiraContext: readJsonIfExists(jiraFile),
          qaTestMeta: lockObj?.qaTestMeta || stateObj?.qaTestMeta || null,
          featureList: readJsonIfExists(paths.listPath),
          reviewSignoff: readJsonIfExists(paths.signoffPath),
          figmaGates,
          runtimeE2eGate,
          buildTestGate,
        },
        null,
        2
      )}\n`
    );
  } else if (args.mode === "verify") {
    const res = verifyFeatureList({
      repo: args.repo,
      issueKey: args.issue,
      requireReviewSignoff: args.requireReview,
      base: args.base,
      allowDirty: args.allowDirty || args.committedOnly,
      enforceCliGates: Boolean(args.requireReview),
    });
    process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
    process.exitCode = res.ok ? 0 : 1;
  } else {
    console.error(`Unknown --mode=${args.mode}`);
    process.exitCode = 1;
  }
  }
}
