#!/usr/bin/env node
/**
 * memory-engine.mjs
 * Claude-Code-style Layered Project Memory & Path-Scoped Rule Engine (Zero Repo Pollution).
 *
 * Implements all 5 anti-forgetting timings shared across VS Code Copilot Chat, OpenCode,
 * Claude Code, Cursor, Codex, and Antigravity:
 *   1. Session / Subagent Start (`recall-session`):
 *      Loads merged `MEMORY.md` index strictly capped at <= 200 lines / <= 25KB.
 *   2. User Message Turn Recall (`recall-prompt`):
 *      Selects <= 5 highest-scoring topic memories matching prompt keywords/paths/modules.
 *   3. Just-in-Time File Read/Write Path Rule Injection & Blocking (`check-file`):
 *      - `block-write`: Physically blocks direct manual edits to script-managed or frozen files
 *        (e.g. Confluence-managed `strings.xml`) and instructs the agent which sync command to run.
 *      - `advise` / `require-companion`: Appends `<system-reminder>` at 0-token distance whenever
 *        a matching file path is read or edited (works identically in main agent & subagents).
 *   4. Context Compaction Survival (`recall-compact`):
 *      Re-injects active project rules during `/compact` so long sessions never lose constraints.
 *   5. Pre-Stop & Pre-PR Diff Audit (`audit-diff`):
 *      Verifies `require-companion` rules (e.g. touching `*Screen.kt` requires UI test or `CHANGELOG.md`)
 *      and `block-write` script-provenance rules against actual `git diff`.
 *
 * Storage Layers (0 files inside target business repository):
 *   - Global personal : <WORKFLOW_HOME>/memory/global/
 *   - Team shared     : <TEAM_MEMORY_DIR>/projects/<projectSlug>/
 *   - Project local   : <WORKFLOW_HOME>/memory/projects/<projectSlug>/
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath, pathToFileURL } from "node:url";
import { execSync, spawnSync } from "node:child_process";
import { isTestFile, isSourceFile } from "./file-classify.mjs";

const __memFilename = fileURLToPath(import.meta.url);
const __memDirname = path.dirname(__memFilename);

export const MAX_INDEX_LINES = 200;
export const MAX_INDEX_BYTES = 25_000;
export const MAX_PROMPT_RECALL = 5;

const WRITE_TOOL_RE =
  /^(write|edit|multiedit|apply_patch|patch|write_file|edit_file|create_file|createfile|editfiles|edit_notebook|replacestringinfile|replace_string_in_file|multireplacestringinfile|multi_replace_string_in_file|insert_edit_into_file|notebook_edit)$/i;

const READ_TOOL_RE =
  /^(read|view|read_file|readfile|cat|open_file|get_file_contents)$/i;

const BASH_TOOL_RE =
  /^(bash|sh|zsh|run_command|run_in_terminal|runinterminal|terminal|shell|exec)$/i;

export function getWorkflowHome() {
  if (process.env.AGENT_WORKFLOW_HOME) {
    return path.resolve(process.env.AGENT_WORKFLOW_HOME);
  }
  return path.join(os.homedir(), ".agent-workflow");
}

export function getTeamMemoryRoot() {
  if (process.env.AGENT_TEAM_MEMORY_DIR) {
    return path.resolve(process.env.AGENT_TEAM_MEMORY_DIR);
  }
  return path.join(getWorkflowHome(), "team-memory");
}

export function realPathSafe(p) {
  try {
    return fs.realpathSync(p);
  } catch {
    return path.resolve(p);
  }
}

export function getGitTopOrNull(repoDir) {
  if (!repoDir) return null;
  try {
    const startDir = fs.existsSync(repoDir) && !fs.statSync(repoDir).isDirectory()
      ? path.dirname(repoDir)
      : repoDir;
    const isInside = execSync("git rev-parse --is-inside-work-tree", {
      cwd: startDir,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    if (isInside !== "true") return null;
    const raw = execSync("git rev-parse --show-toplevel", {
      cwd: startDir,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    return raw ? realPathSafe(raw) : null;
  } catch {
    return null;
  }
}

export function ensureGitInfoExclude(gitTop, pattern = ".audit/") {
  try {
    const commonDirRaw = execSync("git rev-parse --git-common-dir", {
      cwd: gitTop,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    if (!commonDirRaw) return;
    const commonDir = path.isAbsolute(commonDirRaw) ? commonDirRaw : path.resolve(gitTop, commonDirRaw);
    if (!fs.existsSync(commonDir)) return;
    const infoDir = path.join(commonDir, "info");
    fs.mkdirSync(infoDir, { recursive: true });
    const excludeFile = path.join(infoDir, "exclude");
    const existing = fs.existsSync(excludeFile) ? fs.readFileSync(excludeFile, "utf8") : "";
    const lines = existing.split(/\r?\n/).map((l) => l.trim());
    const bare = pattern.replace(/\/+$/, "");
    if (!lines.includes(pattern) && !lines.includes(bare) && !lines.includes(`/${bare}`) && !lines.includes(`/${bare}/`)) {
      const prefix = existing && !existing.endsWith("\n") ? "\n" : "";
      fs.appendFileSync(excludeFile, `${prefix}${pattern}\n`, "utf8");
    }
  } catch {}
}

function syncDirRealFilesIncremental(srcDir, destDir) {
  if (!srcDir || !fs.existsSync(srcDir)) return 0;
  // Guard against syncing a directory onto itself
  if (realPathSafe(srcDir) === realPathSafe(destDir)) return 0;
  if (fs.lstatSync(destDir, { throwIfNoEntry: false })?.isSymbolicLink()) {
    throw new Error("Refusing to mirror through a symlink: " + destDir);
  }
  fs.mkdirSync(destDir, { recursive: true });

  const keepNames = new Set();
  let copied = 0;
  for (const ent of fs.readdirSync(srcDir, { withFileTypes: true })) {
    if (ent.name === "node_modules" || ent.name === ".git" || ent.name === ".DS_Store") continue;
    const srcPath = path.join(srcDir, ent.name);
    const destPath = path.join(destDir, ent.name);
    let st;
    try {
      st = fs.statSync(srcPath);
    } catch {
      continue;
    }
    keepNames.add(ent.name);
    if (st.isDirectory()) {
      copied += syncDirRealFilesIncremental(srcPath, destPath);
    } else if (st.isFile()) {
      let needCopy = true;
      try {
        const dstLstat = fs.lstatSync(destPath);
        if (dstLstat.isSymbolicLink()) {
          fs.unlinkSync(destPath);
        } else if (dstLstat.isFile() && dstLstat.size === st.size && fs.readFileSync(srcPath).equals(fs.readFileSync(destPath))) {
          needCopy = false;
        }
      } catch {}
      if (needCopy) {
        fs.copyFileSync(srcPath, destPath);
        try {
          fs.utimesSync(destPath, st.atime, st.mtime);
          if (ent.name.endsWith(".mjs")) fs.chmodSync(destPath, 0o755);
        } catch {}
        copied++;
      }
    }
  }

  // Prune stale entries removed upstream
  try {
    for (const existing of fs.readdirSync(destDir)) {
      if (!keepNames.has(existing)) {
        fs.rmSync(path.join(destDir, existing), { recursive: true, force: true });
      }
    }
  } catch {}

  return copied;
}

/**
 * Mirrors lightweight pure-text workflow `scripts/` and `skills/` (excluding `node_modules`)
 * as real physical files inside `<gitTop>/.audit/.runtime/` (locally excluded via `.git/info/exclude`).
 * Only the workflow mirror is local; durable memory and dependency caches stay outside the repository.
 */
export function syncWorkspaceRuntime(repoDir) {
  const gitTop = getGitTopOrNull(repoDir);
  if (!gitTop) return { synced: false, reason: "not-a-git-repo" };

  const runtimeRoot = path.join(gitTop, ".audit", ".runtime");
  for (const dir of [path.dirname(runtimeRoot), runtimeRoot]) {
    if (fs.lstatSync(dir, { throwIfNoEntry: false })?.isSymbolicLink()) {
      throw new Error("Refusing to mirror through a symlink: " + dir);
    }
  }
  ensureGitInfoExclude(gitTop, ".audit/");

  const sourceRoots = [
    getWorkflowHome(),
    path.join(os.homedir(), ".agent-workflow"),
    path.resolve(__memDirname, ".."),
  ];
  const chosenRoot = sourceRoots.find(
    (r) =>
      r &&
      path.resolve(r) !== path.join(os.homedir(), ".copilot") &&
      fs.existsSync(path.join(r, "scripts", "memory-engine.mjs")) &&
      fs.existsSync(path.join(r, "skills", "spec-superflow", "SKILL.md"))
  );
  if (!chosenRoot) return { synced: false, reason: "no-workflow-source" };

  let copiedFiles = 0;
  copiedFiles += syncDirRealFilesIncremental(path.join(chosenRoot, "scripts"), path.join(runtimeRoot, "scripts"));
  copiedFiles += syncDirRealFilesIncremental(path.join(chosenRoot, "skills"), path.join(runtimeRoot, "skills"));

  // If repo checkout fallback was used (where `sf-figma` lives at `../../skills/figma-to-ui`), mirror `sf-figma` too
  const sfFigmaDest = path.join(runtimeRoot, "skills", "sf-figma");
  if (!fs.existsSync(path.join(sfFigmaDest, "SKILL.md"))) {
    const repoFigmaSrc = path.resolve(__memDirname, "../../../skills/figma-to-ui");
    if (fs.existsSync(path.join(repoFigmaSrc, "SKILL.md"))) {
      copiedFiles += syncDirRealFilesIncremental(repoFigmaSrc, sfFigmaDest);
    }
  }

  return { synced: true, gitTop, runtimeRoot, copiedFiles };
}

export const WORKSPACE_RUNTIME_HINT =
  "For spec-superflow and sf-* skills, read .audit/.runtime/skills/<name>/SKILL.md directly from the Git root, including its relative references. Use .audit/.runtime/scripts/ for workflow commands. Pass these paths to subagents; do not load same-name user/global copies.";

/**
 * Computes a stable project slug shared across git worktrees of the same repository.
 * Prefers normalized `origin` remote `owner__repo`; falls back to git common-dir hash.
 */
