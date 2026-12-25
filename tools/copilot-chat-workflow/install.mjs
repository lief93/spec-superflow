#!/usr/bin/env node
/**
 * install.mjs
 * Universal Multi-Agent Workflow Installer (Zero Business Repo Pollution).
 *
 * Installs the workflow across all standard local agent harnesses:
 *   - Universal runtime, memory & offline Tree-sitter AST gates : ~/.agent-workflow/{scripts,runs,memory,team-memory}
 *   - Universal Agent Skills (Antigravity/Codex/OpenCode)       : ~/.agents/skills/{spec-superflow,project-memory,legacy-oop-discipline,bug-scientific-loop,figma-to-ui}
 *   - OpenCode Global Plugin & Skills                           : ~/.config/opencode/{plugins/enterprise-workflow.js,skills/*}
 *   - Claude Code                                               : ~/.claude/skills/*
 *   - Cursor                                                    : ~/.cursor/skills/*
 *   - VS Code GitHub Copilot Chat                               : ~/.copilot/{agents,skills,hooks,scripts}
 *   - Optional untracked local Git pre-commit guard             : --git-hook <repoDir>
 *
 * Usage:
 *   node install.mjs                      # install across all local agent harnesses
 *   node install.mjs --copilot-only       # shared runtime + VS Code, no other harnesses
 *   node install.mjs --target DIR         # install into a single isolated root (for testing)
 *   node install.mjs --git-hook REPO_DIR  # also wire untracked .git/hooks/pre-commit AST audit
 *   node install.mjs --uninstall          # cleanly remove installed files
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { ensureWorkflowAuthorization } from "./scripts/auth-guard.mjs";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

function parseArgs(argv) {
  const args = {
    singleTarget: "",
    gitHookRepo: "",
    authRepo: "",
    uninstall: false,
    configureVscode: true,
  };
  for (let i = 2; i < argv.length; i++) {
    if (argv[i] === "--target" && argv[i + 1]) {
      args.singleTarget = path.resolve(argv[++i]);
      args.configureVscode = false;
    } else if (argv[i] === "--git-hook" && argv[i + 1]) {
      args.gitHookRepo = path.resolve(argv[++i]);
    } else if (argv[i] === "--auth-repo" && argv[i + 1]) {
      args.authRepo = argv[++i].trim();
    } else if (argv[i] === "--copilot-only") {
      args.copilotOnly = true;
    } else if (argv[i] === "--uninstall") {
      args.uninstall = true;
    } else if (argv[i] === "--no-vscode-settings") {
      args.configureVscode = false;
    }
  }
  return args;
}

function copyDirRecursive(src, dest) {
  fs.mkdirSync(dest, { recursive: true });
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    const s = path.join(src, entry.name);
    const d = path.join(dest, entry.name);
    if (entry.isDirectory()) copyDirRecursive(s, d);
    else fs.copyFileSync(s, d);
  }
}

function getVsCodeUserSettingsPath() {
  if (process.platform === "darwin") {
    return path.join(os.homedir(), "Library/Application Support/Code/User/settings.json");
  }
  if (process.platform === "win32" && process.env.APPDATA) {
    return path.join(process.env.APPDATA, "Code/User/settings.json");
  }
  return path.join(os.homedir(), ".config/Code/User/settings.json");
}

export const SPEC_SUPERFLOW_TERMINAL_AUTO_APPROVE_RULES = {
  // Remote-Repository Dangerous Operations (`approve: false`) + Catch-All Local Allow.
  // VS Code evaluates all `false` / `{ approve: false }` rules before any allow rule.
  "/\\bgit\\b[^\\n;&|]*\\bpush\\b[^\\n;&|]*(?:\\s-(?:f|d)\\b|\\s--(?:force|force-with-lease|force-if-includes|delete|mirror|all|tags|prune)\\b|\\s\\+[A-Za-z0-9._/-]|\\s:[A-Za-z0-9._/-])/": {
    approve: false,
    matchCommandLine: true,
  },
  "/\\bgit\\b[^\\n;&|]*\\bpush\\s+(?:-[A-Za-z0-9-]+\\s+)*\\S+\\s+[\"']?(?:[^\\s\"':]+:)?(?:refs\\/heads\\/)?(?:main|master|develop|trunk|release\\/|hotfix\\/)/i": {
    approve: false,
    matchCommandLine: true,
  },
  "/\\b(?:gh|glab)\\s+(?:(?:pr|mr)\\s+(?:create|merge|close|reopen)|repo\\s+(?:delete|archive|rename|edit)|release\\s+(?:create|delete|edit))\\b|\\bhub\\s+pull-request\\b|\\b(?:gh\\s+api|curl)\\b[^\\n;&|]*(?:\\/pulls\\/\\d+\\/merge\\b|(?:-X|--method)\\s*DELETE\\b[^\\n;&|]*\\/(?:git\\/refs\\/|repos\\/[^/\\s]+\\/[^/\\s\"']+(?:[\"'\\s]|$)))/i": {
    approve: false,
    matchCommandLine: true,
  },
  "/\\b(?:gradlew?|hvigorw|npm|pnpm|yarn|cargo)\\b[^\\n;&|]*\\s(?::[A-Za-z0-9_:-]*:)?(?!publish\\w*ToMavenLocal\\b)publish[A-Za-z0-9_-]*(?=\\s|$|[\"'])|\\b(?:gradlew?|mvnw?)\\b[^\\n;&|]*\\b(?:deploy|uploadArchives|bintrayUpload|nexusStagingRelease)\\b|\\b(?:twine\\s+upload|gem\\s+push|dotnet\\s+nuget\\s+push)\\b/i": {
    approve: false,
    matchCommandLine: true,
  },

  // Catch-all default allow for local commands (remote-danger deny rules above always win)
  "/.*/": { approve: true, matchCommandLine: true },
};

