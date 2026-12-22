#!/usr/bin/env node
/**
 * final-diff-audit.mjs
 * 100% Language-Agnostic Pre-Review & Pre-PR Static Diff Audit against base branch.
 *
 * Keeps ONLY strictly universal, zero-false-positive invariants:
 *   1. Leaked AI workflow scratch/state files placed outside `.audit/` (`.scratch/`, `.out-of-scope/`,
 *      or root-level `feature_list.json` / `review_signoff.json` / `jira-context.json` — never blocking
 *      a developer's own untracked `.md` notes or legitimate documentation tasks).
 *   2. Newly added test-only backdoor markers (`@VisibleForTesting`, `__testOnly`) and `[DEBUG-*]` probes on `+` diff lines.
 *   3. Non-blocking `legacyDeletionWarnings` when existing null-checks or exception handlers are deleted on `-` lines
 *      (surfaced to `Spec-Reviewer` for Chesterton's Fence verification—never hard-blocked blindly).
 *   4. Explicitly recorded `Project Memory` rules (`block-write` & `require-companion`).
 *
 * All semantic, architectural, and project-convention judgments (constructor cleanliness, interface design,
 * class responsibility sizing, UI strings/tokens, and unit-test authenticity) are handled contextually by
 * `Standards-Reviewer` against recent Git commits (`git log --stat`) with zero language-coupled regex heuristics.
 */
import fs from "node:fs";
import { pathToFileURL } from "node:url";
import path from "node:path";
import { execSync, spawnSync } from "node:child_process";
import { isTestFile } from "./file-classify.mjs";
import { auditDiffAgainstMemory } from "./memory-engine.mjs";
import { getRecordedBaseBranch } from "./jira-fetch.mjs";

