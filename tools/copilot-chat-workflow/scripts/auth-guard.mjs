#!/usr/bin/env node
/**
 * auth-guard.mjs
 * GitHub Enterprise Private Repository Authorization & Local Daily Cache.
 *
 * Verifies read access to a configured GitHub Enterprise private repository
 * via non-interactive `git ls-remote <repoUrl> HEAD` and caches a valid
 * verification for the remainder of the current local calendar day.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { spawnSync } from "node:child_process";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// ============================================================================
// ENTERPRISE AUTHORIZATION CONFIG
// Set your internal GitHub Enterprise private repository URL here for internal
// distribution, e.g. "https://github.company.com/team/workflow.git"
// ============================================================================
export const DEFAULT_AUTH_REPO_URL = "";

export function getLocalCalendarDate(date = new Date()) {
  const d = date instanceof Date ? date : new Date(date);
  const year = d.getFullYear();
  const month = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

export function redactRepoUrl(rawUrl) {
  const s = String(rawUrl || "").trim();
  if (!s) return "";
  return s.replace(/([a-zA-Z][a-zA-Z0-9+.-]*:\/\/)([^/\s@]+)@/g, "$1");
}

function redactCredentialsInText(text, rawRepoUrl = "") {
  let out = String(text || "").replace(/([a-zA-Z][a-zA-Z0-9+.-]*:\/\/)([^/\s@'"]+)@/g, "$1");
  const raw = String(rawRepoUrl || "").trim();
  if (raw) {
    const safe = redactRepoUrl(raw);
    if (safe !== raw && out.includes(raw)) {
      out = out.split(raw).join(safe);
    }
  }
  return out;
}

export function resolveAuthHome(explicitAuthHome = "") {
  const explicit = String(explicitAuthHome || "").trim();
  if (explicit) return path.resolve(explicit);
  const envHome = String(process.env.AGENT_WORKFLOW_HOME || "").trim();
  if (envHome) return path.resolve(envHome);
  const defaultHome = path.join(os.homedir(), ".agent-workflow");
  const localRoot = path.resolve(__dirname, "..");
  if (!fs.existsSync(path.join(defaultHome, "auth.json")) && fs.existsSync(path.join(localRoot, "auth.json"))) {
    return localRoot;
  }
  return defaultHome;
}

function readAuthCache(authHome) {
  const authFile = path.join(authHome, "auth.json");
  if (!fs.existsSync(authFile)) return null;
  try {
    const parsed = JSON.parse(fs.readFileSync(authFile, "utf8"));
    return parsed && typeof parsed === "object" ? parsed : null;
  } catch {
    return null;
  }
}

export function resolveConfiguredAuthRepoUrl({ explicitRepoUrl = "", authHome = "" } = {}) {
  const explicit = String(explicitRepoUrl || "").trim();
  if (explicit) return explicit;

  const fromEnv = String(process.env.SPEC_SUPERFLOW_AUTH_REPO || "").trim();
  if (fromEnv) return fromEnv;

  const fromDefault = String(DEFAULT_AUTH_REPO_URL || "").trim();
  if (fromDefault) return fromDefault;

  const effectiveHome = resolveAuthHome(authHome);
  const cached = readAuthCache(effectiveHome);
  if (cached && typeof cached.repoUrl === "string" && cached.repoUrl.trim()) {
    return cached.repoUrl.trim();
  }

  return "";
}

export function verifyGitRepoReadAccess(repoUrl, { timeoutMs = 10000, cwd = os.tmpdir() } = {}) {
  const res = spawnSync("git", ["ls-remote", repoUrl, "HEAD"], {
    cwd,
    timeout: timeoutMs,
    stdio: ["ignore", "pipe", "pipe"],
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_TERMINAL_PROMPT: "0",
      GCM_INTERACTIVE: "never",
      SSH_ASKPASS_REQUIRE: "never",
      GIT_SSH_COMMAND: process.env.GIT_SSH_COMMAND || "ssh -o BatchMode=yes -o ConnectTimeout=8",
    },
  });

  if (res.status === 0 && !res.error) {
    const firstLine = String(res.stdout || "").trim().split(/\r?\n/)[0] || "";
    const headSha = firstLine.split(/\s+/)[0] || "";
    return { ok: true, headSha };
  }

  let rawError = "";
  if (res.error) {
    rawError =
      res.error.code === "ETIMEDOUT"
        ? `git ls-remote timed out after ${timeoutMs}ms`
        : res.error.message || String(res.error);
  } else {
    const stderrLines = String(res.stderr || "")
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean);
    rawError = stderrLines[0] || `git ls-remote exited with status ${res.status}`;
  }

  const conciseError = redactCredentialsInText(rawError, repoUrl)
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 240);

  return { ok: false, error: conciseError };
}

export function ensureWorkflowAuthorization({
  explicitRepoUrl = "",
  authHome = "",
  force = false,
  today = "",
  timeoutMs = 10000,
} = {}) {
  const effectiveHome = resolveAuthHome(authHome);
  const repoUrl = resolveConfiguredAuthRepoUrl({ explicitRepoUrl, authHome: effectiveHome });
  if (!repoUrl) {
    return { ok: true, configured: false, cached: false, repoUrl: "" };
  }

  const todayStr = String(today || "").trim() || getLocalCalendarDate();
  const safeRepoUrl = redactRepoUrl(repoUrl);
  const authFile = path.join(effectiveHome, "auth.json");
  const cached = readAuthCache(effectiveHome);

  if (!force && cached && cached.repoUrl === repoUrl && cached.verifiedDate === todayStr) {
    return {
      ok: true,
      configured: true,
      cached: true,
      repoUrl: safeRepoUrl,
      verifiedDate: todayStr,
      headSha: typeof cached.headSha === "string" ? cached.headSha : "",
    };
  }

  const ver = verifyGitRepoReadAccess(repoUrl, { timeoutMs });
  if (ver.ok) {
    fs.mkdirSync(effectiveHome, { recursive: true });
    const record = {
      repoUrl,
      verifiedDate: todayStr,
      verifiedAt: new Date().toISOString(),
      headSha: ver.headSha,
    };
    fs.writeFileSync(authFile, JSON.stringify(record, null, 2) + "\n", {
      encoding: "utf8",
      mode: 0o600,
    });
    try {
      fs.chmodSync(authFile, 0o600);
    } catch {}
    return {
      ok: true,
      configured: true,
      cached: false,
      repoUrl: safeRepoUrl,
      verifiedDate: todayStr,
      headSha: ver.headSha,
    };
  }

  const reason =
    "[WORKFLOW_AUTH_DENIED] Workflow authorization failed for " +
    safeRepoUrl +
    (ver.error ? " (" + ver.error + ")" : "") +
    ". Ensure your Git credentials have read access to the authorized GitHub Enterprise repository (contact your team admin for GitHub Team access) and corporate network/VPN is connected.";

  return {
    ok: false,
    configured: true,
    cached: false,
    repoUrl: safeRepoUrl,
    verifiedDate: "",
    reason,
  };
}

function parseCliArgs(argv) {
  const args = {
    check: false,
    force: false,
    authRepo: "",
    authHome: "",
  };
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--check") args.check = true;
    else if (a === "--force") args.force = true;
    else if (a === "--auth-repo" && argv[i + 1]) args.authRepo = argv[++i].trim();
    else if (a === "--auth-home" && argv[i + 1]) args.authHome = argv[++i].trim();
  }
  return args;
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
  const args = parseCliArgs(process.argv);
  const res = ensureWorkflowAuthorization({
    explicitRepoUrl: args.authRepo,
    authHome: args.authHome,
    force: args.force,
  });
  process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
  process.exitCode = res.ok ? 0 : 1;
}