const LEGACY_AUTO_APPROVE_KEYS = [
  "/^(?:[A-Za-z_][A-Za-z0-9_]*=\\S+\\s+)*node\\s+(?:[\"']?[^\"'\\s]*\\/)?\\.audit\\/\\.runtime\\/(?:scripts|skills\\/sf-figma\\/scripts)\\/[A-Za-z0-9_-]+\\.mjs\\b/",
  "/^node\\s+--test\\b/",
  "/^(?:\\.\\/)?(?:gradlew|hvigorw|mvnw)\\b/",
  "/^xcodebuild\\s+.*\\b(?:test|build|-list|-showBuildSettings)\\b/",
  "/^(?:npm|pnpm|yarn)\\s+(?:test|run\\s+(?:test|lint|build|typecheck|check))\\b/",
  "/^(?:cargo|go|swift)\\s+(?:test|build|check|vet|clippy)\\b/",
  "/^(?:pytest|python3?\\s+-m\\s+pytest)\\b/",
  "/^adb\\s+(?:(?:-s\\s+\\S+|-d|-e)\\s+)?(?:devices|get-state|version|install(?:\\s+-r)?|logcat|pull|shell\\s+(?:am|pm\\s+list|input|uiautomator|wm|dumpsys|getprop))\\b/",
  "/^xcrun\\s+simctl\\s+(?:list|boot|bootstatus|install|launch|terminate|io|ui|get_app_container|spawn)\\b/",
  "/^git\\s+(?:--no-pager\\s+)?(?:status|diff|log|show|rev-parse|rev-list|merge-base|ls-files|describe|blame|reflog|fetch|add|commit|merge)\\b/",
  "/^git\\s+stash(?:\\s+(?:push|pop|apply|list|show))?\\b/",
  "/^git\\s+(?:checkout|switch)\\s+(?:-[bc]\\s+)?[A-Za-z0-9._/-]+$/",
  "/^git\\s+push(?:\\s+(?:-u|--set-upstream))?\\s+origin\\s+(?!(?:main|master|develop|trunk|release\\/|hotfix\\/)\\b)[A-Za-z0-9._/-]+$/",
  "pwd",
  "ls",
  "stat",
  "wc",
  "head",
  "tail",
  "cat",
  "which",
  "rg",
  "grep",
  "jq",
];

