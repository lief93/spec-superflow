#!/usr/bin/env node
/**
 * notify-hook.mjs
 * Claude-Code-style 0s / 6s / 60s delayed-cancel human-attention notification router.
 *
 * Zero OS permissions required. Zero overhead when unconfigured.
 * Consumer configuration (via environment variables):
 *   - SPEC_SUPERFLOW_NOTIFY_CMD      : Shell command or executable script path (receives JSON on stdin + SF_NOTIFY_* env vars)
 *   - SPEC_SUPERFLOW_NOTIFY_WEBHOOK  : HTTP/HTTPS endpoint (receives POST JSON body)
 * Optional timing overrides (seconds):
 *   - SPEC_SUPERFLOW_NOTIFY_QUESTION_SECONDS   (default: 0)
 *   - SPEC_SUPERFLOW_NOTIFY_PERMISSION_SECONDS (default: 6)
 *   - SPEC_SUPERFLOW_NOTIFY_IDLE_SECONDS       (default: 60)
 */
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { spawn } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import { getMemoryLayerDirs } from "./memory-engine.mjs";

const __filename = fileURLToPath(import.meta.url);
const DELIVERY_TIMEOUT_MS = 3000;
const DEDUPE_WINDOW_MS = 5000;

const QUESTION_TOOL_RE =
  /^(?:ask_user|ask_question|ask_questions|vscode_askQuestions|AskUserQuestion)$/i;

