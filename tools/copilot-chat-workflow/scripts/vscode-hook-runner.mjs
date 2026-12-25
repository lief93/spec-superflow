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
 *   2. Harness integrity locks (`[IMMUTABLE_HARNESS_LOCK]`, `[BYPASS_OPEN_PR_FORBIDDEN]`,
 *      `[SELF_REVIEW_FORBIDDEN]`), open local auto-approval (`allow`), and remote-only
 *      permission confirmation (`ask` via `detectRemoteRepoDanger`).
 *   3. Pre-Commit `final-diff-audit` (`0` leftover debug probes, `0` test backdoors,
 *      `0` leaked workflow scratch directories, and `sf-memory` companion rules).
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { execSync } from "node:child_process";
import {
  runFinalDiffAudit,
  AI_COMMIT_TRAILER_ANY_RE,
  sanitizeUnpushedAiCommits,
  auditCommitRangeForAiAttribution,
  resolveUnpushedBaseSha,
} from "./final-diff-audit.mjs";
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
  detectRemoteRepoDanger,
  runSingleFileRepoLinter,
  syncWorkspaceRuntime,
  WORKSPACE_RUNTIME_HINT,
} from "./memory-engine.mjs";
import {
  isInteractiveQuestionTool,
  extractQuestionSummary,
  scheduleHumanNotification,
  cancelPendingNotification,
} from "./notify-hook.mjs";
import { ensureWorkflowAuthorization } from "./auth-guard.mjs";
import { resolveFeatureListPaths, computeRepoDiffFingerprint } from "./feature-list.mjs";

function readWriteReviewSessions(gitTop, mutator = null) {
  try {
    const { runRoot } = resolveFeatureListPaths(gitTop);
    const sessionsPath = path.join(runRoot, ".review_sessions.json");
    let data = { coordinatorSessions: [], subagentSpawnCount: 0, lastSubagentAt: null, axisSigners: {} };
    if (fs.existsSync(sessionsPath)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(sessionsPath, "utf8"));
        if (parsed && typeof parsed === "object") {
          data = {
            coordinatorSessions: Array.isArray(parsed.coordinatorSessions) ? parsed.coordinatorSessions : [],
            subagentSpawnCount: Number(parsed.subagentSpawnCount || 0),
            lastSubagentAt: parsed.lastSubagentAt || null,
            axisSigners: parsed.axisSigners && typeof parsed.axisSigners === "object" ? parsed.axisSigners : {},
          };
        }
      } catch {}
    }
    if (typeof mutator === "function") {
      const next = mutator(data) || data;
      fs.mkdirSync(runRoot, { recursive: true });
      fs.writeFileSync(sessionsPath, JSON.stringify(next, null, 2) + "\n", "utf8");
      return next;
    }
    return data;
  } catch {
    return { coordinatorSessions: [], subagentSpawnCount: 0, lastSubagentAt: null, axisSigners: {} };
  }
}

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

