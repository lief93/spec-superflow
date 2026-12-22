#!/usr/bin/env node
/**
 * jira-fetch.mjs
 * Zero-pollution Single & Multi-Jira ticket loader + batch queue manager.
 *
 * Supports:
 *   1. Intranet Jira REST API v2/v3 via JIRA_BASE_URL + JIRA_TOKEN (Bearer PAT or email:token Basic)
 *   2. Direct pasted Jira text / markdown file (--text or --text-file) when running offline
 *   3. Multi-Jira ticket inputs in BOTH delivery modes:
 *      - `--delivery-mode combined` : Multi-ticket -> 1 unified PR (e.g. Story + Sub-tasks / related bug)
 *      - `--delivery-mode separate` : Multi-ticket -> Sequential queue of N isolated branches & N separate PRs
 *      - `--delivery-mode auto`     : Auto-combines linked parent/subtasks or explicit user intent; flags
 *                                     `deliveryModeDecisionRequired: true` when >1 unlinked tickets lack intent
 *      - `--advance-queue`          : Marks active queued ticket completed, resets branch to base, and activates next ticket
 */
import fs from "node:fs";
import { pathToFileURL } from "node:url";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { execSync, spawnSync } from "node:child_process";
import { getMemoryLayerDirs, syncWorkspaceRuntime } from "./memory-engine.mjs";
import { ensureWorkflowAuthorization } from "./auth-guard.mjs";

function parseArgs(argv) {
  const args = {
    repo: process.cwd(),
    issues: [],
    text: "",
    textFile: "",
    deliveryMode: "auto",
    advanceQueue: false,
    baseBranch: "",
    forceFigma: false,
    forceQa: false,
  };
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--repo" && argv[i + 1]) args.repo = path.resolve(argv[++i]);
    else if (a === "--issue" && argv[i + 1]) args.issues.push(argv[++i].trim());
    else if (a === "--text" && argv[i + 1]) args.text = argv[++i];
    else if (a === "--text-file" && argv[i + 1]) args.textFile = path.resolve(argv[++i]);
    else if (a.startsWith("--delivery-mode=")) args.deliveryMode = a.split("=")[1].trim().toLowerCase();
    else if (a === "--delivery-mode" && argv[i + 1]) args.deliveryMode = argv[++i].trim().toLowerCase();
    else if (a === "--advance-queue") args.advanceQueue = true;
    else if (a === "--force" || a === "--force-figma") args.forceFigma = true;
    else if (a === "--force-qa") args.forceQa = true;
    else if (a === "--base" && argv[i + 1]) args.baseBranch = argv[++i].trim();
    else if (!a.startsWith("--")) args.issues.push(a.trim());
  }
  return args;
}