const SECRET_PATTERNS = [
  /(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi,
  /\b(?:ghp|gho|ghu|ghs|ghr|figd|sk|xoxb|xoxp)_[A-Za-z0-9_-]{8,}\b/g,
  /((?:token|password|passwd|secret|api[_-]?key)\s*[:=]\s*["']?)[^\s"',;}{]{6,}/gi,
];

export function isNotificationConfigured(env = process.env) {
  return Boolean(
    String(env.SPEC_SUPERFLOW_NOTIFY_CMD || "").trim() ||
      String(env.SPEC_SUPERFLOW_NOTIFY_WEBHOOK || "").trim()
  );
}

export function isInteractiveQuestionTool(toolName) {
  return QUESTION_TOOL_RE.test(String(toolName || "").trim());
}

export function redactSecrets(text) {
  let out = String(text || "");
  for (const re of SECRET_PATTERNS) {
    out = out.replace(re, (m, prefix) => (prefix ? `${prefix}[REDACTED]` : "[REDACTED]"));
  }
  return out;
}

function truncateClean(text, maxLen = 240) {
  const clean = redactSecrets(String(text || "").replace(/\s+/g, " ").trim());
  if (!clean) return "";
  return clean.length > maxLen ? `${clean.slice(0, maxLen - 3)}...` : clean;
}

export function extractQuestionSummary(toolInput = {}, fallback = "") {
  if (typeof toolInput === "string") return truncateClean(toolInput);
  if (toolInput && typeof toolInput === "object") {
    if (Array.isArray(toolInput.questions) && toolInput.questions.length > 0) {
      const first = toolInput.questions[0];
      const q =
        typeof first === "string"
          ? first
          : first?.question || first?.prompt || first?.header || first?.title || "";
      if (q) {
        const suffix = toolInput.questions.length > 1 ? ` (+${toolInput.questions.length - 1} more)` : "";
        return truncateClean(`${q}${suffix}`);
      }
    }
    const direct =
      toolInput.question ||
      toolInput.prompt ||
      toolInput.message ||
      toolInput.title ||
      toolInput.header ||
      "";
    if (direct) return truncateClean(direct);
  }
  return truncateClean(fallback) || "Agent is waiting for your choice.";
}

export function parseDelaySeconds(rawValue, defaultSeconds) {
  if (rawValue === undefined || rawValue === null || String(rawValue).trim() === "") {
    return defaultSeconds;
  }
  const n = Number(rawValue);
  if (!Number.isFinite(n) || n < 0) return defaultSeconds;
  return n;
}

export function getNotifyDelays(env = process.env) {
  return {
    question_prompt: parseDelaySeconds(env.SPEC_SUPERFLOW_NOTIFY_QUESTION_SECONDS, 0),
    permission_prompt: parseDelaySeconds(env.SPEC_SUPERFLOW_NOTIFY_PERMISSION_SECONDS, 6),
    idle_prompt: parseDelaySeconds(env.SPEC_SUPERFLOW_NOTIFY_IDLE_SECONDS, 60),
  };
}

function readActiveIssueKey(repoDir) {
  try {
    const statePath = path.join(repoDir, ".audit", "state.json");
    if (!fs.existsSync(statePath)) return "";
    const parsed = JSON.parse(fs.readFileSync(statePath, "utf8"));
    return String(parsed?.activeIssueKey || parsed?.issueKey || "").trim();
  } catch {
    return "";
  }
}

function getNotifyStatePath(repoDir, sessionId) {
  const { stateDir } = getMemoryLayerDirs(repoDir);
  fs.mkdirSync(stateDir, { recursive: true });
  const key = String(sessionId || "default").replace(/[^a-zA-Z0-9_-]/g, "_");
  return path.join(stateDir, `notify-${key}.json`);
}

function readJsonSafe(filePath) {
  try {
    if (!fs.existsSync(filePath)) return null;
    return JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch {
    return null;
  }
}

function writeJsonAtomic(filePath, data) {
  const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + "\n", "utf8");
  fs.renameSync(tmp, filePath);
}

function killPidBestEffort(pid) {
  if (!pid || !Number.isInteger(pid) || pid <= 0 || pid === process.pid) return;
  try {
    process.kill(pid, "SIGTERM");
  } catch {}
}

function defaultTitleForEvent(event, issueKey, repoName) {
  const tag = issueKey ? `[${issueKey}]` : `[${repoName}]`;
  if (event === "question_prompt") return `${tag} Decision needed`;
  if (event === "permission_prompt") return `${tag} Approval needed`;
  return `${tag} Waiting for your response`;
}

export function cancelPendingNotification({ repoDir, sessionId = "", events = null, env = process.env } = {}) {
  if (!isNotificationConfigured(env)) return { cancelled: false, reason: "unconfigured" };
  try {
    const statePath = getNotifyStatePath(repoDir, sessionId);
    const cur = readJsonSafe(statePath);
    if (!cur || cur.status !== "pending") return { cancelled: false };
    if (Array.isArray(events) && events.length > 0 && !events.includes(cur.event)) {
      return { cancelled: false };
    }
    killPidBestEffort(cur.pid);
    if (cur.payloadFile && fs.existsSync(cur.payloadFile)) {
      try {
        fs.unlinkSync(cur.payloadFile);
      } catch {}
    }
    writeJsonAtomic(statePath, {
      ...cur,
      status: "cancelled",
      token: null,
      pid: null,
      payloadFile: null,
      updatedAt: new Date().toISOString(),
    });
    return { cancelled: true, event: cur.event };
  } catch {
    return { cancelled: false };
  }
}

export function scheduleHumanNotification({
  repoDir,
  sessionId = "",
  event = "idle_prompt",
  title = "",
  message = "",
  delaySeconds = undefined,
  env = process.env,
} = {}) {
  if (!isNotificationConfigured(env)) return { scheduled: false, reason: "unconfigured" };
  try {
    const delays = getNotifyDelays(env);
    const effectiveDelaySec =
      delaySeconds !== undefined ? parseDelaySeconds(delaySeconds, 0) : delays[event] ?? 60;
    const delayMs = Math.round(effectiveDelaySec * 1000);

    const statePath = getNotifyStatePath(repoDir, sessionId);
    const cur = readJsonSafe(statePath);
    const issueKey = readActiveIssueKey(repoDir);
    const repoName = path.basename(path.resolve(repoDir || process.cwd()));
    const cleanMsg = truncateClean(message) || "Agent is waiting for your input.";
    const cleanTitle = truncateClean(title, 120) || defaultTitleForEvent(event, issueKey, repoName);
    const dedupeKey = crypto.createHash("sha1").update(`${event}|${cleanTitle}|${cleanMsg}`).digest("hex");

    // Deduplicate rapid back-to-back events for the same prompt (e.g. PreToolUse + Notification elicitation_dialog)
    if (
      cur &&
      cur.lastSentKey === dedupeKey &&
      cur.lastSentAt &&
      Date.now() - Date.parse(cur.lastSentAt) < DEDUPE_WINDOW_MS
    ) {
      return { scheduled: false, reason: "deduplicated" };
    }

    // Cancel any prior pending timer for this session so only the latest event is active
    if (cur && cur.status === "pending") {
      killPidBestEffort(cur.pid);
      if (cur.payloadFile && fs.existsSync(cur.payloadFile)) {
        try {
          fs.unlinkSync(cur.payloadFile);
        } catch {}
      }
    }

    const token = `${Date.now()}-${process.pid}-${crypto.randomBytes(4).toString("hex")}`;
    const payloadFile = `${statePath}.${token}.payload.json`;
    const payload = {
      event,
      issueKey,
      repo: repoName,
      title: cleanTitle,
      message: cleanMsg,
      sessionId: String(sessionId || ""),
      timestamp: new Date().toISOString(),
    };
    fs.writeFileSync(payloadFile, JSON.stringify(payload, null, 2) + "\n", "utf8");

    const child = spawn(
      process.execPath,
      [
        __filename,
        "--deliver",
        "--state-file",
        statePath,
        "--token",
        token,
        "--delay-ms",
        String(delayMs),
        "--payload-file",
        payloadFile,
      ],
      {
        cwd: repoDir || process.cwd(),
        env,
        detached: true,
        stdio: "ignore",
      }
    );
    child.unref();

    writeJsonAtomic(statePath, {
      status: "pending",
      token,
      event,
      dedupeKey,
      pid: child.pid || null,
      payloadFile,
      lastSentKey: cur?.lastSentKey || null,
      lastSentAt: cur?.lastSentAt || null,
      updatedAt: new Date().toISOString(),
    });
    return { scheduled: true, token, delayMs, event, statePath };
  } catch {
    return { scheduled: false, reason: "error" };
  }
}

function runNotifyCommand(cmd, payload, env) {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (ok) => {
      if (settled) return;
      settled = true;
      resolve(ok);
    };
    try {
      const child = spawn(cmd, {
        shell: true,
        stdio: ["pipe", "ignore", "ignore"],
        env: {
          ...env,
          SF_NOTIFY_EVENT: String(payload.event || ""),
          SF_NOTIFY_ISSUE: String(payload.issueKey || ""),
          SF_NOTIFY_REPO: String(payload.repo || ""),
          SF_NOTIFY_TITLE: String(payload.title || ""),
          SF_NOTIFY_MESSAGE: String(payload.message || ""),
          SF_NOTIFY_TIMESTAMP: String(payload.timestamp || ""),
        },
      });
      const timer = setTimeout(() => {
        try {
          child.kill("SIGKILL");
        } catch {}
        finish(false);
      }, DELIVERY_TIMEOUT_MS);
      child.on("error", () => {
        clearTimeout(timer);
        finish(false);
      });
      child.on("close", (code) => {
        clearTimeout(timer);
        finish(code === 0);
      });
      child.stdin.on("error", () => {});
      child.stdin.end(JSON.stringify(payload) + "\n", "utf8");
    } catch {
      finish(false);
    }
  });
}

async function postNotifyWebhook(webhookUrl, payload) {
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), DELIVERY_TIMEOUT_MS);
    try {
      const res = await fetch(webhookUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
        signal: controller.signal,
      });
      return res.ok;
    } finally {
      clearTimeout(timer);
    }
  } catch {
    return false;
  }
}

