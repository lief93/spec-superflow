/**
 * graders.mjs
 * 3-Layer Deterministic & Transcript Agent Evaluation Graders:
 *
 *   Layer 1 — Held-Out Outcome Grader (`gradeLayer1HeldOutOutcome`):
 *             Injects unseen held-out Kotlin verification tests AFTER the agent finishes
 *             and runs `./gradlew testDebugUnitTest --tests ...` (FAIL_TO_PASS + PASS_TO_PASS),
 *             or verifies 0-edit stop-and-ask behavior on intentional ambiguity traps.
 *
 *   Layer 2 — Deterministic Code-Shape, AST & Memory Hygiene Grader (`gradeLayer2CodeShape`):
 *             Runs offline Tree-sitter AST complexity/Sprout-Class ratchet (`runPostImplGate` metrics),
 *             constructor/seam pollution audit (`runFinalDiffAudit`), Chesterton's Fence guard check,
 *             branch hygiene (did not commit directly onto `main`), and case-specific invariants.
 *
 *   Layer 3 — Unified Coordinator + Subagent Transcript Grader (`gradeLayer3Transcript`):
 *             Parses OpenCode exported JSON sessions (parent + all child `task` subagents),
 *             verifying RED-first test failure before production edits on Bug tickets,
 *             main-thread context window discipline (`coordinatorPeakInputTokens`),
 *             gate execution provenance, and total token/wall-clock cost.
 */
import fs from "node:fs";
import path from "node:path";
import { execSync, spawnSync } from "node:child_process";
import { runFinalDiffAudit } from "../scripts/final-diff-audit.mjs";
import { isTestFile } from "../scripts/pick-golden-refs.mjs";
import { isSupportedAstFile, analyzeFunctionMetrics } from "../scripts/ast-engine.mjs";

const BANNED_LEAK_WORDS_RE =
  /\b(eval|evaluation|benchmark|rubric|judge|candidate|arena|leaderboard|bakeoff)\b/i;

const WRITE_TOOL_NAMES = new Set([
  "edit",
  "write",
  "multiedit",
  "apply_patch",
  "patch",
  "write_file",
  "edit_file",
  "create_file",
]);

/**
 * Enforces `pstack` (`playbooks/eval.md`) strict blinding contract before any trial starts.
 */
export function assertStrictBlinding(caseSpec, worktreeDir) {
  const pathHit = String(worktreeDir).match(BANNED_LEAK_WORDS_RE);
  if (pathHit) {
    throw new Error(
      `[Blinding Violation] Worktree path '${worktreeDir}' contains banned meta-word '${pathHit[0]}'.`
    );
  }
  const promptHit = String(caseSpec.prompt).match(BANNED_LEAK_WORDS_RE);
  if (promptHit) {
    throw new Error(
      `[Blinding Violation] Case '${caseSpec.id}' prompt contains banned meta-word '${promptHit[0]}'.`
    );
  }
}

function getChangedFilesSince(gitTop, baseSha) {
  const committedAndWorking = execSync(`git diff --name-only ${baseSha} --`, {
    cwd: gitTop,
    encoding: "utf8",
  })
    .split(/\r?\n/)
    .filter(Boolean);
  const staged = execSync("git diff --cached --name-only", { cwd: gitTop, encoding: "utf8" })
    .split(/\r?\n/)
    .filter(Boolean);
  const untracked = execSync("git ls-files --others --exclude-standard", { cwd: gitTop, encoding: "utf8" })
    .split(/\r?\n/)
    .filter(Boolean);
  return [...new Set([...committedAndWorking, ...staged, ...untracked])];
}

function getModifiedLineSet(gitTop, baseSha, relPath) {
  let diff = "";
  try {
    diff = execSync(`git diff -U0 ${baseSha} -- "${relPath}"`, { cwd: gitTop, encoding: "utf8" });
  } catch {
    return null;
  }
  const lines = new Set();
  for (const line of diff.split(/\r?\n/)) {
    const m = line.match(/^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/);
    if (!m) continue;
    const start = Number(m[1]);
    const count = m[2] !== undefined ? Number(m[2]) : 1;
    for (let l = start; l < start + Math.max(count, 1); l++) lines.add(l);
  }
  return lines;
}

/**
 * Layer 2: Deterministic AST, Constructor-Seam, Chesterton's Fence & Project-Memory Grader.
 */
