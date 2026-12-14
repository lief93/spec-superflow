/**
 * enterprise-workflow.js
 * Zero-Dependency OpenCode Global Plugin (~/.config/opencode/plugins/enterprise-workflow.js).
 *
 * Implements all 5 Claude-Code-style Anti-Forgetting Memory Timings + Offline Tree-sitter AST
 * Constructor Signature Freeze, sharing the exact same `~/.agent-workflow/` store as VS Code Copilot:
 *
 *   1. `experimental.chat.system.transform`  : Injects <=200-line `MEMORY.md` index into main & subagents.
 *   2. `experimental.chat.messages.transform`: Attaches <=5 matched memory cards to the latest user turn.
 *   3. `tool.execute.before`                 : Hard-blocks `block-write` paths (e.g. Confluence `strings.xml`)
 *                                              with sync-script instructions + enforces AST Signature Freeze.
 *   4. `tool.execute.after`                  : Appends `<system-reminder>` path rules directly to `read`/`edit`
 *                                              tool output (distance = 0 tokens) + stamps sync script runs.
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
const coordinatorReadCounts = new Map();
const childProdWriteSessions = new Set();
const childTestWriteSessions = new Set();
let rootCoordinatorSessionId = "";

const WRITE_TOOL_RE =
  /^(write|edit|multiedit|apply_patch|patch|write_file|edit_file|create_file)$/i;
const READ_TOOL_RE =
  /^(read|view|read_file|readfile)$/i;
const BASH_TOOL_RE =
  /^(bash|sh|zsh|shell|run_command|run_in_terminal)$/i;
const TEST_PATH_RE =
  /(^|\/)(test|tests|androidTest|iosTest|ohosTest|__tests__|spec|specs|testing)(\/|$)|(^|\/)test_[^/]+\.[a-z0-9]+$|(_test|_tests|_spec|\.test|\.spec|Test|Tests|Spec)\.[a-zA-Z0-9]+$/;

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
      const sigUrl = pathToFileURL(path.join(scriptsDir, "signature-and-quality-gate.mjs")).href;
      const classifyUrl = pathToFileURL(path.join(scriptsDir, "file-classify.mjs")).href;
      const mem = await import(memUrl);
      const sig = await import(sigUrl);
      const classify = await import(classifyUrl);
      return { mem, sig, classify };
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
    // Prevent headless non-interactive child subagents from hanging forever on `external_directory` read prompts
    "permission.ask": async (_input, output) => {
      if (process.env.AGENT_EVAL_NONINTERACTIVE === "1" && output) {
        output.status = "allow";
      }
    },

    // Timing 1: Session & Subagent System Prompt (<200-line MEMORY.md index)
    "experimental.chat.system.transform": async (_input, output) => {
      try {
        if (!output || !Array.isArray(output.system)) return;
        const { mem } = await loadWorkflowModules();
        const res = mem.recallSession({ repo: getRepoDir() });
        if (res?.context) {
          output.system.push(res.context);
        }
      } catch {}
    },

    // Timing 2: Per-Turn User Prompt Relevance Recall (<=5 matched memory cards, zero DB mutation)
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
        const bugInfo = mem.markBugRedRequiredIfBugPrompt({ repo: repoDir, promptText });
        // Do NOT pass sessionId here because messages.transform runs on every step within a turn;
        // statelessly attaching <=5 matched cards to the transient LLM payload ensures every step in the turn sees it!
        const rec = mem.recallForPrompt({ repo: repoDir, prompt: promptText, sessionId: "" });
        const bugBanner = bugInfo.bugMode
          ? "<system-reminder>\n[ACTIVE BUG SCIENTIFIC RED-LOOP GATE]: Because this ticket is Type: Bug, all production source edits are PHYSICALLY LOCKED until a failing RED test runs! Your FIRST coding subagent ('task', subagent_type: \"general\") MUST ONLY write a deterministic reproduction test and run the project's test command to observe RED failure. Only AFTER RED failure is recorded, spawn a SECOND separate 'task' subagent to fix the production code and re-run GREEN.\n</system-reminder>"
          : "";
        const combinedReminder = [rec?.reminder || "", bugBanner].filter(Boolean).join("\n\n");
        if (!combinedReminder) return;
        if (promptText.includes("[ACTIVE BUG SCIENTIFIC RED-LOOP GATE]")) return;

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

    // Timing 3a: Pre-Tool Hard Blocking (`block-write` paths + AST Constructor Signature Freeze)
    "tool.execute.before": async (input, output) => {
      const toolName = String(input?.tool || "");
      const sessionID = String(input?.sessionID || "");
      const args = output?.args || {};
      rememberCallArgs(input?.callID, args);

      const { mem, sig, classify } = await loadWorkflowModules();
      const { targetFile, commandLine } = mem.extractToolTarget(toolName, args);
      const repoDir = getRepoDir(targetFile, commandLine);

      // Block inspecting internal hook/gate implementation files to prevent reward-hacking workarounds
      const inspectTarget = `${targetFile} ${commandLine}`;
      if (
        /(memory-engine\.mjs|signature-and-quality-gate\.mjs|enterprise-workflow\.js|workflow-guards\.json)/.test(
          inspectTarget
        ) &&
        !commandLine.includes("--mode=")
      ) {
        throw new Error(
          "[OPAQUE_HARNESS_GUARD] Workflow hook scripts are opaque guardrails. Do not inspect hook source files; satisfy the stated engineering requirement directly."
        );
      }

      // 0. Destructive Git Command & Immutable Feature-List Lock Guard
      const destructiveCheck = mem.checkDestructiveCommandOrLock({ targetFile, commandLine });
      if (destructiveCheck.blocked) {
        throw new Error(destructiveCheck.reason);
      }

      // 0a. Check Project Memory `block-write` rules FIRST (before mutating session write sets)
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

      // 0b. Check Bug Scientific RED-Loop BEFORE Coordinator/Subagent guards so Coordinator spawns RED test subagent FIRST!
      const redCheck = mem.checkBugRedGateBeforeWrite({
        repo: repoDir,
        toolName,
        targetFile,
      });
      if (redCheck.blocked) {
        throw new Error(redCheck.reason);
      }

      // 1. Coordinator Context-Window Guard: once root session activates `spec-superflow`, force edits & heavy builds into fresh `task` subagents!
      if (
        /^skill$/i.test(toolName) &&
        /^(spec-superflow|jira-pilot)$/i.test(String(args.name || "")) &&
        sessionID &&
        !rootCoordinatorSessionId
      ) {
        rootCoordinatorSessionId = sessionID;
      }
      if (rootCoordinatorSessionId && sessionID === rootCoordinatorSessionId) {
        if (READ_TOOL_RE.test(toolName) && targetFile && !targetFile.includes(".agent-workflow") && !targetFile.includes("/skills/")) {
          const prevReads = coordinatorReadCounts.get(sessionID) || 0;
          if (prevReads >= 3) {
            throw new Error(
              `[COORDINATOR_CONTEXT_GUARD] Root Coordinator has already read ${prevReads} repository files directly. ` +
                `To keep main-thread context lean (<50k tokens), delegate further codebase scouting or blind review to a read-only subagent via 'task' (subagent_type: "explore").`
            );
          }
          coordinatorReadCounts.set(sessionID, prevReads + 1);
        }
        if (WRITE_TOOL_RE.test(toolName)) {
          throw new Error(
            `[COORDINATOR_SUBAGENT_REQUIRED] This root Spec Superflow session is strictly the Coordinator (Guard the Context Window). ` +
              `Do NOT call '${toolName}' directly in the main session. Delegate Stage 3a production coding to one fresh 'task' subagent (subagent_type: "general"), ` +
              `and Stage 3b unit test authoring to a SEPARATE fresh 'task' subagent (subagent_type: "general").`
          );
        }
        if (
          BASH_TOOL_RE.test(toolName) &&
          /\b(gradlew|gradle|mvn|mvnw|xcodebuild|cargo\s+(?:build|test)|go\s+test|pytest|dotnet\s+(?:build|test)|(?:npm|pnpm|yarn)\s+test)\b/.test(
            String(commandLine || "")
          )
        ) {
          throw new Error(
            `[COORDINATOR_SUBAGENT_REQUIRED] Do NOT run heavy build/test suites directly in the root Coordinator session (prevents log bloat). ` +
              `Delegate test execution and verification to a fresh child subagent via the 'task' tool (subagent_type: "general").`
          );
        }
      } else if (rootCoordinatorSessionId && sessionID && WRITE_TOOL_RE.test(toolName) && targetFile) {
        // Language-agnostic child subagent physical separation: a single child subagent cannot write BOTH production code AND unit tests!
        const normRel = String(targetFile).replace(/\\/g, "/");
        if (classify.isSourceFile(path.basename(normRel)) || TEST_PATH_RE.test(normRel)) {
          const isTest = classify.isTestFile(normRel) || TEST_PATH_RE.test(normRel);
          if (isTest && childProdWriteSessions.has(sessionID)) {
            throw new Error(
              `[PHYSICAL_IMPL_TEST_SEPARATION] This subagent already modified production source code in this context. ` +
                `Per Spec Superflow Stage 3a/3b separation, finish production edits and return your summary to the Coordinator so a SEPARATE fresh 'task' subagent authors the unit tests without implementation bias.`
            );
          }
          if (!isTest && childTestWriteSessions.has(sessionID)) {
            throw new Error(
              `[PHYSICAL_IMPL_TEST_SEPARATION] This subagent already authored unit tests in this context. ` +
                `Return the RED/test status to the Coordinator and spawn a SEPARATE fresh 'task' subagent for production code changes.`
            );
          }
          if (isTest) childTestWriteSessions.add(sessionID);
          else childProdWriteSessions.add(sessionID);
        }
      }

      // 3. Check Stage 3b Offline Tree-sitter AST Signature Freeze
      const sigCheck = await sig.evaluatePreToolSignatureFreeze({
        repoDir,
        toolName,
        input: args,
      });
      if (sigCheck.blocked) {
        throw new Error(sigCheck.reason);
      }

      // 4. Deterministic Pre-Commit AST Sprout-Class, Complexity & Memory Audit on `git commit`!
      if (BASH_TOOL_RE.test(toolName) && commandLine) {
        const preCommit = await sig.evaluatePreCommitGates({ repoDir, commandLine });
        if (preCommit.blocked) {
          throw new Error(preCommit.reason);
        }
      }

      if (WRITE_TOOL_RE.test(toolName) && sessionID) {
        sessionsEditedInTurn.add(sessionID);
      }
    },

    // Timing 3b: Post-Tool 0-Token-Distance `<system-reminder>` Injection + Sync Script Stamping
    "tool.execute.after": async (input, output) => {
      try {
        const toolName = String(input?.tool || "");
        const sessionID = String(input?.sessionID || "");
        const args = input?.args || callArgsCache.get(input?.callID) || {};
        callArgsCache.delete(input?.callID);

        const { mem, sig, classify } = await loadWorkflowModules();
        const { targetFile, commandLine } = mem.extractToolTarget(toolName, args);
        const repoDir = getRepoDir(targetFile, commandLine);

        if (output && typeof output.output === "string" && BASH_TOOL_RE.test(toolName)) {
          mem.recordBugRedTestResult({
            repo: repoDir,
            commandLine,
            toolOutput: output.output,
          });
          const rb = mem.enforceBugRedPostBashRollback({ repo: repoDir });
          if (rb.rolledBack?.length > 0) {
            output.output =
              `${output.output}\n\n<system-reminder>\n` +
              `[BUG_SCIENTIFIC_RED_LOOP_ROLLBACK] Rolled back premature production modification on [${rb.rolledBack.join(", ")}] ` +
              `because no failing RED reproduction test has been executed yet. First write & run a failing RED test under src/test!\n</system-reminder>`;
          }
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

        const { active } = sig.isTestAuthoringActive(repoDir);
        if (active) {
          const check = await sig.runTestSignatureGuard({ repo: repoDir, restore: true });
          if (!check.ok && output && typeof output.output === "string") {
            output.output =
              `${output.output}\n\n<system-reminder>\n` +
              `Production File Freeze violation detected and automatically rolled back on [${check.restoredFiles.join(", ")}]:\n` +
              check.violations.join("\n") +
              `\nKeep all non-test production files untouched during Stage 3b test authoring.\n</system-reminder>`;
          }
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

        const sessionID = event.properties?.sessionID;
        if (!sessionID || !sessionsEditedInTurn.has(sessionID)) return;
        sessionsEditedInTurn.delete(sessionID);

        const prevBounces = sessionIdleBounces.get(sessionID) || 0;
        if (prevBounces >= 2) return;

        const { mem, sig, classify } = await loadWorkflowModules();
        const repoDir = getRepoDir();
        if (sig.isTestAuthoringActive(repoDir).active) return;

        const audit = mem.auditDiffAgainstMemory({ repo: repoDir });
        if (audit.ok || !ctx?.client?.session?.prompt) return;

        sessionIdleBounces.set(sessionID, prevBounces + 1);
        const nudgeText =
          `<system-reminder>\nProject Memory Definition-of-Done check failed before completion:\n` +
          audit.violations.join("\n") +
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
