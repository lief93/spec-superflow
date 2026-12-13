#!/usr/bin/env node
/**
 * signature-and-quality-gate.mjs
 * 100% Language-Agnostic Production-File Freeze Gate (Stage 3b) & VS Code Hook Dispatcher.
 *
 * Zero Tree-sitter / `.wasm` language bindings and zero arbitrary line/parameter/complexity thresholds:
 *   --mode=post-impl   : Run after Stage 3a (production implementation). Audits added `+` lines for
 *                        test-backdoor / `[DEBUG-*]` markers, snapshots SHA-256 digests of all non-test
 *                        repository files into `prod-files-lock.json`, and enters `TEST_AUTHORING` freeze.
 *   --mode=guard-test  : Run during/after Stage 3b (unit test authoring). Verifies `0` byte modifications,
 *                        additions, or deletions to any non-test production file (`--restore` rolls back tampering).
 *   --mode=unlock      : Verifies `0` production mutations during test authoring and transitions to `VERIFICATION`.
 *   --mode=vscode-hook : Native VS Code Copilot Chat Hook handler across all 5 Claude memory & safety timings.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { execSync } from "node:child_process";
import { computeWorkspaceRunRoot } from "./jira-fetch.mjs";
import { isTestFile } from "./pick-golden-refs.mjs";
import {
  recallSession,
  recallForPrompt,
  checkFileAccess,
  recallForCompaction,
  auditDiffAgainstMemory,
  extractToolTarget,
  getMemoryLayerDirs,
  markBugRedRequiredIfBugPrompt,
  checkDestructiveCommandOrLock,
  runSingleFileRepoLinter,
  recordBugRedTestResult,
  checkBugRedGateBeforeWrite,
  enforceBugRedPostBashRollback,
  verifyBugRedSatisfiedForCommit,
} from "./memory-engine.mjs";
import { runFinalDiffAudit } from "./final-diff-audit.mjs";

const BUILD_CACHE_PATH_RE =
  /^(\.git|\.gradle|\.kotlin|\.idea|node_modules|build|dist|target|__pycache__|Pods|DerivedData)\/|\/(build|__pycache__|node_modules)\//;

function parseArgs(argv) {
  const args = {
    mode: "post-impl",
    repo: process.cwd(),
    base: "HEAD",
    issue: "",
    restore: false,
  };
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith("--mode=")) args.mode = a.split("=")[1];
    else if (a === "--mode" && argv[i + 1]) args.mode = argv[++i];
    else if (a === "--repo" && argv[i + 1]) args.repo = path.resolve(argv[++i]);
    else if (a === "--base" && argv[i + 1]) args.base = argv[++i];
    else if (a === "--issue" && argv[i + 1]) args.issue = argv[++i];
    else if (a === "--restore") args.restore = true;
  }
  return args;
}

function getGitTop(repoDir) {
  try {
    const top = execSync("git rev-parse --show-toplevel", {
      cwd: repoDir,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    return fs.existsSync(top) ? fs.realpathSync(top) : top;
  } catch {
    return fs.existsSync(repoDir) ? fs.realpathSync(repoDir) : repoDir;
  }
}

function realResolve(baseDir, targetPath) {
  const raw = path.resolve(baseDir, targetPath);
  if (fs.existsSync(raw)) return fs.realpathSync(raw);
  const parent = path.dirname(raw);
  if (fs.existsSync(parent)) return path.join(fs.realpathSync(parent), path.basename(raw));
  return raw;
}

function sha256Buffer(buf) {
  return crypto.createHash("sha256").update(buf).digest("hex");
}

function listAllNonTestRepoFiles(gitTop) {
  try {
    const tracked = execSync("git ls-files", {
      cwd: gitTop,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    })
      .split(/\r?\n/)
      .filter(Boolean);
    const untracked = execSync("git ls-files --others --exclude-standard", {
      cwd: gitTop,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    })
      .split(/\r?\n/)
      .filter(Boolean);
    return [...new Set([...tracked, ...untracked])].filter(
      (f) => !BUILD_CACHE_PATH_RE.test(f) && !isTestFile(f)
    );
  } catch {
    return [];
  }
}

function getWorkingTreeDirtyFiles(gitTop) {
  try {
    const unstaged = execSync("git diff --name-only", {
      cwd: gitTop,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    })
      .split(/\r?\n/)
      .filter(Boolean);
    const staged = execSync("git diff --cached --name-only", {
      cwd: gitTop,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    })
      .split(/\r?\n/)
      .filter(Boolean);
    const untracked = execSync("git ls-files --others --exclude-standard", {
      cwd: gitTop,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    })
      .split(/\r?\n/)
      .filter((f) => f && !BUILD_CACHE_PATH_RE.test(f));
    return [...new Set([...unstaged, ...staged, ...untracked])];
  } catch {
    return [];
  }
}

export async function runPostImplGate({ repo, base = "HEAD", issue = "" }) {
  const gitTop = getGitTop(repo);
  const runRoot = computeWorkspaceRunRoot(gitTop);
  fs.mkdirSync(runRoot, { recursive: true });

  const statePath = path.join(runRoot, "state.json");
  const prevState = fs.existsSync(statePath) ? JSON.parse(fs.readFileSync(statePath, "utf8")) : {};
  const issueKey = issue || prevState.activeIssueKey || "CURRENT";
  const issueDir = path.join(runRoot, issueKey);
  fs.mkdirSync(issueDir, { recursive: true });

  // Run language-agnostic diff hygiene check (`[DEBUG-*]`, `@VisibleForTesting`, untracked scratch pollution)
  const diffCheck = await runFinalDiffAudit({ repo: gitTop, base });
  const nonMemoryFailures = diffCheck.hardFailures.filter(
    (f) => !f.startsWith("MEMORY_COMPANION_REQUIRED:")
  );
  if (nonMemoryFailures.length > 0) {
    return {
      ok: false,
      phase: "IMPLEMENTATION_GATE_FAILED",
      violations: nonMemoryFailures,
    };
  }

  // Snapshot SHA-256 of every non-test file; store inline base64 backup for any dirty/untracked non-test file
  // so `--restore` can recover exact Stage 3a uncommitted bytes without relying on git HEAD!
  const dirtySet = new Set(getWorkingTreeDirtyFiles(gitTop));
  const prodFiles = listAllNonTestRepoFiles(gitTop);
  const filesMap = {};

  for (const rel of prodFiles) {
    const abs = path.join(gitTop, rel);
    if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) continue;
    const buf = fs.readFileSync(abs);
    const entry = { sha256: sha256Buffer(buf) };
    if (dirtySet.has(rel) && buf.length <= 2 * 1024 * 1024) {
      entry.base64 = buf.toString("base64");
    }
    filesMap[rel] = entry;
  }

  const snapshotFile = path.join(issueDir, "prod-files-lock.json");
  fs.writeFileSync(
    snapshotFile,
    JSON.stringify(
      {
        createdAt: new Date().toISOString(),
        gitTop,
        filesCount: Object.keys(filesMap).length,
        files: filesMap,
      },
      null,
      2
    ) + "\n",
    "utf8"
  );

  const nextState = {
    ...prevState,
    activeIssueKey: issueKey,
    issueDir,
    activePhase: "TEST_AUTHORING",
    snapshotFile,
    updatedAt: new Date().toISOString(),
  };
  fs.writeFileSync(statePath, JSON.stringify(nextState, null, 2) + "\n", "utf8");

  return {
    ok: true,
    phase: "TEST_AUTHORING_LOCKED",
    lockedProductionFilesCount: Object.keys(filesMap).length,
    snapshotFile,
    violations: [],
  };
}

function restoreLockedFile(gitTop, rel, snapEntry) {
  const abs = path.join(gitTop, rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  if (typeof snapEntry.base64 === "string") {
    fs.writeFileSync(abs, Buffer.from(snapEntry.base64, "base64"));
    return true;
  }
  try {
    execSync(`git checkout HEAD -- "${rel}"`, { cwd: gitTop, stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

export async function runTestSignatureGuard({ repo, restore = false }) {
  const gitTop = getGitTop(repo);
  const runRoot = computeWorkspaceRunRoot(gitTop);
  const statePath = path.join(runRoot, "state.json");
  if (!fs.existsSync(statePath)) {
    return { ok: true, phase: "INACTIVE", violations: [], restoredFiles: [] };
  }
  const state = JSON.parse(fs.readFileSync(statePath, "utf8"));
  if (!state.snapshotFile || !fs.existsSync(state.snapshotFile)) {
    return { ok: true, phase: state.activePhase || "INACTIVE", violations: [], restoredFiles: [] };
  }

  const snapshot = JSON.parse(fs.readFileSync(state.snapshotFile, "utf8"));
  const lockedFiles = snapshot.files || {};
  const currentNonTest = listAllNonTestRepoFiles(gitTop);
  const allPaths = new Set([...Object.keys(lockedFiles), ...currentNonTest]);

  const violations = [];
  const restoredFiles = [];

  for (const rel of allPaths) {
    const abs = path.join(gitTop, rel);
    const snapEntry = lockedFiles[rel];

    if (!snapEntry) {
      if (fs.existsSync(abs)) {
        violations.push(
          `[New Production File Forbidden in Test Phase] ${rel}: Stage 3b test authoring may only create or edit test files.`
        );
        if (restore) {
          fs.unlinkSync(abs);
          restoredFiles.push(rel);
        }
      }
      continue;
    }

    if (!fs.existsSync(abs)) {
      violations.push(`[Production File Deleted in Test Phase] ${rel}`);
      if (restore && restoreLockedFile(gitTop, rel, snapEntry)) {
        restoredFiles.push(rel);
      }
      continue;
    }

    if (!fs.statSync(abs).isFile()) continue;
    const curHash = sha256Buffer(fs.readFileSync(abs));
    if (curHash !== snapEntry.sha256) {
      violations.push(
        `[Production File Frozen in Test Phase] ${rel}: Stage 3b test authoring cannot modify non-test production files.`
      );
      if (restore && restoreLockedFile(gitTop, rel, snapEntry)) {
        restoredFiles.push(rel);
      }
    }
  }

  return {
    ok: violations.length === 0,
    phase: state.activePhase,
    violations,
    restoredFiles,
  };
}

export async function evaluatePreCommitGates({ repoDir, commandLine = "" }) {
  const cmd = String(commandLine || "");
  if (!/\bgit\s+commit\b/.test(cmd) || /--allow-empty/.test(cmd)) {
    return { blocked: false };
  }
  const gitTop = getGitTop(repoDir);
  const diffCheck = await runFinalDiffAudit({ repo: gitTop, base: "main" });
  const dirty = getWorkingTreeDirtyFiles(gitTop);
  const bugRedCommit = verifyBugRedSatisfiedForCommit({ repo: gitTop, changedFiles: dirty });
  const allViolations = [...diffCheck.hardFailures, ...bugRedCommit.violations];
  if (allViolations.length > 0) {
    return {
      blocked: true,
      reason:
        `[PRE_COMMIT_GATE_FAILED] Fix the following violations before running git commit:\n` +
        allViolations.map((v) => `- ${v}`).join("\n"),
    };
  }
  return { blocked: false };
}

export function isTestAuthoringActive(repoDir) {
  try {
    const gitTop = getGitTop(repoDir);
    const runRoot = computeWorkspaceRunRoot(gitTop);
    const statePath = path.join(runRoot, "state.json");
    if (!fs.existsSync(statePath)) return { active: false, gitTop, state: null };
    const state = JSON.parse(fs.readFileSync(statePath, "utf8"));
    return { active: state.activePhase === "TEST_AUTHORING", gitTop, state };
  } catch {
    return { active: false, gitTop: repoDir, state: null };
  }
}

export async function evaluatePreToolSignatureFreeze({ repoDir, toolName, input = {} }) {
  const { active, gitTop, state } = isTestAuthoringActive(repoDir);
  if (!active || !state) return { active: false, blocked: false };

  if (/terminal|bash|shell|command/i.test(toolName)) {
    const cmd = String(input.command || input.commandLine || input.cmd || "");
    if (/(sed\s+-i|perl\s+-i|python3?\s+-c|node\s+-e|git\s+checkout|git\s+reset|>>?|(\|\s*tee\b))/.test(cmd)) {
      return {
        active: true,
        blocked: true,
        reason:
          "Production Freeze Active (TEST_AUTHORING): shell file-mutation commands are blocked during unit test authoring. Edit test files directly via file editing tools.",
      };
    }
  }

  const { targetFile } = extractToolTarget(toolName, input);
  const targetPathRaw = targetFile || input.filePath || input.path || input.file || "";
  if (!targetPathRaw) return { active: true, blocked: false };

  if (/^(read|view|read_file|readfile|cat|open_file|get_file_contents|grep|glob|list)$/i.test(toolName)) {
    return { active: true, blocked: false };
  }

  const absTarget = realResolve(repoDir, targetPathRaw);
  const relTarget = path.relative(gitTop, absTarget).replace(/\\/g, "/");
  if (relTarget.startsWith("..") || isTestFile(relTarget)) {
    return { active: true, blocked: false };
  }

  return {
    active: true,
    blocked: true,
    reason:
      `PERMISSION_DENIED [Production File Frozen in Test Phase]: Cannot create or modify non-test file '${relTarget}' during Stage 3b unit test authoring. ` +
      `Only test files may be added or edited in this phase.`,
  };
}

function checkStopBounceAllowed(repoDir, sessionId) {
  try {
    const { stateDir } = getMemoryLayerDirs(repoDir);
    fs.mkdirSync(stateDir, { recursive: true });
    const key = String(sessionId || "default").replace(/[^a-zA-Z0-9_-]/g, "_");
    const f = path.join(stateDir, `stop-bounce-${key}.json`);
    let count = 0;
    if (fs.existsSync(f)) {
      count = JSON.parse(fs.readFileSync(f, "utf8")).count || 0;
    }
    if (count >= 2) return false;
    fs.writeFileSync(f, JSON.stringify({ count: count + 1, updatedAt: new Date().toISOString() }), "utf8");
    return true;
  } catch {
    return false;
  }
}

async function handleVsCodeHook() {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  const raw = Buffer.concat(chunks).toString("utf8").trim();
  if (!raw) process.exit(0);

  let payload;
  try {
    payload = JSON.parse(raw);
  } catch {
    process.exit(0);
  }

  const cwd = payload.cwd || process.cwd();
  let gitTop = cwd;
  try {
    gitTop = getGitTop(cwd);
  } catch {}

  const eventName = payload.hook_event_name || payload.hookEventName || "";
  const sessionId = String(payload.session_id || payload.sessionId || "");
  const toolName = String(payload.tool_name || payload.toolName || "");
  const input = payload.tool_input || payload.toolInput || payload.parameters || {};

  // Timing 1: SessionStart & SubagentStart -> inject <=200-line MEMORY.md index
  if (/^(sessionStart|subagentStart)$/i.test(eventName)) {
    const canonical = /^subagent/i.test(eventName) ? "SubagentStart" : "SessionStart";
    const mem = recallSession({ repo: gitTop });
    console.log(
      JSON.stringify({
        hookSpecificOutput: {
          hookEventName: canonical,
          additionalContext: mem.context,
        },
      })
    );
    process.exit(0);
  }

  // Timing 2: UserPromptSubmit -> attach <=5 matched memory cards & detect Bug tickets
  if (/^userPromptSubmit$/i.test(eventName)) {
    const prompt = String(payload.prompt || payload.user_prompt || payload.message || "");
    markBugRedRequiredIfBugPrompt({ repo: gitTop, promptText: prompt });
    const rec = recallForPrompt({ repo: gitTop, prompt, sessionId });
    if (rec.reminder) {
      console.log(
        JSON.stringify({
          hookSpecificOutput: {
            hookEventName: "UserPromptSubmit",
            additionalContext: rec.reminder,
          },
        })
      );
    }
    process.exit(0);
  }

  // Timing 4: PreCompact -> preserve critical project rules across compaction
  if (/^preCompact$/i.test(eventName)) {
    const comp = recallForCompaction({ repo: gitTop });
    if (comp.context) {
      console.log(
        JSON.stringify({
          hookSpecificOutput: {
            hookEventName: "PreCompact",
            additionalContext: comp.context,
          },
        })
      );
    }
    process.exit(0);
  }

  // Timing 3a: PreToolUse -> Destructive Git Guard + Project Memory `block-write` + Stage 3b Production File Freeze
  if (/^preToolUse$/i.test(eventName)) {
    const { targetFile, commandLine } = extractToolTarget(toolName, input);
    const resolvedTarget = targetFile || input.filePath || input.path || input.file || "";

    const destructivePre = checkDestructiveCommandOrLock({ targetFile: resolvedTarget, commandLine });
    if (destructivePre.blocked) {
      console.log(
        JSON.stringify({
          hookSpecificOutput: {
            hookEventName: "PreToolUse",
            permissionDecision: "deny",
            permissionDecisionReason: destructivePre.reason,
          },
        })
      );
      process.exit(0);
    }

    const memPre = checkFileAccess({
      repo: gitTop,
      event: "before",
      toolName,
      targetFile: resolvedTarget,
      commandLine,
      sessionId,
    });
    if (!memPre.ok && memPre.decision === "deny") {
      console.log(
        JSON.stringify({
          hookSpecificOutput: {
            hookEventName: "PreToolUse",
            permissionDecision: "deny",
            permissionDecisionReason: memPre.reason,
          },
        })
      );
      process.exit(0);
    }

    const redPre = checkBugRedGateBeforeWrite({ repo: gitTop, toolName, targetFile: resolvedTarget });
    if (redPre.blocked) {
      console.log(
        JSON.stringify({
          hookSpecificOutput: {
            hookEventName: "PreToolUse",
            permissionDecision: "deny",
            permissionDecisionReason: redPre.reason,
          },
        })
      );
      process.exit(0);
    }

    if (/terminal|bash|shell|command/i.test(toolName) && commandLine) {
      const preCommit = await evaluatePreCommitGates({ repoDir: gitTop, commandLine });
      if (preCommit.blocked) {
        console.log(
          JSON.stringify({
            hookSpecificOutput: {
              hookEventName: "PreToolUse",
              permissionDecision: "deny",
              permissionDecisionReason: preCommit.reason,
            },
          })
        );
        process.exit(0);
      }
    }

    const sigPre = await evaluatePreToolSignatureFreeze({ repoDir: cwd, toolName, input });
    if (sigPre.blocked) {
      console.log(
        JSON.stringify({
          hookSpecificOutput: {
            hookEventName: "PreToolUse",
            permissionDecision: "deny",
            permissionDecisionReason: sigPre.reason,
          },
        })
      );
      process.exit(0);
    }
    process.exit(0);
  }

  // Timing 3b: PostToolUse -> 0-token-distance rule injection + Advisory Repo Linter + Bug RED stamp + Production Freeze auto-rollback
  if (/^postToolUse$/i.test(eventName)) {
    const { targetFile, commandLine } = extractToolTarget(toolName, input);
    if (/terminal|bash|shell|command/i.test(toolName) && commandLine) {
      const toolResp = String(payload.tool_response || payload.toolResponse || "");
      recordBugRedTestResult({ repo: gitTop, commandLine, toolOutput: toolResp });
      enforceBugRedPostBashRollback({ repo: gitTop });
    }
    const resolvedPostTarget = targetFile || input.filePath || input.path || input.file || "";
    const memPost = checkFileAccess({
      repo: gitTop,
      event: "after",
      toolName,
      targetFile: resolvedPostTarget,
      commandLine,
      sessionId,
    });
    const lintReminder =
      /edit|write|create|replace|insert/i.test(toolName) && resolvedPostTarget
        ? runSingleFileRepoLinter({ repo: gitTop, targetFile: resolvedPostTarget })
        : "";
    const combinedPostReminder = [memPost.reminder || "", lintReminder].filter(Boolean).join("\n\n");

    const { active } = isTestAuthoringActive(gitTop);
    if (active) {
      const check = await runTestSignatureGuard({ repo: gitTop, restore: true });
      if (!check.ok) {
        console.log(
          JSON.stringify({
            decision: "block",
            reason:
              `Production File Freeze violation detected and automatically rolled back on [${check.restoredFiles.join(", ")}]:\n` +
              check.violations.join("\n") +
              `\nKeep all non-test production files untouched during Stage 3b test authoring.`,
            ...(combinedPostReminder
              ? { hookSpecificOutput: { hookEventName: "PostToolUse", additionalContext: combinedPostReminder } }
              : {}),
          })
        );
        process.exit(0);
      }
    }

    if (combinedPostReminder) {
      console.log(
        JSON.stringify({
          hookSpecificOutput: {
            hookEventName: "PostToolUse",
            additionalContext: combinedPostReminder,
          },
        })
      );
    }
    process.exit(0);
  }

  // Timing 5: SubagentStop / Stop -> Production Freeze check + Project Memory Companion/Readonly Audit
  if (/^(subagentStop|agentStop|stop)$/i.test(eventName)) {
    const canonical = /^subagent/i.test(eventName) ? "SubagentStop" : "Stop";
    const { active } = isTestAuthoringActive(gitTop);
    if (active) {
      const check = await runTestSignatureGuard({ repo: gitTop, restore: true });
      if (!check.ok) {
        const reason =
          `Production File Freeze violation detected and automatically rolled back on [${check.restoredFiles.join(", ")}]:\n` +
          check.violations.join("\n") +
          `\nKeep all non-test production files untouched during Stage 3b test authoring.`;
        console.log(
          JSON.stringify({
            decision: "block",
            reason,
            hookSpecificOutput: {
              hookEventName: canonical,
              decision: "block",
              reason,
            },
          })
        );
        process.exit(0);
      }
    }

    if (canonical === "Stop" && !active) {
      const dirtyFiles = getWorkingTreeDirtyFiles(gitTop);
      if (dirtyFiles.length > 0) {
        const memAudit = auditDiffAgainstMemory({ repo: gitTop, changedFiles: dirtyFiles });
        if (!memAudit.ok && checkStopBounceAllowed(gitTop, sessionId)) {
          const reason =
            `Project Memory Definition-of-Done check failed before completion:\n` +
            memAudit.violations.join("\n");
          console.log(
            JSON.stringify({
              decision: "block",
              reason,
              hookSpecificOutput: {
                hookEventName: "Stop",
                decision: "block",
                reason,
              },
            })
          );
          process.exit(0);
        }
      }
    }
  }
  process.exit(0);
}

async function main() {
  const args = parseArgs(process.argv);
  if (args.mode === "vscode-hook") {
    await handleVsCodeHook();
    return;
  }
  if (args.mode === "post-impl") {
    const res = await runPostImplGate(args);
    console.log(JSON.stringify(res, null, 2));
    process.exit(res.ok ? 0 : 1);
  }
  if (args.mode === "guard-test") {
    const res = await runTestSignatureGuard(args);
    console.log(JSON.stringify(res, null, 2));
    process.exit(res.ok ? 0 : 1);
  }
  if (args.mode === "unlock") {
    const check = await runTestSignatureGuard({ ...args, restore: false });
    if (!check.ok) {
      console.log(JSON.stringify(check, null, 2));
      process.exit(1);
    }
    const gitTop = getGitTop(args.repo);
    const runRoot = computeWorkspaceRunRoot(gitTop);
    const statePath = path.join(runRoot, "state.json");
    if (fs.existsSync(statePath)) {
      const st = JSON.parse(fs.readFileSync(statePath, "utf8"));
      st.activePhase = "VERIFICATION";
      st.updatedAt = new Date().toISOString();
      fs.writeFileSync(statePath, JSON.stringify(st, null, 2), "utf8");
    }
    console.log(JSON.stringify({ ok: true, phase: "VERIFICATION" }, null, 2));
    process.exit(0);
  }
  console.error(`Unknown --mode=${args.mode}`);
  process.exit(1);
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
  main();
}