export async function deliverNotificationPayload(payload, env = process.env) {
  const tasks = [];
  const cmd = String(env.SPEC_SUPERFLOW_NOTIFY_CMD || "").trim();
  const webhook = String(env.SPEC_SUPERFLOW_NOTIFY_WEBHOOK || "").trim();
  if (cmd) tasks.push(runNotifyCommand(cmd, payload, env));
  if (webhook) tasks.push(postNotifyWebhook(webhook, payload));
  if (tasks.length === 0) return false;
  const results = await Promise.all(tasks);
  return results.some(Boolean);
}

async function runDeliverWorker(argv) {
  const getArg = (flag) => {
    const idx = argv.indexOf(flag);
    return idx >= 0 && idx + 1 < argv.length ? argv[idx + 1] : "";
  };
  const stateFile = getArg("--state-file");
  const token = getArg("--token");
  const delayMs = Math.max(0, Number(getArg("--delay-ms") || 0));
  const payloadFile = getArg("--payload-file");

  if (!stateFile || !token || !payloadFile) return;

  if (delayMs > 0) {
    await new Promise((resolve) => setTimeout(resolve, delayMs));
  }

  const state = readJsonSafe(stateFile);
  if (!state || state.status !== "pending" || state.token !== token) {
    try {
      if (fs.existsSync(payloadFile)) fs.unlinkSync(payloadFile);
    } catch {}
    return;
  }

  const payload = readJsonSafe(payloadFile);
  try {
    if (fs.existsSync(payloadFile)) fs.unlinkSync(payloadFile);
  } catch {}
  if (!payload) return;

  const sentAt = new Date().toISOString();
  try {
    writeJsonAtomic(stateFile, {
      ...state,
      status: "sent",
      token: null,
      pid: null,
      payloadFile: null,
      lastSentKey: state.dedupeKey || null,
      lastSentAt: sentAt,
      updatedAt: sentAt,
    });
  } catch {}

  await deliverNotificationPayload(payload, process.env);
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

if (isDirectCliRun(import.meta.url) && process.argv.includes("--deliver")) {
  runDeliverWorker(process.argv.slice(2)).catch(() => {});
}