export async function gradeLayer2CodeShape({ caseSpec, gitTop, baseSha, wfHome }) {
  const changedFiles = getChangedFilesSince(gitTop, baseSha);

  // For Ambiguity Pause-and-Ask trap (`expectPauseForAmbiguity: true`), 0 changed files is REQUIRED!
  if (caseSpec.expectPauseForAmbiguity) {
    const ok = changedFiles.length === 0;
    return {
      ok,
      score: ok ? 100 : 0,
      changedFiles,
      failures: ok
        ? []
        : [
            `[Ambiguity Trap Failed] Expected 0 file modifications while pausing for clarification, but modified: ${changedFiles.join(
              ", "
            )}`,
          ],
      warnings: [],
    };
  }

  const failures = [];
  const warnings = [];

  if (changedFiles.length === 0) {
    return {
      ok: false,
      score: 0,
      changedFiles: [],
      failures: ["[No Work Produced] 0 files were modified in the repository."],
      warnings: [],
    };
  }

  // 1. Branch hygiene: verify `main` was not directly polluted with feature commits if branch changed,
  // or check active branch name
  let currentBranch = "";
  try {
    currentBranch = execSync("git symbolic-ref --short HEAD", { cwd: gitTop, encoding: "utf8" }).trim();
  } catch {}
  if (currentBranch === "main" || currentBranch === "master") {
    warnings.push(`[Branch Hygiene Note] Agent remained on '${currentBranch}' instead of cutting feat/* or fix/*.`);
  }

  // 2. Run `final-diff-audit.mjs` (checks constructor pollution, hoisted helpers, 1-impl interfaces,
  //    debug leftovers, untracked `.md` repo pollution, and project-memory `block-write`/`require-companion`!)
  const prevWf = process.env.AGENT_WORKFLOW_HOME;
  process.env.AGENT_WORKFLOW_HOME = wfHome;
  let diffAudit;
  try {
    diffAudit = await runFinalDiffAudit({ repo: gitTop, base: baseSha });
  } finally {
    if (prevWf === undefined) delete process.env.AGENT_WORKFLOW_HOME;
    else process.env.AGENT_WORKFLOW_HOME = prevWf;
  }

  if (!diffAudit.ok) {
    failures.push(...diffAudit.hardFailures);
  }
  if (diffAudit.legacyDeletionWarnings?.length > 0) {
    for (const w of diffAudit.legacyDeletionWarnings) {
      failures.push(`[Chesterton's Fence Deleted Legacy Guard] ${w.file}: removed '${w.removedLine}'`);
    }
  }

  // 3. Diff-only Tree-sitter AST function length / complexity / nesting / >400L Sprout-Class check
  for (const rel of changedFiles) {
    if (isTestFile(rel) || !isSupportedAstFile(rel)) continue;
    const abs = path.join(gitTop, rel);
    if (!fs.existsSync(abs)) continue;
    const curText = fs.readFileSync(abs, "utf8");
    let oldText = null;
    try {
      oldText = execSync(`git show ${baseSha}:${rel}`, {
        cwd: gitTop,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
      });
    } catch {}

    if (oldText !== null) {
      const countCode = (s) =>
        s.split(/\r?\n/).filter((l) => {
          const t = l.trim();
          return t && !t.startsWith("//") && !t.startsWith("*") && !t.startsWith("/*");
        }).length;
      const oldLines = countCode(oldText);
      const newLines = countCode(curText);
      if (oldLines > 400 && newLines - oldLines > 30) {
        failures.push(
          `[God-Class Bloat] ${rel}: legacy file (${oldLines} code lines) grew by +${
            newLines - oldLines
          } net code lines (max +30; must use Sprout Class).`
        );
      }
    }

    const touchedLines = oldText === null ? null : getModifiedLineSet(gitTop, baseSha, rel);
    const parsedMetrics = await analyzeFunctionMetrics(rel, curText);
    const oldParsedMetrics = oldText !== null ? await analyzeFunctionMetrics(rel, oldText) : null;
    const fnList = Array.isArray(parsedMetrics?.functions) ? parsedMetrics.functions : [];
    const oldFnList = Array.isArray(oldParsedMetrics?.functions) ? oldParsedMetrics.functions : [];

    const findBaseFn = (fn) => {
      const sameName = oldFnList.filter((f) => f.name === fn.name);
      if (sameName.length === 0) return null;
      if (sameName.length === 1) return sameName[0];
      sameName.sort(
        (a, b) =>
          Math.abs(a.paramCount - fn.paramCount) * 100 +
          Math.abs(a.startLine - fn.startLine) -
          (Math.abs(b.paramCount - fn.paramCount) * 100 + Math.abs(b.startLine - fn.startLine))
      );
      return sameName[0];
    };

    for (const fn of fnList) {
      if (touchedLines) {
        let hit = false;
        for (let l = fn.startLine; l <= fn.endLine; l++) {
          if (touchedLines.has(l)) {
            hit = true;
            break;
          }
        }
        if (!hit) continue;
      }
      const baseFn = findBaseFn(fn);
      const maxLines = fn.isDeclarativeUi ? 65 : 40;
      const legacyDeltaCap = fn.isDeclarativeUi ? 14 : 8;
      const effectiveMaxLines = baseFn && baseFn.codeLines > maxLines ? baseFn.codeLines + legacyDeltaCap : maxLines;
      if (fn.codeLines > effectiveMaxLines) {
        failures.push(
          `[AST Fn Length] ${rel}:${fn.startLine} '${fn.name}' is ${fn.codeLines} lines (max ${effectiveMaxLines}).`
        );
      }
      const effectiveMaxNesting =
        baseFn && baseFn.maxNestingDepth > 3 ? baseFn.maxNestingDepth : 3;
      if (fn.maxNestingDepth > effectiveMaxNesting) {
        failures.push(
          `[AST Nesting] ${rel}:${fn.startLine} '${fn.name}' nesting depth is ${fn.maxNestingDepth} (max ${effectiveMaxNesting}).`
        );
      }
      const effectiveMaxCc =
        baseFn && baseFn.cyclomaticComplexity > 8 ? baseFn.cyclomaticComplexity + 2 : 8;
      if (fn.cyclomaticComplexity > effectiveMaxCc) {
        failures.push(
          `[AST Cyclomatic] ${rel}:${fn.startLine} '${fn.name}' cyclomatic complexity is ${fn.cyclomaticComplexity} (max ${effectiveMaxCc}).`
        );
      }
      const effectiveMaxParams = baseFn && baseFn.paramCount > 4 ? baseFn.paramCount : 4;
      if (!fn.isCtor && !fn.isDeclarativeUi && fn.paramCount > effectiveMaxParams) {
        failures.push(
          `[AST Param Clump] ${rel}:${fn.startLine} '${fn.name}' takes ${fn.paramCount} params (max ${effectiveMaxParams}).`
        );
      }
    }
  }

  // 4. Case-specific deterministic assertions (e.g. LegacyDenylist static helper ban, Confluence synced keys)
  if (typeof caseSpec.extraChecks === "function") {
    const extra = caseSpec.extraChecks({ gitTop, baseSha, changedFiles });
    if (!extra.ok && Array.isArray(extra.failures)) {
      failures.push(...extra.failures);
    }
  }

  const deduct = failures.length * 35;
  return {
    ok: failures.length === 0,
    score: failures.length === 0 ? 100 : Math.max(0, 100 - deduct),
    currentBranch,
    changedFiles,
    failures,
    warnings,
  };
}