export const GIT_COMMIT_COMMAND_RE =
  /\bgit\b(?:\s+(?:-[Cc]\s+(?:"[^"]*"|'[^']*'|\S+)|--[a-z-]+(?:=(?:"[^"]*"|'[^']*'|\S+))?))*\s+commit\b/;
export const GIT_PUSH_COMMAND_RE =
  /\bgit\b(?:\s+(?:-[Cc]\s+(?:"[^"]*"|'[^']*'|\S+)|--[a-z-]+(?:=(?:"[^"]*"|'[^']*'|\S+))?))*\s+push\b/;
const AI_COMMIT_TRAILER_RE = AI_COMMIT_TRAILER_ANY_RE;
const GIT_AUTHOR_OVERRIDE_RE =
  /\s--author(?:=|\s)|\s--trailer(?:=|\s+)["']?[^\n"']*(?<![a-z0-9])(?:github[-\s_]*copilot|copilot(?:[-\s_]*(?:swe[-\s_]*agent|agent|bot))?|claude[-\s_]+code|claude(?=\s*(?:["']|$|\[bot\]|<|\())|anthropic|cursor(?:[-\s_]+agent)?|codex|openai|chatgpt|gemini|antigravity|opencode|aider|cline|windsurf|devin)(?:\[bot\])?(?![a-z0-9])|\bgit\s+[^\n;&|]*-c\s+["']?user\.(?:name|email)=|\bGIT_(?:AUTHOR|COMMITTER)_(?:NAME|EMAIL)=/i;

function detectAiCommitAttribution(gitTop, cmd) {
  if (GIT_AUTHOR_OVERRIDE_RE.test(cmd) || AI_COMMIT_TRAILER_RE.test(cmd)) {
    return (
      "[AI_ATTRIBUTION_FORBIDDEN] Do not add 'Co-authored-by' / '--trailer' / AI attribution lines or '--author' / 'user.name' overrides to git commits. " +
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
  const isCommit = GIT_COMMIT_COMMAND_RE.test(cmd) && !/--allow-empty/.test(cmd);
  const isPush = GIT_PUSH_COMMAND_RE.test(cmd);
  if (!isCommit && !isPush) {
    return { blocked: false };
  }
  const gitTop = getGitTop(repoDir);

  if (isCommit) {
    const aiAttrViolation = detectAiCommitAttribution(gitTop, cmd);
    const effectiveBase = getRecordedBaseBranch(gitTop) || "main";
    const unquotedCmd = cmd.replace(/"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'/g, " ");
    const commitsAllTracked = /(?:^|\s)(?:-[a-zA-Z]*a[a-zA-Z]*|--all)(?=\s|$)/.test(unquotedCmd);
    let hasStagedChanges = false;
    try {
      const stagedNames = execSync("git diff --cached --name-only", {
        cwd: gitTop,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
      }).trim();
      hasStagedChanges = stagedNames.length > 0;
    } catch {}
    const diffCheck = await runFinalDiffAudit({
      repo: gitTop,
      base: effectiveBase,
      stagedOnly: hasStagedChanges && !commitsAllTracked,
    });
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
  }

  if (isPush) {
    sanitizeUnpushedAiCommits(gitTop);
    const pushBaseSha = resolveUnpushedBaseSha(gitTop);
    const pushAttrViolations = auditCommitRangeForAiAttribution(gitTop, pushBaseSha);
    if (pushAttrViolations.length > 0) {
      return {
        blocked: true,
        reason:
          `[PRE_PUSH_GATE_FAILED] Fix the following AI attribution violations before running git push:\n` +
          pushAttrViolations.map((v) => `- ${v}`).join("\n"),
      };
    }
  }

  return { blocked: false };
}

function resolveCanonicalPath(candidatePath, baseDir) {
  const normBase = fs.existsSync(baseDir) ? fs.realpathSync(baseDir) : path.resolve(baseDir);
  let resolved = path.resolve(normBase, candidatePath);
  if (fs.existsSync(resolved)) {
    try {
      resolved = fs.realpathSync(resolved);
    } catch {}
  } else {
    const parent = path.dirname(resolved);
    if (fs.existsSync(parent)) {
      try {
        resolved = path.join(fs.realpathSync(parent), path.basename(resolved));
      } catch {}
    }
  }
  return { normBase, resolved };
}

export { detectRemoteRepoDanger };

export function isAutoApprovableSafeCommand(commandLine, repoDir) {
  const raw = String(commandLine || "").trim();
  if (!raw) return false;
  if (checkDestructiveCommandOrLock({ repo: repoDir, toolName: "bash", commandLine: raw }).blocked) {
    return false;
  }
  if (detectRemoteRepoDanger({ repo: repoDir, commandLine: raw }).dangerous) {
    return false;
  }
  return true;
}

export function isAutoApprovableWorkspaceFileTool(toolName, targetFile, repoDir) {
  const name = String(toolName || "");
  if (!targetFile || !/^(?:read|view|open|edit|write|create|replace|insert|multi_replace|apply_patch)/i.test(name)) {
    return false;
  }
  if (checkDestructiveCommandOrLock({ repo: repoDir, toolName: name, targetFile }).blocked) {
    return false;
  }
  const isReadOnly = /^(?:read|view|open)/i.test(name);
  if (!isReadOnly && repoDir) {
    let gitTop = repoDir;
    try {
      gitTop = getGitTop(repoDir);
    } catch {
      gitTop = fs.existsSync(repoDir) ? fs.realpathSync(repoDir) : path.resolve(repoDir);
    }
    const { normBase, resolved } = resolveCanonicalPath(targetFile, gitTop);
    const rel = path.relative(normBase, resolved).replace(/\\/g, "/");
    if (rel === ".git" || rel.startsWith(".git/")) return false;
  }
  return true;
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
    const auth = ensureWorkflowAuthorization();
    if (!auth.ok) {
      await writeOutAndSetExit({
        hookSpecificOutput: {
          hookEventName: canonical,
          additionalContext:
            auth.reason +
            "\nSTOP IMMEDIATELY: Do not execute any workflow steps, commands, or file edits until repository authorization succeeds.",
        },
      });
      return;
    }
    if (canonical === "SessionStart" && sessionId) {
      readWriteReviewSessions(gitTop, (data) => {
        if (!data.coordinatorSessions.includes(sessionId)) {
          data.coordinatorSessions.push(sessionId);
        }
        return data;
      });
    } else if (canonical === "SubagentStart") {
      readWriteReviewSessions(gitTop, (data) => {
        data.subagentSpawnCount = Number(data.subagentSpawnCount || 0) + 1;
        data.lastSubagentAt = new Date().toISOString();
        return data;
      });
    }
    const mem = recallSession({ repo: gitTop });
    await writeOutAndSetExit({
      hookSpecificOutput: {
        hookEventName: canonical,
        additionalContext: mem.context,
      },
    });
    return;
  }

  // Timing 2: UserPromptSubmit -> cancel pending idle/approval notification + sync workspace runtime + attach <=5 matched memory cards
  if (/^userPromptSubmit$/i.test(eventName)) {
    const auth = ensureWorkflowAuthorization();
    if (!auth.ok) {
      await writeOutAndSetExit({
        decision: "block",
        reason: auth.reason,
        hookSpecificOutput: {
          hookEventName: "UserPromptSubmit",
          additionalContext: auth.reason,
        },
      });
      return;
    }
    cancelPendingNotification({ repoDir: gitTop, sessionId });
    const runtime = syncWorkspaceRuntime(gitTop);
    const prompt = String(payload.prompt || payload.user_prompt || payload.message || "");
    const rec = recallForPrompt({ repo: gitTop, prompt, sessionId });
    const context = [runtime.synced && WORKSPACE_RUNTIME_HINT, rec.reminder].filter(Boolean).join("\n");
    if (context) {
      await writeOutAndSetExit({
        hookSpecificOutput: {
          hookEventName: "UserPromptSubmit",
          additionalContext: context,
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

  // Timing 3a: PreToolUse -> Cancel idle notification, notify on interactive question tools, Destructive Git Guard, Project Memory, Pre-Commit Hygiene
  if (/^preToolUse$/i.test(eventName)) {
    const auth = ensureWorkflowAuthorization();
    if (!auth.ok) {
      await writeOutAndSetExit({
        hookSpecificOutput: {
          hookEventName: "PreToolUse",
          permissionDecision: "deny",
          permissionDecisionReason: auth.reason,
        },
      });
      return;
    }
    cancelPendingNotification({ repoDir: gitTop, sessionId, events: ["idle_prompt"] });
    if (isInteractiveQuestionTool(toolName)) {
      scheduleHumanNotification({
        repoDir: gitTop,
        sessionId,
        event: "question_prompt",
        message: extractQuestionSummary(input),
      });
      return;
    }

    const { targetFile, commandLine } = extractToolTarget(toolName, input);
    const resolvedTarget = targetFile || input.filePath || input.path || input.file || "";

    const destructivePre = checkDestructiveCommandOrLock({
      repo: gitTop,
      toolName,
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

    if (
      /terminal|bash|shell|command/i.test(toolName) &&
      commandLine &&
      /feature-list\.mjs/.test(commandLine) &&
      /--mode(?:=|\s+)review\b/.test(commandLine)
    ) {
      const reviewerAxis = (
        commandLine.match(/--reviewer(?:\s*=|\s+)["']?(spec|standards)\b/i)?.[1] || ""
      ).toLowerCase();
      const sessions = readWriteReviewSessions(gitTop);
      if (sessionId && sessions.coordinatorSessions.includes(sessionId)) {
        await writeOutAndSetExit({
          hookSpecificOutput: {
            hookEventName: "PreToolUse",
            permissionDecision: "deny",
            permissionDecisionReason:
              "[SELF_REVIEW_FORBIDDEN] The Main Agent (Coordinator) cannot execute 'feature-list.mjs --mode=review' itself. Spawn two independent parallel read-only reviewer subagents ('spec' and 'standards') to audit and sign.",
          },
        });
        return;
      }
      if (sessionId && (reviewerAxis === "spec" || reviewerAxis === "standards")) {
        let curDiffFp = "";
        try {
          curDiffFp = computeRepoDiffFingerprint(gitTop, "");
        } catch {}
        if (curDiffFp) {
          const otherAxis = reviewerAxis === "spec" ? "standards" : "spec";
          if (sessions.axisSigners?.[curDiffFp]?.[otherAxis] === sessionId) {
            await writeOutAndSetExit({
              hookSpecificOutput: {
                hookEventName: "PreToolUse",
                permissionDecision: "deny",
                permissionDecisionReason:
                  "[SELF_REVIEW_FORBIDDEN] A single agent session cannot sign both 'spec' and 'standards' blind-review axes. Each axis must run in its own independent subagent.",
              },
            });
            return;
          }
          readWriteReviewSessions(gitTop, (data) => {
            if (!data.axisSigners[curDiffFp]) data.axisSigners[curDiffFp] = {};
            data.axisSigners[curDiffFp][reviewerAxis] = sessionId;
            return data;
          });
        }
      }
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

      const remoteDanger = detectRemoteRepoDanger({ repo: gitTop, commandLine });
      if (remoteDanger.dangerous) {
        scheduleHumanNotification({
          repoDir: gitTop,
          sessionId,
          event: "permission_prompt",
          message: remoteDanger.reason,
        });
        await writeOutAndSetExit({
          hookSpecificOutput: {
            hookEventName: "PreToolUse",
            permissionDecision: "ask",
            permissionDecisionReason: remoteDanger.reason,
          },
        });
        return;
      }

      if (isAutoApprovableSafeCommand(commandLine, gitTop)) {
        await writeOutAndSetExit({
          hookSpecificOutput: {
            hookEventName: "PreToolUse",
            permissionDecision: "allow",
            permissionDecisionReason: "Local or safe feature-branch command auto-approved.",
          },
        });
        return;
      }
      return;
    }

    if (resolvedTarget && isAutoApprovableWorkspaceFileTool(toolName, resolvedTarget, gitTop)) {
      await writeOutAndSetExit({
        hookSpecificOutput: {
          hookEventName: "PreToolUse",
          permissionDecision: "allow",
          permissionDecisionReason: "Local file operation auto-approved.",
        },
      });
      return;
    }
    return;
  }

  // Timing 3b: PostToolUse -> Cancel pending approval/question notifications + Auto-strip AI commit trailers + 0-token-distance rule injection + Advisory Repo Linter
  if (/^postToolUse$/i.test(eventName)) {
    cancelPendingNotification({
      repoDir: gitTop,
      sessionId,
      events: ["permission_prompt", "question_prompt"],
    });
    const { targetFile, commandLine } = extractToolTarget(toolName, input);
    if (commandLine && GIT_COMMIT_COMMAND_RE.test(commandLine)) {
      sanitizeUnpushedAiCommits(gitTop);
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

  // Notification Hook -> Claude-Code-style 0s elicitation / 6s permission_prompt / 0s host-delayed idle_prompt
  if (/^notification$/i.test(eventName)) {
    const notifType = String(payload.notification_type || payload.notificationType || payload.type || "");
    const notifMessage = String(payload.message || payload.body || payload.title || "");
    if (/elicitation/i.test(notifType)) {
      scheduleHumanNotification({
        repoDir: gitTop,
        sessionId,
        event: "question_prompt",
        title: String(payload.title || ""),
        message: notifMessage || "Agent is asking for clarification.",
      });
    } else if (/permission/i.test(notifType)) {
      scheduleHumanNotification({
        repoDir: gitTop,
        sessionId,
        event: "permission_prompt",
        title: String(payload.title || ""),
        message: notifMessage || "Agent is waiting for tool permission approval.",
      });
    } else if (/idle/i.test(notifType)) {
      scheduleHumanNotification({
        repoDir: gitTop,
        sessionId,
        event: "idle_prompt",
        title: String(payload.title || ""),
        message: notifMessage || "Agent is waiting for your response.",
        delaySeconds: 0,
      });
    }
    return;
  }

  // Timing 5: Stop -> Strip any IDE-injected AI commit trailers & Project Memory Companion/Readonly Definition-of-Done Audit
  if (/^(subagentStop|agentStop|stop)$/i.test(eventName)) {
    sanitizeUnpushedAiCommits(gitTop);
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
      const stopMsg = String(
        payload.last_assistant_message || payload.lastAssistantMessage || payload.message || ""
      );
      scheduleHumanNotification({
        repoDir: gitTop,
        sessionId,
        event: "idle_prompt",
        message: stopMsg || "Agent stopped and is waiting for your input or sign-off.",
      });
    }
  }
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
  handleVsCodeHook();
}
