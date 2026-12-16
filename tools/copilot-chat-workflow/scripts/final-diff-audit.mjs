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
import path from "node:path";
import { execSync } from "node:child_process";
import { isTestFile } from "./file-classify.mjs";
import { auditDiffAgainstMemory } from "./memory-engine.mjs";
import { getRecordedBaseBranch } from "./jira-fetch.mjs";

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

export async function runFinalDiffAudit({ repo, base = "", committedOnly = false }) {
  const gitTop = getGitTop(repo);
  const effectiveBase = getRecordedBaseBranch(gitTop, base) || "main";
  const baseSha = resolveBase(gitTop, effectiveBase);
  const diffRange = committedOnly ? `${baseSha}..HEAD` : baseSha;

  const diffNames = execSync(`git diff --name-only ${diffRange} --`, { cwd: gitTop, encoding: "utf8" })
    .split(/\r?\n/)
    .filter(Boolean);
  const untracked = committedOnly
    ? []
    : execSync("git ls-files --others --exclude-standard", { cwd: gitTop, encoding: "utf8" })
        .split(/\r?\n/)
        .filter((f) => f && !/^(\.audit|\.agents|\.gradle|\.kotlin|\.idea|node_modules|build|dist|target|__pycache__)\/|\/build\//.test(f));
  const changedFiles = [...new Set([...diffNames, ...untracked])];

  const hardFailures = [];
  const legacyDeletionWarnings = [];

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
    rawDiff = execSync(`git diff ${diffRange} --`, { cwd: gitTop, encoding: "utf8", maxBuffer: 32 * 1024 * 1024 });
  } catch {}

  const checkAddedProductionLine = (fileRel, codeLine) => {
    if (/\[DEBUG-[a-zA-Z0-9_-]+\]/.test(codeLine)) {
      hardFailures.push(`[Debug Probe Leftover] ${fileRel}: '${codeLine.trim()}'`);
    }
    if (!isTestFile(fileRel)) {
      if (/@VisibleForTesting\b|\b__testOnly\b/.test(codeLine)) {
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
  if (metaUrl === `file://${entry}`) return true;
  try {
    return metaUrl === `file://${fs.realpathSync(entry)}`;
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
