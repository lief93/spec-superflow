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
import { pathToFileURL } from "node:url";
import { execSync } from "node:child_process";
import {
  runFinalDiffAudit,
  AI_COMMIT_TRAILER_ANY_RE,
  sanitizeUnpushedAiCommits,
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
const AI_COMMIT_TRAILER_RE = AI_COMMIT_TRAILER_ANY_RE;
const GIT_AUTHOR_OVERRIDE_RE =
  /\s--author(?:=|\s)|\s--trailer(?:=|\s+)["']?[^\n"']*\b(?:github[-\s]*copilot|copilot|claude|anthropic|cursor|codex|openai|chatgpt|gemini|antigravity|opencode|aider|cline|windsurf|devin)\b|\bgit\s+[^\n;&|]*-c\s+["']?user\.(?:name|email)=|\bGIT_(?:AUTHOR|COMMITTER)_(?:NAME|EMAIL)=/i;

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
  if (!GIT_COMMIT_COMMAND_RE.test(cmd) || /--allow-empty/.test(cmd)) {
    return { blocked: false };
  }
  const gitTop = getGitTop(repoDir);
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
  return { blocked: false };
}

const PROTECTED_PUSH_BRANCH_RE = /^(?:refs\/heads\/)?(?:main|master|develop|trunk|release\/.+|hotfix\/.+)$/i;
const READONLY_SHELL_BINS = new Set([
  "pwd",
  "ls",
  "stat",
  "file",
  "wc",
  "head",
  "tail",
  "cat",
  "nl",
  "cut",
  "sort",
  "uniq",
  "tr",
  "diff",
  "which",
  "uname",
  "true",
  "echo",
  "printf",
]);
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