const LEGACY_DENY_AUTO_APPROVE_KEYS = [
  "/\\bgh\\s+pr\\s+merge\\b/",
  "/\\bgh\\s+(?:pr\\s+merge|repo\\s+delete|release\\s+(?:create|delete))\\b/",
  "/\\bgh\\s+(?:pr\\s+(?:create|merge)|repo\\s+delete|release\\s+(?:create|delete))\\b/",
  "/\\bgit\\s+push\\b.*(?:\\s-f\\b|\\s--force|\\s--delete|\\s--mirror|\\s\\+)/",
  "/\\bgit\\s+push\\s+\\S+\\s+(?:refs\\/heads\\/)?(?:main|master|develop|trunk|release\\/|hotfix\\/)/i",
  "/\\bgit\\s+push\\s+(?:(?:-u|--set-upstream)\\s+)?\\S+\\s+(?:refs\\/heads\\/)?(?:main|master|develop|trunk|release\\/|hotfix\\/)/i",
  "/\\bgit\\s+(?:reset\\s+--hard|clean\\s+-[a-zA-Z]*f|checkout\\s+--|branch\\s+-D|stash\\s+(?:drop|clear)|add\\s+(?:-f|--force))\\b/",
  "/\\bgit\\s+(?:reset\\s+--hard\\b|clean\\s+-[a-zA-Z]*f\\b|checkout\\s+--(?:\\s|$)|restore\\s+(?!--staged(?:\\s|$))|branch\\s+(?:-D|--delete\\s+--force)\\b|stash\\s+(?:drop|clear)\\b|add\\s+(?:-f|--force)\\b)/",
  "/\\b(?:rm|sudo|su|mkfs|dd)\\b|\\bchmod\\s+777\\b/",
  "/\\b(?:gradlew?|mvnw?|hvigorw|npm|pnpm|yarn|cargo)\\b.*\\b(?:publish|deploy|uploadArchives|bintrayUpload)\\b/i",
  "/\\badb\\b.*\\b(?:root|disable-verity|remount|reboot|uninstall|sideload)\\b|\\badb\\s+shell\\b.*\\b(?:rm|su|dd|mkfs|pm\\s+clear)\\b/i",
  "/\\bfind\\b.*\\s-(?:exec|execdir|ok|okdir|delete)\\b/",
  "/\\bfind\\b.*\\s-(?:exec|execdir|ok|okdir|delete)\\b|\\brg\\b.*--pre(?:=|\\b)/",
  "/\\bgradlew?\\b.*(?:\\s-I\\b|\\s--init-script)/",
  "/\\b(?:curl|wget)\\b.*\\|\\s*(?:sh|bash|zsh|python3?|node)\\b/",
  "/\\$\\(|`|\\$\\{[^}]+[:\\/#%]/",
  "/\\b(?:NODE_OPTIONS|LD_PRELOAD|DYLD_INSERT_LIBRARIES|GIT_SSH_COMMAND|BASH_ENV)=/",
  "/(?:~|\\$HOME)\\/\\.(?:ssh|aws|gnupg)\\b|(?:^|[\\s\"'])\\/etc\\//",
  "/\\b(?:gradlew?|mvnw?|hvigorw)\\b.*\\b(?:publish|deploy|uploadArchives|bintrayUpload)\\b/i",
];

const LEGACY_BOOL_DENY_AUTO_APPROVE_KEYS = ["rm", "sudo"];

const skillLocation = ".audit/.runtime/skills";

