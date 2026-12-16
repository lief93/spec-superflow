#!/usr/bin/env node
/**
 * vscode-hook-runner.mjs
 * Stateless VS Code Copilot Chat Hook Dispatcher & Pre-Commit Hygiene Gate.
 *
 * Zero stateful file locks (`prod-files-lock.json` removed in favor of pstack-style
 * verifiable commit sequencing `sf-sequence` + independent `sf-review`).
 * Enforces:
 *   1. All 5 Claude-style Layered Project Memory timings (`SessionStart`, `UserPromptSubmit`,
 *      `PreToolUse`, `PostToolUse`, `PreCompact`, `Stop`).
 *   2. Destructive Git Command & `feature_list.lock.json` immutability guard.
 *   3. Pre-Commit `final-diff-audit` (`0` leftover debug probes, `0` test backdoors,
 *      `0` leaked workflow scratch directories, and `sf-memory` companion rules).
 */
import fs from "node:fs";
import path from "node:path";
import { execSync } from "node:child_process";
import { runFinalDiffAudit } from "./final-diff-audit.mjs";
import { getRecordedBaseBranch } from "./jira-fetch.mjs";
import {
  recallSession,
  recallForPrompt,
  checkFileAccess,
  recallForCompaction,
  auditDiffAgainstMemory,
  extractToolTarget,
  getMemoryLayerDirs,
  checkDestructiveCommandOrLock,
  runSingleFileRepoLinter,
  syncWorkspaceRuntime,
} from "./memory-engine.mjs";

const BUILD_CACHE_PATH_RE =
  /^(\.audit|\.agents|\.gradle|\.kotlin|\.idea|node_modules|build|dist|target|out|coverage|DerivedData|Pods|oh_modules)\/|\/(build|node_modules|oh_modules)\//;

