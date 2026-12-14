#!/usr/bin/env node
/**
 * jira-fetch.mjs
 * Zero-pollution Jira ticket loader + run-workspace initializer.
 * Supports:
 *   1. Intranet Jira REST API v2/v3 via JIRA_BASE_URL + JIRA_TOKEN (Bearer PAT or email:token Basic)
 *   2. Direct pasted Jira text / markdown file (--text or stdin) when running offline
 * Stores run state ONLY under ~/.copilot/runs/<repo-slug>__<key>/ (0 files in Git repo).
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { execSync } from "node:child_process";

function parseArgs(argv) {
  const args = { repo: process.cwd(), issue: "", text: "", textFile: "" };
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--repo" && argv[i + 1]) args.repo = path.resolve(argv[++i]);
    else if (a === "--issue" && argv[i + 1]) args.issue = argv[++i].trim();
    else if (a === "--text" && argv[i + 1]) args.text = argv[++i];
    else if (a === "--text-file" && argv[i + 1]) args.textFile = path.resolve(argv[++i]);
    else if (!a.startsWith("--") && !args.issue) args.issue = a.trim();
  }
  return args;
}

export function computeWorkspaceRunRoot(repoDir) {
  let gitTop = repoDir;
  try {
    gitTop = execSync("git rev-parse --show-toplevel", { cwd: repoDir, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  } catch {}
  if (fs.existsSync(gitTop)) gitTop = fs.realpathSync(gitTop);
  const hash = crypto.createHash("sha1").update(gitTop).digest("hex").slice(0, 10);
  const slug = path.basename(gitTop).replace(/[^a-zA-Z0-9._-]/g, "_");
  const baseRuns =
    process.env.AGENT_WORKFLOW_RUNS_DIR ||
    (process.env.AGENT_WORKFLOW_HOME
      ? path.join(path.resolve(process.env.AGENT_WORKFLOW_HOME), "runs")
      : path.join(os.homedir(), ".agent-workflow", "runs"));
  return path.join(baseRuns, `${slug}-${hash}`);
}

function extractIssueKey(input) {
  const m = String(input || "").match(/\b([A-Z][A-Z0-9_]+-\d+)\b/);
  return m ? m[1] : "";
}

function extractJiraBrowseUrl(input, key, baseUrl = "") {
  const m = String(input || "").match(/https?:\/\/[^\s)"'<>]+\/browse\/[A-Z][A-Z0-9_]+-\d+/i);
  if (m) return m[0];
  const cleanBase = String(baseUrl || process.env.JIRA_BASE_URL || "").replace(/\/+$/, "");
  if (cleanBase && key && !/^LOCAL-\d+$/i.test(key)) {
    return `${cleanBase}/browse/${key}`;
  }
  return "";
}

function extractFigmaUrls(text) {
  const urls = new Set();
  const re = /https?:\/\/[^\s)"'<>]*figma\.com\/(?:design|file|proto)\/[^\s)"'<>]+/gi;
  for (const m of String(text || "").matchAll(re)) urls.add(m[0]);
  return [...urls];
}

function adfToPlainText(node) {
  if (!node) return "";
  if (typeof node === "string") return node;
  if (Array.isArray(node)) return node.map(adfToPlainText).join("");
  let out = "";
  if (node.text) out += node.text;
  if (node.attrs?.url) out += ` (${node.attrs.url}) `;
  if (node.content) out += adfToPlainText(node.content);
  if (["paragraph", "heading", "listItem", "codeBlock", "blockquote"].includes(node.type)) out += "\n";
  return out;
}

function buildAuthHeader(token) {
  if (token.includes(":")) return `Basic ${Buffer.from(token).toString("base64")}`;
  return `Bearer ${token}`;
}

async function fetchFromJiraApi(issueInput) {
  let baseUrl = (process.env.JIRA_BASE_URL || "").replace(/\/+$/, "");
  const token = (process.env.JIRA_TOKEN || "").trim();
  if (!baseUrl && /^https?:\/\//i.test(issueInput)) {
    const u = new URL(issueInput);
    baseUrl = `${u.protocol}//${u.host}`;
  }
  const key = extractIssueKey(issueInput);
  if (!baseUrl || !token || !key) return null;

  const url = `${baseUrl}/rest/api/2/issue/${encodeURIComponent(key)}?expand=renderedFields`;
  const res = await fetch(url, {
    headers: { Authorization: buildAuthHeader(token), Accept: "application/json" },
  });
  if (!res.ok) {
    throw new Error(`Jira API returned HTTP ${res.status} for ${key}`);
  }
  const data = await res.json();
  const fields = data.fields || {};
  const description = adfToPlainText(fields.description).trim();
  const comments = (fields.comment?.comments || []).map((c) => ({
    author: c.author?.displayName || c.author?.name || "unknown",
    created: c.created || "",
    body: adfToPlainText(c.body).trim(),
  }));

  const combinedText = [fields.summary || "", description, ...comments.map((c) => c.body)].join("\n\n");
  const resolvedKey = data.key || key;
  return {
    source: "jira-rest-api",
    issueKey: resolvedKey,
    issueUrl: extractJiraBrowseUrl(issueInput, resolvedKey, baseUrl),
    issueType: fields.issuetype?.name || "Unknown",
    status: fields.status?.name || "Unknown",
    summary: fields.summary || "",
    description,
    labels: fields.labels || [],
    comments,
    figmaUrls: extractFigmaUrls(combinedText),
  };
}

async function main() {
  const args = parseArgs(process.argv);
  const runRoot = computeWorkspaceRunRoot(args.repo);
  fs.mkdirSync(runRoot, { recursive: true });

  let rawText = args.text;
  if (!rawText && args.textFile && fs.existsSync(args.textFile)) {
    rawText = fs.readFileSync(args.textFile, "utf8");
  }

  let payload = null;
  if (args.issue && (process.env.JIRA_TOKEN || /^https?:\/\//i.test(args.issue))) {
    try {
      payload = await fetchFromJiraApi(args.issue);
    } catch (err) {
      if (!rawText) {
        process.stderr.write(
          `${JSON.stringify({ ok: false, error: err.message, hint: "Set JIRA_BASE_URL & JIRA_TOKEN or pass pasted ticket text via --text / --text-file." }, null, 2)}\n`
        );
        process.exitCode = 1;
        return;
      }
    }
  }

  if (!payload) {
    const key = extractIssueKey(args.issue || rawText) || `LOCAL-${Date.now()}`;
    const combined = [args.issue, rawText].filter(Boolean).join("\n").trim();
    if (!combined) {
      process.stderr.write(
        `${JSON.stringify({ ok: false, error: "No Jira issue URL/key or pasted ticket content provided." }, null, 2)}\n`
      );
      process.exitCode = 1;
      return;
    }
    payload = {
      source: "pasted-input",
      issueKey: key,
      issueUrl: extractJiraBrowseUrl(combined, key),
      issueType: /bug|crash|defect|error|regression|异常|报错|崩溃/i.test(combined) ? "Bug" : "Story",
      status: "Open",
      summary: combined.split(/\r?\n/)[0].slice(0, 160),
      description: combined,
      labels: [],
      comments: [],
      figmaUrls: extractFigmaUrls(combined),
    };
  }

  const issueDir = path.join(runRoot, payload.issueKey);
  fs.mkdirSync(issueDir, { recursive: true });

  const ticketFile = path.join(issueDir, "jira-context.json");
  fs.writeFileSync(ticketFile, JSON.stringify(payload, null, 2), "utf8");

  const stateFile = path.join(runRoot, "state.json");
  const state = {
    activeIssueKey: payload.issueKey,
    activePhase: "SCOUTING",
    issueDir,
    updatedAt: new Date().toISOString(),
  };
  fs.writeFileSync(stateFile, JSON.stringify(state, null, 2), "utf8");

  console.log(JSON.stringify({ ok: true, runRoot, issueDir, stateFile, ticket: payload }, null, 2));
}

function isDirectCliRun(metaUrl) {
  const entry = process.argv[1];
  if (!entry || entry.startsWith("/$bunfs/")) return false;
  if (metaUrl === `file://${entry}`) return true;
  try {
    return metaUrl === `file://${fs.realpathSync(entry)}`;
  } catch {
    return false;
  }
}

if (isDirectCliRun(import.meta.url)) {
  main();
}