export const AI_COMMIT_TRAILER_LINE_RE =
  /^\s*(?:co-authored-by|signed-off-by|assisted-by|generated[- ]by|authored-by|made[- ]with|created[- ]by|ai[- ]assisted[- ]by)\s*:.*(?<![a-z0-9])(?:github[-\s_]*copilot|copilot(?:[-\s_]*(?:swe[-\s_]*agent|agent|bot))?|claude[-\s_]+code|claude(?=\s*(?:$|\[bot\]|<|\())|anthropic|cursor(?:[-\s_]+agent)?|codex|openai|chatgpt|gemini|antigravity|opencode|aider|cline|windsurf|devin)(?:\[bot\])?(?![a-z0-9]).*$|^\s*(?:🤖\s*)?(?:generated|made|created|authored)\s+(?:with|by)\s+\[?(?:github[-\s_]*copilot|copilot(?:[-\s_]*(?:swe[-\s_]*agent|agent|bot))?|claude(?:[-\s_]+code)?|cursor(?:[-\s_]+agent)?|codex|gemini|chatgpt|antigravity|opencode|aider|cline|windsurf|devin)(?:\[bot\])?(?![a-z0-9]).*$/i;

export const AI_COMMIT_TRAILER_ANY_RE =
  /\b(?:co-authored-by|signed-off-by|assisted-by|generated[- ]by|authored-by|made[- ]with|created[- ]by|ai[- ]assisted[- ]by)\s*:[^\n]*(?<![a-z0-9])(?:github[-\s_]*copilot|copilot(?:[-\s_]*(?:swe[-\s_]*agent|agent|bot))?|claude[-\s_]+code|claude(?=\s*(?:\r?\n|$|\[bot\]|<|\())|anthropic|cursor(?:[-\s_]+agent)?|codex|openai|chatgpt|gemini|antigravity|opencode|aider|cline|windsurf|devin)(?:\[bot\])?(?![a-z0-9])|(?:🤖\s*)?(?:generated|made|created|authored)\s+(?:with|by)\s+\[?(?:github[-\s_]*copilot|copilot(?:[-\s_]*(?:swe[-\s_]*agent|agent|bot))?|claude(?:[-\s_]+code)?|cursor(?:[-\s_]+agent)?|codex|gemini|chatgpt|antigravity|opencode|aider|cline|windsurf|devin)(?:\[bot\])?(?![a-z0-9])/i;

export const AI_GIT_IDENTITY_RE =
  /^(?:github[-\s_]*copilot|copilot(?:[-\s_]*(?:swe[-\s_]*agent|agent|bot))?|claude(?:[-\s_]+code)?|anthropic|cursor(?:[-\s_]+agent)?|codex|openai|chatgpt|gemini|antigravity|opencode|aider|cline|windsurf|devin)(?:\s*\[bot\])?\s*<|<(?:[^<>]*(?<![a-z0-9])(?:copilot(?:[-_]?swe[-_]?agent)?|github[-_]?copilot|claude[-_]?code|cursor[-_]?agent|cursoragent|codex|antigravity|opencode|aider|cline|devin)(?:\[bot\])?(?![a-z0-9])[^<>]*@|[^<>]*@(?:anthropic\.com|openai\.com|cursor\.sh|cursor\.com|codeium\.com|cognition\.ai))>/i;

export function stripAiAttributionFromMessage(rawBody = "") {
  const filteredLines = String(rawBody || "")
    .split(/\r?\n/)
    .filter((line) => !AI_COMMIT_TRAILER_LINE_RE.test(line));
  const cleaned = filteredLines
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trimEnd();
  return cleaned ? `${cleaned}\n` : "";
}

function getConfiguredHumanGitIdentity(gitTop) {
  try {
    const name = execSync("git config user.name", {
      cwd: gitTop,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    const email = execSync("git config user.email", {
      cwd: gitTop,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    if (name && email && !AI_GIT_IDENTITY_RE.test(`${name} <${email}>`)) {
      return { name, email };
    }
  } catch {}
  return null;
}

function readCommitMeta(gitTop, sha) {
  const res = spawnSync(
    "git",
    ["log", "-1", "--format=%H%x00%T%x00%P%x00%an%x00%ae%x00%aI%x00%cn%x00%ce%x00%cI%x00%B", sha],
    { cwd: gitTop, encoding: "utf8" }
  );
  if (res.status !== 0) return null;
  const parts = res.stdout.split("\0");
  if (parts.length < 10) return null;
  const [hash, tree, parentsRaw, an, ae, aI, cn, ce, cI, ...bodyParts] = parts;
  return {
    hash: hash.trim(),
    tree: tree.trim(),
    parents: parentsRaw.trim() ? parentsRaw.trim().split(/\s+/) : [],
    an,
    ae,
    aI: aI.trim(),
    cn,
    ce,
    cI: cI.trim(),
    body: bodyParts.join("\0"),
  };
}

function resolveBranchBaseSha(gitTop, requested, origHead) {
  const candidates = expandBaseCandidates(requested).filter(
    (c) => c && c !== "HEAD" && !c.startsWith("HEAD~") && !c.startsWith("HEAD^")
  );
  for (const cand of candidates) {
    try {
      execSync(`git rev-parse --verify "${cand}"`, { cwd: gitTop, stdio: "ignore" });
      const mb = execSync(`git merge-base "${cand}" HEAD`, {
        cwd: gitTop,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
      }).trim();
      if (mb && mb !== origHead) return mb;
    } catch {}
  }
  return "";
}

export function resolveUnpushedBaseSha(gitTop, baseSha = "") {
  let origHead = "";
  try {
    origHead = execSync("git rev-parse HEAD", {
      cwd: gitTop,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  } catch {
    return "";
  }
  if (!origHead) return "";

  let lowerBound = baseSha || "";
  if (!lowerBound) {
    lowerBound = resolveBranchBaseSha(gitTop, getRecordedBaseBranch(gitTop) || "", origHead);
  }

  // Always bound at `@{u}` when an upstream tracking branch exists so pushed commits are never rewritten.
  try {
    const upstreamSha = execSync("git rev-parse @{u}", {
      cwd: gitTop,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    if (upstreamSha) {
      const mbUp = execSync(`git merge-base "${upstreamSha}" HEAD`, {
        cwd: gitTop,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
      }).trim();
      if (mbUp) {
        if (!lowerBound) {
          lowerBound = mbUp;
        } else {
          const isBaseAncestorOfUp =
            spawnSync("git", ["merge-base", "--is-ancestor", lowerBound, mbUp], { cwd: gitTop }).status === 0;
          if (isBaseAncestorOfUp) lowerBound = mbUp;
        }
      }
    }
  } catch {
    if (!lowerBound) {
      try {
        lowerBound = execSync("git rev-parse HEAD~1", {
          cwd: gitTop,
          encoding: "utf8",
          stdio: ["ignore", "pipe", "ignore"],
        }).trim();
      } catch {
        lowerBound = "";
      }
    }
  }
  return lowerBound;
}

/**
 * Surgically strips AI attribution trailers and AI author/committer overrides from unpushed linear
 * commits via `git commit-tree` (0 working-tree or index mutations, preserving unstaged local files).
 */
export function sanitizeUnpushedAiCommits(gitTop, baseSha = "") {
  try {
    const origHead = execSync("git rev-parse HEAD", {
      cwd: gitTop,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    if (!origHead) return { rewritten: 0 };

    const lowerBound = resolveUnpushedBaseSha(gitTop, baseSha);

    const revArgs = lowerBound ? ["rev-list", "--reverse", `${lowerBound}..HEAD`] : ["rev-list", "--reverse", "HEAD"];
    const listRes = spawnSync("git", revArgs, { cwd: gitTop, encoding: "utf8" });
    if (listRes.status !== 0) return { rewritten: 0 };
    const commits = listRes.stdout
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter(Boolean);
    if (commits.length === 0) return { rewritten: 0 };

    const metaByHash = new Map();
    for (const c of commits) {
      const m = readCommitMeta(gitTop, c);
      if (m) metaByHash.set(m.hash, m);
    }

    // Walk backwards from HEAD along single-parent edges so linear commits above the last merge commit
    // are still sanitized while preserving any merge commit untouched.
    const linearTail = [];
    let curHash = origHead;
    while (curHash && metaByHash.has(curHash)) {
      const m = metaByHash.get(curHash);
      if (m.parents.length > 1) break;
      linearTail.push(m);
      curHash = m.parents[0] || "";
    }
    linearTail.reverse();
    if (linearTail.length === 0) return { rewritten: 0 };

    const tailBase = linearTail[0].parents[0] || "";
    if (tailBase) {
      const mergesCheck = spawnSync("git", ["rev-list", "--merges", `${tailBase}..HEAD`], {
        cwd: gitTop,
        encoding: "utf8",
      });
      if (mergesCheck.status !== 0 || mergesCheck.stdout.trim()) return { rewritten: 0 };
    }

    const human = getConfiguredHumanGitIdentity(gitTop);
    const needsRewrite = linearTail.some((m) => {
      const hasTrailer = AI_COMMIT_TRAILER_ANY_RE.test(m.body);
      const hasAiAuthor =
        human &&
        (AI_GIT_IDENTITY_RE.test(`${m.an} <${m.ae}>`) || AI_GIT_IDENTITY_RE.test(`${m.cn} <${m.ce}>`));
      return hasTrailer || hasAiAuthor;
    });
    if (!needsRewrite) return { rewritten: 0 };

    let curParent = tailBase;
    let rewrittenCount = 0;
    for (const m of linearTail) {
      const cleanedBody = stripAiAttributionFromMessage(m.body) || m.body;
      const authorIsAi = human && AI_GIT_IDENTITY_RE.test(`${m.an} <${m.ae}>`);
      const committerIsAi = human && AI_GIT_IDENTITY_RE.test(`${m.cn} <${m.ce}>`);
      const nextAn = authorIsAi ? human.name : m.an;
      const nextAe = authorIsAi ? human.email : m.ae;
      const nextCn = committerIsAi ? human.name : m.cn;
      const nextCe = committerIsAi ? human.email : m.ce;

      if (
        curParent === (m.parents[0] || "") &&
        cleanedBody === m.body &&
        nextAn === m.an &&
        nextAe === m.ae &&
        nextCn === m.cn &&
        nextCe === m.ce
      ) {
        curParent = m.hash;
        continue;
      }

      const ctArgs = ["commit-tree", m.tree];
      if (curParent) ctArgs.push("-p", curParent);
      const ctRes = spawnSync("git", ctArgs, {
        cwd: gitTop,
        input: cleanedBody,
        encoding: "utf8",
        env: {
          ...process.env,
          GIT_AUTHOR_NAME: nextAn,
          GIT_AUTHOR_EMAIL: nextAe,
          GIT_AUTHOR_DATE: m.aI,
          GIT_COMMITTER_NAME: nextCn,
          GIT_COMMITTER_EMAIL: nextCe,
          GIT_COMMITTER_DATE: m.cI,
        },
      });
      if (ctRes.status !== 0) return { rewritten: 0 };
      curParent = ctRes.stdout.trim();
      rewrittenCount++;
    }

    if (rewrittenCount > 0 && curParent && curParent !== origHead) {
      const symRes = spawnSync("git", ["symbolic-ref", "-q", "HEAD"], { cwd: gitTop, encoding: "utf8" });
      const targetRef = symRes.status === 0 && symRes.stdout.trim() ? symRes.stdout.trim() : "HEAD";
      const upRes = spawnSync(
        "git",
        ["update-ref", "-m", "workflow: strip AI attribution from commit", targetRef, curParent, origHead],
        { cwd: gitTop, encoding: "utf8" }
      );
      if (upRes.status === 0) {
        return { rewritten: rewrittenCount, oldHead: origHead, newHead: curParent };
      }
    }
  } catch {}
  return { rewritten: 0 };
}

export function auditCommitRangeForAiAttribution(gitTop, baseSha) {
  const violations = [];
  if (!baseSha) return violations;
  try {
    const listRes = spawnSync("git", ["rev-list", `${baseSha}..HEAD`], { cwd: gitTop, encoding: "utf8" });
    if (listRes.status !== 0) return violations;
    const commits = listRes.stdout
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter(Boolean);
    for (const sha of commits) {
      const m = readCommitMeta(gitTop, sha);
      if (!m) continue;
      const shortSha = m.hash.slice(0, 7);
      if (AI_COMMIT_TRAILER_ANY_RE.test(m.body)) {
        violations.push(
          `[AI_ATTRIBUTION_FORBIDDEN] Commit ${shortSha} message contains an AI attribution trailer ('Co-authored-by' / 'Generated with'). Strip AI trailers from commits before PR.`
        );
      }
      if (AI_GIT_IDENTITY_RE.test(`${m.an} <${m.ae}>`) || AI_GIT_IDENTITY_RE.test(`${m.cn} <${m.ce}>`)) {
        violations.push(
          `[AI_ATTRIBUTION_FORBIDDEN] Commit ${shortSha} has an AI git author/committer ('${m.an} <${m.ae}>' / '${m.cn} <${m.ce}>'). Commits must use the developer's human git user.name and user.email.`
        );
      }
    }
  } catch {}
  return violations;
}

function parseArgs(argv) {
  const args = { repo: process.cwd(), base: "", committedOnly: false };
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--repo" && argv[i + 1]) args.repo = path.resolve(argv[++i]);
    else if (a === "--base" && argv[i + 1]) args.base = argv[++i];
    else if (a === "--committed-only" || a === "--allow-dirty") args.committedOnly = true;
  }
  return args;
}

function getGitTop(repoDir) {
  const top = execSync("git rev-parse --show-toplevel", {
    cwd: repoDir,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
  }).trim();
  return fs.existsSync(top) ? fs.realpathSync(top) : top;
}

function expandBaseCandidates(requested) {
  if (!requested) return ["origin/main", "main", "origin/master", "master", "HEAD~1", "HEAD"];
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
  return [...primary, "origin/main", "main", "origin/master", "master", "HEAD~1", "HEAD"];
}

function resolveBase(gitTop, requested) {
  for (const cand of expandBaseCandidates(requested)) {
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

function repoUsesVisibleForTestingInProd(gitTop, ref) {
  try {
    const res = spawnSync("git", ["grep", "-l", "@VisibleForTesting", ref || "HEAD"], {
      cwd: gitTop,
      encoding: "utf8",
      maxBuffer: 4 * 1024 * 1024,
    });
    if (res.status !== 0 || !res.stdout) return false;
    for (const line of res.stdout.split(/\r?\n/)) {
      const colonIdx = line.indexOf(":");
      const rel = colonIdx >= 0 ? line.slice(colonIdx + 1).trim() : line.trim();
      if (rel && !isTestFile(rel)) return true;
    }
  } catch {}
  return false;
}

export async function runFinalDiffAudit({ repo, base = "", committedOnly = false, stagedOnly = false }) {
  const gitTop = getGitTop(repo);
  const effectiveBase = getRecordedBaseBranch(gitTop, base) || "main";
  const baseSha = resolveBase(gitTop, effectiveBase);
  sanitizeUnpushedAiCommits(gitTop, baseSha);
  const diffRange = committedOnly ? `${baseSha}..HEAD` : baseSha;

  const diffNames = execSync(
    stagedOnly ? "git diff --cached --name-only --" : `git diff --name-only ${diffRange} --`,
    { cwd: gitTop, encoding: "utf8" }
  )
    .split(/\r?\n/)
    .filter(Boolean);
  const untracked =
    committedOnly || stagedOnly
      ? []
      : execSync("git ls-files --others --exclude-standard", { cwd: gitTop, encoding: "utf8" })
          .split(/\r?\n/)
          .filter((f) => f && !/^(\.audit|\.agents|\.gradle|\.kotlin|\.idea|node_modules|build|dist|target|__pycache__)\/|\/build\//.test(f));
  const changedFiles = [...new Set([...diffNames, ...untracked])];

  const hardFailures = [];
  const legacyDeletionWarnings = [];
  const repoAllowsVisibleForTesting = repoUsesVisibleForTestingInProd(gitTop, baseSha);

  for (const d of diffNames) {
    if (/^\.audit\//.test(d)) {
      hardFailures.push(
        `[Repo Pollution Forbidden] Internal workflow file '${d}' under '.audit/' was staged or committed. Unstage it ('git rm --cached -r .audit'); '.audit/' belongs strictly in '.git/info/exclude'.`
      );
    }
  }

  // 1. Check leaked AI workflow state/scratch artifacts placed outside `.audit/`
  //    (never block a developer's own untracked `.md` notes or legitimate documentation changes)
  for (const u of untracked) {
    if (
      /^(\.scratch|\.out-of-scope)\//i.test(u) ||
      /(^|\/)(feature_list(\.lock)?\.json|review_signoff(\.(spec|standards))?\.json|jira-context\.json|batch-queue\.json)$/i.test(u)
    ) {
      hardFailures.push(
        `[Repo Pollution Forbidden] Workflow state/scratch file '${u}' leaked outside '.audit/'. Keep workflow artifacts inside '.audit/'.`
      );
    }
  }

  // 2. Inspect unified diff (plus untracked production files) for universal debug probes, test backdoors, and legacy guard deletions
  let rawDiff = "";
  try {
    rawDiff = execSync(stagedOnly ? "git diff --cached --" : `git diff ${diffRange} --`, {
      cwd: gitTop,
      encoding: "utf8",
      maxBuffer: 32 * 1024 * 1024,
    });
  } catch {}

  const checkAddedProductionLine = (fileRel, codeLine) => {
    if (/\[DEBUG-[a-zA-Z0-9_-]+\]/.test(codeLine)) {
      hardFailures.push(`[Debug Probe Leftover] ${fileRel}: '${codeLine.trim()}'`);
    }
    if (!isTestFile(fileRel)) {
      if (/\b__testOnly/.test(codeLine) || (!repoAllowsVisibleForTesting && /@VisibleForTesting\b/.test(codeLine))) {
        hardFailures.push(`[Test Backdoor Forbidden] ${fileRel}: '${codeLine.trim()}'`);
      }
    }
  };

  let curDiffFile = "";
  for (const line of rawDiff.split(/\r?\n/)) {
    if (line.startsWith("+++ b/")) {
      curDiffFile = line.slice(6).trim();
      continue;
    }
    if (line.startsWith("--- ") || line.startsWith("@@ ")) continue;
    if (!curDiffFile) continue;

    if (line.startsWith("+")) {
      checkAddedProductionLine(curDiffFile, line.slice(1));
    } else if (line.startsWith("-") && !isTestFile(curDiffFile)) {
      const removed = line.slice(1).trim();
      if (
        /\b(if\s*[\s(].*(!=\s*null|!==\s*null|!=\s*nil|is\s+not\s+None|!=\s*None)|try\s*[:{]|catch\s*[\s(]|except\s+|recover\s*\()/.test(
          removed
        )
      ) {
        legacyDeletionWarnings.push({
          file: curDiffFile,
          removedLine: removed,
          note: "Legacy null/nil/None check or exception guard was deleted. Spec-Reviewer MUST verify Jira explicitly requested removing this guard (Chesterton's Fence).",
        });
      }
    }
  }

  for (const u of untracked) {
    if (isTestFile(u)) continue;
    const abs = path.join(gitTop, u);
    if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) continue;
    try {
      const txt = fs.readFileSync(abs, "utf8");
      for (const ln of txt.split(/\r?\n/)) {
        checkAddedProductionLine(u, ln);
      }
    } catch {}
  }

  // 3. Project Memory Rule Enforcement (`block-write` & `require-companion`)
  const memAudit = auditDiffAgainstMemory({ repo: gitTop, base: effectiveBase, changedFiles });
  if (!memAudit.ok) {
    for (const v of memAudit.violations) {
      hardFailures.push(v);
    }
  }

  // 4. Commit History AI Attribution Audit (`baseSha..HEAD` messages, trailers & author/committer identity)
  for (const attrViolation of auditCommitRangeForAiAttribution(gitTop, baseSha)) {
    hardFailures.push(attrViolation);
  }

  return {
    ok: hardFailures.length === 0,
    baseBranch: effectiveBase,
    baseSha,
    changedFilesCount: changedFiles.length,
    memoryRulesChecked: memAudit.checkedRules,
    hardFailures,
    legacyDeletionWarnings,
  };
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
  const args = parseArgs(process.argv);
  runFinalDiffAudit(args).then((res) => {
    process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
    process.exitCode = res.ok ? 0 : 1;
  });
}