function getGitTop(repoDir) {
  const top = execSync("git rev-parse --show-toplevel", {
    cwd: repoDir,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
  }).trim();
  return fs.existsSync(top) ? fs.realpathSync(top) : top;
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

const AI_COMMIT_TRAILER_RE =
  /\b(?:co-authored-by|assisted-by|generated[- ]by)\s*:[^\n]*(?:copilot|claude|anthropic|openai|cursor|codex|gemini|chatgpt|bot\b|ai\b|users\.noreply\.github\.com)|generated with\s+\[?(?:github\s+copilot|copilot|claude|cursor|codex|gemini)/i;
const GIT_AUTHOR_OVERRIDE_RE =
  /\s--author(?:=|\s)|\bgit\s+[^\n;&|]*-c\s+["']?user\.(?:name|email)=|\bGIT_(?:AUTHOR|COMMITTER)_(?:NAME|EMAIL)=/;

function detectAiCommitAttribution(gitTop, cmd) {
  if (GIT_AUTHOR_OVERRIDE_RE.test(cmd) || AI_COMMIT_TRAILER_RE.test(cmd)) {
    return (
      "[AI_ATTRIBUTION_FORBIDDEN] Do not add 'Co-authored-by' / AI attribution trailers or '--author' / 'user.name' overrides to git commits. " +
      "Re-run git commit strictly under the repository's configured human git user with a clean commit message."
    );
  }
  const fileMatch = cmd.match(/(?:\s-F\s+|\s--file(?:=|\s+))["']?([^"'\s;&|]+)["']?/);
  if (fileMatch && fileMatch[1] && fileMatch[1] !== "-") {
    const msgPath = path.isAbsolute(fileMatch[1]) ? fileMatch[1] : path.resolve(gitTop, fileMatch[1]);
    if (fs.existsSync(msgPath) && fs.statSync(msgPath).isFile()) {
      try {
        const msgText = fs.readFileSync(msgPath, "utf8");
        if (AI_COMMIT_TRAILER_RE.test(msgText)) {
          return (
            "[AI_ATTRIBUTION_FORBIDDEN] Commit message file contains an AI 'Co-authored-by' / attribution trailer. " +
            "Remove the AI trailer from the message file and commit strictly under the configured human git user."
          );
        }
      } catch {}
    }
  }
  return "";
}

export async function evaluatePreCommitGates({ repoDir, commandLine = "" }) {
  const cmd = String(commandLine || "");
  if (!/\bgit\s+commit\b/.test(cmd) || /--allow-empty/.test(cmd)) {
    return { blocked: false };
  }
  const gitTop = getGitTop(repoDir);
  const aiAttrViolation = detectAiCommitAttribution(gitTop, cmd);
  const effectiveBase = getRecordedBaseBranch(gitTop) || "main";
  const diffCheck = await runFinalDiffAudit({ repo: gitTop, base: effectiveBase });
  // During intermediate `sf-sequence` commits (e.g. Commit 1 scaffold before Commit 2 companion test),
  // skip `MEMORY_COMPANION_REQUIRED` on intermediate commits (final-diff-audit & open-pr enforce it at PR time!)
  const commitHardFailures = [
    ...(aiAttrViolation ? [aiAttrViolation] : []),
    ...diffCheck.hardFailures.filter((f) => !/^\[?MEMORY_COMPANION_REQUIRED:/.test(f)),
  ];
  if (commitHardFailures.length > 0) {
    return {
      blocked: true,
      reason:
        `[PRE_COMMIT_GATE_FAILED] Fix the following violations before running git commit:\n` +
        commitHardFailures.map((v) => `- ${v}`).join("\n"),
    };
  }
  return { blocked: false };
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

async function writeOutAndSetExit(obj, code = 0) {
  const line = `${typeof obj === "string" ? obj : JSON.stringify(obj)}\n`;
  await new Promise((resolve) => {
    process.stdout.write(line, "utf8", () => resolve());
  });
  process.exitCode = code;
}

async function handleVsCodeHook() {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  const raw = Buffer.concat(chunks).toString("utf8").trim();
  if (!raw) return;

  let payload;
  try {
    payload = JSON.parse(raw);
  } catch {
    return;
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
    await writeOutAndSetExit({
      hookSpecificOutput: {
        hookEventName: canonical,
        additionalContext: mem.context,
      },
    });
    return;
  }

  // Timing 2: UserPromptSubmit -> sync workspace runtime + attach <=5 matched memory cards
  if (/^userPromptSubmit$/i.test(eventName)) {
    syncWorkspaceRuntime(gitTop);
    const prompt = String(payload.prompt || payload.user_prompt || payload.message || "");
    const rec = recallForPrompt({ repo: gitTop, prompt, sessionId });
    if (rec.reminder) {
      await writeOutAndSetExit({
        hookSpecificOutput: {
          hookEventName: "UserPromptSubmit",
          additionalContext: rec.reminder,
        },
      });
    }
    return;
  }

  // Timing 4: PreCompact -> preserve critical project rules across compaction
  if (/^preCompact$/i.test(eventName)) {
    const comp = recallForCompaction({ repo: gitTop });
    if (comp.context) {
      await writeOutAndSetExit({
        hookSpecificOutput: {
          hookEventName: "PreCompact",
          additionalContext: comp.context,
        },
      });
    }
    return;
  }

  // Timing 3a: PreToolUse -> Destructive Git Guard + Project Memory `block-write` + Pre-Commit Hygiene
  if (/^preToolUse$/i.test(eventName)) {
    const { targetFile, commandLine } = extractToolTarget(toolName, input);
    const resolvedTarget = targetFile || input.filePath || input.path || input.file || "";

    const destructivePre = checkDestructiveCommandOrLock({
      repo: gitTop,
      targetFile: resolvedTarget,
      commandLine,
    });
    if (destructivePre.blocked) {
      await writeOutAndSetExit({
        hookSpecificOutput: {
          hookEventName: "PreToolUse",
          permissionDecision: "deny",
          permissionDecisionReason: destructivePre.reason,
        },
      });
      return;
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
      await writeOutAndSetExit({
        hookSpecificOutput: {
          hookEventName: "PreToolUse",
          permissionDecision: "deny",
          permissionDecisionReason: memPre.reason,
        },
      });
      return;
    }

    if (/terminal|bash|shell|command/i.test(toolName) && commandLine) {
      const preCommit = await evaluatePreCommitGates({ repoDir: gitTop, commandLine });
      if (preCommit.blocked) {
        await writeOutAndSetExit({
          hookSpecificOutput: {
            hookEventName: "PreToolUse",
            permissionDecision: "deny",
            permissionDecisionReason: preCommit.reason,
          },
        });
        return;
      }
    }
    return;
  }

  // Timing 3b: PostToolUse -> 0-token-distance rule injection + Advisory Repo Linter
  if (/^postToolUse$/i.test(eventName)) {
    const { targetFile, commandLine } = extractToolTarget(toolName, input);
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

    if (combinedPostReminder) {
      await writeOutAndSetExit({
        hookSpecificOutput: {
          hookEventName: "PostToolUse",
          additionalContext: combinedPostReminder,
        },
      });
    }
    return;
  }

  // Timing 5: Stop -> Project Memory Companion/Readonly Definition-of-Done Audit
  if (/^(subagentStop|agentStop|stop)$/i.test(eventName)) {
    const canonical = /^subagent/i.test(eventName) ? "SubagentStop" : "Stop";
    if (canonical === "Stop") {
      const dirtyFiles = getWorkingTreeDirtyFiles(gitTop);
      if (dirtyFiles.length > 0) {
        const memAudit = auditDiffAgainstMemory({ repo: gitTop, changedFiles: dirtyFiles });
        if (!memAudit.ok && checkStopBounceAllowed(gitTop, sessionId)) {
          const reason =
            `Project Memory Definition-of-Done check failed before completion:\n` +
            memAudit.violations.join("\n");
          await writeOutAndSetExit({
            decision: "block",
            reason,
            hookSpecificOutput: {
              hookEventName: "Stop",
              decision: "block",
              reason,
            },
          });
          return;
        }
      }
    }
  }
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
  handleVsCodeHook();
}
