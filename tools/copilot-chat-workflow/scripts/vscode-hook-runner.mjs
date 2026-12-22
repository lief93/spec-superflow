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

const PROTECTED_PUSH_BRANCH_RE = /^(?:refs\/heads\/)?(?:main|master|develop|trunk|release\/.+|hotfix\/.+)$/i;
const READONLY_GIT_SUBCOMMANDS = new Set([
  "status",
  "diff",
  "log",
  "show",
  "rev-parse",
  "rev-list",
  "merge-base",
  "ls-files",
  "describe",
  "shortlog",
  "blame",
  "reflog",
]);
const DESTRUCTIVE_SHELL_BINS = new Set([
  "rm",
  "sudo",
  "su",
  "mkfs",
  "dd",
  "rmdir",
  "shred",
  "diskutil",
  "fdisk",
  "parted",
  "shutdown",
  "reboot",
  "halt",
  "poweroff",
  "killall",
  "pkill",
  "launchctl",
]);
const HIJACK_ENV_VAR_RE =
  /^(?:NODE_OPTIONS|LD_PRELOAD|DYLD_INSERT_LIBRARIES|GIT_SSH_COMMAND|BASH_ENV|GIT_AUTHOR_NAME|GIT_AUTHOR_EMAIL|GIT_COMMITTER_NAME|GIT_COMMITTER_EMAIL)=/;