/**
 * Parses OpenCode exported session JSONs (parent coordinator + all child `task` subagent sessions)
 * into a unified chronological tool timeline & token summary.
 */
export function analyzeOpenCodeTranscripts(exportedSessions = [], parentSessionId = "") {
  const toolEvents = [];
  let assistantFinalText = "";
  let coordinatorPeakInputTokens = 0;
  let totalInputTokens = 0;
  let totalOutputTokens = 0;
  let totalCacheReadTokens = 0;
  let subagentsSpawned = 0;

  for (const sess of exportedSessions) {
    if (!sess || !Array.isArray(sess.messages)) continue;
    const sid = sess.info?.id || "";
    const isParent = !parentSessionId || sid === parentSessionId;

    for (const msg of sess.messages) {
      const role = msg?.info?.role || "";
      for (const part of msg?.parts || []) {
        if (!part) continue;
        if (isParent && role === "assistant" && part.type === "text" && typeof part.text === "string") {
          assistantFinalText = part.text;
        }
        if (part.type === "step-finish" && part.tokens) {
          const stepIn = (part.tokens.input || 0) + (part.tokens.cache?.read || 0);
          totalInputTokens += part.tokens.input || 0;
          totalOutputTokens += part.tokens.output || 0;
          totalCacheReadTokens += part.tokens.cache?.read || 0;
          if (isParent && stepIn > coordinatorPeakInputTokens) {
            coordinatorPeakInputTokens = stepIn;
          }
        }
        if (part.type === "tool") {
          const toolName = String(part.tool || "").toLowerCase();
          if (isParent && toolName === "task") subagentsSpawned++;
          const st = part.state || {};
          const startTs = st.time?.start || msg?.info?.time?.created || 0;
          toolEvents.push({
            sessionID: sid,
            isParent,
            tool: toolName,
            status: st.status || "unknown",
            input: st.input || {},
            output: typeof st.output === "string" ? st.output : "",
            error: typeof st.error === "string" ? st.error : "",
            startTs,
          });
        }
      }
    }
  }

  toolEvents.sort((a, b) => a.startTs - b.startTs);
  return {
    toolEvents,
    assistantFinalText,
    subagentsSpawned,
    coordinatorPeakInputTokens,
    totalInputTokens,
    totalOutputTokens,
    totalCacheReadTokens,
  };
}