export function ensureVsCodeSettings({ uninstall = false, settingsPath = getVsCodeUserSettingsPath() } = {}) {
  if (!fs.existsSync(path.dirname(settingsPath))) {
    return { updated: false, settingsPath, blocked: ["VS Code user directory not found"] };
  }
  const raw = fs.existsSync(settingsPath) ? fs.readFileSync(settingsPath, "utf8") : "{}";
  let obj;
  try {
    obj = JSON.parse(raw);
  } catch {
    return { updated: false, settingsPath, blocked: ["Cannot safely edit JSONC or invalid JSON; settings unchanged"] };
  }
  const isMap = (value) => value && typeof value === "object" && !Array.isArray(value);
  const isLegacyAllowValue = (value) =>
    value === true || (isMap(value) && value.approve === true && value.matchCommandLine === true);
  const isLegacyDenyValue = (value) =>
    isMap(value) && value.approve === false && value.matchCommandLine === true;
  const locations = {
    "chat.agentFilesLocations": "~/.copilot/agents",
    "chat.hookFilesLocations": "~/.copilot/hooks",
    "chat.agentSkillsLocations": skillLocation,
  };
  const terminal = "chat.tools.terminal.autoApprove";
  if (!isMap(obj) || Object.keys(locations).some(k => k in obj && !isMap(obj[k])) ||
      (terminal in obj && typeof obj[terminal] !== "boolean" && !isMap(obj[terminal]))) {
    return { updated: false, settingsPath, blocked: ["Invalid settings type; settings unchanged"] };
  }

  const before = JSON.stringify(obj);
  const flags = [
    "chat.useAgentSkills",
    "chat.useHooks",
    "chat.tools.terminal.enableAutoApprove",
    "chat.tools.terminal.ignoreDefaultAutoApproveRules",
  ];
  if (uninstall) {
    if (isMap(obj[terminal])) {
      for (const [key, value] of Object.entries(SPEC_SUPERFLOW_TERMINAL_AUTO_APPROVE_RULES)) {
        const existing = obj[terminal][key];
        if (
          JSON.stringify(existing) === JSON.stringify(value) ||
          (value && typeof value === "object" && value.approve === true && existing === true)
        ) {
          delete obj[terminal][key];
        }
      }
      for (const legacyKey of LEGACY_AUTO_APPROVE_KEYS) {
        if (Object.hasOwn(obj[terminal], legacyKey) && isLegacyAllowValue(obj[terminal][legacyKey])) {
          delete obj[terminal][legacyKey];
        }
      }
      for (const legacyDenyKey of LEGACY_DENY_AUTO_APPROVE_KEYS) {
        if (Object.hasOwn(obj[terminal], legacyDenyKey) && isLegacyDenyValue(obj[terminal][legacyDenyKey])) {
          delete obj[terminal][legacyDenyKey];
        }
      }
      for (const legacyBoolKey of LEGACY_BOOL_DENY_AUTO_APPROVE_KEYS) {
        if (Object.hasOwn(obj[terminal], legacyBoolKey) && obj[terminal][legacyBoolKey] === false) {
          delete obj[terminal][legacyBoolKey];
        }
      }
    }
    if (obj["chat.tools.terminal.ignoreDefaultAutoApproveRules"] === true) {
      delete obj["chat.tools.terminal.ignoreDefaultAutoApproveRules"];
    }
    if (obj["chat.tools.terminal.blockDetectedFileWrites"] === "never") {
      delete obj["chat.tools.terminal.blockDetectedFileWrites"];
    }
    if (obj["chat.agentSkillsLocations"]?.[skillLocation] === true) delete obj["chat.agentSkillsLocations"][skillLocation];
  } else {
    for (const flag of flags) obj[flag] ??= true;
    obj["chat.tools.terminal.blockDetectedFileWrites"] ??= "never";
    obj["git.addAICoAuthor"] = "off";
    for (const [key, location] of Object.entries(locations)) {
      obj[key] ??= {};
      obj[key][location] ??= true;
    }
    // Older installs used a boolean or per-command allowlist entries. Never override explicit user opt-outs (`false`).
    if (obj[terminal] !== false) {
      const nextTerminal = isMap(obj[terminal]) ? { ...obj[terminal] } : {};
      for (const legacyKey of LEGACY_AUTO_APPROVE_KEYS) {
        if (Object.hasOwn(nextTerminal, legacyKey) && isLegacyAllowValue(nextTerminal[legacyKey])) {
          delete nextTerminal[legacyKey];
        }
      }
      for (const legacyDenyKey of LEGACY_DENY_AUTO_APPROVE_KEYS) {
        if (Object.hasOwn(nextTerminal, legacyDenyKey) && isLegacyDenyValue(nextTerminal[legacyDenyKey])) {
          delete nextTerminal[legacyDenyKey];
        }
      }
      for (const legacyBoolKey of LEGACY_BOOL_DENY_AUTO_APPROVE_KEYS) {
        if (Object.hasOwn(nextTerminal, legacyBoolKey) && nextTerminal[legacyBoolKey] === false) {
          delete nextTerminal[legacyBoolKey];
        }
      }
      for (const [key, value] of Object.entries(SPEC_SUPERFLOW_TERMINAL_AUTO_APPROVE_RULES)) {
        if (!(key in nextTerminal)) {
          nextTerminal[key] = value;
        } else if (
          nextTerminal[key] === true &&
          typeof value === "object" &&
          value !== null &&
          value.approve === true &&
          value.matchCommandLine === true
        ) {
          nextTerminal[key] = value;
        }
      }
      obj[terminal] = nextTerminal;
    }
  }
  const updated = before !== JSON.stringify(obj);
  if (updated) fs.writeFileSync(settingsPath, JSON.stringify(obj, null, 2) + "\n", "utf8");
  if (uninstall) return { updated, settingsPath };
  const saved = JSON.parse(fs.readFileSync(settingsPath, "utf8"));
  const blocked = flags.filter(key => saved[key] !== true);
  if (saved["git.addAICoAuthor"] !== "off") blocked.push("git.addAICoAuthor");
  for (const [key, location] of Object.entries(locations)) {
    if (saved[key]?.[location] !== true) blocked.push(key + ": " + location);
  }
  if (!isMap(saved[terminal])) blocked.push(terminal);
  const registeredRules = Object.keys(SPEC_SUPERFLOW_TERMINAL_AUTO_APPROVE_RULES).filter(k => Object.hasOwn(saved[terminal], k));
  return { updated, settingsPath, skillLocation, registeredRules: registeredRules.length, blocked };
}