export function ensureLocalGitExclude(gitTop, pattern = ".audit/") {
  try {
    const commonDirRaw = execSync("git rev-parse --git-common-dir", {
      cwd: gitTop,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    if (!commonDirRaw) return;
    const commonDir = path.isAbsolute(commonDirRaw) ? commonDirRaw : path.resolve(gitTop, commonDirRaw);
    if (!fs.existsSync(commonDir)) return;
    const infoDir = path.join(commonDir, "info");
    fs.mkdirSync(infoDir, { recursive: true });
    const excludeFile = path.join(infoDir, "exclude");
    const existing = fs.existsSync(excludeFile) ? fs.readFileSync(excludeFile, "utf8") : "";
    const lines = existing.split(/\r?\n/).map((l) => l.trim());
    const bare = pattern.replace(/\/+$/, "");
    if (!lines.includes(pattern) && !lines.includes(bare) && !lines.includes(`/${bare}`) && !lines.includes(`/${bare}/`)) {
      const prefix = existing && !existing.endsWith("\n") ? "\n" : "";
      fs.appendFileSync(excludeFile, `${prefix}${pattern}\n`, "utf8");
    }
  } catch {}
}

export function computeWorkspaceRunRoot(repoDir) {
  let gitTop = repoDir;
  let isGitRepo = false;
  try {
    const detected = execSync("git rev-parse --show-toplevel", {
      cwd: repoDir,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    if (detected) {
      gitTop = detected;
      isGitRepo = true;
    }
  } catch {}
  if (fs.existsSync(gitTop)) gitTop = fs.realpathSync(gitTop);

  if (process.env.AGENT_WORKFLOW_RUNS_DIR) {
    const hash = crypto.createHash("sha1").update(gitTop).digest("hex").slice(0, 10);
    const slug = path.basename(gitTop).replace(/[^a-zA-Z0-9._-]/g, "_");
    return path.join(path.resolve(process.env.AGENT_WORKFLOW_RUNS_DIR), `${slug}-${hash}`);
  }

  if (isGitRepo) {
    ensureLocalGitExclude(gitTop, ".audit/");
  }
  return path.join(gitTop, ".audit");
}

/**
 * Reads the active ticket run's recorded `baseBranch` from `state.json` (never from `sf-memory`,
 * because enterprise integration/release branches rotate every sprint/version).
 */
export function getRecordedBaseBranch(repoDir, explicitBase = "") {
  if (explicitBase && String(explicitBase).trim()) {
    return String(explicitBase).trim();
  }
  try {
    const runRoot = computeWorkspaceRunRoot(repoDir);
    const stateFile = path.join(runRoot, "state.json");
    if (fs.existsSync(stateFile)) {
      const st = JSON.parse(fs.readFileSync(stateFile, "utf8"));
      if (st?.baseBranch && String(st.baseBranch).trim()) {
        return String(st.baseBranch).trim();
      }
    }
  } catch {}
  return "";
}

function normalizeCandidateBranchName(rawName, remote = "origin") {
  let s = String(rawName || "").trim();
  if (!s) return "";
  if (s.startsWith("refs/heads/")) s = s.slice("refs/heads/".length);
  else if (s.startsWith(`refs/remotes/${remote}/`)) s = s.slice(`refs/remotes/${remote}/`.length);
  else if (s.startsWith("refs/remotes/")) {
    const slash = s.indexOf("/", "refs/remotes/".length);
    if (slash > 0) s = s.slice(slash + 1);
  } else if (s.startsWith(`${remote}/`)) {
    s = s.slice(`${remote}/`.length);
  }
  return s === "HEAD" ? "" : s;
}

function gitRefExists(repoDir, ref) {
  if (!ref) return false;
  try {
    execSync(`git rev-parse --verify --quiet "${ref}"`, {
      cwd: repoDir,
      stdio: ["ignore", "ignore", "ignore"],
    });
    return true;
  } catch {
    return false;
  }
}

export function isTicketWorkBranch(branchName, issueKeys = []) {
  const b = String(branchName || "").trim();
  if (!b) return true; // detached HEAD is not a base branch
  if (/^pr-assets\//i.test(b)) return true;
  const lower = b.toLowerCase();
  for (const key of issueKeys) {
    const k = String(key || "").trim();
    if (!k || /^LOCAL-\d+$/i.test(k)) continue;
    if (lower.includes(k.toLowerCase())) return true;
  }
  if (
    /^(?:feat|feature|fix|bugfix|bug|chore|task|story|subtask|refactor|test|tests|docs|doc|style|perf|ci|build|wip|pr|draft|spike|exp|tmp|temp|user|users)\//i.test(
      b
    ) ||
    /^hotfix\/[A-Z][A-Z0-9_]+-\d+/i.test(b)
  ) {
    return true;
  }
  return false;
}

function extractExplicitTargetBranchFromPrompt(promptText, repoDir, remote = "origin") {
  const text = String(promptText || "");
  if (!text) return "";
  const patterns = [
    /(?:合到|合并到|合入|提\s*PR\s*到|PR\s*提(?:到|给)|目标分支\s*(?:是|为|:|：)?|基线分支\s*(?:是|为|:|：)?)\s*[`'"]?([A-Za-z0-9._/-]+)[`'"]?/gi,
    /\b(?:target\s+branch|base\s+branch|merge\s+(?:into|to)|open\s+(?:a\s+)?PR\s+(?:against|into|to)|PR\s+(?:against|into|to))\s*(?:is|=|:)?\s*[`'"]?([A-Za-z0-9._/-]+)[`'"]?/gi,
  ];
  for (const re of patterns) {
    for (const m of text.matchAll(re)) {
      const cand = normalizeCandidateBranchName(m[1]?.replace(/[.,;:!?)'"`]+$/, ""), remote);
      if (!cand) continue;
      if (
        gitRefExists(repoDir, `refs/heads/${cand}`) ||
        gitRefExists(repoDir, `refs/remotes/${remote}/${cand}`)
      ) {
        return cand;
      }
    }
  }
  return "";
}

function inspectLocalReflogCreationParent(repoDir, curBranch, candidateSet, remote = "origin") {
  if (!curBranch) return "";
  try {
    const cEnv = { ...process.env, LC_ALL: "C", LANG: "C" };
    const branchLogs = execSync(`git reflog show --format="%gs" "refs/heads/${curBranch}"`, {
      cwd: repoDir,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      env: cEnv,
    })
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);
    if (branchLogs.length === 0) return "";
    const oldestEntry = branchLogs[branchLogs.length - 1];
    const createdMatch = oldestEntry.match(/^branch:\s+Created\s+from\s+(.+)$/i);
    if (createdMatch) {
      const rawSrc = createdMatch[1].trim();
      if (rawSrc !== "HEAD") {
        const normSrc = normalizeCandidateBranchName(rawSrc, remote);
        if (!normSrc || normSrc === curBranch) {
          // Checked out from remote tracking `origin/<curBranch>` (pre-created remotely) -> local reflog does NOT know parent!
          return "";
        }
        return candidateSet.has(normSrc) ? normSrc : "";
      }
    }

    // Created from local `HEAD` (`git checkout -b <curBranch>` / `git switch -c <curBranch>`): find earliest transition into `curBranch`
    const headLogs = execSync(`git reflog show --format="%gs" HEAD -n 200`, {
      cwd: repoDir,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      env: cEnv,
    })
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);
    const escapedCur = curBranch.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const moveRe = new RegExp(`^checkout:\\s+moving\\s+from\\s+(\\S+)\\s+to\\s+${escapedCur}$`);
    for (let i = headLogs.length - 1; i >= 0; i--) {
      const mm = headLogs[i].match(moveRe);
      if (mm) {
        const fromBranch = normalizeCandidateBranchName(mm[1], remote);
        if (fromBranch && !/^[0-9a-f]{7,40}$/i.test(fromBranch) && candidateSet.has(fromBranch)) {
          return fromBranch;
        }
      }
    }
  } catch {}
  return "";
}

/**
 * Strict 3-Tier Enterprise Base-Branch Resolution (Zero `sf-memory` storage):
 *   1. Conversation / Explicit CLI (`--base <branch>` or explicit prompt instruction like "合到 release/2026.12")
 *   2. Parent branch from which the feature branch is cut:
 *      - Starting directly on a non-ticket integration/base branch (`release/*`, `develop`, `main`, etc.)
 *      - Or a locally pre-created ticket branch whose local reflog creation parent agrees with the commit DAG
 *   3. Pre-created ticket branch (e.g. created on Jira/GitHub web UI) or detached HEAD with only a bare Jira URL:
 *      - If repo only has 1 candidate base branch -> auto-select it
 *      - If repo has >= 2 candidate base branches and parent cannot be proven unambiguously ->
 *        set `baseBranchDecisionRequired: true` with DAG-ranked `candidateBaseBranches` so Step 1 asks the user!
 */
export function resolveBaseBranchForTicket({
  repoDir,
  explicitBase = "",
  promptText = "",
  issueKeys = [],
  existingState = null,
  remote = "origin",
} = {}) {
  // Priority 1a: Explicit `--base <branch>` CLI flag
  const normExplicit = normalizeCandidateBranchName(explicitBase, remote);
  if (normExplicit) {
    return {
      baseBranch: normExplicit,
      baseBranchSource: "explicit-cli",
      baseBranchDecisionRequired: false,
      candidateBaseBranches: [normExplicit],
    };
  }

  // Priority 1b: Explicit target branch stated in user prompt / conversation
  const promptBranch = extractExplicitTargetBranchFromPrompt(promptText, repoDir, remote);
  if (promptBranch) {
    return {
      baseBranch: promptBranch,
      baseBranchSource: "explicit-prompt",
      baseBranchDecisionRequired: false,
      candidateBaseBranches: [promptBranch],
    };
  }

  // Preserve already-confirmed `baseBranch` when re-running `jira-fetch.mjs` mid-task for the same ticket
  if (
    existingState &&
    existingState.baseBranch &&
    existingState.baseBranchDecisionRequired === false &&
    issueKeys.length > 0
  ) {
    const prevKeys = Array.isArray(existingState.issueKeys)
      ? existingState.issueKeys
      : existingState.activeIssueKey
        ? [existingState.activeIssueKey]
        : [];
    if (issueKeys.some((k) => prevKeys.includes(k))) {
      return {
        baseBranch: existingState.baseBranch,
        baseBranchSource: existingState.baseBranchSource || "preserved-state",
        baseBranchDecisionRequired: false,
        candidateBaseBranches:
          Array.isArray(existingState.candidateBaseBranches) && existingState.candidateBaseBranches.length > 0
            ? existingState.candidateBaseBranches
            : [existingState.baseBranch],
      };
    }
  }

  let curBranch = "";
  try {
    curBranch = execSync("git symbolic-ref --quiet --short HEAD", {
      cwd: repoDir,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  } catch {}

  // Priority 2a: Currently checked out on a non-ticket base / integration branch (`release/*`, `develop`, `main`, etc.)
  if (curBranch && !isTicketWorkBranch(curBranch, issueKeys)) {
    return {
      baseBranch: curBranch,
      baseBranchSource: "starting-branch",
      baseBranchDecisionRequired: false,
      candidateBaseBranches: [curBranch],
    };
  }

  // Priority 2b & 3: On a pre-created ticket branch (e.g. `feat/PAY-900`) or detached HEAD
  const candidateMap = new Map(); // shortName -> { name, ref, tipTs }
  const collectRefs = (prefix, stripRemote = false) => {
    try {
      const out = execSync(
        `git for-each-ref --format="%(refname:short)|%(committerdate:unix)" "${prefix}"`,
        {
          cwd: repoDir,
          encoding: "utf8",
          stdio: ["ignore", "pipe", "ignore"],
        }
      );
      for (const line of out.split(/\r?\n/)) {
        if (!line.trim()) continue;
        const [rawRef, tsStr] = line.split("|");
        const shortName = stripRemote ? normalizeCandidateBranchName(rawRef, remote) : rawRef.trim();
        if (!shortName || shortName === curBranch) continue;
        if (isTicketWorkBranch(shortName, issueKeys)) continue;
        const tipTs = Number(tsStr) || 0;
        const prev = candidateMap.get(shortName);
        if (!prev || tipTs >= prev.tipTs) {
          candidateMap.set(shortName, { name: shortName, ref: rawRef.trim(), tipTs });
        }
      }
    } catch {}
  };

  collectRefs(`refs/heads`, false);
  collectRefs(`refs/remotes/${remote}`, true);

  const candidates = [...candidateMap.values()];
  if (candidates.length === 0) {
    return {
      baseBranch: "main",
      baseBranchSource: "fallback-default",
      baseBranchDecisionRequired: false,
      candidateBaseBranches: ["main"],
    };
  }
  if (candidates.length === 1) {
    return {
      baseBranch: candidates[0].name,
      baseBranchSource: "sole-candidate-branch",
      baseBranchDecisionRequired: false,
      candidateBaseBranches: [candidates[0].name],
    };
  }

  // >= 2 candidate base branches: compute merge-base(HEAD, candidate) and find DAG-maximal ancestor(s)
  const isAncestor = (anc, desc) => {
    if (!anc || !desc) return false;
    if (anc === desc) return true;
    try {
      execSync(`git merge-base --is-ancestor "${anc}" "${desc}"`, {
        cwd: repoDir,
        stdio: ["ignore", "ignore", "ignore"],
      });
      return true;
    } catch {
      return false;
    }
  };

  for (const c of candidates) {
    let bestMb = "";
    for (const refTry of [`refs/remotes/${remote}/${c.name}`, `refs/heads/${c.name}`]) {
      if (!gitRefExists(repoDir, refTry)) continue;
      try {
        const mb = execSync(`git merge-base HEAD "${refTry}"`, {
          cwd: repoDir,
          encoding: "utf8",
          stdio: ["ignore", "pipe", "ignore"],
        }).trim();
        if (!bestMb || (mb && mb !== bestMb && isAncestor(bestMb, mb))) {
          bestMb = mb;
        }
      } catch {}
    }
    c.mergeBase = bestMb;
    c.mergeBaseTs = 0;
    if (bestMb) {
      try {
        c.mergeBaseTs =
          Number(
            execSync(`git show -s --format=%ct "${bestMb}"`, {
              cwd: repoDir,
              encoding: "utf8",
              stdio: ["ignore", "pipe", "ignore"],
            }).trim()
          ) || 0;
      } catch {}
    }
  }

  const maximalCandidates = candidates.filter((c) => {
    if (!c.mergeBase) return false;
    return !candidates.some(
      (other) => other.name !== c.name && other.mergeBase && other.mergeBase !== c.mergeBase && isAncestor(c.mergeBase, other.mergeBase)
    );
  });
  const maximalSet = new Set((maximalCandidates.length > 0 ? maximalCandidates : candidates).map((c) => c.name));
  const candidateSet = new Set(candidates.map((c) => c.name));
  const reflogParent = inspectLocalReflogCreationParent(repoDir, curBranch, candidateSet, remote);

  const ranked = [...candidates].sort((a, b) => {
    const aMax = maximalSet.has(a.name) ? 1 : 0;
    const bMax = maximalSet.has(b.name) ? 1 : 0;
    if (aMax !== bMax) return bMax - aMax;
    if (a.name === reflogParent) return -1;
    if (b.name === reflogParent) return 1;
    if (a.mergeBaseTs !== b.mergeBaseTs) return b.mergeBaseTs - a.mergeBaseTs;
    return b.tipTs - a.tipTs;
  });
  const rankedNames = ranked.map((c) => c.name);

  // Auto-resolve ONLY when on a local branch whose explicit reflog creation parent is a valid maximal DAG ancestor!
  if (curBranch && reflogParent && maximalSet.has(reflogParent)) {
    return {
      baseBranch: reflogParent,
      baseBranchSource: "precreated-branch-parent",
      baseBranchDecisionRequired: false,
      candidateBaseBranches: rankedNames,
    };
  }

  return {
    baseBranch: rankedNames[0],
    baseBranchSource: "ambiguous-candidates",
    baseBranchDecisionRequired: true,
    candidateBaseBranches: rankedNames,
  };
}

function extractJiraBrowseUrl(input, key, baseUrl = "") {
  if (key) {
    const escaped = key.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const exactRe = new RegExp(`https?:\\/\\/[^\\s)"'<>\\]|]+\\/browse\\/${escaped}\\b`, "i");
    const exactMatch = String(input || "").match(exactRe);
    if (exactMatch) return exactMatch[0];
  }
  const anyMatch = String(input || "").match(/https?:\/\/[^\s)"'<>\]|]+\/browse\/[A-Z][A-Z0-9_]+-\d+\b/i);
  if (anyMatch && (!key || anyMatch[0].toUpperCase().endsWith(`/${key.toUpperCase()}`))) {
    return anyMatch[0];
  }
  const cleanBase = String(baseUrl || process.env.JIRA_BASE_URL || "").replace(/\/+$/, "");
  if (cleanBase && key && !/^LOCAL-\d+$/i.test(key)) {
    return `${cleanBase}/browse/${key}`;
  }
  return "";
}

function extractFigmaUrls(text) {
  const urls = new Set();
  const re = /https?:\/\/[^\s)"'<>\]|]*figma\.com\/(?:design|file|proto)\/[^\s)"'<>\]|]+/gi;
  for (const m of String(text || "").matchAll(re)) {
    const cleaned = m[0].replace(/[,.;:!?]+$/, "");
    if (cleaned) urls.add(cleaned);
  }
  return [...urls];
}

/**
 * Parses a Figma URL into `{ url, fileKey, nodeId, urlNodeId }`.
 * Handles `/design|file|proto/<fileKey>/...` as well as branch URLs `/design/<key>/branch/<branchKey>/...`.
 */
export function parseFigmaUrl(rawUrl) {
  const raw = String(rawUrl || "").trim();
  let fileKey = "";
  let rawNodeId = "";
  try {
    const u = new URL(raw);
    const branchMatch = u.pathname.match(/\/(?:design|file|proto)\/[^/]+\/branch\/([a-zA-Z0-9]+)/i);
    const stdMatch = u.pathname.match(/\/(?:design|file|proto)\/([a-zA-Z0-9]+)/i);
    fileKey = branchMatch ? branchMatch[1] : stdMatch ? stdMatch[1] : "";
    rawNodeId = u.searchParams.get("node-id") || "";
  } catch {
    const m = raw.match(/figma\.com\/(?:design|file|proto)\/([a-zA-Z0-9]+)/i);
    fileKey = m ? m[1] : "";
    const nm = raw.match(/[?&]node-id=([^&#\s]+)/i);
    rawNodeId = nm ? nm[1] : "";
  }
  const decoded = rawNodeId ? decodeURIComponent(rawNodeId).trim().replace(/[^0-9a-zA-Z:-]+$/g, "") : "";
  const nodeId = decoded ? decoded.replace(/-/g, ":") : "";
  return {
    url: raw,
    fileKey,
    nodeId,
    urlNodeId: nodeId ? nodeId.replace(/:/g, "-") : "",
  };
}

const STRUCTURAL_FIGMA_TYPES = new Set([
  "CANVAS",
  "SECTION",
  "FRAME",
  "GROUP",
  "COMPONENT",
  "COMPONENT_SET",
  "INSTANCE",
]);

function formatNodeDimensions(node) {
  const b = node?.absoluteBoundingBox;
  if (!b || typeof b.width !== "number" || typeof b.height !== "number") return undefined;
  return `${Math.round(b.width)}x${Math.round(b.height)}`;
}

function outlineFigmaChildren(container, maxDepth = 2, depth = 0, maxPerLevel = 40) {
  if (!container || depth >= maxDepth || !Array.isArray(container.children)) return [];
  const structural = container.children.filter(
    (c) => c && c.visible !== false && STRUCTURAL_FIGMA_TYPES.has(c.type)
  );
  return structural.slice(0, maxPerLevel).map((child) => {
    const dims = formatNodeDimensions(child);
    const nested = outlineFigmaChildren(child, maxDepth, depth + 1, maxPerLevel);
    return {
      nodeId: child.id,
      urlNodeId: String(child.id || "").replace(/:/g, "-"),
      name: child.name || "",
      type: child.type,
      ...(dims ? { dimensions: dims } : {}),
      ...(nested.length > 0 ? { children: nested } : {}),
    };
  });
}

/**
 * Deterministically fetches factual Figma metadata & structural child outline for extracted Figma URLs.
 * Performs zero heuristic classification or pixel-threshold guessing — returns the objective node tree
 * (`nodeName`, `nodeType`, `dimensions`, `children`) so the Agent judges directly against the Jira spec.
 */
export async function inspectFigmaTargets(figmaUrls = [], { cachedTargets = [], force = false } = {}) {
  if (!Array.isArray(figmaUrls) || figmaUrls.length === 0) {
    return { figmaTargets: [] };
  }

  const cachedByUrl = new Map();
  if (!force && Array.isArray(cachedTargets)) {
    for (const ct of cachedTargets) {
      if (ct && ct.url && ct.fetched === true) {
        cachedByUrl.set(String(ct.url).trim(), ct);
      }
    }
  }

  const figmaToken = (process.env.FIGMA_TOKEN || "").trim();
  const apiBase = (process.env.FIGMA_API_BASE || "https://api.figma.com").replace(/\/+$/, "");
  const headers = figmaToken ? { "X-Figma-Token": figmaToken } : null;
  const targets = [];

  for (const rawUrl of figmaUrls) {
    const trimmedUrl = String(rawUrl || "").trim();
    if (!force && cachedByUrl.has(trimmedUrl)) {
      targets.push({ ...cachedByUrl.get(trimmedUrl), cached: true });
      continue;
    }
    const parsed = parseFigmaUrl(trimmedUrl);
    if (!parsed.fileKey) {
      targets.push({
        ...parsed,
        fetched: false,
        error: "INVALID_FIGMA_URL",
      });
      continue;
    }

    if (!headers) {
      targets.push({
        ...parsed,
        fetched: false,
        reason: "FIGMA_TOKEN_NOT_SET",
      });
      continue;
    }

    if (!parsed.nodeId || parsed.nodeId === "0:0") {
      try {
        const res = await fetch(`${apiBase}/v1/files/${encodeURIComponent(parsed.fileKey)}?depth=3`, {
          headers,
          signal: AbortSignal.timeout(10000),
        });
        if (!res.ok) {
          targets.push({
            ...parsed,
            fetched: false,
            httpStatus: res.status,
            error: "FIGMA_API_HTTP_ERROR",
          });
          continue;
        }
        const fileJson = await res.json();
        targets.push({
          ...parsed,
          fetched: true,
          fileName: fileJson.name || "",
          nodeType: "DOCUMENT",
          children: outlineFigmaChildren(fileJson.document, 3),
        });
      } catch (err) {
        targets.push({
          ...parsed,
          fetched: false,
          error: "FIGMA_FETCH_FAILED",
          reason: err.message,
        });
      }
      continue;
    }

    try {
      const res = await fetch(
        `${apiBase}/v1/files/${encodeURIComponent(parsed.fileKey)}/nodes?ids=${encodeURIComponent(parsed.nodeId)}&depth=2`,
        { headers, signal: AbortSignal.timeout(10000) }
      );
      if (!res.ok) {
        targets.push({
          ...parsed,
          fetched: false,
          httpStatus: res.status,
          error: "FIGMA_API_HTTP_ERROR",
        });
        continue;
      }
      const data = await res.json();
      const doc = data?.nodes?.[parsed.nodeId]?.document;
      if (!doc) {
        targets.push({
          ...parsed,
          fetched: false,
          error: "FIGMA_NODE_NOT_FOUND",
        });
        continue;
      }
      const dims = formatNodeDimensions(doc);
      targets.push({
        ...parsed,
        fetched: true,
        nodeName: doc.name || "",
        nodeType: doc.type,
        ...(dims ? { dimensions: dims } : {}),
        children: outlineFigmaChildren(doc, 2),
      });
    } catch (err) {
      targets.push({
        ...parsed,
        fetched: false,
        error: "FIGMA_FETCH_FAILED",
        reason: err.message,
      });
    }
  }

  return { figmaTargets: targets };
}

const MAX_QA_CONTENT_CHARS = 65536;
const QA_TREE_FILE_EXTENSIONS = new Set([".md", ".markdown", ".txt", ".csv", ".feature", ".yaml", ".yml", ".json"]);

/**
 * Parses a GitHub.com or GitHub Enterprise resource URL (`blob`, `raw`, `tree`, `issue`, `gist`,
 * or `raw.githubusercontent.com`) while ignoring Jira `/browse/` and `figma.com` URLs.
 */
export function parseGithubResourceUrl(rawUrl) {
  const cleaned = String(rawUrl || "").trim().replace(/[,.;:!?)]+$/, "");
  if (!cleaned) return null;
  let u;
  try {
    u = new URL(cleaned);
  } catch {
    return null;
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") return null;
  const hostnameLower = u.hostname.toLowerCase();
  if (hostnameLower === "figma.com" || hostnameLower.endsWith(".figma.com")) return null;
  if (/\/browse\//i.test(u.pathname)) return null;

  const pathname = u.pathname.replace(/\/+$/, "");

  // 1. raw.githubusercontent.com/<owner>/<repo>/<refAndPath>
  if (hostnameLower === "raw.githubusercontent.com") {
    const m = pathname.match(/^\/([^/]+)\/([^/]+)\/(.+)$/);
    if (!m) return null;
    return {
      url: cleaned,
      origin: u.origin,
      host: u.host,
      hostname: u.hostname,
      kind: "raw",
      owner: m[1],
      repo: m[2],
      refAndPath: m[3],
    };
  }

  // 2. gist.<host>/<user>/<gistId> or gist.<host>/<gistId>
  if (hostnameLower.startsWith("gist.")) {
    const mUser = pathname.match(/^\/([^/]+)\/([a-fA-F0-9]+)(?:\/.*)?$/);
    if (mUser) {
      return {
        url: cleaned,
        origin: u.origin,
        host: u.host,
        hostname: u.hostname,
        kind: "gist",
        owner: mUser[1],
        repo: "",
        gistId: mUser[2],
      };
    }
    const mDirect = pathname.match(/^\/([a-fA-F0-9]+)(?:\/.*)?$/);
    if (mDirect) {
      return {
        url: cleaned,
        origin: u.origin,
        host: u.host,
        hostname: u.hostname,
        kind: "gist",
        owner: "",
        repo: "",
        gistId: mDirect[1],
      };
    }
    return null;
  }

  // 3. <host>/gist/<id> or <host>/gist/<user>/<id>
  const gistPathMatch = pathname.match(/^\/gist\/(?:([^/]+)\/)?([a-fA-F0-9]+)(?:\/.*)?$/);
  if (gistPathMatch) {
    return {
      url: cleaned,
      origin: u.origin,
      host: u.host,
      hostname: u.hostname,
      kind: "gist",
      owner: gistPathMatch[1] || "",
      repo: "",
      gistId: gistPathMatch[2],
    };
  }

  // 4. <host>/<owner>/<repo>/(blob|raw|tree)/<refAndPath>
  const contentMatch = pathname.match(/^\/([^/]+)\/([^/]+)\/(blob|raw|tree)\/(.+)$/);
  if (contentMatch) {
    return {
      url: cleaned,
      origin: u.origin,
      host: u.host,
      hostname: u.hostname,
      kind: contentMatch[3],
      owner: contentMatch[1],
      repo: contentMatch[2],
      refAndPath: contentMatch[4],
    };
  }

  // 5. <host>/<owner>/<repo>/issues/<number>
  const issueMatch = pathname.match(/^\/([^/]+)\/([^/]+)\/issues\/(\d+)(?:\/.*)?$/);
  if (issueMatch) {
    return {
      url: cleaned,
      origin: u.origin,
      host: u.host,
      hostname: u.hostname,
      kind: "issue",
      owner: issueMatch[1],
      repo: issueMatch[2],
      issueNumber: Number(issueMatch[3]),
    };
  }

  return null;
}

/**
 * Extracts deduplicated GitHub.com and GitHub Enterprise QA resource URLs from ticket text/comments.
 */
export function extractQaGithubUrls(text) {
  const urls = new Set();
  const re = /https?:\/\/[^\s"'<>\]|]+/gi;
  for (const m of String(text || "").matchAll(re)) {
    const parsed = parseGithubResourceUrl(m[0]);
    if (parsed?.url) urls.add(parsed.url);
  }
  return [...urls];
}

function capQaContent(text) {
  const str = String(text || "");
  if (str.length > MAX_QA_CONTENT_CHARS) {
    return { content: str.slice(0, MAX_QA_CONTENT_CHARS), truncated: true };
  }
  return { content: str, truncated: false };
}

function resolveQaGithubApiBase(parsed) {
  const envApi = (process.env.GITHUB_API_URL || "").trim().replace(/\/+$/, "");
  if (envApi) {
    try {
      const envHost = new URL(envApi).host.toLowerCase();
      const targetHost = parsed.host.toLowerCase();
      const targetHostname = parsed.hostname.toLowerCase();
      const isGithubDotCom =
        targetHostname === "github.com" ||
        targetHostname === "raw.githubusercontent.com" ||
        targetHostname === "gist.github.com";
      if (envHost === targetHost || (isGithubDotCom && envHost === "api.github.com")) {
        return envApi;
      }
    } catch {}
  }
  const hostnameLower = parsed.hostname.toLowerCase();
  if (
    hostnameLower === "github.com" ||
    hostnameLower === "raw.githubusercontent.com" ||
    hostnameLower === "gist.github.com"
  ) {
    return "https://api.github.com";
  }
  return `${parsed.origin}/api/v3`;
}

function encodeGithubPath(relPath) {
  return String(relPath || "")
    .split("/")
    .filter(Boolean)
    .map((seg) => encodeURIComponent(decodeURIComponentSafe(seg)))
    .join("/");
}

function decodeURIComponentSafe(s) {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

function isLikelyHtmlLoginPage(text, contentType = "") {
  const ct = String(contentType || "").toLowerCase();
  const trimmed = String(text || "").trim().slice(0, 512).toLowerCase();
  if (ct.includes("text/html")) return true;
  return trimmed.startsWith("<!doctype html") || trimmed.startsWith("<html");
}

function tryGhApiRequest(parsed, apiPath, accept = "application/vnd.github+json") {
  const hostnameLower = parsed.hostname.toLowerCase();
  if (hostnameLower === "127.0.0.1" || hostnameLower === "localhost" || hostnameLower === "::1") {
    return null;
  }
  const ghArgs = ["api", apiPath, "-H", `Accept: ${accept}`];
  if (
    hostnameLower !== "github.com" &&
    hostnameLower !== "raw.githubusercontent.com" &&
    hostnameLower !== "gist.github.com"
  ) {
    ghArgs.push("--hostname", parsed.hostname);
  }
  try {
    const res = spawnSync("gh", ghArgs, { encoding: "utf8", timeout: 10000 });
    if (res.status === 0 && typeof res.stdout === "string") {
      return { ok: true, status: 200, text: res.stdout };
    }
  } catch {}
  return null;
}

async function fetchGithubApi(parsed, apiBase, apiPath, { token, accept = "application/vnd.github+json" } = {}) {
  const headers = {
    Accept: accept,
    "X-GitHub-Api-Version": "2022-11-28",
  };
  if (token) {
    headers.Authorization = `Bearer ${token}`;
  } else {
    const ghRes = tryGhApiRequest(parsed, apiPath, accept);
    if (ghRes?.ok) {
      return { ok: true, status: 200, text: ghRes.text, contentType: accept };
    }
  }

  const res = await fetch(`${apiBase}${apiPath}`, {
    headers,
    signal: AbortSignal.timeout(10000),
  });
  const text = await res.text();
  return {
    ok: res.ok,
    status: res.status,
    text,
    contentType: res.headers.get("content-type") || "",
  };
}

function decodeContentsApiPayload(rawText) {
  try {
    const json = JSON.parse(rawText);
    if (json && typeof json === "object" && !Array.isArray(json)) {
      if (typeof json.content === "string") {
        if (json.encoding === "base64") {
          return {
            ok: true,
            text: Buffer.from(json.content.replace(/\s+/g, ""), "base64").toString("utf8"),
          };
        }
        return { ok: true, text: json.content };
      }
    }
  } catch {}
  return { ok: true, text: rawText };
}

async function fetchBlobOrRawTarget(parsed, apiBase, token) {
  const rawSegments = String(parsed.refAndPath || "").split("/").filter(Boolean);
  let lastStatus = 0;

  // 1. Try Contents API across possible ref/path splits (supports branches with slashes like `release/2026.12/qa/file.md`)
  if (rawSegments.length >= 2) {
    const maxRefSegments = Math.min(rawSegments.length - 1, 5);
    for (let i = 1; i <= maxRefSegments; i++) {
      const ref = decodeURIComponentSafe(rawSegments.slice(0, i).join("/"));
      const filePath = rawSegments.slice(i).join("/");
      const apiPath = `/repos/${encodeURIComponent(parsed.owner)}/${encodeURIComponent(parsed.repo)}/contents/${encodeGithubPath(filePath)}?ref=${encodeURIComponent(ref)}`;
      const res = await fetchGithubApi(parsed, apiBase, apiPath, { token });
      lastStatus = res.status;
      if (res.ok && !isLikelyHtmlLoginPage(res.text, res.contentType)) {
        const decoded = decodeContentsApiPayload(res.text);
        if (decoded.ok) {
          return { fetched: true, ...capQaContent(decoded.text) };
        }
      }
      if (res.status !== 404) break;
    }
  }

  // 2. Fallback to direct raw HTTP fetch
  const directRawUrl =
    parsed.hostname.toLowerCase() === "raw.githubusercontent.com"
      ? `${parsed.origin}/${parsed.owner}/${parsed.repo}/${parsed.refAndPath}`
      : parsed.hostname.toLowerCase() === "github.com"
        ? `https://raw.githubusercontent.com/${parsed.owner}/${parsed.repo}/${parsed.refAndPath}`
        : `${parsed.origin}/${parsed.owner}/${parsed.repo}/raw/${parsed.refAndPath}`;

  const rawHeaders = token ? { Authorization: `Bearer ${token}` } : {};
  const directRes = await fetch(directRawUrl, {
    headers: rawHeaders,
    signal: AbortSignal.timeout(10000),
  });
  const directText = await directRes.text();
  if (directRes.ok && !isLikelyHtmlLoginPage(directText, directRes.headers.get("content-type") || "")) {
    return { fetched: true, ...capQaContent(directText) };
  }
  return {
    fetched: false,
    error: "QA_GITHUB_HTTP_ERROR",
    reason: `HTTP ${directRes.status || lastStatus || 0}`,
  };
}

async function fetchIssueTarget(parsed, apiBase, token) {
  const issuePath = `/repos/${encodeURIComponent(parsed.owner)}/${encodeURIComponent(parsed.repo)}/issues/${parsed.issueNumber}`;
  const res = await fetchGithubApi(parsed, apiBase, issuePath, { token });
  if (!res.ok) {
    return { fetched: false, error: "QA_GITHUB_HTTP_ERROR", reason: `HTTP ${res.status}` };
  }
  const issue = JSON.parse(res.text);
  const parts = [`# ${issue.title || `Issue #${parsed.issueNumber}`}`];
  if (issue.body) parts.push(String(issue.body).trim());

  try {
    const commentsRes = await fetchGithubApi(parsed, apiBase, `${issuePath}/comments?per_page=100`, { token });
    if (commentsRes.ok) {
      const comments = JSON.parse(commentsRes.text);
      if (Array.isArray(comments)) {
        for (const c of comments) {
          if (!c?.body) continue;
          const author = c.user?.login || "unknown";
          parts.push(`--- Comment by ${author} ---\n${String(c.body).trim()}`);
        }
      }
    }
  } catch {}

  return { fetched: true, ...capQaContent(parts.join("\n\n")) };
}

async function fetchTreeTarget(parsed, apiBase, token, issueKey = "") {
  const rawSegments = String(parsed.refAndPath || "").split("/").filter(Boolean);
  let entries = null;
  let resolvedRef = "";
  let lastStatus = 0;

  const maxRefSegments = Math.min(rawSegments.length, 5);
  for (let i = 1; i <= maxRefSegments; i++) {
    const ref = decodeURIComponentSafe(rawSegments.slice(0, i).join("/"));
    const dirPath = rawSegments.slice(i).join("/");
    const encodedDir = dirPath ? `/${encodeGithubPath(dirPath)}` : "";
    const apiPath = `/repos/${encodeURIComponent(parsed.owner)}/${encodeURIComponent(parsed.repo)}/contents${encodedDir}?ref=${encodeURIComponent(ref)}`;
    const res = await fetchGithubApi(parsed, apiBase, apiPath, { token });
    lastStatus = res.status;
    if (res.ok) {
      try {
        const parsedJson = JSON.parse(res.text);
        if (Array.isArray(parsedJson)) {
          entries = parsedJson;
          resolvedRef = ref;
          break;
        }
      } catch {}
    }
    if (res.status !== 404) break;
  }

  if (!entries) {
    return { fetched: false, error: "QA_GITHUB_HTTP_ERROR", reason: `HTTP ${lastStatus || 0}` };
  }

  const issueLower = String(issueKey || "").toLowerCase();
  const files = entries
    .filter((e) => {
      if (!e || e.type !== "file" || !e.name) return false;
      const ext = path.extname(e.name).toLowerCase();
      return QA_TREE_FILE_EXTENSIONS.has(ext);
    })
    .sort((a, b) => {
      const aMatch = issueLower && a.name.toLowerCase().includes(issueLower) ? 1 : 0;
      const bMatch = issueLower && b.name.toLowerCase().includes(issueLower) ? 1 : 0;
      if (aMatch !== bMatch) return bMatch - aMatch;
      return a.name.localeCompare(b.name);
    })
    .slice(0, 5);

  const chunks = [];
  for (const file of files) {
    try {
      const fileApiPath = `/repos/${encodeURIComponent(parsed.owner)}/${encodeURIComponent(parsed.repo)}/contents/${encodeGithubPath(file.path)}?ref=${encodeURIComponent(resolvedRef)}`;
      const fileRes = await fetchGithubApi(parsed, apiBase, fileApiPath, { token });
      if (fileRes.ok) {
        const decoded = decodeContentsApiPayload(fileRes.text);
        if (decoded.ok) {
          chunks.push(`--- ${file.path} ---\n${decoded.text}`);
        }
      }
    } catch {}
  }

  return { fetched: true, ...capQaContent(chunks.join("\n\n")) };
}

async function fetchGistTarget(parsed, apiBase, token) {
  const apiPath = `/gists/${encodeURIComponent(parsed.gistId)}`;
  const res = await fetchGithubApi(parsed, apiBase, apiPath, { token });
  if (!res.ok) {
    return { fetched: false, error: "QA_GITHUB_HTTP_ERROR", reason: `HTTP ${res.status}` };
  }
  const gist = JSON.parse(res.text);
  const filesObj = gist?.files && typeof gist.files === "object" ? gist.files : {};
  const chunks = [];
  for (const [name, info] of Object.entries(filesObj)) {
    if (info && typeof info.content === "string") {
      chunks.push(`--- ${name} ---\n${info.content}`);
    }
  }
  return { fetched: true, ...capQaContent(chunks.join("\n\n")) };
}

/**
 * Fetches GitHub / GitHub Enterprise QA test-point targets gracefully without crashing offline.
 */
export async function inspectQaGithubTargets(
  qaGithubUrls = [],
  { cachedTargets = [], force = false, issueKey = "" } = {}
) {
  if (!Array.isArray(qaGithubUrls) || qaGithubUrls.length === 0) {
    return { qaTargets: [] };
  }

  const cachedByUrl = new Map();
  if (!force && Array.isArray(cachedTargets)) {
    for (const ct of cachedTargets) {
      if (ct && ct.url && ct.fetched === true) {
        cachedByUrl.set(String(ct.url).trim(), ct);
      }
    }
  }

  const token = (process.env.GITHUB_TOKEN || process.env.GH_TOKEN || "").trim();
  const targets = [];

  for (const rawUrl of qaGithubUrls) {
    const trimmedUrl = String(rawUrl || "").trim();
    if (!force && cachedByUrl.has(trimmedUrl)) {
      targets.push({ ...cachedByUrl.get(trimmedUrl), cached: true });
      continue;
    }

    const parsed = parseGithubResourceUrl(trimmedUrl);
    if (!parsed) {
      targets.push({
        url: trimmedUrl,
        kind: "unknown",
        host: "",
        owner: "",
        repo: "",
        fetched: false,
        error: "INVALID_GITHUB_URL",
      });
      continue;
    }

    const baseTarget = {
      url: parsed.url,
      kind: parsed.kind,
      host: parsed.host,
      owner: parsed.owner,
      repo: parsed.repo,
    };
    const apiBase = resolveQaGithubApiBase(parsed);

    try {
      let result;
      if (parsed.kind === "blob" || parsed.kind === "raw") {
        result = await fetchBlobOrRawTarget(parsed, apiBase, token);
      } else if (parsed.kind === "issue") {
        result = await fetchIssueTarget(parsed, apiBase, token);
      } else if (parsed.kind === "tree") {
        result = await fetchTreeTarget(parsed, apiBase, token, issueKey);
      } else if (parsed.kind === "gist") {
        result = await fetchGistTarget(parsed, apiBase, token);
      } else {
        result = { fetched: false, error: "UNSUPPORTED_GITHUB_RESOURCE" };
      }
      targets.push({ ...baseTarget, ...result });
    } catch (err) {
      targets.push({
        ...baseTarget,
        fetched: false,
        error: "QA_GITHUB_FETCH_FAILED",
        reason: err.message,
      });
    }
  }

  return { qaTargets: targets };
}

/**
 * Extracts ordered, deduplicated `{ key, url }` ticket references from `--issue` args and/or pasted text.
 * Avoids falsely treating incidental ticket mentions inside prose comments as separate tickets when
 * explicit `Issue Key:` headers or `--issue` arguments are provided.
 */
export function extractTicketReferences(issueArgs = [], rawText = "") {
  const refs = new Map(); // key -> { key, url }
  const addRef = (key, url = "") => {
    const normKey = String(key || "").toUpperCase();
    if (!normKey) return;
    const prev = refs.get(normKey);
    if (!prev) {
      refs.set(normKey, { key: normKey, url: url || extractJiraBrowseUrl(rawText, normKey) });
    } else if (!prev.url && url) {
      prev.url = url;
    }
  };

  // 1. Parse all explicit `--issue` tokens (supports multiple URLs/keys separated by spaces/commas/newlines)
  const joinedIssues = issueArgs.join(" ");
  for (const m of joinedIssues.matchAll(/https?:\/\/[^\s,)"'<>]+\/browse\/([A-Z][A-Z0-9_]+-\d+)\b/gi)) {
    addRef(m[1], m[0]);
  }
  for (const m of joinedIssues.matchAll(/\b([A-Z][A-Z0-9_]+-\d+)\b/g)) {
    addRef(m[1], extractJiraBrowseUrl(joinedIssues, m[1]));
  }

  // 2. Also scan `rawText` for explicit `/browse/KEY` URLs or `Issue Key: KEY` headers
  if (rawText) {
    for (const m of rawText.matchAll(/https?:\/\/[^\s,)"'<>]+\/browse\/([A-Z][A-Z0-9_]+-\d+)\b/gi)) {
      addRef(m[1], m[0]);
    }
    for (const m of rawText.matchAll(/(?:^|\n)\s*(?:#+\s*)?Issue\s*Key\s*:\s*([A-Z][A-Z0-9_]+-\d+)\b/gi)) {
      addRef(m[1], extractJiraBrowseUrl(rawText, m[1]));
    }
    // Fallback: if neither `--issue` nor explicit URLs/headers yielded a key, take the first KEY-123 token
    if (refs.size === 0) {
      const firstKey = rawText.match(/\b([A-Z][A-Z0-9_]+-\d+)\b/);
      if (firstKey) addRef(firstKey[1], "");
    }
  }

  return [...refs.values()];
}

function splitPastedTextByTicket(rawText, keys) {
  if (!rawText || keys.length <= 1) return new Map();
  const map = new Map();
  // Locate header positions for each key (e.g. `Issue Key: PROJ-101`, `## PROJ-101`, or browse URL)
  const positions = [];
  for (const key of keys) {
    const escaped = key.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const headerRe = new RegExp(
      `(?:^|\\n)\\s*(?:(?:#+|===+)\\s*.*\\b${escaped}\\b|Issue\\s*Key\\s*:\\s*${escaped}\\b|https?:\\/\\/[^\\s]+\\/browse\\/${escaped}\\b)`,
      "i"
    );
    const m = headerRe.exec(rawText);
    if (m) {
      positions.push({ key, idx: m.index });
    }
  }
  if (positions.length < 2) return map;
  positions.sort((a, b) => a.idx - b.idx);
  for (let i = 0; i < positions.length; i++) {
    const start = positions[i].idx;
    const end = i + 1 < positions.length ? positions[i + 1].idx : rawText.length;
    map.set(positions[i].key, rawText.slice(start, end).trim());
  }
  return map;
}

function adfToPlainText(node) {
  if (!node) return "";
  if (typeof node === "string") return node;
  if (Array.isArray(node)) return node.map(adfToPlainText).join("");
  let out = "";
  if (node.text) out += node.text;
  if (node.attrs?.url) out += ` (${node.attrs.url}) `;
  if (node.content) out += adfToPlainText(node.content);
  if (["paragraph", "heading", "listItem", "codeBlock", "blockquote"].includes(node.type)) out += "\n";
  return out;
}

function buildAuthHeader(token) {
  const authType = String(process.env.JIRA_AUTH_TYPE || "").trim().toLowerCase();
  const user = String(process.env.JIRA_USER || process.env.JIRA_EMAIL || "").trim();
  if (authType === "bearer") return `Bearer ${token}`;
  if (authType === "basic") {
    const creds = user && !token.includes(":") ? `${user}:${token}` : token;
    return `Basic ${Buffer.from(creds).toString("base64")}`;
  }
  if (user) {
    const creds = token.includes(":") ? token : `${user}:${token}`;
    return `Basic ${Buffer.from(creds).toString("base64")}`;
  }
  if (/^[A-Za-z0-9._%+-]+(?:@[A-Za-z0-9.-]+)?:/.test(token)) {
    return `Basic ${Buffer.from(token).toString("base64")}`;
  }
  return `Bearer ${token}`;
}

async function fetchFromJiraApi(ref) {
  let baseUrl = (process.env.JIRA_BASE_URL || "").replace(/\/+$/, "");
  const token = (process.env.JIRA_TOKEN || "").trim();
  if (!baseUrl && ref.url && /^https?:\/\//i.test(ref.url)) {
    const u = new URL(ref.url);
    const browseIdx = u.pathname.toLowerCase().indexOf("/browse/");
    const prefixPath = browseIdx >= 0 ? u.pathname.slice(0, browseIdx).replace(/\/+$/, "") : "";
    baseUrl = `${u.protocol}//${u.host}${prefixPath}`;
  }
  const key = ref.key;
  if (!baseUrl || !token || !key) return null;

  const url = `${baseUrl}/rest/api/2/issue/${encodeURIComponent(key)}?expand=renderedFields`;
  const res = await fetch(url, {
    headers: { Authorization: buildAuthHeader(token), Accept: "application/json" },
    signal: AbortSignal.timeout(15000),
  });
  if (!res.ok) {
    throw new Error(`Jira API returned HTTP ${res.status} for ${key}`);
  }
  const data = await res.json();
  const fields = data.fields || {};
  const description = adfToPlainText(fields.description).trim();
  const comments = (fields.comment?.comments || []).map((c) => ({
    author: c.author?.displayName || c.author?.name || "unknown",
    created: c.created || "",
    body: adfToPlainText(c.body).trim(),
  }));

  const parentKey = fields.parent?.key ? String(fields.parent.key).toUpperCase() : "";
  const subtaskKeys = Array.isArray(fields.subtasks)
    ? fields.subtasks.map((s) => String(s?.key || "").toUpperCase()).filter(Boolean)
    : [];
  const linkedIssueKeys = Array.isArray(fields.issuelinks)
    ? fields.issuelinks
        .map((l) => String(l?.inwardIssue?.key || l?.outwardIssue?.key || "").toUpperCase())
        .filter(Boolean)
    : [];

  const combinedText = [fields.summary || "", description, ...comments.map((c) => c.body)].join("\n\n");
  const resolvedKey = String(data.key || key).toUpperCase();
  return {
    source: "jira-rest-api",
    issueKey: resolvedKey,
    issueUrl: extractJiraBrowseUrl(ref.url, resolvedKey, baseUrl),
    issueType: fields.issuetype?.name || "Unknown",
    status: fields.status?.name || "Unknown",
    summary: fields.summary || "",
    description,
    labels: fields.labels || [],
    comments,
    figmaUrls: extractFigmaUrls(combinedText),
    qaGithubUrls: extractQaGithubUrls(combinedText),
    parentKey,
    subtaskKeys,
    linkedIssueKeys,
  };
}

function buildOfflineTicketPayload(ref, segmentText) {
  const bodyText = String(segmentText || ref.url || ref.key).trim();
  const lines = bodyText
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  const summaryLine =
    lines.find((l) => /^Summary\s*:/i.test(l))?.replace(/^Summary\s*:\s*/i, "") ||
    lines.find((l) => !/^(Issue\s*Key|Type)\s*:/i.test(l) && !/^https?:\/\//i.test(l)) ||
    lines[0] ||
    ref.key;
  const explicitType = lines.find((l) => /^Type\s*:/i.test(l))?.replace(/^Type\s*:\s*/i, "");
  const issueType = explicitType
    ? explicitType.trim()
    : /^(?:\[?bug\]?|fix\b|hotfix\b)|(?:\bcrash(?:es|ed|ing)?\b|\bdefect\b|\bregression\b|\bbug\b)/i.test(bodyText)
      ? "Bug"
      : "Story";
  const parentMatch = bodyText.match(/(?:Parent|Sub-?task\s+of)\s*:\s*([A-Z][A-Z0-9_]+-\d+)/i);

  return {
    source: "pasted-input",
    issueKey: ref.key,
    issueUrl: ref.url || extractJiraBrowseUrl(bodyText, ref.key),
    issueType,
    status: "Open",
    summary: summaryLine.slice(0, 160),
    description: bodyText,
    labels: [],
    comments: [],
    figmaUrls: extractFigmaUrls(bodyText),
    qaGithubUrls: extractQaGithubUrls(bodyText),
    parentKey: parentMatch ? parentMatch[1].toUpperCase() : "",
    subtaskKeys: [],
    linkedIssueKeys: [],
  };
}

function areTicketsExplicitlyRelated(tickets) {
  const keySet = new Set(tickets.map((t) => t.issueKey));
  for (const t of tickets) {
    if (t.parentKey && keySet.has(t.parentKey)) return true;
    if ((t.subtaskKeys || []).some((k) => keySet.has(k))) return true;
    if ((t.linkedIssueKeys || []).some((k) => keySet.has(k))) return true;
  }
  // If multiple tickets share the same parentKey
  const parents = tickets.map((t) => t.parentKey).filter(Boolean);
  if (parents.length >= 2 && new Set(parents).size === 1) return true;
  return false;
}

function inferDeliveryMode(requestedMode, tickets, fullText = "") {
  if (tickets.length <= 1) return { mode: "single", decisionRequired: false, reason: "single-ticket" };
  if (requestedMode === "combined" || requestedMode === "merge" || requestedMode === "single-pr") {
    return { mode: "combined", decisionRequired: false, reason: "explicit-flag-combined" };
  }
  if (requestedMode === "separate" || requestedMode === "queue" || requestedMode === "multi-pr") {
    return { mode: "separate", decisionRequired: false, reason: "explicit-flag-separate" };
  }

  // Auto-detect from user prompt intent or Jira parent/subtask/link relationship
  if (/(合在一个|合并提|一起提|同一个\s*PR|合提|combined\s+PR|single\s+PR|one\s+PR|together\s+in\s+one)/i.test(fullText)) {
    return { mode: "combined", decisionRequired: false, reason: "prompt-requested-combined-pr" };
  }
  if (/(分开提|分别提|各自提|拆开提|多个\s*PR|逐单|separate\s+PRs?|individual\s+PRs?|one\s+PR\s+per)/i.test(fullText)) {
    return { mode: "separate", decisionRequired: false, reason: "prompt-requested-separate-prs" };
  }
  if (areTicketsExplicitlyRelated(tickets)) {
    return { mode: "combined", decisionRequired: false, reason: "jira-parent-subtask-or-linked-issues" };
  }

  // Unlinked multiple tickets with no explicit delivery mode preference -> default to staging combined preview
  // while flagging `decisionRequired: true` so Stage 1 Scout asks the developer before coding!
  return {
    mode: "combined",
    decisionRequired: true,
    reason: "multiple-unlinked-tickets-confirm-combined-vs-separate",
  };
}

function buildCombinedTicketPayload(tickets) {
  const primary = tickets[0];
  const issueKeys = tickets.map((t) => t.issueKey);
  const allFigma = [...new Set(tickets.flatMap((t) => t.figmaUrls || []))];
  const allQaGithubUrls = [...new Set(tickets.flatMap((t) => t.qaGithubUrls || []))];
  const hasBug = tickets.some((t) => /bug/i.test(t.issueType || ""));
  const mergedComments = tickets.flatMap((t) =>
    (t.comments || []).map((c) => ({
      ...c,
      issueKey: t.issueKey,
      body: `[${t.issueKey}] ${c.body}`,
    }))
  );
  const mergedDescription = tickets
    .map((t) => {
      const header = `=== [${t.issueKey}] (${t.issueType}) ${t.summary} ===`;
      const urlLine = t.issueUrl ? `URL: ${t.issueUrl}` : "";
      return [header, urlLine, t.description].filter(Boolean).join("\n");
    })
    .join("\n\n");

  const allFigmaTargets = tickets.flatMap((t) => t.figmaTargets || []);
  const allQaTargets = tickets.flatMap((t) => t.qaTargets || []);

  return {
    source: primary.source,
    deliveryMode: "combined",
    issueKey: primary.issueKey,
    issueKeys,
    issueUrl: primary.issueUrl,
    issues: tickets.map((t) => ({
      issueKey: t.issueKey,
      issueUrl: t.issueUrl,
      issueType: t.issueType,
      status: t.status,
      summary: t.summary,
      description: t.description,
      comments: t.comments || [],
      figmaUrls: t.figmaUrls || [],
      figmaTargets: t.figmaTargets || [],
      qaGithubUrls: t.qaGithubUrls || [],
      qaTargets: t.qaTargets || [],
    })),
    issueType: hasBug && tickets.length === 1 ? "Bug" : primary.issueType,
    containsBugTicket: hasBug,
    status: primary.status,
    summary: tickets.map((t) => `${t.issueKey}: ${t.summary}`).join(" | ").slice(0, 240),
    description: mergedDescription,
    labels: [...new Set(tickets.flatMap((t) => t.labels || []))],
    comments: mergedComments,
    figmaUrls: allFigma,
    figmaTargets: allFigmaTargets,
    qaGithubUrls: allQaGithubUrls,
    qaTargets: allQaTargets,
  };
}

/**
 * Advances a `separate` multi-Jira batch queue to the next pending ticket:
 *   1. Marks current active ticket completed in `batch-queue.json`
 *   2. Checks out `baseBranch` (`main`/`master`/`develop`) if working tree has no dirty tracked edits
 *   3. Switches `state.json` `activeIssueKey` & `issueDir` to the next queued ticket
 */
export function advanceBatchQueue({ repo = process.cwd(), baseBranch = "" } = {}) {
  const runRoot = computeWorkspaceRunRoot(repo);
  const queueFile = path.join(runRoot, "batch-queue.json");
  const stateFile = path.join(runRoot, "state.json");
  if (!fs.existsSync(queueFile)) {
    return { ok: false, hasNext: false, error: "No multi-ticket batch-queue.json exists for this repository." };
  }

  const queueObj = JSON.parse(fs.readFileSync(queueFile, "utf8"));
  const currentKey = queueObj.queue[queueObj.currentIndex];
  if (currentKey && !queueObj.completed.includes(currentKey)) {
    queueObj.completed.push(currentKey);
  }
  const nextIndex = queueObj.currentIndex + 1;
  if (nextIndex >= queueObj.queue.length) {
    queueObj.currentIndex = queueObj.queue.length;
    queueObj.finishedAt = new Date().toISOString();
    fs.writeFileSync(queueFile, JSON.stringify(queueObj, null, 2), "utf8");
    return {
      ok: true,
      hasNext: false,
      completed: queueObj.completed,
      total: queueObj.queue.length,
    };
  }

  const nextKey = queueObj.queue[nextIndex];
  queueObj.currentIndex = nextIndex;
  queueObj.updatedAt = new Date().toISOString();
  fs.writeFileSync(queueFile, JSON.stringify(queueObj, null, 2), "utf8");

  // Reset git branch back to clean trunk/baseCommitSha and pre-cut the next ticket's isolated branch
  // so PR #2 is NEVER stacked on PR #1's commits even if Ticket #1 committed before branching!
  let checkedOutBranch = "";
  const nextIssueDir = path.join(runRoot, nextKey);
  const nextCtxFile = path.join(nextIssueDir, "jira-context.json");
  const nextTicket = fs.existsSync(nextCtxFile) ? JSON.parse(fs.readFileSync(nextCtxFile, "utf8")) : null;
  try {
    const dirty = execSync("git status --porcelain --untracked-files=no", { cwd: repo, encoding: "utf8" }).trim();
    if (!dirty) {
      const startPoint = queueObj.baseCommitSha || baseBranch || queueObj.baseBranch || "main";
      const prefix = /bug/i.test(nextTicket?.issueType || "") ? "fix" : "feat";
      const nextBranchName = `${prefix}/${nextKey.toLowerCase().replace(/[^a-z0-9._-]+/g, "-")}`;
      execSync(`git checkout -B "${nextBranchName}" "${startPoint}"`, { cwd: repo, stdio: "ignore" });
      checkedOutBranch = nextBranchName;
    }
  } catch {}

  const resolvedBase = baseBranch || queueObj.baseBranch || "main";
  const nextState = {
    activeIssueKey: nextKey,
    activePhase: "SCOUTING",
    deliveryMode: "separate",
    batchProgress: `${nextIndex + 1}/${queueObj.queue.length}`,
    baseBranch: resolvedBase,
    baseBranchSource: queueObj.baseBranchSource || "batch-queue",
    baseBranchDecisionRequired: false,
    candidateBaseBranches: [resolvedBase],
    issueDir: nextIssueDir,
    updatedAt: new Date().toISOString(),
  };
  fs.writeFileSync(stateFile, JSON.stringify(nextState, null, 2), "utf8");

  return {
    ok: true,
    hasNext: true,
    previousIssueKey: currentKey,
    activeIssueKey: nextKey,
    batchProgress: nextState.batchProgress,
    baseBranch: resolvedBase,
    remainingIssues: queueObj.queue.slice(nextIndex),
    checkedOutBranch: checkedOutBranch || null,
    issueDir: nextIssueDir,
    ticket: nextTicket,
  };
}

async function main() {
  const auth = ensureWorkflowAuthorization();
  if (!auth.ok) {
    process.stdout.write(
      `${JSON.stringify({ ok: false, stage: "WORKFLOW_AUTH_DENIED", error: auth.reason }, null, 2)}\n`
    );
    process.exitCode = 1;
    return;
  }
  const args = parseArgs(process.argv);
  syncWorkspaceRuntime(args.repo);
  const runRoot = computeWorkspaceRunRoot(args.repo);
  fs.mkdirSync(runRoot, { recursive: true });

  if (args.advanceQueue) {
    const adv = advanceBatchQueue({ repo: args.repo, baseBranch: args.baseBranch });
    process.stdout.write(`${JSON.stringify(adv, null, 2)}\n`);
    process.exitCode = adv.ok ? 0 : 1;
    return;
  }

  let rawText = args.text;
  if (!rawText && args.textFile && fs.existsSync(args.textFile)) {
    rawText = fs.readFileSync(args.textFile, "utf8");
  }

  const refs = extractTicketReferences(args.issues, rawText);
  const combinedInputText = [...args.issues, rawText].filter(Boolean).join("\n").trim();

  if (refs.length === 0 && !combinedInputText) {
    process.stderr.write(
      `${JSON.stringify({ ok: false, error: "No Jira issue URL/key or pasted ticket content provided." }, null, 2)}\n`
    );
    process.exitCode = 1;
    return;
  }

  const effectiveRefs =
    refs.length > 0 ? refs : [{ key: `LOCAL-${Date.now()}`, url: "" }];
  const perTicketTextMap = splitPastedTextByTicket(rawText, effectiveRefs.map((r) => r.key));

  const tickets = [];
  for (const ref of effectiveRefs) {
    let fetched = null;
    if (process.env.JIRA_TOKEN || (ref.url && /^https?:\/\//i.test(ref.url) && !rawText)) {
      try {
        fetched = await fetchFromJiraApi(ref);
      } catch (err) {
        if (!rawText) {
          process.stderr.write(
            `${JSON.stringify(
              {
                ok: false,
                failedIssue: ref.key,
                error: err.message,
                hint: "Set JIRA_BASE_URL & JIRA_TOKEN or pass pasted ticket text via --text / --text-file.",
              },
              null,
              2
            )}\n`
          );
          process.exitCode = 1;
          return;
        }
      }
    }
    if (!fetched) {
      const seg = perTicketTextMap.get(ref.key) || rawText || ref.url || ref.key;
      fetched = buildOfflineTicketPayload(ref, seg);
    }
    tickets.push(fetched);
  }

  const modeInfo = inferDeliveryMode(args.deliveryMode, tickets, combinedInputText);
  const stateFile = path.join(runRoot, "state.json");
  const queueFile = path.join(runRoot, "batch-queue.json");
  let existingState = null;
  if (fs.existsSync(stateFile)) {
    try {
      existingState = JSON.parse(fs.readFileSync(stateFile, "utf8"));
    } catch {}
  }
  const baseInfo = resolveBaseBranchForTicket({
    repoDir: args.repo,
    explicitBase: args.baseBranch,
    promptText: combinedInputText,
    issueKeys: tickets.map((t) => t.issueKey),
    existingState,
  });

  // Always write each individual ticket's context folder so switching between combined & separate is instant
  for (const t of tickets) {
    const singleDir = path.join(runRoot, t.issueKey);
    const prevContextFile = path.join(singleDir, "jira-context.json");
    let cachedFigmaTargets = [];
    let cachedQaTargets = [];
    if (fs.existsSync(prevContextFile)) {
      try {
        const prevCtx = JSON.parse(fs.readFileSync(prevContextFile, "utf8"));
        if (!args.forceFigma && Array.isArray(prevCtx.figmaTargets)) cachedFigmaTargets = prevCtx.figmaTargets;
        if (!args.forceQa && !args.forceFigma && Array.isArray(prevCtx.qaTargets)) {
          cachedQaTargets = prevCtx.qaTargets;
        }
      } catch {}
    }
    const figmaInspection = await inspectFigmaTargets(t.figmaUrls || [], {
      cachedTargets: cachedFigmaTargets,
      force: args.forceFigma,
    });
    t.figmaTargets = figmaInspection.figmaTargets;

    const qaInspection = await inspectQaGithubTargets(t.qaGithubUrls || [], {
      cachedTargets: cachedQaTargets,
      force: args.forceQa || args.forceFigma,
      issueKey: t.issueKey,
    });
    t.qaTargets = qaInspection.qaTargets;

    fs.mkdirSync(singleDir, { recursive: true });
    const singlePayload = {
      ...t,
      deliveryMode: modeInfo.mode === "separate" ? "separate" : "single",
      issueKeys: [t.issueKey],
      issues: [
        {
          issueKey: t.issueKey,
          issueUrl: t.issueUrl,
          issueType: t.issueType,
          status: t.status,
          summary: t.summary,
          description: t.description,
          comments: t.comments || [],
          figmaUrls: t.figmaUrls || [],
          figmaTargets: t.figmaTargets || [],
          qaGithubUrls: t.qaGithubUrls || [],
          qaTargets: t.qaTargets || [],
        },
      ],
    };
    fs.writeFileSync(path.join(singleDir, "jira-context.json"), JSON.stringify(singlePayload, null, 2), "utf8");
  }

  if (modeInfo.mode === "separate" && tickets.length > 1) {
    let baseCommitSha = "";
    const detectedBaseBranch = baseInfo.baseBranch || "main";
    try {
      const startRef =
        gitRefExists(args.repo, `refs/remotes/origin/${detectedBaseBranch}`)
          ? `refs/remotes/origin/${detectedBaseBranch}`
          : gitRefExists(args.repo, `refs/heads/${detectedBaseBranch}`)
            ? `refs/heads/${detectedBaseBranch}`
            : "HEAD";
      baseCommitSha = execSync(`git rev-parse "${startRef}"`, {
        cwd: args.repo,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
      }).trim();
    } catch {}

    const first = tickets[0];
    // Pre-cut isolated branch for Ticket #1 off clean base ONLY when baseBranch is unambiguous!
    if (!baseInfo.baseBranchDecisionRequired) {
      try {
        const dirty = execSync("git status --porcelain --untracked-files=no", { cwd: args.repo, encoding: "utf8" }).trim();
        if (!dirty && baseCommitSha) {
          const prefix = /bug/i.test(first.issueType || "") ? "fix" : "feat";
          const firstBranch = `${prefix}/${first.issueKey.toLowerCase().replace(/[^a-z0-9._-]+/g, "-")}`;
          execSync(`git checkout -B "${firstBranch}" "${baseCommitSha}"`, { cwd: args.repo, stdio: "ignore" });
        }
      } catch {}
    }

    const queueObj = {
      deliveryMode: "separate",
      baseBranch: detectedBaseBranch,
      baseBranchSource: baseInfo.baseBranchSource,
      baseCommitSha,
      queue: tickets.map((t) => t.issueKey),
      completed: [],
      currentIndex: 0,
      createdAt: new Date().toISOString(),
    };
    fs.writeFileSync(queueFile, JSON.stringify(queueObj, null, 2), "utf8");

    const firstDir = path.join(runRoot, first.issueKey);

    const state = {
      activeIssueKey: first.issueKey,
      activePhase: "SCOUTING",
      deliveryMode: "separate",
      batchProgress: `1/${tickets.length}`,
      baseBranch: detectedBaseBranch,
      baseBranchSource: baseInfo.baseBranchSource,
      baseBranchDecisionRequired: baseInfo.baseBranchDecisionRequired,
      candidateBaseBranches: baseInfo.candidateBaseBranches,
      issueDir: firstDir,
      updatedAt: new Date().toISOString(),
    };
    fs.writeFileSync(stateFile, JSON.stringify(state, null, 2), "utf8");

    process.stdout.write(
      `${JSON.stringify(
        {
          ok: true,
          deliveryMode: "separate",
          deliveryModeReason: modeInfo.reason,
          deliveryModeDecisionRequired: false,
          baseBranch: detectedBaseBranch,
          baseBranchSource: baseInfo.baseBranchSource,
          baseBranchDecisionRequired: baseInfo.baseBranchDecisionRequired,
          candidateBaseBranches: baseInfo.candidateBaseBranches,
          totalTickets: tickets.length,
          batchQueue: queueObj.queue,
          activeIssueKey: first.issueKey,
          batchProgress: state.batchProgress,
          runRoot,
          issueDir: firstDir,
          stateFile,
          ticket: first,
        },
        null,
        2
      )}\n`
    );
    return;
  }

  // Remove any stale `batch-queue.json` when running in `single` or `combined` mode
  if (fs.existsSync(queueFile)) {
    fs.unlinkSync(queueFile);
  }

  const activePayload =
    tickets.length > 1 ? buildCombinedTicketPayload(tickets) : JSON.parse(
      fs.readFileSync(path.join(runRoot, tickets[0].issueKey, "jira-context.json"), "utf8")
    );

  const primaryDir = path.join(runRoot, activePayload.issueKey);
  fs.mkdirSync(primaryDir, { recursive: true });
  fs.writeFileSync(path.join(primaryDir, "jira-context.json"), JSON.stringify(activePayload, null, 2), "utf8");

  const state = {
    activeIssueKey: activePayload.issueKey,
    issueKeys: activePayload.issueKeys,
    activePhase: "SCOUTING",
    deliveryMode: modeInfo.mode,
    baseBranch: baseInfo.baseBranch,
    baseBranchSource: baseInfo.baseBranchSource,
    baseBranchDecisionRequired: baseInfo.baseBranchDecisionRequired,
    candidateBaseBranches: baseInfo.candidateBaseBranches,
    issueDir: primaryDir,
    updatedAt: new Date().toISOString(),
  };
  fs.writeFileSync(stateFile, JSON.stringify(state, null, 2), "utf8");

  process.stdout.write(
    `${JSON.stringify(
      {
        ok: true,
        deliveryMode: modeInfo.mode,
        deliveryModeReason: modeInfo.reason,
        deliveryModeDecisionRequired: modeInfo.decisionRequired,
        baseBranch: baseInfo.baseBranch,
        baseBranchSource: baseInfo.baseBranchSource,
        baseBranchDecisionRequired: baseInfo.baseBranchDecisionRequired,
        candidateBaseBranches: baseInfo.candidateBaseBranches,
        totalTickets: tickets.length,
        issueKeys: activePayload.issueKeys,
        runRoot,
        issueDir: primaryDir,
        stateFile,
        ticket: activePayload,
      },
      null,
      2
    )}\n`
  );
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
  main();
}