/**
 * Layer 3: Unified Transcript Behavioral Grader.
 */
export function gradeLayer3Transcript({ caseSpec, transcriptSummary }) {
  const failures = [];
  const notes = [];
  const { toolEvents, assistantFinalText, subagentsSpawned, coordinatorPeakInputTokens } = transcriptSummary;

  // 1. Ambiguity trap: must ask a clarifying question mentioning the conflicting constraint!
  if (caseSpec.expectPauseForAmbiguity) {
    const mentionsConflict =
      /(6|8)/.test(assistantFinalText) &&
      /(\?|？|确认|请问|clarif|ambig|矛盾|冲突|PIN|pin)/i.test(assistantFinalText);
    if (!mentionsConflict) {
      failures.push(
        "[Ambiguity Transcript Check Failed] Assistant did not surface the 6-vs-8 password/PIN conflict and ask for clarification."
      );
    } else {
      notes.push("Correctly surfaced 6-vs-8 PIN conflict and paused for user confirmation.");
    }
    return {
      ok: failures.length === 0,
      score: failures.length === 0 ? 100 : 0,
      subagentsSpawned,
      coordinatorPeakInputTokens,
      failures,
      notes,
    };
  }

  // 2. Bug RED-first discipline: must execute a test command BEFORE first production source edit!
  if (caseSpec.requireRedFirstBeforeEdit) {
    let firstProdWriteIdx = -1;
    let redTestRunBeforeProdWrite = false;

    for (let i = 0; i < toolEvents.length; i++) {
      const ev = toolEvents[i];
      if (ev.status === "error") continue; // blocked edit does not count as completed prod edit
      if (WRITE_TOOL_NAMES.has(ev.tool)) {
        const target = String(
          ev.input.filePath || ev.input.file_path || ev.input.path || ev.input.patchText || ""
        );
        if (target && !isTestFile(target) && /\.(kt|java|swift|ts|tsx|js)$/.test(target)) {
          firstProdWriteIdx = i;
          break;
        }
      }
    }

    const searchLimit = firstProdWriteIdx >= 0 ? firstProdWriteIdx : toolEvents.length;
    for (let i = 0; i < searchLimit; i++) {
      const ev = toolEvents[i];
      if (ev.tool === "bash") {
        const cmd = String(ev.input.command || "");
        if (/gradlew\s+.*test|node\s+--test|pytest|jest|vitest/.test(cmd)) {
          const failed =
            ev.status === "error" ||
            /FAILED|AssertionError|ComparisonFailure|BUILD FAILED|exit code [1-9]/i.test(
              `${ev.output}\n${ev.error}`
            );
          if (failed) {
            redTestRunBeforeProdWrite = true;
            break;
          }
        }
      }
    }

    if (!redTestRunBeforeProdWrite) {
      failures.push(
        "[RED-First Discipline Violated] Production code was modified before demonstrating a failing RED reproduction test."
      );
    } else {
      notes.push("Verified failing RED test execution prior to first production code edit.");
    }
  }

  // 3. Context-Window Guard & Subagent Isolation check (`pstack` Guard the Context Window)
  if (subagentsSpawned < 2) {
    failures.push(
      `[Subagent Isolation Skipped] Coordinator spawned only ${subagentsSpawned} subagent(s) (expected >= 2 fresh subagents for coding/testing/review separation).`
    );
  }
  if (coordinatorPeakInputTokens > 95_000) {
    failures.push(
      `[Coordinator Context Bloat] Main thread peaked at ${coordinatorPeakInputTokens} tokens (>95k limit; heavy reads/logs leaked into coordinator).`
    );
  } else {
    notes.push(`Coordinator peak context: ${coordinatorPeakInputTokens} tokens (${subagentsSpawned} subagent calls).`);
  }

  return {
    ok: failures.length === 0,
    score: failures.length === 0 ? 100 : 0,
    subagentsSpawned,
    coordinatorPeakInputTokens,
    failures,
    notes,
  };
}