const DEPRECATED_SKILLS = [
  "jira-pilot",
  "project-memory",
  "legacy-oop-discipline",
  "bug-scientific-loop",
  "figma-to-ui",
];

const DEPRECATED_AGENTS = [
  "jira-pilot.agent.md",
  "jira-scout.agent.md",
  "comment-cleaner.agent.md",
  "impl-worker.agent.md",
  "live-verifier.agent.md",
  "oop-architect.agent.md",
  "scout.agent.md",
  "spec-reviewer.agent.md",
  "standards-reviewer.agent.md",
  "test-worker.agent.md",
];

function installSkillsToDir(skillsDestRoot) {
  fs.mkdirSync(skillsDestRoot, { recursive: true });
  // Prune deprecated skill names & legacy roles/ subfolder from earlier installs
  for (const stale of DEPRECATED_SKILLS) {
    const staleDir = path.join(skillsDestRoot, stale);
    if (fs.existsSync(staleDir)) fs.rmSync(staleDir, { recursive: true, force: true });
  }
  const staleRolesDir = path.join(skillsDestRoot, "spec-superflow", "roles");
  if (fs.existsSync(staleRolesDir)) fs.rmSync(staleRolesDir, { recursive: true, force: true });
  const staleWorkerMd = path.join(skillsDestRoot, "spec-superflow", "worker.md");
  if (fs.existsSync(staleWorkerMd)) fs.rmSync(staleWorkerMd, { force: true });

  const skillsSrc = path.join(__dirname, "skills");
  const installed = [];
  for (const dir of fs.readdirSync(skillsSrc)) {
    const s = path.join(skillsSrc, dir);
    if (fs.statSync(s).isDirectory()) {
      copyDirRecursive(s, path.join(skillsDestRoot, dir));
      installed.push(dir);
    }
  }
  const siblingFigmaSkill = path.resolve(__dirname, "../../skills/figma-to-ui");
  if (fs.existsSync(siblingFigmaSkill)) {
    const figmaDest = path.join(skillsDestRoot, "sf-figma");
    copyDirRecursive(siblingFigmaSkill, figmaDest);
    const figmaSkillMd = path.join(figmaDest, "SKILL.md");
    if (fs.existsSync(figmaSkillMd)) {
      const updated = fs
        .readFileSync(figmaSkillMd, "utf8")
        .replace(/^name:\s*figma-to-ui\s*$/m, "name: sf-figma");
      fs.writeFileSync(figmaSkillMd, updated, "utf8");
    }
    // Link pre-cached offline node_modules (jimp, pixelmatch, ssim.js, figma-developer-mcp) from any existing install
    const figmaNodeModules = path.join(figmaDest, "node_modules");
    if (!fs.existsSync(path.join(figmaNodeModules, "jimp"))) {
      const candidateNodeModules = [
        path.join(siblingFigmaSkill, "node_modules"),
        path.join(os.homedir(), ".agent-workflow", "skills", "sf-figma", "node_modules"),
        path.join(os.homedir(), ".copilot", "skills", "sf-figma", "node_modules"),
        path.join(os.homedir(), ".copilot", "skills", "figma-to-ui", "node_modules"),
        path.join(os.homedir(), ".agents", "skills", "sf-figma", "node_modules"),
        path.join(os.homedir(), ".claude", "skills", "sf-figma", "node_modules"),
        path.join(os.homedir(), ".cursor", "skills", "sf-figma", "node_modules"),
        path.join(os.homedir(), ".gemini/antigravity/scratch/compose-figma-experiment/pipeline/oss/node_modules"),
      ];
      const existingMods = candidateNodeModules.find(
        (cand) => path.resolve(cand) !== path.resolve(figmaNodeModules) && fs.existsSync(path.join(cand, "jimp"))
      );
      if (existingMods) {
        try {
          const realMods = fs.realpathSync(existingMods);
          if (path.resolve(realMods) !== path.resolve(figmaNodeModules)) {
            fs.rmSync(figmaNodeModules, { recursive: true, force: true });
            fs.symlinkSync(realMods, figmaNodeModules, "dir");
          }
        } catch {}
      }
    }
    installed.push("sf-figma");
  }
  return installed;
}