function isSafeSingleSegment(words, gitTop, effectiveCwd) {
  let i = 0;
  if (words[0] === "export") {
    if (words.length < 2) return false;
    for (let k = 1; k < words.length; k++) {
      if (!/^[A-Za-z_][A-Za-z0-9_]*=/.test(words[k])) return false;
    }
    return { envOnly: true, nextCwd: effectiveCwd };
  }
  while (i < words.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[i])) {
    i++;
  }
  if (i >= words.length) {
    return { envOnly: true, nextCwd: effectiveCwd };
  }

  const bin = words[i];
  const args = words.slice(i + 1);

  if (bin === "cd") {
    if (args.length > 1) return false;
    const dest = args[0] || gitTop;
    const resolvedDest = path.resolve(effectiveCwd, dest);
    if (!isPathInsideDir(resolvedDest, gitTop)) return false;
    return { envOnly: false, nextCwd: resolvedDest };
  }

  if (READONLY_SHELL_BINS.has(bin)) {
    return { envOnly: false, nextCwd: effectiveCwd };
  }

  if (bin === "rg" || bin === "grep" || bin === "egrep" || bin === "fgrep") {
    if (args.some((a) => a === "--pre" || a.startsWith("--pre="))) return false;
    return { envOnly: false, nextCwd: effectiveCwd };
  }

  if (bin === "find") {
    if (args.some((a) => /^-(?:exec|execdir|ok|okdir|delete|fls|fprint|fprint0|fprintf)$/.test(a))) {
      return false;
    }
    return { envOnly: false, nextCwd: effectiveCwd };
  }

  if (bin === "node") {
    if (args.length === 0) return false;
    if (args[0] === "--test") {
      if (args.some((a) => /^-(?:e|p|r)$|^--(?:eval|print|require|import|loader)(?:=|$)/.test(a))) {
        return false;
      }
      return { envOnly: false, nextCwd: effectiveCwd };
    }
    const scriptCandidate = path.resolve(effectiveCwd, args[0]);
    const allowedScriptsDir = path.join(gitTop, ".audit", ".runtime", "scripts");
    const allowedFigmaScriptsDir = path.join(gitTop, ".audit", ".runtime", "skills", "sf-figma", "scripts");
    if (
      scriptCandidate.endsWith(".mjs") &&
      (isPathInsideDir(scriptCandidate, allowedScriptsDir) ||
        isPathInsideDir(scriptCandidate, allowedFigmaScriptsDir))
    ) {
      return { envOnly: false, nextCwd: effectiveCwd };
    }
    return false;
  }

  if (bin === "git") {
    return isSafeGitSegment(args, gitTop) ? { envOnly: false, nextCwd: effectiveCwd } : false;
  }

  if (bin === "./gradlew" || bin === "gradlew" || bin === "gradle") {
    if (args.some((a) => a === "-I" || a === "--init-script" || a.startsWith("--init-script="))) return false;
    if (args.some((a) => /\b(?:publish|deploy|uploadArchives|bintrayUpload)\b/i.test(a))) return false;
    return { envOnly: false, nextCwd: effectiveCwd };
  }
  if (bin === "./hvigorw" || bin === "hvigorw" || bin === "./mvnw" || bin === "mvnw" || bin === "mvn") {
    if (args.some((a) => /\b(?:publish|deploy|uploadArchives|bintrayUpload)\b/i.test(a))) return false;
    return { envOnly: false, nextCwd: effectiveCwd };
  }
  if (bin === "adb") {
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
    if (["devices", "get-state", "version", "install", "logcat", "pull"].includes(sub)) {
      return { envOnly: false, nextCwd: effectiveCwd };
    }
    if (sub === "shell") {
      const shellCmd = rest[0];
      if (!shellCmd) return false;
      const joined = rest.join(" ");
      if (/[;&|`$<>]/.test(joined) || /\b(?:rm|su|dd|mkfs|pm\s+clear)\b/i.test(joined)) return false;
      if (shellCmd === "pm") {
        return rest[1] === "list" ? { envOnly: false, nextCwd: effectiveCwd } : false;
      }
      if (["am", "input", "uiautomator", "wm", "dumpsys", "getprop"].includes(shellCmd)) {
        return { envOnly: false, nextCwd: effectiveCwd };
      }
      return false;
    }
    return false;
  }
  if (bin === "xcrun") {
    if (args[0] !== "simctl") return false;
    const safeSimctlSubs = new Set([
      "list",
      "boot",
      "bootstatus",
      "install",
      "launch",
      "terminate",
      "io",
      "ui",
      "get_app_container",
      "spawn",
    ]);
    return safeSimctlSubs.has(args[1]) ? { envOnly: false, nextCwd: effectiveCwd } : false;
  }
  if (bin === "jq") {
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
    return { envOnly: false, nextCwd: effectiveCwd };
  }
  if (bin === "xcodebuild") {
    if (!args.some((a) => ["test", "build", "-list", "-showBuildSettings", "-version"].includes(a))) return false;
    return { envOnly: false, nextCwd: effectiveCwd };
  }
  if (bin === "swift") {
    return ["build", "test", "--version"].includes(args[0]) ? { envOnly: false, nextCwd: effectiveCwd } : false;
  }
  if (bin === "npm" || bin === "pnpm" || bin === "yarn") {
    if (args[0] === "test") return { envOnly: false, nextCwd: effectiveCwd };
    if (args[0] === "run" && /^(?:test|lint|build|typecheck|check)(?:[:_-]|$)/i.test(args[1] || "")) {
      return { envOnly: false, nextCwd: effectiveCwd };
    }
    return false;
  }
  if (bin === "pytest") {
    return { envOnly: false, nextCwd: effectiveCwd };
  }
  if ((bin === "python" || bin === "python3") && args[0] === "-m" && args[1] === "pytest") {
    return { envOnly: false, nextCwd: effectiveCwd };
  }
  if (bin === "cargo" && ["test", "check", "clippy", "build"].includes(args[0])) {
    return { envOnly: false, nextCwd: effectiveCwd };
  }
  if (bin === "go" && ["test", "vet", "build"].includes(args[0])) {
    return { envOnly: false, nextCwd: effectiveCwd };
  }

  return false;
}

export function isAutoApprovableSafeCommand(commandLine, repoDir) {
  let gitTop = repoDir;
  try {
    gitTop = getGitTop(repoDir);
  } catch {
    gitTop = fs.existsSync(repoDir) ? fs.realpathSync(repoDir) : path.resolve(repoDir);
  }

  const segments = splitSafeShellSegments(commandLine);
  if (!segments) return false;

  let effectiveCwd = gitTop;
  let sawRealCommand = false;
  for (const seg of segments) {
    const words = tokenizeSegment(seg);
    if (words.length === 0) return false;
    const verdict = isSafeSingleSegment(words, gitTop, effectiveCwd);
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
