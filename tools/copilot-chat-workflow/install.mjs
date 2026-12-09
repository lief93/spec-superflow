#!/usr/bin/env node
/**
 * install.mjs
 * Installs (or uninstalls) the zero-repo-pollution Enterprise Copilot Chat Workflow
 * into ~/.copilot/{agents,skills,hooks,scripts}, plus copies the sibling figma-to-ui skill.
 *
 * Usage:
 *   node install.mjs              # install / update ~/.copilot
 *   node install.mjs --target DIR # install to custom root (for isolated testing)
 *   node install.mjs --uninstall  # cleanly remove only files installed by this workflow
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

function parseArgs(argv) {
  const defaultTarget = path.join(os.homedir(), ".copilot");
  const args = { target: defaultTarget, uninstall: false, configureVscode: true };
  for (let i = 2; i < argv.length; i++) {
    if (argv[i] === "--target" && argv[i + 1]) {
      args.target = path.resolve(argv[++i]);
      args.configureVscode = false;
    } else if (argv[i] === "--uninstall") args.uninstall = true;
    else if (argv[i] === "--no-vscode-settings") args.configureVscode = false;
  }
  return args;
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

function ensureVsCodeSettings() {
  const settingsPath = getVsCodeUserSettingsPath();
  if (!fs.existsSync(path.dirname(settingsPath))) return { updated: false, settingsPath };
  let obj = {};
  if (fs.existsSync(settingsPath)) {
    try {
      obj = JSON.parse(fs.readFileSync(settingsPath, "utf8"));
    } catch {
      return { updated: false, settingsPath, warning: "Could not parse settings.json (JSONC comments?); set chat.useHooks & chat.useAgentSkills manually." };
    }
  }
  obj["chat.useAgentSkills"] = true;
  obj["chat.useHooks"] = true;
  obj["chat.agentFilesLocations"] = {
    ...(typeof obj["chat.agentFilesLocations"] === "object" && obj["chat.agentFilesLocations"] !== null
      ? obj["chat.agentFilesLocations"]
      : {}),
    "~/.copilot/agents": true,
  };
  fs.writeFileSync(settingsPath, JSON.stringify(obj, null, 2) + "\n", "utf8");
  return { updated: true, settingsPath };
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

function main() {
  const { target, uninstall, configureVscode } = parseArgs(process.argv);
  const manifestPath = path.join(target, ".enterprise-workflow-manifest.json");

  if (uninstall) {
    if (!fs.existsSync(manifestPath)) {
      console.log(`Nothing to uninstall at ${target}`);
      return;
    }
    const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
    for (const rel of manifest.installedPaths || []) {
      const p = path.join(target, rel);
      if (fs.existsSync(p)) fs.rmSync(p, { recursive: true, force: true });
    }
    fs.unlinkSync(manifestPath);
    console.log(`Uninstalled ${manifest.installedPaths?.length || 0} workflow items from ${target}`);
    return;
  }

  const installedPaths = [];

  // 1. Copy agents/*.agent.md
  const agentsSrc = path.join(__dirname, "agents");
  const agentsDest = path.join(target, "agents");
  fs.mkdirSync(agentsDest, { recursive: true });
  for (const f of fs.readdirSync(agentsSrc)) {
    if (!f.endsWith(".agent.md")) continue;
    fs.copyFileSync(path.join(agentsSrc, f), path.join(agentsDest, f));
    installedPaths.push(path.join("agents", f));
  }

  // 2. Copy bundled skills + sibling figma-to-ui skill if present
  const skillsSrc = path.join(__dirname, "skills");
  const skillsDest = path.join(target, "skills");
  fs.mkdirSync(skillsDest, { recursive: true });
  for (const dir of fs.readdirSync(skillsSrc)) {
    const s = path.join(skillsSrc, dir);
    if (fs.statSync(s).isDirectory()) {
      copyDirRecursive(s, path.join(skillsDest, dir));
      installedPaths.push(path.join("skills", dir));
    }
  }
  const siblingFigmaSkill = path.resolve(__dirname, "../../skills/figma-to-ui");
  if (fs.existsSync(siblingFigmaSkill)) {
    copyDirRecursive(siblingFigmaSkill, path.join(skillsDest, "figma-to-ui"));
    installedPaths.push(path.join("skills", "figma-to-ui"));
  }

  // 3. Copy hooks/workflow-guards.json
  const hooksDest = path.join(target, "hooks");
  fs.mkdirSync(hooksDest, { recursive: true });
  fs.copyFileSync(
    path.join(__dirname, "hooks", "workflow-guards.json"),
    path.join(hooksDest, "workflow-guards.json")
  );
  installedPaths.push(path.join("hooks", "workflow-guards.json"));

  // 4. Copy scripts/ (including offline grammars/)
  const scriptsDest = path.join(target, "scripts");
  copyDirRecursive(path.join(__dirname, "scripts"), scriptsDest);
  for (const f of fs.readdirSync(scriptsDest)) {
    if (f.endsWith(".mjs")) fs.chmodSync(path.join(scriptsDest, f), 0o755);
  }
  installedPaths.push("scripts");

  // 5. Ensure runs/ exists
  fs.mkdirSync(path.join(target, "runs"), { recursive: true });

  fs.writeFileSync(
    manifestPath,
    JSON.stringify({ installedAt: new Date().toISOString(), installedPaths }, null, 2),
    "utf8"
  );

  const vscodeSettings = configureVscode ? ensureVsCodeSettings() : { updated: false };

  console.log(
    JSON.stringify(
      {
        ok: true,
        target,
        installedCount: installedPaths.length,
        agents: fs.readdirSync(agentsDest).filter((f) => f.endsWith(".agent.md")),
        skills: fs.readdirSync(skillsDest),
        vscodeSettings,
      },
      null,
      2
    )
  );
}

main();