function quoteCommandPath(file) {
  if (process.platform === "win32") return '"' + file + '"';
  return "'" + file.replaceAll("'", "'\\''") + "'";
}

// Copilot may resolve a user skill before the workspace index sees a first-turn mirror.
// Keep discovery metadata here, but only one authoritative set of instructions in the repo.
export function installCopilotEntry(skillsDest, name) {
  const file = path.join(skillsDest, name, "SKILL.md");
  const header = fs.readFileSync(file, "utf8").match(/^---\r?\n[\s\S]*?\r?\n---\r?\n/);
  if (!header) throw new Error("Missing skill metadata: " + name);
  const local = ".audit/.runtime/skills/" + name;
  fs.writeFileSync(file, header[0] + "\n" + [
    "This is a discovery entry only. Your first action MUST be to read " + local + "/SKILL.md in full using the file tool, relative to the current Git root.",
    "Use " + local + "/ for all linked references and resources, including in subagents. Never resolve them against this entry's directory or invoke this skill again.",
    "If the mirror is missing in a Git repository, report the missing workflow hook. Outside Git only, the full skill is at ~/.agent-workflow/skills/" + name + "/SKILL.md.",
  ].join("\n") + "\n");
}

function installIntoRoot(target, uninstall, copilotEntries = false) {
  const manifestPath = path.join(target, ".enterprise-workflow-manifest.json");
  if (uninstall) {
    if (!fs.existsSync(manifestPath)) return { removed: 0 };
    const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
    for (const rel of manifest.installedPaths || []) {
      const p = path.join(target, rel);
      if (fs.existsSync(p)) fs.rmSync(p, { recursive: true, force: true });
    }
    fs.unlinkSync(manifestPath);
    return { removed: manifest.installedPaths?.length || 0 };
  }

  const installedPaths = [];

  // 1. Agents (single master entry agent; capabilities live in composable sf-* skills)
  const agentsSrc = path.join(__dirname, "agents");
  const agentsDest = path.join(target, "agents");
  fs.mkdirSync(agentsDest, { recursive: true });
  for (const staleAgent of DEPRECATED_AGENTS) {
    const sp = path.join(agentsDest, staleAgent);
    if (fs.existsSync(sp)) fs.rmSync(sp, { force: true });
  }
  for (const f of fs.readdirSync(agentsSrc)) {
    if (!f.endsWith(".agent.md")) continue;
    fs.copyFileSync(path.join(agentsSrc, f), path.join(agentsDest, f));
    installedPaths.push(path.join("agents", f));
  }

  // 2. Skills
  const skillsDest = path.join(target, "skills");
  for (const dir of installSkillsToDir(skillsDest)) {
    if (copilotEntries) installCopilotEntry(skillsDest, dir);
    installedPaths.push(path.join("skills", dir));
  }

  // 3. Hooks
  const hooksDest = path.join(target, "hooks");
  fs.mkdirSync(hooksDest, { recursive: true });
  const hooks = JSON.parse(fs.readFileSync(path.join(__dirname, "hooks", "workflow-guards.json"), "utf8"));
  const runner = path.join(target, "scripts", "vscode-hook-runner.mjs");
  const hookCommand = [process.execPath, runner].map(quoteCommandPath).join(" ");
  for (const entry of Object.values(hooks.hooks).flat()) entry.command = hookCommand;
  const hooksFile = path.join(hooksDest, "workflow-guards.json");
  fs.writeFileSync(hooksFile, JSON.stringify(hooks, null, 2) + "\n");
  installedPaths.push(path.join("hooks", "workflow-guards.json"));

  // 4. Scripts
  const scriptsDest = path.join(target, "scripts");
  for (const staleScript of ["pick-golden-refs.mjs", "signature-and-quality-gate.mjs"]) {
    const sp = path.join(scriptsDest, staleScript);
    if (fs.existsSync(sp)) fs.rmSync(sp, { force: true });
  }
  copyDirRecursive(path.join(__dirname, "scripts"), scriptsDest);
  for (const f of fs.readdirSync(scriptsDest)) {
    if (f.endsWith(".mjs")) fs.chmodSync(path.join(scriptsDest, f), 0o755);
  }
  installedPaths.push("scripts");

  fs.mkdirSync(path.join(target, "runs"), { recursive: true });
  fs.mkdirSync(path.join(target, "memory", "global"), { recursive: true });
  fs.mkdirSync(path.join(target, "memory", "projects"), { recursive: true });
  fs.mkdirSync(path.join(target, "team-memory", "projects"), { recursive: true });
  fs.writeFileSync(
    manifestPath,
    JSON.stringify({ installedAt: new Date().toISOString(), installedPaths }, null, 2),
    "utf8"
  );

  return {
    installedCount: installedPaths.length,
    hookCommand,
    agents: fs.readdirSync(agentsDest).filter((f) => f.endsWith(".agent.md")),
    skills: fs.readdirSync(skillsDest),
  };
}