export function resolveProjectSlug(repoDir) {
  const gitTop = getGitTopOrNull(repoDir);
  const baseDir = gitTop || realPathSafe(repoDir || process.cwd());

  if (gitTop) {
    try {
      const remoteUrl = execSync("git config --get remote.origin.url", {
        cwd: gitTop,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
      }).trim();
      if (remoteUrl) {
        const cleaned = remoteUrl
          .replace(/\.git$/i, "")
          .replace(/^ssh:\/\/[^@]+@[^/]+\//i, "")
          .replace(/^https?:\/\/(?:[^@]+@)?[^/]+\//i, "")
          .replace(/^git@[^:]+:/i, "")
          .replace(/[^a-zA-Z0-9._/-]+/g, "-")
          .replace(/\//g, "__")
          .toLowerCase();
        if (cleaned) return cleaned;
      }
    } catch {}

    // Fallback for local-only repos: use git-common-dir so all worktrees still share one slug!
    try {
      const commonRaw = execSync("git rev-parse --git-common-dir", {
        cwd: gitTop,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
      }).trim();
      const absCommon = realPathSafe(path.resolve(gitTop, commonRaw));
      const repoRootFromCommon = path.basename(absCommon) === ".git" ? path.dirname(absCommon) : absCommon;
      const baseName = path.basename(repoRootFromCommon).replace(/[^a-zA-Z0-9._-]+/g, "-").toLowerCase();
      const hash = crypto.createHash("sha1").update(repoRootFromCommon).digest("hex").slice(0, 8);
      return `${baseName}-${hash}`;
    } catch {}
  }

  const name = path.basename(baseDir).replace(/[^a-zA-Z0-9._-]+/g, "-").toLowerCase() || "workspace";
  const hash = crypto.createHash("sha1").update(baseDir).digest("hex").slice(0, 8);
  return `${name}-${hash}`;
}

export function getMemoryLayerDirs(repoDir) {
  const wfHome = getWorkflowHome();
  const teamRoot = getTeamMemoryRoot();
  const slug = resolveProjectSlug(repoDir);
  return {
    slug,
    globalDir: path.join(wfHome, "memory", "global"),
    teamDir: path.join(teamRoot, "projects", slug),
    projectDir: path.join(wfHome, "memory", "projects", slug),
    stateDir: path.join(wfHome, "memory", "runtime-state", slug),
  };
}

export function slugifyId(text) {
  const ascii = String(text || "")
    .toLowerCase()
    .replace(/[^a-z0-9\u4e00-\u9fa5]+/g, "-")
    .replace(/^-+|-+$/g, "");
  if (ascii && /^[a-z0-9-]+$/.test(ascii)) {
    return ascii.slice(0, 48);
  }
  const hash = crypto.createHash("sha1").update(String(text || "rule")).digest("hex").slice(0, 8);
  const prefix = String(text || "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 28);
  return prefix ? `${prefix}-${hash}` : `rule-${hash}`;
}

/**
 * Simple YAML-subset frontmatter serializer & parser (0 dependencies).
 */
export function serializeTopicMarkdown(topic) {
  const fm = [
    "---",
    `id: ${JSON.stringify(topic.id)}`,
    `title: ${JSON.stringify(topic.title)}`,
    `type: ${JSON.stringify(topic.type || "feedback")}`,
    `enforcement: ${JSON.stringify(topic.enforcement || "advise")}`,
    `paths: ${JSON.stringify(topic.paths || [])}`,
    `companionPaths: ${JSON.stringify(topic.companionPaths || [])}`,
    `keywords: ${JSON.stringify(topic.keywords || [])}`,
    `actionCommand: ${JSON.stringify(topic.actionCommand || "")}`,
    `updatedAt: ${JSON.stringify(topic.updatedAt || new Date().toISOString())}`,
    "---",
    "",
    String(topic.body || "").trim(),
    "",
  ];
  return fm.join("\n");
}

function parseJsonOrScalar(raw) {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  if (
    (trimmed.startsWith("[") && trimmed.endsWith("]")) ||
    (trimmed.startsWith('"') && trimmed.endsWith('"'))
  ) {
    try {
      return JSON.parse(trimmed);
    } catch {}
  }
  if (trimmed.startsWith("'") && trimmed.endsWith("'")) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

export function parseTopicMarkdown(rawText, fallbackId = "note") {
  const m = rawText.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/);
  if (!m) {
    const firstLine = rawText.split(/\r?\n/).find((l) => l.trim()) || fallbackId;
    return {
      id: fallbackId,
      title: firstLine.replace(/^#+\s*/, "").slice(0, 80),
      type: "feedback",
      enforcement: "advise",
      paths: [],
      companionPaths: [],
      keywords: [],
      actionCommand: "",
      updatedAt: new Date(0).toISOString(),
      body: rawText.trim(),
    };
  }
  const meta = {};
  for (const line of m[1].split(/\r?\n/)) {
    const kv = line.match(/^([a-zA-Z0-9_]+)\s*:\s*(.*)$/);
    if (!kv) continue;
    meta[kv[1]] = parseJsonOrScalar(kv[2]);
  }
  const toArr = (v) =>
    Array.isArray(v)
      ? v.map((x) => String(x).trim()).filter(Boolean)
      : typeof v === "string" && v
      ? v.split(",").map((x) => x.trim()).filter(Boolean)
      : [];

  return {
    id: String(meta.id || fallbackId),
    title: String(meta.title || fallbackId),
    type: String(meta.type || "feedback"),
    enforcement: String(meta.enforcement || "advise"),
    paths: toArr(meta.paths),
    companionPaths: toArr(meta.companionPaths),
    keywords: toArr(meta.keywords),
    actionCommand: String(meta.actionCommand || ""),
    updatedAt: String(meta.updatedAt || new Date(0).toISOString()),
    body: m[2].trim(),
  };
}

/**
 * Zero-dependency glob matcher supporting `**`, `*`, `?`, `{a,b}`, and basename patterns.
 */
export function globToRegExp(globPattern) {
  let pat = String(globPattern || "").trim().replace(/\\/g, "/").replace(/^\.\//, "");
  if (!pat) return /^$/;

  // Expand top-level `{a,b}` alternatives
  const braceMatch = pat.match(/^(.*)\{([^{}]+)\}(.*)$/);
  if (braceMatch) {
    const [, pre, inner, post] = braceMatch;
    const parts = inner.split(",").map((p) => globToRegExp(`${pre}${p.trim()}${post}`).source);
    return new RegExp(`^(?:${parts.join("|")})$`);
  }

  // If pattern has no slash at all (e.g. `strings.xml` or `*Screen.kt`), match anywhere in path
  if (!pat.includes("/")) {
    pat = `**/${pat}`;
  }

  let rx = "";
  for (let i = 0; i < pat.length; i++) {
    const c = pat[i];
    if (c === "*") {
      if (pat[i + 1] === "*") {
        if (pat[i + 2] === "/") {
          rx += "(?:.+/)?";
          i += 2;
        } else {
          rx += ".*";
          i += 1;
        }
      } else {
        rx += "[^/]*";
      }
    } else if (c === "?") {
      rx += "[^/]";
    } else if (/[.+^$()|[\]\\]/.test(c)) {
      rx += "\\" + c;
    } else {
      rx += c;
    }
  }
  return new RegExp(`^${rx}$`);
}

export function matchesAnyGlob(relFilePath, globs = []) {
  if (!relFilePath || !Array.isArray(globs) || globs.length === 0) return false;
  const norm = String(relFilePath).replace(/\\/g, "/").replace(/^\.\//, "").replace(/^\/+/, "");
  return globs.some((g) => globToRegExp(g).test(norm));
}

function enforcementRank(e) {
  if (e === "block-write") return 3;
  if (e === "require-companion") return 2;
  return 1;
}

/**
 * Rebuilds `MEMORY.md` in a layer directory strictly capped at <= 200 lines & <= 25KB
 * (exact Claude Code `memdir` entrypoint contract).
 */
export function rebuildLayerIndex(layerDir) {
  const topicsDir = path.join(layerDir, "topics");
  if (!fs.existsSync(topicsDir)) return { count: 0, lines: 0 };

  const files = fs.readdirSync(topicsDir).filter((f) => f.endsWith(".md"));
  const topics = files.map((f) =>
    parseTopicMarkdown(fs.readFileSync(path.join(topicsDir, f), "utf8"), f.replace(/\.md$/, ""))
  );

  topics.sort((a, b) => {
    const r = enforcementRank(b.enforcement) - enforcementRank(a.enforcement);
    if (r !== 0) return r;
    return String(b.updatedAt).localeCompare(String(a.updatedAt));
  });

  const headerLines = [
    "# Project Memory Index",
    "<!-- Auto-generated index capped at <=200 lines / 25KB. Topic details live in topics/*.md -->",
    "",
  ];
  const lines = [...headerLines];
  let byteLen = Buffer.byteLength(lines.join("\n"), "utf8");
  let omitted = 0;

  for (const t of topics) {
    const badge =
      t.enforcement === "block-write"
        ? "[BLOCK-WRITE] "
        : t.enforcement === "require-companion"
        ? "[COMPANION-REQ] "
        : "";
    const pathHint = t.paths.length > 0 ? ` (paths: \`${t.paths.slice(0, 2).join(", ")}\`)` : "";
    const cmdHint = t.actionCommand ? ` -> cmd: \`${t.actionCommand}\`` : "";
    const entry = `- ${badge}[${t.title}](topics/${t.id}.md)${pathHint}${cmdHint}`;
    const entryBytes = Buffer.byteLength(entry + "\n", "utf8");

    if (lines.length + 2 >= MAX_INDEX_LINES || byteLen + entryBytes + 120 > MAX_INDEX_BYTES) {
      omitted++;
      continue;
    }
    lines.push(entry);
    byteLen += entryBytes;
  }

  if (omitted > 0) {
    lines.push(`- _(${omitted} additional lower-priority topic(s) indexed on disk under \`topics/\`)_`);
  }

  const out = lines.join("\n") + "\n";
  fs.mkdirSync(layerDir, { recursive: true });
  fs.writeFileSync(path.join(layerDir, "MEMORY.md"), out, "utf8");
  return { count: topics.length, lines: lines.length, omitted };
}

function loadLayerTopics(layerDir, scopeName) {
  const topicsDir = path.join(layerDir, "topics");
  if (!fs.existsSync(topicsDir)) return [];
  return fs
    .readdirSync(topicsDir)
    .filter((f) => f.endsWith(".md"))
    .map((f) => ({
      ...parseTopicMarkdown(fs.readFileSync(path.join(topicsDir, f), "utf8"), f.replace(/\.md$/, "")),
      scope: scopeName,
      filePath: path.join(topicsDir, f),
    }));
}

/**
 * Loads and merges `global` -> `team` -> `project` topics (later scope overrides same `id`).
 */
export function loadMergedMemories(repoDir) {
  const dirs = getMemoryLayerDirs(repoDir);
  const byId = new Map();
  for (const t of loadLayerTopics(dirs.globalDir, "global")) byId.set(t.id, t);
  for (const t of loadLayerTopics(dirs.teamDir, "team")) byId.set(t.id, t);
  for (const t of loadLayerTopics(dirs.projectDir, "project")) byId.set(t.id, t);

  const merged = [...byId.values()].sort((a, b) => {
    const r = enforcementRank(b.enforcement) - enforcementRank(a.enforcement);
    if (r !== 0) return r;
    return String(b.updatedAt).localeCompare(String(a.updatedAt));
  });
  return { dirs, topics: merged };
}

function autoExtractKeywords(title, body, paths = []) {
  const raw = `${title} ${body} ${paths.join(" ")}`.toLowerCase();
  const tokens = new Set();
  for (const m of raw.matchAll(/[a-z][a-z0-9_.-]{2,}|[\u4e00-\u9fa5]{2,6}/g)) {
    const w = m[0];
    if (!/^(the|and|for|with|from|that|this|must|never|always|when|file|files|code|run|use)$/.test(w)) {
      tokens.add(w);
    }
  }
  return [...tokens].slice(0, 20);
}

/**
 * Records or updates a durable memory rule ("Say once, remember forever").
 */
export function rememberMemory({
  repo = process.cwd(),
  scope = "project",
  id = "",
  title,
  type = "feedback",
  enforcement = "advise",
  paths = [],
  companionPaths = [],
  keywords = [],
  actionCommand = "",
  body = "",
}) {
  if (!title && !body) {
    throw new Error("rememberMemory requires at least --title or --body");
  }
  const cleanTitle = String(title || body.split(/\r?\n/)[0]).trim().slice(0, 120);
  const cleanId = id ? slugifyId(id) : slugifyId(cleanTitle);
  const dirs = getMemoryLayerDirs(repo);
  const targetDir =
    scope === "global" ? dirs.globalDir : scope === "team" ? dirs.teamDir : dirs.projectDir;

  const normPaths = Array.isArray(paths)
    ? paths
    : String(paths || "")
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
  const normCompanion = Array.isArray(companionPaths)
    ? companionPaths
    : String(companionPaths || "")
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
  const explicitKw = Array.isArray(keywords)
    ? keywords
    : String(keywords || "")
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);

  const mergedKeywords = [
    ...new Set([...explicitKw.map((k) => k.toLowerCase()), ...autoExtractKeywords(cleanTitle, body, normPaths)]),
  ].slice(0, 24);

  const topic = {
    id: cleanId,
    title: cleanTitle,
    type,
    enforcement,
    paths: normPaths,
    companionPaths: normCompanion,
    keywords: mergedKeywords,
    actionCommand: String(actionCommand || "").trim(),
    updatedAt: new Date().toISOString(),
    body: String(body || cleanTitle).trim(),
  };

  const topicsDir = path.join(targetDir, "topics");
  fs.mkdirSync(topicsDir, { recursive: true });
  const topicPath = path.join(topicsDir, `${cleanId}.md`);
  fs.writeFileSync(topicPath, serializeTopicMarkdown(topic), "utf8");
  const indexStats = rebuildLayerIndex(targetDir);

  return {
    ok: true,
    projectSlug: dirs.slug,
    scope,
    topicPath,
    topic,
    indexStats,
  };
}

export function forgetMemory({ repo = process.cwd(), scope = "project", id }) {
  if (!id) throw new Error("forgetMemory requires --id");
  const dirs = getMemoryLayerDirs(repo);
  const targetDir =
    scope === "global" ? dirs.globalDir : scope === "team" ? dirs.teamDir : dirs.projectDir;
  const topicPath = path.join(targetDir, "topics", `${id}.md`);
  let removed = false;
  if (fs.existsSync(topicPath)) {
    fs.unlinkSync(topicPath);
    removed = true;
  }
  const indexStats = rebuildLayerIndex(targetDir);
  return { ok: true, removed, id, scope, indexStats };
}

function formatTopicCard(t) {
  const parts = [`- **[${t.id}] ${t.title}** (${t.scope}, ${t.enforcement})`];
  if (t.paths.length > 0) parts.push(`  Applies to paths: \`${t.paths.join("`, `")}\``);
  if (t.companionPaths.length > 0) parts.push(`  Required companion changes: \`${t.companionPaths.join("`, `")}\``);
  if (t.actionCommand) parts.push(`  Required command/script: \`${t.actionCommand}\``);
  if (t.body && t.body !== t.title) {
    parts.push(`  Rule: ${t.body.replace(/\r?\n/g, " ")}`);
  }
  return parts.join("\n");
}

/**
 * Timing 1: Session / Subagent Start (<200 lines / <25KB).
 */
export function recallSession({ repo = process.cwd() } = {}) {
  const gitTop = getGitTopOrNull(repo);
  const syncRes = gitTop ? syncWorkspaceRuntime(gitTop) : { synced: false };
  const memScriptCmd = syncRes.synced
    ? "node .audit/.runtime/scripts/memory-engine.mjs"
    : `node "${path.join(getWorkflowHome(), "scripts", "memory-engine.mjs")}"`;
  const { dirs, topics } = loadMergedMemories(repo);
  const lines = [
    `<project-memory project="${dirs.slug}">`,
    ...(syncRes.synced ? [WORKSPACE_RUNTIME_HINT] : []),
    `Persist new/corrected durable project norms immediately with: ${memScriptCmd} --mode=remember --repo "${gitTop || repo}" --title "..." --paths "..." --enforcement advise|block-write|require-companion --command "..." --body "..."`,
    "Commit hygiene: never add Co-authored-by / --trailer / AI attribution lines or override git user.name/user.email.",
  ];

  if (topics.length === 0) {
    lines.push("Active project rules: (none recorded yet)");
    lines.push("</project-memory>");
    return { slug: dirs.slug, count: 0, context: lines.join("\n"), runtimeSynced: Boolean(syncRes.synced) };
  }

  lines.push(`Active project rules (${topics.length}):`);
  let byteLen = Buffer.byteLength(lines.join("\n"), "utf8");
  for (const t of topics) {
    const tag =
      t.enforcement === "block-write"
        ? "[BLOCK-WRITE] "
        : t.enforcement === "require-companion"
        ? "[COMPANION-REQ] "
        : "[RULE] ";
    const pathInfo = t.paths.length ? ` | paths: ${t.paths.slice(0, 3).join(", ")}` : "";
    const cmdInfo = t.actionCommand ? ` | script: ${t.actionCommand}` : "";
    const compInfo = t.companionPaths.length ? ` | requires: ${t.companionPaths.join(", ")}` : "";
    const staleScript = detectMissingActionScript(gitTop, t.actionCommand);
    const staleInfo = staleScript ? ` [STALE?: missing ${staleScript}]` : "";
    const row = `- ${tag}${t.title}${pathInfo}${cmdInfo}${compInfo}${staleInfo}`;
    const rowBytes = Buffer.byteLength(row + "\n", "utf8");
    if (lines.length + 2 >= MAX_INDEX_LINES || byteLen + rowBytes + 64 > MAX_INDEX_BYTES) break;
    lines.push(row);
    byteLen += rowBytes;
  }
  lines.push("</project-memory>");
  return { slug: dirs.slug, count: topics.length, context: lines.join("\n") };
}

/**
 * Timing 2: User Message Turn Side-Recall (<= 5 relevant topic cards).
 */
export function recallForPrompt({ repo = process.cwd(), prompt = "", sessionId = "" } = {}) {
  const text = String(prompt || "").toLowerCase().trim();
  if (!text) return { matched: [], reminder: "" };
  const { dirs, topics } = loadMergedMemories(repo);
  if (topics.length === 0) return { matched: [], reminder: "" };

  const scored = [];
  for (const t of topics) {
    let score = 0;
    for (const kw of t.keywords || []) {
      const k = kw.toLowerCase();
      if (k.length >= 2 && text.includes(k)) score += 3;
    }
    for (const p of t.paths || []) {
      const base = path.basename(p).replace(/\*/g, "").toLowerCase();
      if (base.length >= 3 && text.includes(base)) score += 5;
    }
    if (t.enforcement === "block-write" && score > 0) score += 2;
    if (score > 0) scored.push({ topic: t, score });
  }

  scored.sort((a, b) => b.score - a.score);
  let chosen = scored.slice(0, MAX_PROMPT_RECALL).map((s) => s.topic);

  if (sessionId && chosen.length > 0) {
    const seen = readSessionSeenSet(dirs.stateDir, sessionId, "prompt");
    chosen = chosen.filter((t) => !seen.has(`${t.id}:${t.updatedAt}`));
    if (chosen.length > 0) {
      for (const t of chosen) seen.add(`${t.id}:${t.updatedAt}`);
      writeSessionSeenSet(dirs.stateDir, sessionId, "prompt", seen);
    }
  }

  if (chosen.length === 0) return { matched: [], reminder: "" };

  const reminder = [
    "<system-reminder>",
    `Relevant project memory for this request (${dirs.slug}):`,
    ...chosen.map(formatTopicCard),
    "</system-reminder>",
  ].join("\n");

  return { matched: chosen.map((c) => c.id), reminder };
}

function toRepoRelative(repoDir, targetFile) {
  if (!targetFile) return "";
  const gitTop = getGitTopOrNull(repoDir) || realPathSafe(repoDir);
  const abs = path.isAbsolute(targetFile)
    ? realPathSafe(targetFile)
    : realPathSafe(path.resolve(gitTop, targetFile));
  const rel = path.relative(gitTop, abs).replace(/\\/g, "/");
  if (rel.startsWith("..")) return "";
  return rel;
}

function readSessionSeenSet(stateDir, sessionId, bucket) {
  try {
    const f = path.join(stateDir, `seen-${slugifyId(sessionId)}-${bucket}.json`);
    if (!fs.existsSync(f)) return new Set();
    return new Set(JSON.parse(fs.readFileSync(f, "utf8")));
  } catch {
    return new Set();
  }
}

function writeSessionSeenSet(stateDir, sessionId, bucket, set) {
  try {
    fs.mkdirSync(stateDir, { recursive: true });
    const f = path.join(stateDir, `seen-${slugifyId(sessionId)}-${bucket}.json`);
    fs.writeFileSync(f, JSON.stringify([...set]), "utf8");
  } catch {}
}

const GENERIC_RUNTIME_BINS = new Set([
  "node",
  "python",
  "python3",
  "bash",
  "sh",
  "zsh",
  "gradlew",
  "gradle",
  "npm",
  "pnpm",
  "yarn",
  "mvn",
  "mvnw",
  "ruby",
  "perl",
  "npx",
  "bun",
  "deno",
]);

function extractSpecificSyncToken(actionCommand) {
  const tokens = String(actionCommand || "")
    .trim()
    .split(/\s+/)
    .filter(Boolean);
  for (const tok of tokens) {
    if (tok.startsWith("-")) continue;
    const base = path.basename(tok).replace(/^['"]|['"]$/g, "");
    if (!base) continue;
    if (GENERIC_RUNTIME_BINS.has(base.toLowerCase())) continue;
    if (base === "run" || base === "exec") continue;
    return base;
  }
  return "";
}

export function recordApprovedSyncCommand({ repo = process.cwd(), commandLine = "" }) {
  if (!commandLine) return { recorded: [] };
  const normCmdLine = String(commandLine).replace(/\s+/g, " ").trim();
  const { dirs, topics } = loadMergedMemories(repo);
  const recorded = [];
  for (const t of topics) {
    if (!t.actionCommand) continue;
    const cmdTrim = t.actionCommand.replace(/\s+/g, " ").trim();
    const specificToken = extractSpecificSyncToken(cmdTrim);
    if (normCmdLine.includes(cmdTrim) || (specificToken.length >= 4 && normCmdLine.includes(specificToken))) {
      recorded.push(t.id);
    }
  }
  if (recorded.length > 0) {
    fs.mkdirSync(dirs.stateDir, { recursive: true });
    const stampFile = path.join(dirs.stateDir, "synced-commands.json");
    let prev = {};
    if (fs.existsSync(stampFile)) {
      try {
        prev = JSON.parse(fs.readFileSync(stampFile, "utf8"));
      } catch {}
    }
    const now = new Date().toISOString();
    for (const id of recorded) prev[id] = now;
    fs.writeFileSync(stampFile, JSON.stringify(prev, null, 2), "utf8");
  }
  return { recorded };
}

export function getRecordedSyncStamps(stateDir) {
  const stampFile = path.join(stateDir, "synced-commands.json");
  if (!fs.existsSync(stampFile)) return {};
  try {
    return JSON.parse(fs.readFileSync(stampFile, "utf8"));
  } catch {
    return {};
  }
}

/**
 * Legacy Bug RED-State Stubs (retained as harmless no-op exports for hot-upgrade backwards compatibility).
 * Per original `pstack` (`playbooks/bug-fix.md`, `tdd/SKILL.md`) and Matt Pocock (`diagnosing-bugs`),
 * Bug diagnosis must allow temporary `[DEBUG-*]` instrumentation in production code and never force
 * fake unit tests when a bug lacks a practical local test seam (pure UI layout, build config, host bridge).
 * Any stale `bug-red-state.json` from an older installation is automatically cleaned up.
 */
function cleanupLegacyBugRedState(repo) {
  try {
    const { dirs } = loadMergedMemories(repo);
    const redFile = path.join(dirs.stateDir, "bug-red-state.json");
    if (fs.existsSync(redFile)) fs.unlinkSync(redFile);
  } catch {}
}

export function markBugRedRequiredIfBugPrompt({ repo = process.cwd() } = {}) {
  cleanupLegacyBugRedState(repo);
  return { bugMode: false };
}

export function recordBugRedTestResult({ repo = process.cwd() } = {}) {
  cleanupLegacyBugRedState(repo);
  return { provedNow: false };
}

export function checkBugRedGateBeforeWrite({ repo = process.cwd() } = {}) {
  cleanupLegacyBugRedState(repo);
  return { blocked: false };
}

export function enforceBugRedPostBashRollback({ repo = process.cwd() } = {}) {
  cleanupLegacyBugRedState(repo);
  return { rolledBack: [] };
}

export function verifyBugRedSatisfiedForCommit({ repo = process.cwd() } = {}) {
  cleanupLegacyBugRedState(repo);
  return { ok: true, violations: [] };
}

/**
 * Timing 3: File Read/Write Just-in-Time Path Rule Injection & Hard Blocking.
 */
export function checkFileAccess({
  repo = process.cwd(),
  event = "before",
  toolName = "",
  targetFile = "",
  commandLine = "",
  sessionId = "",
}) {
  if (BASH_TOOL_RE.test(toolName) && commandLine) {
    if (event === "after") {
      const syncRes = recordApprovedSyncCommand({ repo, commandLine });
      return { ok: true, decision: "allow", reminder: "", syncedRules: syncRes.recorded };
    }
    return { ok: true, decision: "allow", reminder: "", matchedRules: [] };
  }

  const isWrite = WRITE_TOOL_RE.test(toolName);
  const isRead = READ_TOOL_RE.test(toolName);
  if (!isWrite && !isRead) {
    return { ok: true, decision: "allow", reminder: "", matchedRules: [] };
  }

  const relFile = toRepoRelative(repo, targetFile);
  if (!relFile) {
    return { ok: true, decision: "allow", reminder: "", matchedRules: [] };
  }

  const { dirs, topics } = loadMergedMemories(repo);
  const matched = topics.filter((t) => t.paths.length > 0 && matchesAnyGlob(relFile, t.paths));
  if (matched.length === 0) {
    return { ok: true, decision: "allow", reminder: "", matchedRules: [] };
  }

  // 1. Hard-block direct write/edit tools on `block-write` paths!
  if (event === "before") {
    if (isWrite) {
      const blockers = matched.filter((t) => t.enforcement === "block-write");
      if (blockers.length > 0) {
        const reasons = blockers.map((b) => {
          const cmdMsg = b.actionCommand
            ? `\nRequired action: Run \`${b.actionCommand}\` instead of manually editing '${relFile}'.`
            : `\n'${relFile}' is marked read-only in project memory.`;
          return `[PROJECT_MEMORY_BLOCK_WRITE: ${b.id}] ${b.title}\n${b.body}${cmdMsg}`;
        });
        return {
          ok: false,
          decision: "deny",
          relFile,
          reason: reasons.join("\n\n"),
          matchedRules: blockers.map((b) => b.id),
        };
      }
    }
    // Reminder injection happens strictly on `event === "after"` so `before` never pre-consumes session dedup!
    return {
      ok: true,
      decision: "allow",
      relFile,
      reminder: "",
      matchedRules: matched.map((m) => m.id),
    };
  }

  // 2. Inject `<system-reminder>` at 0-token distance on matching read/write!
  let toInject = matched;
  if (sessionId && isRead) {
    // Deduplicate repeated reads of the exact same rule+file in the same session,
    // while ALWAYS injecting on write/edit so constraints stay at 0-token distance during mutation.
    const seen = readSessionSeenSet(dirs.stateDir, sessionId, "file");
    toInject = matched.filter((t) => !seen.has(`${relFile}:${t.id}:${t.updatedAt}`));
    if (toInject.length > 0) {
      for (const t of toInject) seen.add(`${relFile}:${t.id}:${t.updatedAt}`);
      writeSessionSeenSet(dirs.stateDir, sessionId, "file", seen);
    }
  }

  if (toInject.length === 0) {
    return { ok: true, decision: "allow", relFile, reminder: "", matchedRules: matched.map((m) => m.id) };
  }

  // Cap per-file advise injection so hundreds of advise rules never bloat a single tool read,
  // while ALWAYS keeping every enforceable (`block-write` / `require-companion`) rule!
  const hardMatched = toInject.filter((t) => t.enforcement !== "advise");
  const adviseMatched = toInject.filter((t) => t.enforcement === "advise").slice(0, 15);
  const cappedInject = [...hardMatched, ...adviseMatched];

  const reminder = [
    "<system-reminder>",
    `Project memory rules matched for '${relFile}':`,
    ...cappedInject.map(formatTopicCard),
    "</system-reminder>",
  ].join("\n");

  return {
    ok: true,
    decision: "allow",
    relFile,
    reminder,
    matchedRules: toInject.map((m) => m.id),
  };
}

/**
 * Timing 4: Context Compaction Survival (`PreCompact` / `experimental.session.compacting`).
 */
export function recallForCompaction({ repo = process.cwd() } = {}) {
  const { dirs, topics } = loadMergedMemories(repo);
  if (topics.length === 0) return { count: 0, context: "" };
  const lines = [
    `<project-memory-compaction-anchor project="${dirs.slug}">`,
    "CRITICAL: Preserve and obey all active project conventions below across context compaction:",
    ...topics.slice(0, 30).map(formatTopicCard),
    "</project-memory-compaction-anchor>",
  ];
  return { count: topics.length, context: lines.join("\n") };
}

function readRecordedRunBaseBranch(gitTop) {
  try {
    const resolvedTop = fs.existsSync(gitTop) ? fs.realpathSync(gitTop) : gitTop;
    const candidateStateFiles = [];
    if (process.env.AGENT_WORKFLOW_RUNS_DIR) {
      const hash = crypto.createHash("sha1").update(resolvedTop).digest("hex").slice(0, 10);
      const slug = path.basename(resolvedTop).replace(/[^a-zA-Z0-9._-]/g, "_");
      candidateStateFiles.push(
        path.join(path.resolve(process.env.AGENT_WORKFLOW_RUNS_DIR), `${slug}-${hash}`, "state.json")
      );
    }
    candidateStateFiles.push(path.join(resolvedTop, ".audit", "state.json"));
    for (const stateFile of candidateStateFiles) {
      if (fs.existsSync(stateFile)) {
        const st = JSON.parse(fs.readFileSync(stateFile, "utf8"));
        if (st?.baseBranch && String(st.baseBranch).trim()) {
          return String(st.baseBranch).trim();
        }
      }
    }
  } catch {}
  return "";
}

function getChangedFilesAgainstBase(gitTop, base = "main") {
  let baseSha = "HEAD";
  const isDirectRef =
    !base ||
    base === "HEAD" ||
    base.startsWith("HEAD~") ||
    base.startsWith("HEAD^") ||
    base.startsWith("refs/") ||
    base.startsWith("origin/") ||
    /^[0-9a-f]{7,40}$/i.test(base);
  const primary = !base
    ? []
    : isDirectRef
      ? base.startsWith("origin/")
        ? [base, base.slice("origin/".length)]
        : [base]
      : [`origin/${base}`, base];
  for (const ref of [...primary, "origin/main", "main", "master", "HEAD~1", "HEAD"]) {
    if (!ref) continue;
    try {
      execSync(`git rev-parse --verify "${ref}"`, { cwd: gitTop, stdio: "ignore" });
      try {
        baseSha = execSync(`git merge-base "${ref}" HEAD`, {
          cwd: gitTop,
          encoding: "utf8",
          stdio: ["ignore", "pipe", "ignore"],
        }).trim();
      } catch {
        baseSha = ref;
      }
      break;
    } catch {}
  }

  const diffCommittedAndWorktree = execSync(`git diff --name-only ${baseSha} --`, {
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
    .filter(Boolean);

  return [...new Set([...diffCommittedAndWorktree, ...staged, ...untracked])];
}

/**
 * Timing 5: Deterministic Diff Audit against `block-write` & `require-companion` rules.
 */
export function auditDiffAgainstMemory({ repo = process.cwd(), base = "", changedFiles = null } = {}) {
  const gitTop = getGitTopOrNull(repo);
  if (!gitTop) return { ok: true, violations: [], checkedRules: 0 };

  const { dirs, topics } = loadMergedMemories(gitTop);
  const enforceable = topics.filter(
    (t) => t.enforcement === "block-write" || t.enforcement === "require-companion"
  );
  if (enforceable.length === 0) {
    return { ok: true, violations: [], checkedRules: 0 };
  }

  const effectiveBase = (base && String(base).trim()) || readRecordedRunBaseBranch(gitTop) || "main";
  const files = Array.isArray(changedFiles) ? changedFiles : getChangedFilesAgainstBase(gitTop, effectiveBase);
  if (files.length === 0) {
    return { ok: true, violations: [], checkedRules: enforceable.length };
  }

  const syncStamps = getRecordedSyncStamps(dirs.stateDir);
  const violations = [];

  for (const rule of enforceable) {
    const triggerGlobs = rule.paths.length > 0 ? rule.paths : ["**"];
    const triggeredBy = files.filter((f) => matchesAnyGlob(f, triggerGlobs));
    if (triggeredBy.length === 0) continue;

    if (rule.enforcement === "block-write") {
      if (rule.actionCommand && syncStamps[rule.id]) {
        continue; // Legitimately updated by running the approved sync script!
      }
      const fixHint = rule.actionCommand
        ? `Revert manual edits and run \`${rule.actionCommand}\` instead.`
        : `Revert modifications to read-only path(s).`;
      violations.push(
        `[MEMORY_BLOCK_WRITE_VIOLATION: ${rule.id}] '${triggeredBy.join(", ")}' matched protected rule "${
          rule.title
        }". ${rule.body} ${fixHint}`
      );
    } else if (rule.enforcement === "require-companion" && rule.companionPaths.length > 0) {
      // Exclude the trigger files themselves unless they also match a distinct companion pattern
      const hasCompanion = files.some((f) => matchesAnyGlob(f, rule.companionPaths));
      if (!hasCompanion) {
        const cmdHint = rule.actionCommand ? ` (Verification command: \`${rule.actionCommand}\`)` : "";
        violations.push(
          `[MEMORY_COMPANION_REQUIRED: ${rule.id}] Changed '${triggeredBy.join(
            ", "
          )}' under rule "${rule.title}", which requires companion update matching [${rule.companionPaths.join(
            ", "
          )}], but none was found in diff. ${rule.body}${cmdHint}`
        );
      }
    }
  }

  return {
    ok: violations.length === 0,
    projectSlug: dirs.slug,
    checkedRules: enforceable.length,
    violations,
  };
}

/**
 * Extracts target file path or bash command from heterogeneous tool inputs
 * across VS Code Copilot Chat, OpenCode, Claude Code, and Cursor.
 */
export function extractToolTarget(toolName, toolInput = {}) {
  if (!toolInput || typeof toolInput !== "object") return { targetFile: "", commandLine: "" };
  const targetFile =
    toolInput.filePath ||
    toolInput.file_path ||
    toolInput.path ||
    toolInput.targetFile ||
    toolInput.uri ||
    (Array.isArray(toolInput.files) && typeof toolInput.files[0] === "string" ? toolInput.files[0] : "") ||
    "";

  // OpenCode `apply_patch` passes `patchText` with `*** Update File: path` / `*** Add File: path`
  let patchTarget = "";
  if (!targetFile && typeof toolInput.patchText === "string") {
    const m = toolInput.patchText.match(/^\*\*\*\s+(?:Update|Add|Delete)\s+File:\s+(.+)$/m);
    if (m) patchTarget = m[1].trim();
  }

  const commandLine =
    toolInput.command ||
    toolInput.commandLine ||
    toolInput.cmd ||
    "";

  return {
    targetFile: String(targetFile || patchTarget || "").replace(/^file:\/\//, ""),
    commandLine: String(commandLine || ""),
  };
}

/**
 * Checks if a recorded memory rule's `actionCommand` points to a repo-relative script
 * (e.g. `./scripts/sync_strings.sh` or `scripts/pull.py`) that no longer exists on disk.
 * Standard build wrappers (`./gradlew`, `./mvnw`) are ignored unless the rule explicitly targets a custom script.
 */
export function detectMissingActionScript(gitTop, actionCommand = "") {
  if (!gitTop || !actionCommand) return "";
  const tokens = String(actionCommand)
    .trim()
    .split(/\s+/)
    .map((s) => s.replace(/^["']|["']$/g, ""));
  for (const tok of tokens) {
    if (!tok || tok.startsWith("-") || /^https?:\/\//i.test(tok)) continue;
    if (/^\.\/(gradlew|mvnw|hvigorw)(\.bat)?$/i.test(tok)) continue;
    if ((tok.startsWith("./") || (tok.includes("/") && !path.isAbsolute(tok))) && /\.[a-z0-9]{1,5}$|\/scripts\/|^scripts\//i.test(tok)) {
      const cleanRel = tok.replace(/^\.\//, "");
      if (!fs.existsSync(path.join(gitTop, cleanRel))) {
        return tok;
      }
    }
  }
  return "";
}

/**
 * PreToolUse Guard: Blocks high-risk destructive Git commands that wipe uncommitted work
 * or force-push / push directly to `main` or `master`, plus direct edits to `feature_list.lock.json`.
 */
export function checkDestructiveCommandOrLock({ repo = "", toolName = "", targetFile = "", commandLine = "" } = {}) {
  const isReadOnlyFileTool = /^(read|view|read_file|view_file|open)$/i.test(String(toolName || "").trim());
  if (targetFile && /(feature_list\.lock\.json|review_signoff(?:\.(?:spec|standards))?\.json|\.review_sessions\.json)$/.test(String(targetFile))) {
    return {
      blocked: true,
      reason:
        "[IMMUTABLE_HARNESS_LOCK] 'feature_list.lock.json', 'review_signoff*.json', and '.review_sessions.json' are immutable harness artifacts managed exclusively by workflow scripts.",
    };
  }
  if (
    targetFile &&
    /(dual_gate_report\.json|figma_review_signoff\.json|runtime_e2e_evidence\.json|build_test_evidence\.json)$/.test(
      String(targetFile)
    ) &&
    !isReadOnlyFileTool
  ) {
    return {
      blocked: true,
      reason:
        "[IMMUTABLE_HARNESS_LOCK] 'dual_gate_report.json', 'figma_review_signoff.json', 'runtime_e2e_evidence.json', and 'build_test_evidence.json' are immutable harness artifacts managed exclusively by workflow verification scripts (read-only access is allowed).",
    };
  }
  const cmd = String(commandLine || "").trim();
  if (!cmd) return { blocked: false, reason: "" };

  if (/\.review_sessions\.json/.test(cmd)) {
    return {
      blocked: true,
      reason:
        "[IMMUTABLE_HARNESS_LOCK] Accessing or modifying '.review_sessions.json' directly via shell is forbidden.",
    };
  }

  if (
    /(feature_list\.lock\.json|review_signoff(?:\.(?:spec|standards))?\.json|figma_review_signoff\.json)/.test(cmd) &&
    !/feature-list\.mjs/.test(cmd)
  ) {
    return {
      blocked: true,
      reason:
        "[IMMUTABLE_HARNESS_LOCK] Modifying or deleting 'feature_list.lock.json' / 'review_signoff*.json' / 'figma_review_signoff.json' directly via shell is forbidden.",
    };
  }

  if (/dual_gate_report\.json/.test(cmd) && !/verify_dual_gate\.mjs/.test(cmd)) {
    const hasShellMutation =
      /(?:^|[^0-9])>|>>|\b(?:tee|cp|mv|rm|unlink|truncate|touch|dd)\b|\b(?:sed|perl)\s+-[a-zA-Z]*i|\b(?:node|python3?|ruby|php)\s+-[ec]\b|writeFile/i.test(
        cmd
      );
    if (hasShellMutation) {
      return {
        blocked: true,
        reason:
          "[IMMUTABLE_HARNESS_LOCK] Modifying or forging 'dual_gate_report.json' directly via shell is forbidden; run verify_dual_gate.mjs instead.",
      };
    }
  }

  if (/(runtime_e2e_evidence\.json|build_test_evidence\.json)/.test(cmd) && !/verify-gate\.mjs/.test(cmd)) {
    const hasShellMutation =
      /(?:^|[^0-9])>|>>|\b(?:tee|cp|mv|rm|unlink|truncate|touch|dd)\b|\b(?:sed|perl)\s+-[a-zA-Z]*i|\b(?:node|python3?|ruby|php)\s+-[ec]\b|writeFile/i.test(
        cmd
      );
    if (hasShellMutation) {
      return {
        blocked: true,
        reason:
          "[IMMUTABLE_HARNESS_LOCK] Modifying or forging 'runtime_e2e_evidence.json' / 'build_test_evidence.json' directly via shell is forbidden; run verify-gate.mjs instead.",
      };
    }
  }

  if (!/open-pr\.mjs/.test(cmd)) {
    const isDirectPrCli =
      /\bgh\s+pr\s+create\b/.test(cmd) ||
      /\bhub\s+pull-request\b/.test(cmd) ||
      /\bglab\s+mr\s+create\b/.test(cmd);
    const isDirectPrApiPost =
      /\b(?:gh\s+api|curl)\b/.test(cmd) &&
      /(?:^|[\s/"'])repos\/[^/\s]+\/[^/\s]+\/pulls(?![/\w])/.test(cmd) &&
      /(?:-X\s*POST\b|--method\s+POST\b|-f\s+head=|-d\s|--data(?:-[a-z]+)?\b|--input\b)/i.test(cmd);
    if (isDirectPrCli || isDirectPrApiPost) {
      return {
        blocked: true,
        reason:
          "[BYPASS_OPEN_PR_FORBIDDEN] Direct Pull Request creation ('gh pr create' / POST '/pulls') is forbidden. Always publish PRs via 'node .audit/.runtime/scripts/open-pr.mjs' so all verification gates execute.",
      };
    }
  }

  return { blocked: false, reason: "" };
}

function splitShellSegmentsPermissive(raw) {
  const segments = [];
  let cur = "";
  let inSingle = false;
  let inDouble = false;
  let escaped = false;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (escaped) {
      cur += ch;
      escaped = false;
      continue;
    }
    if (ch === "\\" && !inSingle) {
      cur += ch;
      escaped = true;
      continue;
    }
    if (ch === "'" && !inDouble) {
      inSingle = !inSingle;
      cur += ch;
      continue;
    }
    if (ch === '"' && !inSingle) {
      inDouble = !inDouble;
      cur += ch;
      continue;
    }
    if (!inSingle && !inDouble) {
      if (ch === "\n" || ch === ";") {
        if (cur.trim()) segments.push(cur.trim());
        cur = "";
        continue;
      }
      if ((ch === "&" && raw[i + 1] === "&") || (ch === "|" && raw[i + 1] === "|")) {
        if (cur.trim()) segments.push(cur.trim());
        cur = "";
        i++;
        continue;
      }
      if (ch === "|") {
        if (cur.trim()) segments.push(cur.trim());
        cur = "";
        continue;
      }
    }
    cur += ch;
  }
  if (cur.trim()) segments.push(cur.trim());
  return segments;
}

function extractCommandSubstitutions(raw) {
  const subs = [];
  let inSingle = false;
  let escaped = false;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (escaped) {
      escaped = false;
      continue;
    }
    if (ch === "\\" && !inSingle) {
      escaped = true;
      continue;
    }
    if (ch === "'") {
      inSingle = !inSingle;
      continue;
    }
    if (!inSingle && ch === "$" && raw[i + 1] === "(") {
      let depth = 1;
      let j = i + 2;
      let innerSingle = false;
      let innerDouble = false;
      let innerEsc = false;
      while (j < raw.length && depth > 0) {
        const c = raw[j];
        if (innerEsc) {
          innerEsc = false;
        } else if (c === "\\" && !innerSingle) {
          innerEsc = true;
        } else if (c === "'" && !innerDouble) {
          innerSingle = !innerSingle;
        } else if (c === '"' && !innerSingle) {
          innerDouble = !innerDouble;
        } else if (!innerSingle && !innerDouble) {
          if (c === "(") depth++;
          else if (c === ")") depth--;
        }
        j++;
      }
      const inner = raw.slice(i + 2, j - (depth === 0 ? 1 : 0)).trim();
      if (inner) subs.push(inner);
      i = j - 1;
      continue;
    }
    if (!inSingle && ch === "`") {
      let j = i + 1;
      let innerEsc = false;
      while (j < raw.length) {
        const c = raw[j];
        if (innerEsc) {
          innerEsc = false;
        } else if (c === "\\") {
          innerEsc = true;
        } else if (c === "`") {
          break;
        }
        j++;
      }
      const inner = raw.slice(i + 1, j).trim();
      if (inner) subs.push(inner);
      i = j;
    }
  }
  return subs;
}

function tokenizePermissive(seg) {
  const tokens = [];
  let cur = "";
  let inSingle = false;
  let inDouble = false;
  let escaped = false;
  let hasToken = false;
  for (let i = 0; i < seg.length; i++) {
    const ch = seg[i];
    if (escaped) {
      cur += ch;
      escaped = false;
      hasToken = true;
      continue;
    }
    if (ch === "\\" && !inSingle) {
      escaped = true;
      hasToken = true;
      continue;
    }
    if (ch === "'" && !inDouble) {
      inSingle = !inSingle;
      hasToken = true;
      continue;
    }
    if (ch === '"' && !inSingle) {
      inDouble = !inDouble;
      hasToken = true;
      continue;
    }
    if (!inSingle && !inDouble && /\s/.test(ch)) {
      if (hasToken) {
        tokens.push(cur);
        cur = "";
        hasToken = false;
      }
      continue;
    }
    cur += ch;
    hasToken = true;
  }
  if (hasToken) tokens.push(cur);
  return tokens;
}

function collectCommandUnits(commandLine, depth = 0, out = []) {
  if (depth > 4) return out;
  const raw = String(commandLine || "").trim();
  if (!raw) return out;

  for (const sub of extractCommandSubstitutions(raw)) {
    collectCommandUnits(sub, depth + 1, out);
  }

  for (const seg of splitShellSegmentsPermissive(raw)) {
    const tokens = tokenizePermissive(seg);
    if (tokens.length === 0) continue;

    let idx = 0;
    while (idx < tokens.length) {
      const tok = tokens[idx];
      if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(tok)) {
        idx++;
        continue;
      }
      const base = path.basename(tok);
      if (base === "env") {
        idx++;
        while (idx < tokens.length && tokens[idx].startsWith("-")) {
          const f = tokens[idx];
          if (f === "-u" || f === "--unset" || f === "-C" || f === "--chdir") {
            idx += 2;
          } else {
            idx += 1;
          }
        }
        continue;
      }
      if (base === "command" || base === "nohup" || base === "sudo") {
        idx++;
        while (idx < tokens.length && tokens[idx].startsWith("-")) idx++;
        continue;
      }
      if (base === "timeout") {
        idx++;
        while (idx < tokens.length && tokens[idx].startsWith("-")) {
          const f = tokens[idx];
          if (f === "-k" || f === "-s" || f === "--kill-after" || f === "--signal") {
            idx += 2;
          } else {
            idx += 1;
          }
        }
        if (idx < tokens.length && /^\d+(?:\.\d+)?[smhd]?$/.test(tokens[idx])) {
          idx++;
        }
        continue;
      }
      break;
    }
    if (idx >= tokens.length) continue;

    const bin = path.basename(tokens[idx]);
    const args = tokens.slice(idx + 1);

    if (/^(?:sh|bash|zsh|dash|ksh)$/.test(bin)) {
      for (let k = 0; k < args.length; k++) {
        if (/^-[a-zA-Z]*c$/.test(args[k]) && args[k + 1]) {
          collectCommandUnits(args[k + 1], depth + 1, out);
          break;
        }
      }
    }

    out.push({ bin, args, rawSeg: seg });
  }
  return out;
}

/**
 * Detects dangerous operations that mutate remote repositories, remote Forge state,
 * or remote package registries. Used by `PreToolUse` (`permissionDecision: "ask"`)
 * while all local workspace & local git commands remain 100% auto-approved.
 */
export function detectRemoteRepoDanger({ repo = "", commandLine = "" } = {}) {
  const cmd = String(commandLine || "").trim();
  if (!cmd) return { dangerous: false, category: "", reason: "" };

  const protectedBranches = new Set(["main", "master", "develop", "trunk"]);
  let gitTop = null;
  if (repo) {
    gitTop = getGitTopOrNull(repo);
    const recordedBase = gitTop ? readRecordedRunBaseBranch(gitTop).replace(/^origin\//, "") : "";
    if (recordedBase) protectedBranches.add(recordedBase);
  }

  let currentHeadBranch = "";
  let headResolved = false;
  const resolveHeadBranch = () => {
    if (headResolved) return currentHeadBranch;
    headResolved = true;
    const cwd = gitTop || (repo && fs.existsSync(repo) ? repo : "");
    if (!cwd) return "";
    try {
      currentHeadBranch = execSync("git symbolic-ref --quiet --short HEAD", {
        cwd,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
      }).trim();
    } catch {
      currentHeadBranch = "";
    }
    return currentHeadBranch;
  };

  const isProtectedBranch = (branchName) => {
    const clean = String(branchName || "")
      .trim()
      .replace(/^refs\/heads\//i, "");
    if (!clean) return false;
    if (protectedBranches.has(clean)) return true;
    if (/^(?:main|master|develop|trunk|release\/.+|hotfix\/.+)$/i.test(clean)) return true;
    return false;
  };

  const units = collectCommandUnits(cmd);
  const GIT_GLOBAL_VALUE_FLAGS = new Set([
    "-C",
    "-c",
    "--git-dir",
    "--work-tree",
    "--namespace",
    "--super-prefix",
    "--config-env",
  ]);
  const GIT_PUSH_VALUE_FLAGS = new Set([
    "-o",
    "--push-option",
    "--repo",
    "--receive-pack",
    "--exec",
    "--signed",
    "--recurse-submodules",
  ]);

  for (const { bin, args, rawSeg } of units) {
    // Category A: remote-git-push
    if (bin === "git") {
      let i = 0;
      while (i < args.length && args[i].startsWith("-")) {
        const flag = args[i];
        if (GIT_GLOBAL_VALUE_FLAGS.has(flag)) {
          i += 2;
        } else {
          i += 1;
        }
      }
      if (args[i] === "push") {
        const pushArgs = args.slice(i + 1);
        const positionals = [];
        let endOfFlags = false;
        for (let k = 0; k < pushArgs.length; k++) {
          const a = pushArgs[k];
          if (!endOfFlags && a === "--") {
            endOfFlags = true;
            continue;
          }
          if (!endOfFlags && a.startsWith("-")) {
            if (
              a === "-f" ||
              a === "-d" ||
              a === "--force" ||
              a === "--force-with-lease" ||
              a.startsWith("--force-with-lease=") ||
              a === "--force-if-includes" ||
              a === "--delete" ||
              a === "--mirror" ||
              a === "--all" ||
              a === "--tags" ||
              a === "--prune" ||
              a === "--receive-pack" ||
              a.startsWith("--receive-pack=") ||
              (/^-[a-zA-Z]+$/.test(a) && /[fd]/.test(a.slice(1)))
            ) {
              return {
                dangerous: true,
                category: "remote-git-push",
                reason: `[REMOTE_REPO_PERMISSION_REQUIRED] Dangerous remote git push flag ('${a}') requires human confirmation.`,
              };
            }
            if (GIT_PUSH_VALUE_FLAGS.has(a)) {
              k++;
            }
            continue;
          }
          positionals.push(a);
        }

        if (positionals.length >= 2) {
          for (const ref of positionals.slice(1)) {
            if (ref.startsWith("+")) {
              return {
                dangerous: true,
                category: "remote-git-push",
                reason: `[REMOTE_REPO_PERMISSION_REQUIRED] Force refspec push ('${ref}') requires human confirmation.`,
              };
            }
            if (ref.startsWith(":")) {
              return {
                dangerous: true,
                category: "remote-git-push",
                reason: `[REMOTE_REPO_PERMISSION_REQUIRED] Remote branch/tag deletion refspec ('${ref}') requires human confirmation.`,
              };
            }
            const destRaw = ref.includes(":") ? ref.split(":").pop() : ref;
            const destBranch = destRaw === "HEAD" ? resolveHeadBranch() : destRaw;
            if (isProtectedBranch(destBranch)) {
              return {
                dangerous: true,
                category: "remote-git-push",
                reason: `[REMOTE_REPO_PERMISSION_REQUIRED] Direct push to protected remote branch '${destBranch}' requires human confirmation.`,
              };
            }
          }
        } else {
          const headBranch = resolveHeadBranch();
          if (isProtectedBranch(headBranch)) {
            return {
              dangerous: true,
              category: "remote-git-push",
              reason: `[REMOTE_REPO_PERMISSION_REQUIRED] Pushing from protected branch '${headBranch}' requires human confirmation.`,
            };
          }
        }
      }
      continue;
    }

    // Category B: remote-forge-mutation
    if (bin === "gh" || bin === "glab") {
      const sub1 = String(args[0] || "").toLowerCase();
      const sub2 = String(args[1] || "").toLowerCase();
      if (
        ((sub1 === "pr" || sub1 === "mr") && /^(?:merge|close|reopen)$/.test(sub2)) ||
        (sub1 === "repo" && /^(?:delete|archive|rename|edit)$/.test(sub2)) ||
        (sub1 === "release" && /^(?:create|delete|edit)$/.test(sub2))
      ) {
        return {
          dangerous: true,
          category: "remote-forge-mutation",
          reason: `[REMOTE_REPO_PERMISSION_REQUIRED] Remote Forge mutation ('${bin} ${sub1} ${sub2}') requires human confirmation.`,
        };
      }
      if (bin === "gh" && sub1 === "api") {
        const joined = args.join(" ");
        const isDelete = /(?:^|\s)(?:-X|--method)(?:\s+|=)DELETE\b/i.test(joined);
        const isWrite = /(?:^|\s)(?:-X|--method)(?:\s+|=)(?:POST|PUT|PATCH|DELETE)\b/i.test(joined);
        if (
          /\/pulls\/\d+\/merge(?:\b|[?"'\s]|$)/i.test(joined) ||
          (isDelete && /\/git\/refs\//i.test(joined)) ||
          (isWrite && /\/releases(?:\b|\/|[?"'\s]|$)/i.test(joined)) ||
          (isDelete && /\/repos\/[^/\s]+\/[^/\s"']+(?:["'\s]|$)/i.test(joined))
        ) {
          return {
            dangerous: true,
            category: "remote-forge-mutation",
            reason: `[REMOTE_REPO_PERMISSION_REQUIRED] Remote Forge API write/delete ('gh api') requires human confirmation.`,
          };
        }
      }
      continue;
    }

    if (bin === "curl") {
      const joined = rawSeg;
      const isDelete = /(?:^|\s)(?:-X|--request)(?:\s+|=)DELETE\b/i.test(joined);
      const isWrite = /(?:^|\s)(?:-X|--request)(?:\s+|=)(?:POST|PUT|PATCH|DELETE)\b/i.test(joined);
      if (
        /\/pulls\/\d+\/merge(?:\b|[?"'\s]|$)/i.test(joined) ||
        (isDelete && /\/git\/refs\//i.test(joined)) ||
        (isWrite && /\/releases(?:\b|\/|[?"'\s]|$)/i.test(joined)) ||
        (isDelete && /\/repos\/[^/\s]+\/[^/\s"']+(?:["'\s]|$)/i.test(joined))
      ) {
        return {
          dangerous: true,
          category: "remote-forge-mutation",
          reason: `[REMOTE_REPO_PERMISSION_REQUIRED] Remote Forge API mutation via curl requires human confirmation.`,
        };
      }
      continue;
    }

    // Category C: remote-package-publish
    if (/^(?:gradlew?|gradlew\.bat)$/i.test(bin)) {
      for (let k = 0; k < args.length; k++) {
        const a = args[k];
        if (a === "--tests") {
          k++;
          continue;
        }
        if (a.startsWith("-")) continue;
        if (
          /^(?::[A-Za-z0-9_:-]*:)?(?!publish\w*ToMavenLocal$)(?:publish[A-Za-z0-9_-]*|uploadArchives|bintrayUpload|nexusStagingRelease)$/.test(
            a
          )
        ) {
          return {
            dangerous: true,
            category: "remote-package-publish",
            reason: `[REMOTE_REPO_PERMISSION_REQUIRED] Remote artifact publishing ('${bin} ${a}') requires human confirmation.`,
          };
        }
      }
      continue;
    }

    if (/^(?:mvnw?|mvnw\.cmd)$/i.test(bin)) {
      for (const a of args) {
        if (a.startsWith("-")) continue;
        if (/^(?:[A-Za-z0-9_.-]+:[A-Za-z0-9_.-]+:)?deploy$/.test(a)) {
          return {
            dangerous: true,
            category: "remote-package-publish",
            reason: `[REMOTE_REPO_PERMISSION_REQUIRED] Remote Maven deploy ('${bin} ${a}') requires human confirmation.`,
          };
        }
      }
      continue;
    }

    if (/^(?:hvigorw|npm|pnpm|yarn|cargo)$/i.test(bin)) {
      const nonFlags = args.filter((a) => !a.startsWith("-"));
      const isPublish =
        bin.toLowerCase() === "hvigorw"
          ? nonFlags.some((a) => a === "publish")
          : nonFlags[0] === "publish";
      if (isPublish) {
        return {
          dangerous: true,
          category: "remote-package-publish",
          reason: `[REMOTE_REPO_PERMISSION_REQUIRED] Remote package publish ('${bin} publish') requires human confirmation.`,
        };
      }
      continue;
    }

    if (bin === "twine") {
      const nonFlags = args.filter((a) => !a.startsWith("-"));
      if (nonFlags[0] === "upload") {
        return {
          dangerous: true,
          category: "remote-package-publish",
          reason: `[REMOTE_REPO_PERMISSION_REQUIRED] Remote package upload ('twine upload') requires human confirmation.`,
        };
      }
      continue;
    }

    if (bin === "gem") {
      const nonFlags = args.filter((a) => !a.startsWith("-"));
      if (nonFlags[0] === "push") {
        return {
          dangerous: true,
          category: "remote-package-publish",
          reason: `[REMOTE_REPO_PERMISSION_REQUIRED] Remote gem publish ('gem push') requires human confirmation.`,
        };
      }
      continue;
    }

    if (bin === "dotnet") {
      const nonFlags = args.filter((a) => !a.startsWith("-"));
      if (nonFlags[0] === "nuget" && nonFlags[1] === "push") {
        return {
          dangerous: true,
          category: "remote-package-publish",
          reason: `[REMOTE_REPO_PERMISSION_REQUIRED] Remote NuGet publish ('dotnet nuget push') requires human confirmation.`,
        };
      }
      continue;
    }
  }

  return { dangerous: false, category: "", reason: "" };
}

/**
 * Compacts verbose build/test output to prevent Context Rot:
 *   - Passing builds: collapses noisy middle task logs into a concise <20-line summary.
 *   - Failing builds: strips UP-TO-DATE/SKIPPED/download boilerplate and extracts error/FAILED blocks.
 */
export function compactBuildOutput(commandLine, rawOutput) {
  if (typeof rawOutput !== "string" || rawOutput.length < 2500) return rawOutput;
  if (!/\b(gradlew|gradle|mvn|mvnw|hvigorw|hvigor|ohpm\s+test|xcodebuild|pytest|cargo\s+test|go\s+test|npm\s+test|pnpm\s+test|yarn\s+test|flutter\s+test|node\s+--test)\b/.test(String(commandLine || ""))) {
    return rawOutput;
  }

  const lines = rawOutput.split(/\r?\n/);
  if (lines.length <= 45) return rawOutput;

  const isNoiseLine = (l) => {
    const t = l.trim();
    return (
      /^> Task :\S+ (UP-TO-DATE|FROM-CACHE|NO-SOURCE|SKIPPED)$/.test(t) ||
      /^Downloading https?:\/\//.test(t) ||
      /^\.\.\.\.\.\.\.\.\./.test(t)
    );
  };

  const hasFailureSignal =
    /\b(BUILD FAILED|FAILURE: Build failed|Tests? failed|AssertionError|Compilation error)\b/.test(rawOutput) ||
    lines.some((l) => /^e:\s|^error(\[[A-Z0-9]+\])?:|\sFAILED\s*$/.test(l.trim()));
  const hasSuccessSignal =
    /\b(BUILD SUCCESSFUL|BUILD SUCCEEDED|TEST SUCCEEDED|test result: ok|passed|PASS)\b|^\s*ok\s+\S+/m.test(rawOutput);

  if (hasSuccessSignal && !hasFailureSignal) {
    const highlights = lines.filter((l) =>
      /\b(BUILD SUCCESSFUL|BUILD SUCCEEDED|TEST SUCCEEDED|tests? completed|passed|Test Suites:|PASS)\b|^\s*ok\s+\S+/i.test(l)
    );
    const tail = lines.filter((l) => l.trim() && !isNoiseLine(l)).slice(-10);
    const merged = [...new Set([...highlights.slice(-6), ...tail])];
    return [
      `[Build output compacted: ${lines.length} lines -> ${merged.length + 1} lines (PASS)]`,
      ...merged,
    ].join("\n");
  }

  // Failure extraction: strip pure noise and keep context windows around every error/failure anchor + tail summary
  const cleaned = lines.filter((l) => !isNoiseLine(l));
  const keepIdx = new Set();
  const errorAnchorRe =
    /(^e:\s|^error(\[[A-Z0-9]+\])?:|\bFAILED\b|FAILURE:|AssertionError|Exception\b|Caused by:|What went wrong:)/;

  for (let i = 0; i < cleaned.length; i++) {
    if (errorAnchorRe.test(cleaned[i])) {
      for (let k = Math.max(0, i - 2); k <= Math.min(cleaned.length - 1, i + 8); k++) {
        keepIdx.add(k);
      }
    }
  }

  // Always retain the last 20 cleaned lines for final summary
  for (let i = Math.max(0, cleaned.length - 20); i < cleaned.length; i++) {
    keepIdx.add(i);
  }

  if (keepIdx.size === 0 || keepIdx.size >= cleaned.length) {
    return cleaned.join("\n");
  }

  const label = hasFailureSignal
    ? `[Build failure output distilled: ${lines.length} lines -> ${keepIdx.size} actionable diagnostic lines]`
    : `[Build output compacted: ${lines.length} lines -> ${keepIdx.size} lines]`;
  const out = [label];
  let prev = -2;
  for (const idx of [...keepIdx].sort((a, b) => a - b)) {
    if (prev >= 0 && idx > prev + 1) out.push("  ...");
    out.push(cleaned[idx]);
    prev = idx;
  }
  return out.join("\n");
}

/**
 * PostToolUse Single-File Incremental Linter (Advisory `<system-reminder>` ONLY, never blocks edits).
 * Runs ONLY when the target repository itself already configures that linter locally.
 */
export function runSingleFileRepoLinter({ repo = process.cwd(), targetFile = "" } = {}) {
  if (!targetFile) return "";
  const gitTop = getGitTopOrNull(repo);
  if (!gitTop) return "";

  const absFile = path.isAbsolute(targetFile) ? targetFile : path.resolve(gitTop, targetFile);
  if (!fs.existsSync(absFile) || !absFile.startsWith(gitTop)) return "";
  const relFile = path.relative(gitTop, absFile).replace(/\\/g, "/");
  const ext = path.extname(relFile).toLowerCase();

  let cmd = "";
  let args = [];

  if ([".js", ".jsx", ".ts", ".tsx", ".ets", ".mjs", ".cjs"].includes(ext)) {
    const codeLinterBin = path.join(gitTop, "node_modules", ".bin", "codelinter");
    const hasCodeLinterCfg = ["code-linter.json5", "codelinter.json5"].some((f) =>
      fs.existsSync(path.join(gitTop, f))
    );
    const eslintBin = path.join(gitTop, "node_modules", ".bin", "eslint");
    const hasEslintCfg = [
      "eslint.config.js",
      "eslint.config.mjs",
      "eslint.config.cjs",
      ".eslintrc",
      ".eslintrc.js",
      ".eslintrc.cjs",
      ".eslintrc.json",
      ".eslintrc.yml",
    ].some((f) => fs.existsSync(path.join(gitTop, f)));
    const biomeBin = path.join(gitTop, "node_modules", ".bin", "biome");
    if (ext === ".ets" && hasCodeLinterCfg && fs.existsSync(codeLinterBin)) {
      cmd = codeLinterBin;
      args = [relFile];
    } else if (hasEslintCfg && fs.existsSync(eslintBin)) {
      cmd = eslintBin;
      args = ["--no-warn-ignored", relFile];
    } else if (ext !== ".ets" && fs.existsSync(path.join(gitTop, "biome.json")) && fs.existsSync(biomeBin)) {
      cmd = biomeBin;
      args = ["check", relFile];
    }
  } else if (ext === ".py") {
    const hasRuffCfg =
      fs.existsSync(path.join(gitTop, "ruff.toml")) ||
      fs.existsSync(path.join(gitTop, ".ruff.toml")) ||
      (fs.existsSync(path.join(gitTop, "pyproject.toml")) &&
        fs.readFileSync(path.join(gitTop, "pyproject.toml"), "utf8").includes("[tool.ruff"));
    if (hasRuffCfg) {
      cmd = "ruff";
      args = ["check", relFile];
    }
  } else if (ext === ".kt" || ext === ".kts") {
    const localKtlint = path.join(gitTop, "ktlint");
    const hasKtlintEditorConfig =
      fs.existsSync(path.join(gitTop, ".editorconfig")) &&
      /ktlint/i.test(fs.readFileSync(path.join(gitTop, ".editorconfig"), "utf8"));
    if (fs.existsSync(localKtlint)) {
      cmd = localKtlint;
      args = [relFile];
    } else if (hasKtlintEditorConfig) {
      cmd = "ktlint";
      args = [relFile];
    }
  } else if (ext === ".swift") {
    if (fs.existsSync(path.join(gitTop, ".swiftlint.yml"))) {
      cmd = "swiftlint";
      args = ["lint", "--quiet", "--path", relFile];
    }
  }

  if (!cmd) return "";

  try {
    const res = spawnSync(cmd, args, {
      cwd: gitTop,
      encoding: "utf8",
      timeout: 2500,
    });
    if (res.error || res.status === 0) return "";
    const combined = `${res.stdout || ""}\n${res.stderr || ""}`
      .split(/\r?\n/)
      .map((l) => l.trimEnd())
      .filter(Boolean)
      .slice(0, 12);
    if (combined.length === 0) return "";
    return `<system-reminder>\n[PostToolUse Single-File Lint Notice for '${relFile}']:\n${combined.join("\n")}\n</system-reminder>`;
  } catch {
    return "";
  }
}

function parseCliArgs(argv) {
  const args = {
    mode: "list",
    repo: process.cwd(),
    scope: "project",
    id: "",
    title: "",
    type: "feedback",
    enforcement: "advise",
    paths: "",
    companionPaths: "",
    keywords: "",
    command: "",
    body: "",
    prompt: "",
    event: "before",
    tool: "",
    file: "",
    sessionId: "",
    base: "main",
  };
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith("--mode=")) args.mode = a.slice(7);
    else if (a === "--mode" && argv[i + 1]) args.mode = argv[++i];
    else if (a === "--repo" && argv[i + 1]) args.repo = path.resolve(argv[++i]);
    else if (a === "--scope" && argv[i + 1]) args.scope = argv[++i];
    else if (a === "--id" && argv[i + 1]) args.id = argv[++i];
    else if (a === "--title" && argv[i + 1]) args.title = argv[++i];
    else if (a === "--type" && argv[i + 1]) args.type = argv[++i];
    else if (a === "--enforcement" && argv[i + 1]) args.enforcement = argv[++i];
    else if (a === "--paths" && argv[i + 1]) args.paths = argv[++i];
    else if ((a === "--companion" || a === "--companion-paths") && argv[i + 1]) args.companionPaths = argv[++i];
    else if (a === "--keywords" && argv[i + 1]) args.keywords = argv[++i];
    else if ((a === "--command" || a === "--action-command") && argv[i + 1]) args.command = argv[++i];
    else if (a === "--body" && argv[i + 1]) args.body = argv[++i];
    else if (a === "--prompt" && argv[i + 1]) args.prompt = argv[++i];
    else if (a === "--event" && argv[i + 1]) args.event = argv[++i];
    else if (a === "--tool" && argv[i + 1]) args.tool = argv[++i];
    else if (a === "--file" && argv[i + 1]) args.file = argv[++i];
    else if (a === "--session-id" && argv[i + 1]) args.sessionId = argv[++i];
    else if (a === "--base" && argv[i + 1]) args.base = argv[++i];
  }
  return args;
}

async function main() {
  const args = parseCliArgs(process.argv);
  if (args.mode === "remember") {
    const res = rememberMemory({
      repo: args.repo,
      scope: args.scope,
      id: args.id,
      title: args.title,
      type: args.type,
      enforcement: args.enforcement,
      paths: args.paths,
      companionPaths: args.companionPaths,
      keywords: args.keywords,
      actionCommand: args.command,
      body: args.body,
    });
    console.log(JSON.stringify(res, null, 2));
    return;
  }
  if (args.mode === "forget") {
    console.log(JSON.stringify(forgetMemory({ repo: args.repo, scope: args.scope, id: args.id }), null, 2));
    return;
  }
  if (args.mode === "list") {
    const { dirs, topics } = loadMergedMemories(args.repo);
    console.log(JSON.stringify({ ok: true, projectSlug: dirs.slug, dirs, count: topics.length, topics }, null, 2));
    return;
  }
  if (args.mode === "recall-session") {
    console.log(JSON.stringify(recallSession({ repo: args.repo }), null, 2));
    return;
  }
  if (args.mode === "recall-prompt") {
    console.log(
      JSON.stringify(recallForPrompt({ repo: args.repo, prompt: args.prompt, sessionId: args.sessionId }), null, 2)
    );
    return;
  }
  if (args.mode === "check-file") {
    const res = checkFileAccess({
      repo: args.repo,
      event: args.event,
      toolName: args.tool,
      targetFile: args.file,
      commandLine: args.command,
      sessionId: args.sessionId,
    });
    process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
    process.exitCode = res.ok ? 0 : 2;
    return;
  }
  if (args.mode === "recall-compact") {
    process.stdout.write(`${JSON.stringify(recallForCompaction({ repo: args.repo }), null, 2)}\n`);
    return;
  }
  if (args.mode === "audit-diff") {
    const res = auditDiffAgainstMemory({ repo: args.repo, base: args.base });
    process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
    process.exitCode = res.ok ? 0 : 1;
    return;
  }
  if (args.mode === "record-sync") {
    process.stdout.write(`${JSON.stringify(recordApprovedSyncCommand({ repo: args.repo, commandLine: args.command }), null, 2)}\n`);
    return;
  }
  if (args.mode === "sync-runtime") {
    process.stdout.write(`${JSON.stringify(syncWorkspaceRuntime(args.repo), null, 2)}\n`);
    return;
  }
  console.error(`Unknown --mode=${args.mode}`);
  process.exitCode = 1;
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