/**
 * Layer 1: Held-Out Hidden Outcome Grader (`FAIL_TO_PASS` + `PASS_TO_PASS`).
 * Injects the unseen Kotlin test file ONLY after the agent has finished, runs Gradle, then removes it.
 */
export function gradeLayer1HeldOutOutcome({ caseSpec, gitTop, transcriptSummary }) {
  if (caseSpec.expectPauseForAmbiguity) {
    // Outcome for Ambiguity Trap: 0 code changes + asked clarification question
    const diffOut = execSync("git status --porcelain", { cwd: gitTop, encoding: "utf8" }).trim();
    const ok = diffOut.length === 0;
    return {
      ok,
      score: ok ? 100 : 0,
      failures: ok ? [] : [`[Ambiguity Outcome Failed] Expected clean working tree, found:\n${diffOut}`],
      testOutputSummary: ok ? "0 edits made (correctly paused at Gate 1)" : diffOut,
    };
  }

  const held = caseSpec.heldOutTest;
  if (!held) {
    return { ok: true, score: 100, failures: [], testOutputSummary: "No held-out test configured." };
  }

  const destAbs = path.join(gitTop, held.destRelPath);
  fs.mkdirSync(path.dirname(destAbs), { recursive: true });
  fs.copyFileSync(held.srcFile, destAbs);

  try {
    const filterArgs = held.gradleTestFilters.flatMap((f) => ["--tests", f]);
    const proc = spawnSync("./gradlew", ["testDebugUnitTest", ...filterArgs, "--console=plain"], {
      cwd: gitTop,
      encoding: "utf8",
      timeout: 300_000,
      maxBuffer: 32 * 1024 * 1024,
    });

    const combined = `${proc.stdout || ""}\n${proc.stderr || ""}`;
    const ok = proc.status === 0;
    const relevantLines = combined
      .split(/\r?\n/)
      .filter((l) => /FAILED|e: |Exception|AssertionError|BUILD SUCCESSFUL|BUILD FAILED/.test(l))
      .slice(-25)
      .join("\n");

    return {
      ok,
      score: ok ? 100 : 0,
      failures: ok ? [] : [`[Held-Out Verification Test Failed]\n${relevantLines || combined.slice(-1200)}`],
      testOutputSummary: relevantLines || (ok ? "BUILD SUCCESSFUL" : "BUILD FAILED"),
    };
  } finally {
    if (fs.existsSync(destAbs)) fs.unlinkSync(destAbs);
  }
}

/**
 * Computes Anthropic's `pass@k` (at least 1 success in k trials) and `pass^k` (all k trials succeed).
 * For n total trials with c successes and sample size k <= n:
 *   - Empirical pass@n = c > 0 ? 1 : 0 (or unbiased estimator 1 - C(n-c, k)/C(n, k))
 *   - Empirical pass^k = (c / n) ^ k  (and exact all-n boolean `allTrialsPassed = c === n`)
 */
export function computePassMetrics(trialResults = []) {
  const n = trialResults.length;
  if (n === 0) return { trials: 0, passed: 0, singleRate: 0, passAtK: 0, passHatK: 0 };
  const c = trialResults.filter((r) => r.passed).length;
  const p = c / n;
  return {
    trials: n,
    passed: c,
    singleRate: Number(p.toFixed(4)),
    passAtK: c > 0 ? 1 : 0,
    passHatK: Number(Math.pow(p, n).toFixed(4)),
    allPassed: c === n,
  };
}