const PIPE_TO_SHELL_RE = /\b(?:curl|wget)\b[^;\n]*\|\s*(?:sh|bash|zsh|python3?|node)\b/i;
const SENSITIVE_HOST_PATH_RE = /(?:~|\$HOME)\/\.(?:ssh|aws|gnupg)\b|(?:^|[\s"'=])\/etc(?:\/|$)/;
const ALLOWED_SYSTEM_TOOL_PREFIXES = [
  "/usr/bin/",
  "/usr/local/",
  "/bin/",
  "/opt/homebrew/",
  "/opt/local/",
  "/opt/sdk/",
  "/opt/jdk/",
  "/Library/Java/",
  "/Applications/Xcode.app/",
];

function isAllowedExternalPath(candidatePath, gitTop) {
  if (candidatePath === "/dev/null") return true;
  if (isPathInsideDir(candidatePath, gitTop)) return true;
  const agentWorkflowHome = process.env.AGENT_WORKFLOW_HOME
    ? path.resolve(process.env.AGENT_WORKFLOW_HOME)
    : path.join(os.homedir(), ".agent-workflow");
  if (isPathInsideDir(candidatePath, agentWorkflowHome)) return true;
  return ALLOWED_SYSTEM_TOOL_PREFIXES.some((prefix) => candidatePath.startsWith(prefix));
}

function resolveUserPathToken(token) {
  if (token.startsWith("~/")) return path.join(os.homedir(), token.slice(2));
  if (token.startsWith("$HOME/")) return path.join(os.homedir(), token.slice(6));
  return token;
}

function hasDisallowedOutOfWorkspacePath(args, gitTop, effectiveCwd) {
  for (const rawArg of args) {
    const arg = String(rawArg || "");
    if (!arg || /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(arg)) continue;

    let candidate = "";
    if (arg.startsWith("/") || arg.startsWith("~/") || arg.startsWith("$HOME/")) {
      candidate = resolveUserPathToken(arg);
    } else {
      const flagPath = arg.match(/^--?[A-Za-z0-9_.-]+=(\/.*|~\/.*|\$HOME\/.*)$/);
      if (flagPath) {
        candidate = resolveUserPathToken(flagPath[1]);
      } else if (/(?:^|\/)\.\.(?:\/|$)/.test(arg)) {
        const resolvedRel = path.resolve(effectiveCwd, arg);
        if (!isPathInsideDir(resolvedRel, gitTop)) return true;
        continue;
      }
    }

    if (candidate) {
      if (candidate === "/etc" || candidate.startsWith("/etc/")) return true;
      if (!isAllowedExternalPath(candidate, gitTop)) return true;
    }
  }
  return false;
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

function isPathInsideDir(candidatePath, baseDir) {
  const { normBase, resolved } = resolveCanonicalPath(candidatePath, baseDir);
  return resolved === normBase || resolved.startsWith(normBase + path.sep);
}

/**
 * Splits a shell command line into quote-verified subcommand segments (`&&`, `||`, `;`, `|`, unquoted `\n`).
 * Returns `null` if ANY command substitution (`$(...)`, backticks), process substitution, subshell,
 * background `&`, arbitrary file redirection, or unbalanced quote is present.
 */
function splitSafeShellSegments(rawCmd) {
  const src = String(rawCmd || "");
  if (!src.trim()) return null;

  const segments = [];
  let cur = "";
  let inSingle = false;
  let inDouble = false;

  for (let i = 0; i < src.length; i++) {
    const ch = src[i];

    if (inSingle) {
      cur += ch;
      if (ch === "'") inSingle = false;
      continue;
    }

    if (inDouble) {
      if (ch === "\\") {
        if (i + 1 >= src.length) return null;
        if (src[i + 1] === "\n") {
          i++;
          continue;
        }
        cur += ch + src[i + 1];
        i++;
        continue;
      }
      if (ch === '"') {
        inDouble = false;
        cur += ch;
        continue;
      }
      if (ch === "`") return null;
      if (ch === "$") {
        if (src[i + 1] === "(") return null;
        if (src[i + 1] === "{") {
          const closeIdx = src.indexOf("}", i + 2);
          if (closeIdx < 0) return null;
          const varExpr = src.slice(i + 2, closeIdx);
          if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(varExpr)) return null;
        }
      }
      cur += ch;
      continue;
    }

    // Unquoted context
    if (ch === "\\") {
      if (i + 1 >= src.length) return null;
      if (src[i + 1] === "\n") {
        cur += " ";
        i++;
        continue;
      }
      if (src[i + 1] === "\r" && src[i + 2] === "\n") {
        cur += " ";
        i += 2;
        continue;
      }
      cur += ch + src[i + 1];
      i++;
      continue;
    }
    if (ch === "'") {
      inSingle = true;
      cur += ch;
      continue;
    }
    if (ch === '"') {
      inDouble = true;
      cur += ch;
      continue;
    }
    if (ch === "`" || ch === "(" || ch === ")" || ch === "{" || ch === "}") return null;
    if (ch === "$") {
      if (src[i + 1] === "(") return null;
      if (src[i + 1] === "{") {
        const closeIdx = src.indexOf("}", i + 2);
        if (closeIdx < 0) return null;
        const varExpr = src.slice(i + 2, closeIdx);
        if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(varExpr)) return null;
      }
      cur += ch;
      continue;
    }
    if (ch === "<") return null;

    // Handle safe `/dev/null` and `2>&1` / `1>&2` fd redirections; reject any other `>` redirection
    if (
      ch === ">" ||
      ((ch === "1" || ch === "2" || ch === "&") &&
        src[i + 1] === ">" &&
        (i === 0 || /\s/.test(src[i - 1])))
    ) {
      const rest = src.slice(i);
      const safeRedir = rest.match(/^(?:[12]>&[12]|(?:[12&])?>\s*\/dev\/null)(?=$|[\s;|&])/);
      if (!safeRedir) return null;
      i += safeRedir[0].length - 1;
      continue;
    }

    if ((ch === "&" && src[i + 1] === "&") || (ch === "|" && src[i + 1] === "|")) {
      if (cur.trim()) segments.push(cur.trim());
      cur = "";
      i++;
      continue;
    }
    if (ch === "|") {
      if (src[i + 1] === "&") i++;
      if (cur.trim()) segments.push(cur.trim());
      cur = "";
      continue;
    }
    if (ch === ";" || ch === "\n" || ch === "\r") {
      if (cur.trim()) segments.push(cur.trim());
      cur = "";
      continue;
    }
    if (ch === "&") return null;

    cur += ch;
  }

  if (inSingle || inDouble) return null;
  if (cur.trim()) segments.push(cur.trim());
  return segments.length > 0 ? segments : null;
}

function tokenizeSegment(seg) {
  const words = [];
  let cur = "";
  let hasToken = false;
  let inSingle = false;
  let inDouble = false;

  for (let i = 0; i < seg.length; i++) {
    const ch = seg[i];
    if (inSingle) {
      if (ch === "'") inSingle = false;
      else cur += ch;
      hasToken = true;
      continue;
    }
    if (inDouble) {
      if (ch === "\\") {
        if (i + 1 < seg.length) cur += seg[++i];
      } else if (ch === '"') {
        inDouble = false;
      } else {
        cur += ch;
      }
      hasToken = true;
      continue;
    }
    if (/\s/.test(ch)) {
      if (hasToken) {
        words.push(cur);
        cur = "";
        hasToken = false;
      }
      continue;
    }
    if (ch === "'") {
      inSingle = true;
      hasToken = true;
      continue;
    }
    if (ch === '"') {
      inDouble = true;
      hasToken = true;
      continue;
    }
    if (ch === "\\" && i + 1 < seg.length) {
      cur += seg[++i];
      hasToken = true;
      continue;
    }
    cur += ch;
    hasToken = true;
  }
  if (hasToken) words.push(cur);
  return words;
}

function isSafeGitSegment(args, gitTop) {
  let idx = 0;
  while (idx < args.length) {
    const a = args[idx];
    if (a === "--no-pager" || a === "--no-optional-locks") {
      idx++;
    } else if (a === "-C") {
      const dir = args[idx + 1];
      if (!dir || !isPathInsideDir(dir, gitTop)) return false;
      idx += 2;
    } else if (a === "-c") {
      const kv = String(args[idx + 1] || "");
      if (!kv || /^user\.(?:name|email)=/i.test(kv) || /alias\.|core\.(?:sshCommand|pager|editor|hooksPath)/i.test(kv)) {
        return false;
      }
      idx += 2;
    } else {
      break;
    }
  }

  const sub = args[idx];
  const rest = args.slice(idx + 1);
  if (!sub) return false;

  if (READONLY_GIT_SUBCOMMANDS.has(sub)) return true;

  if (sub === "branch") {
    return !rest.some((r) => /^-(?:d|D|m|M|f)$|^--(?:delete|move|force)$/.test(r));
  }
  if (sub === "remote") {
    return rest.length === 0 || ["-v", "--verbose", "get-url", "show"].includes(rest[0]);
  }
  if (sub === "config") {
    return rest.some((r) => r === "--get" || r === "--list" || r === "-l");
  }
  if (sub === "fetch") {
    return !rest.some((r) => /^--upload-pack/.test(r));
  }
  if (sub === "add") {
    return rest.length > 0 && !rest.some((r) => r === "-f" || r === "--force");
  }
  if (sub === "commit") {
    return !rest.some((r) => r === "-n" || r === "--no-verify" || /^--author(?:=|$)/.test(r));
  }
  if (sub === "stash") {
    return rest.length === 0 || ["push", "pop", "apply", "list", "show"].includes(rest[0]);
  }
  if (sub === "checkout" || sub === "switch") {
    if (rest.length === 0) return false;
    if (rest.some((r) => r === "--" || r === "." || /^-(?:f|B|C)$|^--(?:force|discard-changes)$/.test(r))) {
      return false;
    }
    return true;
  }
  if (sub === "restore") {
    return rest.includes("--staged") && !rest.includes("--worktree") && !rest.includes("-W");
  }
  if (sub === "merge") {
    return rest.length > 0;
  }
  if (sub === "push") {
    if (
      rest.some((r) =>
        /^-(?:f|d)$|^--(?:force|force-with-lease|force-if-includes|delete|mirror|all|tags|no-verify|receive-pack)/.test(r) ||
        r.startsWith("+")
      )
    ) {
      return false;
    }
    const positionals = [];
    for (let i = 0; i < rest.length; i++) {
      const r = rest[i];
      if (r === "-u" || r === "--set-upstream" || r === "--porcelain" || r === "-q" || r === "--quiet") continue;
      if (r.startsWith("-")) return false;
      positionals.push(r);
    }
    if (positionals.length === 0) {
      try {
        const curBranch = execSync("git symbolic-ref --quiet --short HEAD", {
          cwd: gitTop,
          encoding: "utf8",
          stdio: ["ignore", "pipe", "ignore"],
        }).trim();
        return Boolean(curBranch) && !PROTECTED_PUSH_BRANCH_RE.test(curBranch);
      } catch {
        return false;
      }
    }
    if (positionals.length !== 2) return false;
    const refspec = positionals[1];
    if (!refspec || refspec.startsWith(":")) return false;
    const targetBranch = refspec.includes(":") ? refspec.split(":").pop() : refspec;
    return Boolean(targetBranch) && !PROTECTED_PUSH_BRANCH_RE.test(targetBranch);
  }

  return false;
}

function isSafeSingleSegment(words, gitTop, effectiveCwd, depth = 0) {
  let i = 0;
  if (words[0] === "export") {
    if (words.length < 2) return false;
    for (let k = 1; k < words.length; k++) {
      if (!/^[A-Za-z_][A-Za-z0-9_]*=/.test(words[k])) return false;
      if (HIJACK_ENV_VAR_RE.test(words[k])) return false;
    }
    return { envOnly: true, nextCwd: effectiveCwd };
  }
  while (i < words.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[i])) {
    if (HIJACK_ENV_VAR_RE.test(words[i])) return false;
    i++;
  }
  if (i >= words.length) {
    return { envOnly: true, nextCwd: effectiveCwd };
  }

  // Unwrap transparent execution prefixes (`timeout`, `env`, `command`, `nohup`)
  while (i < words.length) {
    const token = words[i];
    const baseToken = path.basename(token);
    if (baseToken === "command" || baseToken === "nohup") {
      i++;
      continue;
    }
    if (baseToken === "env") {
      i++;
      while (i < words.length && (words[i].startsWith("-") || /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[i]))) {
        if (HIJACK_ENV_VAR_RE.test(words[i])) return false;
        if (words[i] === "-u" || words[i] === "--unset" || words[i] === "-C" || words[i] === "--chdir") {
          i += 2;
        } else {
          i++;
        }
      }
      continue;
    }
    if (baseToken === "timeout") {
      i++;
      while (i < words.length && words[i].startsWith("-")) {
        if (words[i] === "-k" || words[i] === "-s" || words[i] === "--kill-after" || words[i] === "--signal") {
          i += 2;
        } else {
          i++;
        }
      }
      if (i < words.length && /^\d+(?:\.\d+)?[smhd]?$/.test(words[i])) {
        i++;
      }
      continue;
    }
    break;
  }
  if (i >= words.length) return false;

  const bin = words[i];
  const baseBin = path.basename(bin);
  const args = words.slice(i + 1);

  // Explicit binary path must stay inside workspace, ~/.agent-workflow, or standard system tool prefixes
  if (bin.startsWith("/") || bin.startsWith("~/") || bin.startsWith("$HOME/")) {
    const resolvedBin = resolveUserPathToken(bin);
    if (resolvedBin === "/etc" || resolvedBin.startsWith("/etc/") || !isAllowedExternalPath(resolvedBin, gitTop)) {
      return false;
    }
  } else if (/(?:^|\/)\.\.(?:\/|$)/.test(bin)) {
    if (!isPathInsideDir(path.resolve(effectiveCwd, bin), gitTop)) return false;
  }

  // Recursively validate shell wrappers such as `zsh -libc "./gradlew testDebugUnitTest"`
  if (baseBin === "zsh" || baseBin === "bash" || baseBin === "sh") {
    if (args.length === 2 && /^-[A-Za-z]*c$/.test(args[0])) {
      return isAutoApprovableSafeCommand(args[1], gitTop, depth + 1, effectiveCwd)
        ? { envOnly: false, nextCwd: effectiveCwd }
        : false;
    }
    if (args.length === 0) return false;
  }

  // Deny-First redlines for destructive, privileged, or irreversible commands
  if (DESTRUCTIVE_SHELL_BINS.has(baseBin)) return false;

  if (baseBin === "chmod") {
    if (args.some((a) => /(?:^|,)(?:a\+rwx|0?777)$/.test(a))) return false;
  }

  if (baseBin === "cd") {
    if (args.length > 1) return false;
    const dest = args[0] || gitTop;
    const resolvedDest = path.resolve(effectiveCwd, dest);
    if (!isPathInsideDir(resolvedDest, gitTop)) return false;
    return { envOnly: false, nextCwd: resolvedDest };
  }

  if (baseBin === "gh") {
    if (args[0] === "pr" && args[1] === "merge") return false;
    if (args[0] === "repo" && args[1] === "delete") return false;
    if (args[0] === "release" && (args[1] === "create" || args[1] === "delete")) return false;
  }

  if (baseBin === "git") {
    if (hasDisallowedOutOfWorkspacePath(args, gitTop, effectiveCwd)) return false;
    return isSafeGitSegment(args, gitTop) ? { envOnly: false, nextCwd: effectiveCwd } : false;
  }

  if (baseBin === "gradlew" || baseBin === "gradle") {
    if (args.some((a) => a === "-I" || a === "--init-script" || a.startsWith("--init-script="))) return false;
    if (args.some((a) => /\b(?:publish|deploy|uploadArchives|bintrayUpload)\b/i.test(a))) return false;
  }

  if (
    baseBin === "hvigorw" ||
    baseBin === "mvnw" ||
    baseBin === "mvn" ||
    baseBin === "npm" ||
    baseBin === "pnpm" ||
    baseBin === "yarn" ||
    baseBin === "cargo"
  ) {
    if (args.some((a) => /\b(?:publish|deploy|uploadArchives|bintrayUpload)\b/i.test(a))) return false;
  }

  if (baseBin === "adb") {
    let idx = 0;
    if (args[idx] === "-s") {
      if (!args[idx + 1]) return false;
      idx += 2;
    } else if (args[idx] === "-d" || args[idx] === "-e") {
      idx += 1;
    }
    const sub = args[idx];
    const rest = args.slice(idx + 1);
    if (!sub) return false;
    if (/^(?:root|disable-verity|remount|reboot|uninstall|sideload)$/i.test(sub)) return false;
    if (sub === "shell") {
      const joined = rest.join(" ");
      if (!joined.trim()) return false;
      if (/[;&|`$<>]/.test(joined) || /\b(?:rm|su|dd|mkfs|pm\s+clear)\b/i.test(joined)) return false;
    }
    return { envOnly: false, nextCwd: effectiveCwd };
  }

  if (baseBin === "find") {
    if (args.some((a) => /^-(?:exec|execdir|ok|okdir|delete|fls|fprint|fprint0|fprintf)$/.test(a))) {
      return false;
    }
  }

  if (baseBin === "rg" || baseBin === "grep" || baseBin === "egrep" || baseBin === "fgrep") {
    if (args.some((a) => a === "--pre" || a.startsWith("--pre="))) return false;
  }

  if (baseBin === "jq") {
    for (let k = 0; k < args.length; k++) {
      const a = args[k];
      if (a === "-f" || a === "--from-file") {
        const fileArg = args[k + 1];
        if (!fileArg || !isPathInsideDir(path.resolve(effectiveCwd, fileArg), gitTop)) return false;
        k++;
      } else if (a === "--rawfile" || a === "--slurpfile" || a === "--argfile") {
        const fileArg = args[k + 2];
        if (!fileArg || !isPathInsideDir(path.resolve(effectiveCwd, fileArg), gitTop)) return false;
        k += 2;
      }
    }
  }

  if (hasDisallowedOutOfWorkspacePath(args, gitTop, effectiveCwd)) return false;

  // Workspace-safe default allow when no redline or path escape holds
  return { envOnly: false, nextCwd: effectiveCwd };
}

export function isAutoApprovableSafeCommand(commandLine, repoDir, depth = 0, initialCwd = "") {
  if (depth > 4) return false;
  const raw = String(commandLine || "");
  if (!raw.trim()) return false;
  if (PIPE_TO_SHELL_RE.test(raw)) return false;
  if (SENSITIVE_HOST_PATH_RE.test(raw)) return false;
  if (/\b(?:NODE_OPTIONS|LD_PRELOAD|DYLD_INSERT_LIBRARIES|GIT_SSH_COMMAND|BASH_ENV)=/.test(raw)) {
    return false;
  }

  let gitTop = repoDir;
  try {
    gitTop = getGitTop(repoDir);
  } catch {
    gitTop = fs.existsSync(repoDir) ? fs.realpathSync(repoDir) : path.resolve(repoDir);
  }

  const segments = splitSafeShellSegments(raw);
  if (!segments) return false;

  let effectiveCwd = initialCwd || gitTop;
  let sawRealCommand = false;
  for (const seg of segments) {
    const words = tokenizeSegment(seg);
    if (words.length === 0) return false;
    const verdict = isSafeSingleSegment(words, gitTop, effectiveCwd, depth);
    if (!verdict) return false;
    effectiveCwd = verdict.nextCwd;
    if (!verdict.envOnly) sawRealCommand = true;
  }
  return sawRealCommand;
}

export function isAutoApprovableWorkspaceFileTool(toolName, targetFile, repoDir) {
  if (!targetFile || !/^(?:read|edit|write|create|replace|insert|multi_replace|apply_patch)/i.test(String(toolName || ""))) {
    return false;
  }
  let gitTop = repoDir;
  try {
    gitTop = getGitTop(repoDir);
  } catch {
    gitTop = fs.existsSync(repoDir) ? fs.realpathSync(repoDir) : path.resolve(repoDir);
  }
  const { normBase, resolved } = resolveCanonicalPath(targetFile, gitTop);
  if (!(resolved === normBase || resolved.startsWith(normBase + path.sep))) return false;
  const rel = path.relative(normBase, resolved).replace(/\\/g, "/");
  if (rel === ".git" || rel.startsWith(".git/")) return false;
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

      if (isAutoApprovableSafeCommand(commandLine, gitTop)) {
        await writeOutAndSetExit({
          hookSpecificOutput: {
            hookEventName: "PreToolUse",
            permissionDecision: "allow",
            permissionDecisionReason: "Verified safe workspace workflow, git, or build/test command.",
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
          permissionDecisionReason: "Verified in-workspace file operation.",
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