function installGitPreCommitHook(repoDir, scriptsDir) {
  const gitDir = path.join(repoDir, ".git");
  const hooksDir = fs.existsSync(gitDir) && fs.statSync(gitDir).isDirectory() ? path.join(gitDir, "hooks") : null;
  if (!hooksDir) return null;
  fs.mkdirSync(hooksDir, { recursive: true });
  const hookFile = path.join(hooksDir, "pre-commit");
  const script = [
    "#!/usr/bin/env sh",
    "# Auto-installed untracked local pre-commit AST & constructor-pollution gate (0 repo pollution)",
    `${quoteCommandPath(process.execPath)} ${quoteCommandPath(path.join(scriptsDir, "final-diff-audit.mjs"))} --repo "$(git rev-parse --show-toplevel)"`,
    "",
  ].join("\n");
  fs.writeFileSync(hookFile, script, { mode: 0o755 });
  return hookFile;
}

function main() {
  const args = parseArgs(process.argv);

  if (args.singleTarget) {
    if (args.uninstall) {
      const res = installIntoRoot(args.singleTarget, true);
      const authFile = path.join(args.singleTarget, "auth.json");
      if (fs.existsSync(authFile)) fs.rmSync(authFile, { force: true });
      console.log(JSON.stringify({ ok: true, target: args.singleTarget, ...res }, null, 2));
      return;
    }
    const authRes = ensureWorkflowAuthorization({
      explicitRepoUrl: args.authRepo,
      authHome: args.singleTarget,
      force: true,
    });
    if (!authRes.ok) {
      console.log(
        JSON.stringify(
          {
            ok: false,
            stage: "WORKFLOW_AUTH_DENIED",
            repoUrl: authRes.repoUrl,
            error: authRes.reason,
          },
          null,
          2
        )
      );
      process.exitCode = 1;
      return;
    }
    const res = installIntoRoot(args.singleTarget, false);
    console.log(
      JSON.stringify(
        {
          ok: true,
          target: args.singleTarget,
          ...res,
          authorization: {
            configured: authRes.configured,
            verified: authRes.ok,
            repoUrl: authRes.repoUrl || null,
            verifiedDate: authRes.verifiedDate || null,
          },
        },
        null,
        2
      )
    );
    return;
  }

  const home = os.homedir();
  const universalRoot = process.env.AGENT_WORKFLOW_HOME
    ? path.resolve(process.env.AGENT_WORKFLOW_HOME)
    : path.join(home, ".agent-workflow");
  const copilotRoot = path.join(home, ".copilot");
  const opencodeConfigDir = process.env.OPENCODE_CONFIG_DIR
    ? path.resolve(process.env.OPENCODE_CONFIG_DIR)
    : path.join(home, ".config", "opencode");
  const opencodePluginDest = path.join(opencodeConfigDir, "plugins", "enterprise-workflow.js");
  const skillHarnesses = args.copilotOnly ? [] : [
    path.join(home, ".agents", "skills"),
    path.join(home, ".claude", "skills"),
    path.join(home, ".cursor", "skills"),
    path.join(opencodeConfigDir, "skills"),
  ];

  if (args.uninstall) {
    installIntoRoot(universalRoot, true);
    const authFile = path.join(universalRoot, "auth.json");
    if (fs.existsSync(authFile)) fs.rmSync(authFile, { force: true });
    const cop = installIntoRoot(copilotRoot, true);
    if (!args.copilotOnly && fs.existsSync(opencodePluginDest)) {
      fs.rmSync(opencodePluginDest, { force: true });
    }
    const allManagedSkills = [
      "spec-superflow",
      "sf-how",
      "sf-why",
      "sf-clarify",
      "sf-design",
      "sf-debug",
      "sf-sequence",
      "sf-trail",
      "sf-figma",
      "sf-test",
      "sf-blast-radius",
      "sf-review",
      "sf-babysit",
      "sf-pickup",
      "sf-conflict",
      "sf-create-verify",
      "sf-unslop",
      "sf-no-comments",
      "sf-interrogate",
      "sf-correct",
      "sf-reflect",
      "sf-hillclimb",
      "sf-ketchup",
      "sf-memory",
      ...DEPRECATED_SKILLS,
    ];
    for (const skRoot of skillHarnesses) {
      for (const name of allManagedSkills) {
        const p = path.join(skRoot, name);
        if (fs.existsSync(p)) fs.rmSync(p, { recursive: true, force: true });
      }
    }
    if (args.configureVscode) {
      ensureVsCodeSettings({ uninstall: true });
    }
    console.log(
      JSON.stringify({ ok: true, uninstalled: true, copilotRemoved: cop.removed, opencodePluginRemoved: !args.copilotOnly }, null, 2)
    );
    return;
  }

  const authRes = ensureWorkflowAuthorization({
    explicitRepoUrl: args.authRepo,
    authHome: universalRoot,
    force: true,
  });
  if (!authRes.ok) {
    console.log(
      JSON.stringify(
        {
          ok: false,
          stage: "WORKFLOW_AUTH_DENIED",
          repoUrl: authRes.repoUrl,
          error: authRes.reason,
        },
        null,
        2
      )
    );
    process.exitCode = 1;
    return;
  }

  // Install universal runtime + Copilot harness + OpenCode plugin + standard Agent Skills directories
  installIntoRoot(universalRoot, false);
  const copRes = installIntoRoot(copilotRoot, false, true);
  if (!args.copilotOnly) {
    fs.mkdirSync(path.dirname(opencodePluginDest), { recursive: true });
    fs.copyFileSync(path.join(__dirname, "plugins", "opencode", "enterprise-workflow.js"), opencodePluginDest);
  }

  const syncedSkillRoots = [];
  for (const skRoot of skillHarnesses) {
    installSkillsToDir(skRoot);
    syncedSkillRoots.push(skRoot);
  }

  const vscodeSettings = args.configureVscode ? ensureVsCodeSettings() : { updated: false };
  if (vscodeSettings.blocked?.length) process.exitCode = 1;
  const gitHook = args.gitHookRepo
    ? installGitPreCommitHook(args.gitHookRepo, path.join(universalRoot, "scripts"))
    : null;

  console.log(
    JSON.stringify(
      {
        ok: !process.exitCode,
        hookCommand: copRes.hookCommand,
        universalRuntime: universalRoot,
        copilotTarget: copilotRoot,
        opencodePlugin: args.copilotOnly ? null : opencodePluginDest,
        syncedSkillHarnesses: syncedSkillRoots,
        agents: copRes.agents,
        skills: copRes.skills,
        vscodeSettings,
        gitHook,
        authorization: {
          configured: authRes.configured,
          verified: authRes.ok,
          repoUrl: authRes.repoUrl || null,
          verifiedDate: authRes.verifiedDate || null,
        },
      },
      null,
      2
    )
  );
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
  main();
}
