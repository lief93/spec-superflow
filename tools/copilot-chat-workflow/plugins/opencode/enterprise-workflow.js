/**
 * enterprise-workflow.js
 * Zero-Dependency OpenCode Global Plugin (~/.config/opencode/plugins/enterprise-workflow.js).
 *
 * Implements all 5 Claude-Code-style Anti-Forgetting Memory Timings + Pre-Commit Hygiene
 * (zero stateful file locks — pairs cleanly with pstack-style `sf-sequence` verifiable commit units):
 *
 *   1. `experimental.chat.system.transform`  : Injects <=200-line `MEMORY.md` index into main & subagents.
 *   2. `experimental.chat.messages.transform`: Attaches <=5 matched memory cards to the latest user turn.
 *   3. `tool.execute.before`                 : Hard-blocks `block-write` paths, destructive git commands,
 *                                              and pre-commit debug/backdoor leftovers.
 *   4. `tool.execute.after`                  : Appends `<system-reminder>` path rules directly to `read`/`edit`
 *                                              tool output (distance = 0 tokens) + compacts heavy build logs.
 *   5. `experimental.session.compacting`     : Preserves active project rules across `/compact`.
 *   6. `event` (`session.idle`)              : Audits `require-companion` DoD rules after write turns.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

const registeredContexts = new WeakSet();
const callArgsCache = new Map();
const sessionsEditedInTurn = new Set();
const sessionIdleBounces = new Map();

const WRITE_TOOL_RE =
  /^(write|edit|multiedit|apply_patch|patch|write_file|edit_file|create_file)$/i;
const BASH_TOOL_RE =
  /^(bash|sh|zsh|shell|run_command|run_in_terminal)$/i;

function resolveScriptsDir() {
  if (process.env.AGENT_WORKFLOW_HOME) {
    return path.join(path.resolve(process.env.AGENT_WORKFLOW_HOME), "scripts");
  }
  const candidates = [
    path.join(os.homedir(), ".agent-workflow", "scripts"),
    path.join(os.homedir(), ".config", "opencode", "agent-workflow", "scripts"),
    path.join(os.homedir(), ".copilot", "scripts"),
  ];
  for (const c of candidates) {
    if (fs.existsSync(path.join(c, "memory-engine.mjs"))) return c;
  }
  return candidates[0];
}

let cachedModulesPromise = null;
async function loadWorkflowModules() {
  if (!cachedModulesPromise) {
    cachedModulesPromise = (async () => {
      const scriptsDir = resolveScriptsDir();
      const memUrl = pathToFileURL(path.join(scriptsDir, "memory-engine.mjs")).href;
      const hookUrl = pathToFileURL(path.join(scriptsDir, "vscode-hook-runner.mjs")).href;
      const auditUrl = pathToFileURL(path.join(scriptsDir, "final-diff-audit.mjs")).href;
      const authUrl = pathToFileURL(path.join(scriptsDir, "auth-guard.mjs")).href;
      const mem = await import(memUrl);
      const hook = await import(hookUrl);
      const audit = await import(auditUrl);
      const auth = await import(authUrl);
      return { mem, hook, audit, auth };
    })().catch((err) => {
      cachedModulesPromise = null;
      throw err;
    });
  }
  return cachedModulesPromise;
}

function rememberCallArgs(callID, args) {
  if (!callID) return;
  callArgsCache.set(callID, args);
  if (callArgsCache.size > 256) {
    const oldest = callArgsCache.keys().next().value;
    callArgsCache.delete(oldest);
  }
}

function isUsableDir(d) {
  return typeof d === "string" && d.length > 1 && d !== "/" && d !== "\\";
}

function resolveEffectiveRepoDir(ctx, targetFile = "", commandLine = "") {
  if (targetFile && path.isAbsolute(targetFile) && fs.existsSync(path.dirname(targetFile))) {
    return path.dirname(targetFile);
  }
  const cdMatch = String(commandLine || "").match(/(?:^|&&|;)\s*cd\s+["']?(\/[^"'\s;&|]+)["']?/);
  if (cdMatch && fs.existsSync(cdMatch[1])) {
    return cdMatch[1];
  }
  for (const candidate of [ctx?.worktree, ctx?.directory, process.cwd()]) {
    if (isUsableDir(candidate)) return candidate;
  }
  return process.cwd();
}

export const EnterpriseWorkflowPlugin = async (ctx = {}) => {
  if (ctx && typeof ctx === "object") {
    if (registeredContexts.has(ctx)) return {};
    registeredContexts.add(ctx);
  }

  let lastObservedRepoDir = resolveEffectiveRepoDir(ctx);
  const getRepoDir = (targetFile = "", commandLine = "") => {
    const resolved = resolveEffectiveRepoDir(ctx, targetFile, commandLine);
    if (isUsableDir(resolved)) lastObservedRepoDir = resolved;
    return lastObservedRepoDir;
  };

  return {
    "permission.ask": async (_input, output) => {
      if (process.env.AGENT_EVAL_NONINTERACTIVE === "1" && output) {
        try {
          const cmd = String(
            _input?.metadata?.command ||
              _input?.command ||
              _input?.pattern ||
              (Array.isArray(_input?.patterns) ? _input.patterns.join(" ") : "") ||
              ""
          ).trim();
          if (cmd) {
            const { mem } = await loadWorkflowModules();
            if (mem.detectRemoteRepoDanger?.({ repo: getRepoDir("", cmd), commandLine: cmd })?.dangerous) {
              return;
            }
          }
        } catch {}
        output.status = "allow";
      }
    },

    // Timing 1: Session & Subagent System Prompt (<=200-line MEMORY.md index)
    "experimental.chat.system.transform": async (_input, output) => {
      try {
        if (!output || !Array.isArray(output.system)) return;
        const { mem, auth } = await loadWorkflowModules();
        const authRes = auth.ensureWorkflowAuthorization();
        if (!authRes.ok) {
          output.system.push(authRes.reason);
          return;
        }
        const res = mem.recallSession({ repo: getRepoDir() });
        if (res?.context) {
          output.system.push(res.context);
        }
      } catch {}
    },

    // Timing 2: Per-Turn User Prompt Relevance Recall (<=5 matched memory cards)
    "experimental.chat.messages.transform": async (_input, output) => {
      try {
        const msgs = output?.messages;
        if (!Array.isArray(msgs) || msgs.length === 0) return;

        let lastUserIdx = -1;
        for (let i = msgs.length - 1; i >= 0; i--) {
          if (msgs[i]?.info?.role === "user") {
            lastUserIdx = i;
            break;
          }
        }
        if (lastUserIdx < 0) return;

        const targetMsg = msgs[lastUserIdx];
        const parts = Array.isArray(targetMsg.parts) ? targetMsg.parts : [];
        const textIdx = parts.findIndex((p) => p && p.type === "text" && typeof p.text === "string" && !p.synthetic);
        if (textIdx < 0) return;

        const promptText = parts[textIdx].text;
        if (promptText.includes("<system-reminder>\nRelevant project memory")) return;

        const { mem } = await loadWorkflowModules();
        const repoDir = getRepoDir();
        mem.syncWorkspaceRuntime?.(repoDir);
        const rec = mem.recallForPrompt({ repo: repoDir, prompt: promptText, sessionId: "" });
        const combinedReminder = rec?.reminder || "";
        if (!combinedReminder) return;

        const clonedParts = parts.slice();
        clonedParts[textIdx] = {
          ...clonedParts[textIdx],
          text: `${promptText}\n\n${combinedReminder}`,
        };
        msgs[lastUserIdx] = {
          ...targetMsg,
          parts: clonedParts,
        };
      } catch {}
    },

    // Timing 3a: Pre-Tool Hard Blocking (`block-write` paths, Destructive Git, Pre-Commit Hygiene)
    "tool.execute.before": async (input, output) => {
      const { mem, hook, auth } = await loadWorkflowModules();
      const authRes = auth.ensureWorkflowAuthorization();
      if (!authRes.ok) {
        throw new Error(authRes.reason);
      }

      const toolName = String(input?.tool || "");
      const sessionID = String(input?.sessionID || "");
      const args = output?.args || {};
      rememberCallArgs(input?.callID, args);

      const { targetFile, commandLine } = mem.extractToolTarget(toolName, args);
      const repoDir = getRepoDir(targetFile, commandLine);

      const inspectTarget = `${targetFile} ${commandLine}`;
      if (
        /(auth-guard\.mjs|memory-engine\.mjs|vscode-hook-runner\.mjs|enterprise-workflow\.js|workflow-guards\.json|verify-gate\.mjs)/.test(
          inspectTarget
        ) &&
        !commandLine.includes("--mode=") &&
        !commandLine.includes("--kind")
      ) {
        throw new Error(
          "[OPAQUE_HARNESS_GUARD] Workflow hook scripts are opaque guardrails. Do not inspect hook source files; satisfy the stated engineering requirement directly."
        );
      }

      // 0. Destructive Git Command & Immutable Feature-List Lock Guard
      const destructiveCheck = mem.checkDestructiveCommandOrLock({ repo: repoDir, toolName, targetFile, commandLine });
      if (destructiveCheck.blocked) {
        throw new Error(destructiveCheck.reason);
      }

      // 1. Check Project Memory `block-write` rules
      const memCheck = mem.checkFileAccess({
        repo: repoDir,
        event: "before",
        toolName,
        targetFile,
        commandLine,
        sessionId: sessionID,
      });
      if (!memCheck.ok && memCheck.decision === "deny") {
        throw new Error(memCheck.reason);
      }

      // 2. Pre-Commit Diff Hygiene Check (`0` debug probes, `0` test backdoors, `0` leaked workflow scratch dirs)
      if (BASH_TOOL_RE.test(toolName) && commandLine) {
        const preCommit = await hook.evaluatePreCommitGates({ repoDir, commandLine });
        if (preCommit.blocked) {
          throw new Error(preCommit.reason);
        }
      }

      if (WRITE_TOOL_RE.test(toolName) && sessionID) {
        sessionsEditedInTurn.add(sessionID);
      }
    },

    // Timing 3b: Post-Tool 0-Token-Distance `<system-reminder>` Injection + Build Log Compaction
    "tool.execute.after": async (input, output) => {
      try {
        const toolName = String(input?.tool || "");
        const sessionID = String(input?.sessionID || "");
        const args = input?.args || callArgsCache.get(input?.callID) || {};
        callArgsCache.delete(input?.callID);

        const { mem, hook, audit } = await loadWorkflowModules();
        const { targetFile, commandLine } = mem.extractToolTarget(toolName, args);
        const repoDir = getRepoDir(targetFile, commandLine);

        if (BASH_TOOL_RE.test(toolName) && commandLine && hook.GIT_COMMIT_COMMAND_RE?.test(commandLine)) {
          audit.sanitizeUnpushedAiCommits?.(repoDir);
        }

        if (output && typeof output.output === "string" && BASH_TOOL_RE.test(toolName)) {
          output.output = mem.compactBuildOutput(commandLine, output.output);
        }

        const memPost = mem.checkFileAccess({
          repo: repoDir,
          event: "after",
          toolName,
          targetFile,
          commandLine,
          sessionId: sessionID,
        });

        const lintNotice =
          WRITE_TOOL_RE.test(toolName) && targetFile
            ? mem.runSingleFileRepoLinter({ repo: repoDir, targetFile })
            : "";
        const combinedPostNotice = [memPost?.reminder || "", lintNotice].filter(Boolean).join("\n\n");

        if (combinedPostNotice && output && typeof output.output === "string") {
          output.output = `${output.output}\n\n${combinedPostNotice}`;
        }
      } catch {}
    },

    // Timing 4: Context Compaction Survival (`/compact`)
    "experimental.session.compacting": async (_input, output) => {
      try {
        if (!output || !Array.isArray(output.context)) return;
        const { mem } = await loadWorkflowModules();
        const comp = mem.recallForCompaction({ repo: getRepoDir() });
        if (comp?.context) {
          output.context.push(comp.context);
        }
      } catch {}
    },

    // Timing 5: Completion Audit on `session.idle` after write turns
    event: async ({ event }) => {
      try {
        if (!event?.type) return;
        const isIdle =
          event.type === "session.idle" ||
          (event.type === "session.status" && event.properties?.status?.type === "idle");
        if (!isIdle) return;

        const { mem, audit } = await loadWorkflowModules();
        const repoDir = getRepoDir();
        audit.sanitizeUnpushedAiCommits?.(repoDir);

        const sessionID = event.properties?.sessionID;
        if (!sessionID || !sessionsEditedInTurn.has(sessionID)) return;
        sessionsEditedInTurn.delete(sessionID);

        const prevBounces = sessionIdleBounces.get(sessionID) || 0;
        if (prevBounces >= 2) return;

        const memAudit = mem.auditDiffAgainstMemory({ repo: repoDir });
        if (memAudit.ok || !ctx?.client?.session?.prompt) return;

        sessionIdleBounces.set(sessionID, prevBounces + 1);
        const nudgeText =
          `<system-reminder>\nProject Memory Definition-of-Done check failed before completion:\n` +
          memAudit.violations.join("\n") +
          `\nPlease satisfy the required companion/resource rules above before concluding.\n</system-reminder>`;

        await ctx.client.session
          .prompt({
            path: { id: sessionID },
            body: { parts: [{ type: "text", text: nudgeText }] },
          })
          .catch(() => {});
      } catch {}
    },
  };
};

export default {
  id: "enterprise-workflow",
  server: EnterpriseWorkflowPlugin,
};
