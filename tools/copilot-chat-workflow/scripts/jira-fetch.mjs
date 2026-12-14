#!/usr/bin/env node
/**
 * jira-fetch.mjs
 * Zero-pollution Single & Multi-Jira ticket loader + batch queue manager.
 *
 * Supports:
 *   1. Intranet Jira REST API v2/v3 via JIRA_BASE_URL + JIRA_TOKEN (Bearer PAT or email:token Basic)
 *   2. Direct pasted Jira text / markdown file (--text or --text-file) when running offline
 *   3. Multi-Jira ticket inputs in BOTH delivery modes:
 *      - `--delivery-mode combined` : Multi-ticket -> 1 unified PR (e.g. Story + Sub-tasks / related bug)
 *      - `--delivery-mode separate` : Multi-ticket -> Sequential queue of N isolated branches & N separate PRs
 *      - `--delivery-mode auto`     : Auto-combines linked parent/subtasks or explicit user intent; flags
 *                                     `deliveryModeDecisionRequired: true` when >1 unlinked tickets lack intent
 *      - `--advance-queue`          : Marks active queued ticket completed, resets branch to base, and activates next ticket
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { execSync } from "node:child_process";
import { getMemoryLayerDirs } from "./memory-engine.mjs";

function parseArgs(argv) {
  const args = {
    repo: process.cwd(),
    issues: [],
    text: "",
    textFile: "",
    deliveryMode: "auto",
    advanceQueue: false,
    baseBranch: "",
  };
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--repo" && argv[i + 1]) args.repo = path.resolve(argv[++i]);
    else if (a === "--issue" && argv[i + 1]) args.issues.push(argv[++i].trim());
    else if (a === "--text" && argv[i + 1]) args.text = argv[++i];
    else if (a === "--text-file" && argv[i + 1]) args.textFile = path.resolve(argv[++i]);
    else if (a.startsWith("--delivery-mode=")) args.deliveryMode = a.split("=")[1].trim().toLowerCase();
    else if (a === "--delivery-mode" && argv[i + 1]) args.deliveryMode = argv[++i].trim().toLowerCase();
    else if (a === "--advance-queue") args.advanceQueue = true;
    else if (a === "--base" && argv[i + 1]) args.baseBranch = argv[++i].trim();
    else if (!a.startsWith("--")) args.issues.push(a.trim());
  }
  return args;
}

export function computeWorkspaceRunRoot(repoDir) {
  let gitTop = repoDir;
  try {
    gitTop = execSync("git rev-parse --show-toplevel", {
      cwd: repoDir,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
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

function extractJiraBrowseUrl(input, key, baseUrl = "") {
  if (key) {
    const escaped = key.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const exactRe = new RegExp(`https?:\\/\\/[^\\s)"'<>]+\\/browse\\/${escaped}\\b`, "i");
    const exactMatch = String(input || "").match(exactRe);
    if (exactMatch) return exactMatch[0];
  }
  const anyMatch = String(input || "").match(/https?:\/\/[^\s)"'<>]+\/browse\/[A-Z][A-Z0-9_]+-\d+\b/i);
  if (anyMatch && (!key || anyMatch[0].toUpperCase().endsWith(`/${key.toUpperCase()}`))) {
    return anyMatch[0];
  }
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

/**
 * Parses a Figma URL into `{ url, fileKey, nodeId, urlNodeId, hasConcreteScreenNodeId }`.
 * Handles `/design|file|proto/<fileKey>/...` as well as branch URLs `/design/<key>/branch/<branchKey>/...`.
 * Treats missing `node-id` or file/page root ids (`0:0`, `0:1`) as whole-file / page-canvas links that
 * MUST be resolved to a concrete screen Frame before any UI code is written.
 */
export function parseFigmaUrl(rawUrl) {
  const raw = String(rawUrl || "").trim();
  let fileKey = "";
  let rawNodeId = "";
  try {
    const u = new URL(raw);
    const branchMatch = u.pathname.match(/\/(?:design|file|proto)\/[^/]+\/branch\/([a-zA-Z0-9]+)/i);
    const stdMatch = u.pathname.match(/\/(?:design|file|proto)\/([a-zA-Z0-9]+)/i);
    fileKey = branchMatch ? branchMatch[1] : stdMatch ? stdMatch[1] : "";
    rawNodeId = u.searchParams.get("node-id") || "";
  } catch {
    const m = raw.match(/figma\.com\/(?:design|file|proto)\/([a-zA-Z0-9]+)/i);
    fileKey = m ? m[1] : "";
    const nm = raw.match(/[?&]node-id=([^&#\s]+)/i);
    rawNodeId = nm ? nm[1] : "";
  }
  const decoded = rawNodeId ? decodeURIComponent(rawNodeId).trim() : "";
  const nodeId = decoded ? decoded.replace(/-/g, ":") : "";
  const isRootOrDefaultCanvas = !nodeId || /^0:[01]$/.test(nodeId);
  return {
    url: raw,
    fileKey,
    nodeId,
    urlNodeId: nodeId ? nodeId.replace(/:/g, "-") : "",
    hasConcreteScreenNodeId: Boolean(fileKey && nodeId && !isRootOrDefaultCanvas),
  };
}

function tokenizeSearchTerms(text) {
  const raw = String(text || "").toLowerCase();
  const tokens = new Set();
  for (const m of raw.matchAll(/[a-z0-9]{2,}|[\u4e00-\u9fa5]{2,}/g)) {
    const tok = m[0];
    if (!/^(https?|figma|com|design|file|node|jira|browse|story|summary|type|the|and|for|with)$/.test(tok)) {
      tokens.add(tok);
    }
  }
  return [...tokens];
}

function collectCandidateScreenFrames(docRoot, queryText = "", maxCandidates = 8) {
  const terms = tokenizeSearchTerms(queryText);
  const candidates = [];

  function recordFrame(node, pageName, sectionName = "") {
    const b = node.absoluteBoundingBox;
    const w = b?.width ? Math.round(b.width) : null;
    const h = b?.height ? Math.round(b.height) : null;
    // Skip tiny icons/chips (<160px) or giant multi-screen boards (>2400px wide) when dimensions are present
    if (w !== null && h !== null && (w < 160 || h < 160 || w > 2400)) return;
    const hay = `${pageName} ${sectionName} ${node.name || ""}`.toLowerCase();
    let score = 0;
    for (const t of terms) {
      if (String(node.name || "").toLowerCase().includes(t)) score += 3;
      else if (hay.includes(t)) score += 1;
    }
    candidates.push({
      nodeId: node.id,
      urlNodeId: String(node.id || "").replace(/:/g, "-"),
      frameName: node.name || "Untitled",
      pageName,
      sectionName: sectionName || undefined,
      type: node.type,
      dimensions: w && h ? `${w}x${h}` : undefined,
      matchScore: score,
    });
  }

  const pages = docRoot?.type === "DOCUMENT" ? docRoot.children || [] : [docRoot];
  for (const page of pages) {
    if (!page) continue;
    const pageName = page.name || "Page";
    for (const top of page.children || []) {
      if (!top || top.visible === false) continue;
      if (top.type === "SECTION") {
        for (const inner of top.children || []) {
          if (!inner || inner.visible === false) continue;
          if (["FRAME", "COMPONENT", "COMPONENT_SET"].includes(inner.type)) {
            recordFrame(inner, pageName, top.name || "");
          }
        }
      } else if (["FRAME", "COMPONENT", "COMPONENT_SET"].includes(top.type)) {
        recordFrame(top, pageName);
      }
    }
  }

  candidates.sort((a, b) => b.matchScore - a.matchScore);
  return candidates.slice(0, maxCandidates);
}

/**
 * Inspects extracted Figma URLs and checks whether each points to a concrete single-screen Frame
 * or is a whole-repo / multi-screen Canvas URL that requires developer confirmation at Stage 1 Gate 1.
 * When `FIGMA_TOKEN` is set, queries the Figma REST API (`FIGMA_API_BASE` override supported) to
 * detect multi-screen `CANVAS`/`SECTION` nodes and suggest matching top-level screen Frames.
 */
export async function inspectFigmaTargets(figmaUrls = [], contextText = "") {
  if (!Array.isArray(figmaUrls) || figmaUrls.length === 0) {
    return {
      figmaTargets: [],
      figmaScreenResolutionRequired: false,
      figmaBlockerReason: "",
    };
  }

  const figmaToken = (process.env.FIGMA_TOKEN || "").trim();
  const apiBase = (process.env.FIGMA_API_BASE || "https://api.figma.com").replace(/\/+$/, "");
  const headers = figmaToken ? { "X-Figma-Token": figmaToken } : null;
  const targets = [];

  for (const rawUrl of figmaUrls) {
    const parsed = parseFigmaUrl(rawUrl);
    if (!parsed.fileKey) {
      targets.push({
        ...parsed,
        status: "INVALID_FIGMA_URL",
        requiresUserConfirmation: true,
        reason: "Could not parse Figma fileKey from URL.",
        candidateFrames: [],
      });
      continue;
    }

    if (!parsed.hasConcreteScreenNodeId) {
      let candidateFrames = [];
      let apiNote = "";
      if (headers) {
        try {
          const res = await fetch(`${apiBase}/v1/files/${encodeURIComponent(parsed.fileKey)}?depth=3`, {
            headers,
            signal: AbortSignal.timeout(10000),
          });
          if (res.ok) {
            const fileJson = await res.json();
            candidateFrames = collectCandidateScreenFrames(fileJson.document, contextText, 8);
          } else {
            apiNote = `Figma API HTTP ${res.status}`;
          }
        } catch (err) {
          apiNote = err.message;
        }
      }
      targets.push({
        ...parsed,
        status: "WHOLE_FILE_OR_PAGE_LINK",
        requiresUserConfirmation: true,
        reason:
          "Figma URL points to the whole repository file or root page canvas without a specific screen node-id. Do NOT guess UI from Jira text—ask the user to confirm or provide the exact screen Frame node-id.",
        apiNote: apiNote || undefined,
        candidateFrames,
      });
      continue;
    }

    // URL has a non-root node-id; if FIGMA_TOKEN is available, verify it's not a multi-screen CANVAS/SECTION
    if (headers) {
      try {
        const res = await fetch(
          `${apiBase}/v1/files/${encodeURIComponent(parsed.fileKey)}/nodes?ids=${encodeURIComponent(parsed.nodeId)}&depth=2`,
          { headers, signal: AbortSignal.timeout(10000) }
        );
        if (res.ok) {
          const data = await res.json();
          const doc = data?.nodes?.[parsed.nodeId]?.document;
          if (!doc) {
            targets.push({
              ...parsed,
              status: "NODE_NOT_FOUND",
              requiresUserConfirmation: true,
              reason: `Figma node ${parsed.nodeId} was not found in file ${parsed.fileKey}. Ask the user for the valid screen node-id.`,
              candidateFrames: [],
            });
            continue;
          }
          if (["DOCUMENT", "CANVAS", "SECTION"].includes(doc.type)) {
            const candidateFrames = collectCandidateScreenFrames(doc, contextText, 8);
            targets.push({
              ...parsed,
              nodeName: doc.name,
              nodeType: doc.type,
              status: "MULTI_SCREEN_CONTAINER",
              requiresUserConfirmation: true,
              reason: `Figma node ${parsed.nodeId} ("${doc.name}") is a ${doc.type} containing multiple screens rather than a single screen Frame. Ask the user to confirm which specific screen Frame node-id to implement.`,
              candidateFrames,
            });
            continue;
          }
          targets.push({
            ...parsed,
            nodeName: doc.name,
            nodeType: doc.type,
            status: "READY_SCREEN_NODE",
            requiresUserConfirmation: false,
            candidateFrames: [],
          });
          continue;
        }
      } catch {
        // Offline / intranet proxy without Figma reachability during jira-fetch: keep node-id ready for figma_fetch stage
      }
    }

    targets.push({
      ...parsed,
      status: "READY_SCREEN_NODE",
      requiresUserConfirmation: false,
      candidateFrames: [],
    });
  }

  const unresolved = targets.filter((t) => t.requiresUserConfirmation);
  return {
    figmaTargets: targets,
    figmaScreenResolutionRequired: unresolved.length > 0,
    figmaBlockerReason:
      unresolved.length > 0
        ? `Stage 1 Hard Stop: ${unresolved.length} Figma link(s) do not point to a single concrete screen Frame (${unresolved
            .map((u) => `${u.url} -> ${u.status}`)
            .join("; ")}). Present any candidateFrames to the user and get the exact screen node-id before Stage 2/3 coding.`
        : "",
  };
}

/**
 * Extracts ordered, deduplicated `{ key, url }` ticket references from `--issue` args and/or pasted text.
 * Avoids falsely treating incidental ticket mentions inside prose comments as separate tickets when
 * explicit `Issue Key:` headers or `--issue` arguments are provided.
 */
export function extractTicketReferences(issueArgs = [], rawText = "") {
  const refs = new Map(); // key -> { key, url }
  const addRef = (key, url = "") => {
    const normKey = String(key || "").toUpperCase();
    if (!normKey) return;
    const prev = refs.get(normKey);
    if (!prev) {
      refs.set(normKey, { key: normKey, url: url || extractJiraBrowseUrl(rawText, normKey) });
    } else if (!prev.url && url) {
      prev.url = url;
    }
  };

  // 1. Parse all explicit `--issue` tokens (supports multiple URLs/keys separated by spaces/commas/newlines)
  const joinedIssues = issueArgs.join(" ");
  for (const m of joinedIssues.matchAll(/https?:\/\/[^\s,)"'<>]+\/browse\/([A-Z][A-Z0-9_]+-\d+)\b/gi)) {
    addRef(m[1], m[0]);
  }
  for (const m of joinedIssues.matchAll(/\b([A-Z][A-Z0-9_]+-\d+)\b/g)) {
    addRef(m[1], extractJiraBrowseUrl(joinedIssues, m[1]));
  }

  // 2. Also scan `rawText` for explicit `/browse/KEY` URLs or `Issue Key: KEY` headers
  if (rawText) {
    for (const m of rawText.matchAll(/https?:\/\/[^\s,)"'<>]+\/browse\/([A-Z][A-Z0-9_]+-\d+)\b/gi)) {
      addRef(m[1], m[0]);
    }
    for (const m of rawText.matchAll(/(?:^|\n)\s*(?:#+\s*)?Issue\s*Key\s*:\s*([A-Z][A-Z0-9_]+-\d+)\b/gi)) {
      addRef(m[1], extractJiraBrowseUrl(rawText, m[1]));
    }
    // Fallback: if neither `--issue` nor explicit URLs/headers yielded a key, take the first KEY-123 token
    if (refs.size === 0) {
      const firstKey = rawText.match(/\b([A-Z][A-Z0-9_]+-\d+)\b/);
      if (firstKey) addRef(firstKey[1], "");
    }
  }

  return [...refs.values()];
}

function splitPastedTextByTicket(rawText, keys) {
  if (!rawText || keys.length <= 1) return new Map();
  const map = new Map();
  // Locate header positions for each key (e.g. `Issue Key: PROJ-101`, `## PROJ-101`, or browse URL)
  const positions = [];
  for (const key of keys) {
    const escaped = key.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const headerRe = new RegExp(
      `(?:^|\\n)\\s*(?:(?:#+|===+)\\s*.*\\b${escaped}\\b|Issue\\s*Key\\s*:\\s*${escaped}\\b|https?:\\/\\/[^\\s]+\\/browse\\/${escaped}\\b)`,
      "i"
    );
    const m = headerRe.exec(rawText);
    if (m) {
      positions.push({ key, idx: m.index });
    }
  }
  if (positions.length < 2) return map;
  positions.sort((a, b) => a.idx - b.idx);
  for (let i = 0; i < positions.length; i++) {
    const start = positions[i].idx;
    const end = i + 1 < positions.length ? positions[i + 1].idx : rawText.length;
    map.set(positions[i].key, rawText.slice(start, end).trim());
  }
  return map;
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

async function fetchFromJiraApi(ref) {
  let baseUrl = (process.env.JIRA_BASE_URL || "").replace(/\/+$/, "");
  const token = (process.env.JIRA_TOKEN || "").trim();
  if (!baseUrl && ref.url && /^https?:\/\//i.test(ref.url)) {
    const u = new URL(ref.url);
    baseUrl = `${u.protocol}//${u.host}`;
  }
  const key = ref.key;
  if (!baseUrl || !token || !key) return null;

  const url = `${baseUrl}/rest/api/2/issue/${encodeURIComponent(key)}?expand=renderedFields`;
  const res = await fetch(url, {
    headers: { Authorization: buildAuthHeader(token), Accept: "application/json" },
    signal: AbortSignal.timeout(15000),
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

  const parentKey = fields.parent?.key ? String(fields.parent.key).toUpperCase() : "";
  const subtaskKeys = Array.isArray(fields.subtasks)
    ? fields.subtasks.map((s) => String(s?.key || "").toUpperCase()).filter(Boolean)
    : [];
  const linkedIssueKeys = Array.isArray(fields.issuelinks)
    ? fields.issuelinks
        .map((l) => String(l?.inwardIssue?.key || l?.outwardIssue?.key || "").toUpperCase())
        .filter(Boolean)
    : [];

  const combinedText = [fields.summary || "", description, ...comments.map((c) => c.body)].join("\n\n");
  const resolvedKey = String(data.key || key).toUpperCase();
  return {
    source: "jira-rest-api",
    issueKey: resolvedKey,
    issueUrl: extractJiraBrowseUrl(ref.url, resolvedKey, baseUrl),
    issueType: fields.issuetype?.name || "Unknown",
    status: fields.status?.name || "Unknown",
    summary: fields.summary || "",
    description,
    labels: fields.labels || [],
    comments,
    figmaUrls: extractFigmaUrls(combinedText),
    parentKey,
    subtaskKeys,
    linkedIssueKeys,
  };
}

function buildOfflineTicketPayload(ref, segmentText) {
  const bodyText = String(segmentText || ref.url || ref.key).trim();
  const lines = bodyText
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  const summaryLine =
    lines.find((l) => /^Summary\s*:/i.test(l))?.replace(/^Summary\s*:\s*/i, "") ||
    lines.find((l) => !/^(Issue\s*Key|Type)\s*:/i.test(l) && !/^https?:\/\//i.test(l)) ||
    lines[0] ||
    ref.key;
  const explicitType = lines.find((l) => /^Type\s*:/i.test(l))?.replace(/^Type\s*:\s*/i, "");
  const issueType = explicitType
    ? explicitType.trim()
    : /bug|crash|defect|error|regression|异常|报错|崩溃/i.test(bodyText)
      ? "Bug"
      : "Story";
  const parentMatch = bodyText.match(/(?:Parent|Sub-?task\s+of)\s*:\s*([A-Z][A-Z0-9_]+-\d+)/i);

  return {
    source: "pasted-input",
    issueKey: ref.key,
    issueUrl: ref.url || extractJiraBrowseUrl(bodyText, ref.key),
    issueType,
    status: "Open",
    summary: summaryLine.slice(0, 160),
    description: bodyText,
    labels: [],
    comments: [],
    figmaUrls: extractFigmaUrls(bodyText),
    parentKey: parentMatch ? parentMatch[1].toUpperCase() : "",
    subtaskKeys: [],
    linkedIssueKeys: [],
  };
}

function areTicketsExplicitlyRelated(tickets) {
  const keySet = new Set(tickets.map((t) => t.issueKey));
  for (const t of tickets) {
    if (t.parentKey && keySet.has(t.parentKey)) return true;
    if ((t.subtaskKeys || []).some((k) => keySet.has(k))) return true;
    if ((t.linkedIssueKeys || []).some((k) => keySet.has(k))) return true;
  }
  // If multiple tickets share the same parentKey
  const parents = tickets.map((t) => t.parentKey).filter(Boolean);
  if (parents.length >= 2 && new Set(parents).size === 1) return true;
  return false;
}

function inferDeliveryMode(requestedMode, tickets, fullText = "") {
  if (tickets.length <= 1) return { mode: "single", decisionRequired: false, reason: "single-ticket" };
  if (requestedMode === "combined" || requestedMode === "merge" || requestedMode === "single-pr") {
    return { mode: "combined", decisionRequired: false, reason: "explicit-flag-combined" };
  }
  if (requestedMode === "separate" || requestedMode === "queue" || requestedMode === "multi-pr") {
    return { mode: "separate", decisionRequired: false, reason: "explicit-flag-separate" };
  }

  // Auto-detect from user prompt intent or Jira parent/subtask/link relationship
  if (/(合在一个|合并提|一起提|同一个\s*PR|合提|combined\s+PR|single\s+PR|one\s+PR|together\s+in\s+one)/i.test(fullText)) {
    return { mode: "combined", decisionRequired: false, reason: "prompt-requested-combined-pr" };
  }
  if (/(分开提|分别提|各自提|拆开提|多个\s*PR|逐单|separate\s+PRs?|individual\s+PRs?|one\s+PR\s+per)/i.test(fullText)) {
    return { mode: "separate", decisionRequired: false, reason: "prompt-requested-separate-prs" };
  }
  if (areTicketsExplicitlyRelated(tickets)) {
    return { mode: "combined", decisionRequired: false, reason: "jira-parent-subtask-or-linked-issues" };
  }

  // Unlinked multiple tickets with no explicit delivery mode preference -> default to staging combined preview
  // while flagging `decisionRequired: true` so Stage 1 Scout asks the developer before coding!
  return {
    mode: "combined",
    decisionRequired: true,
    reason: "multiple-unlinked-tickets-confirm-combined-vs-separate",
  };
}

function buildCombinedTicketPayload(tickets) {
  const primary = tickets[0];
  const issueKeys = tickets.map((t) => t.issueKey);
  const allFigma = [...new Set(tickets.flatMap((t) => t.figmaUrls || []))];
  const hasBug = tickets.some((t) => /bug/i.test(t.issueType || ""));
  const mergedComments = tickets.flatMap((t) =>
    (t.comments || []).map((c) => ({
      ...c,
      issueKey: t.issueKey,
      body: `[${t.issueKey}] ${c.body}`,
    }))
  );
  const mergedDescription = tickets
    .map((t) => {
      const header = `=== [${t.issueKey}] (${t.issueType}) ${t.summary} ===`;
      const urlLine = t.issueUrl ? `URL: ${t.issueUrl}` : "";
      return [header, urlLine, t.description].filter(Boolean).join("\n");
    })
    .join("\n\n");

  const allFigmaTargets = tickets.flatMap((t) => t.figmaTargets || []);
  const unresolvedFigma = allFigmaTargets.filter((ft) => ft.requiresUserConfirmation);

  return {
    source: primary.source,
    deliveryMode: "combined",
    issueKey: primary.issueKey,
    issueKeys,
    issueUrl: primary.issueUrl,
    issues: tickets.map((t) => ({
      issueKey: t.issueKey,
      issueUrl: t.issueUrl,
      issueType: t.issueType,
      status: t.status,
      summary: t.summary,
      description: t.description,
      comments: t.comments || [],
      figmaUrls: t.figmaUrls || [],
      figmaTargets: t.figmaTargets || [],
      figmaScreenResolutionRequired: Boolean(t.figmaScreenResolutionRequired),
    })),
    issueType: hasBug && tickets.length === 1 ? "Bug" : primary.issueType,
    containsBugTicket: hasBug,
    status: primary.status,
    summary: tickets.map((t) => `${t.issueKey}: ${t.summary}`).join(" | ").slice(0, 240),
    description: mergedDescription,
    labels: [...new Set(tickets.flatMap((t) => t.labels || []))],
    comments: mergedComments,
    figmaUrls: allFigma,
    figmaTargets: allFigmaTargets,
    figmaScreenResolutionRequired: unresolvedFigma.length > 0,
    figmaBlockerReason:
      unresolvedFigma.length > 0
        ? `Stage 1 Hard Stop: ${unresolvedFigma.length} Figma link(s) lack a single concrete screen Frame node-id. Ask the user to confirm the target screen Frame node-id before Stage 2/3 coding.`
        : "",
  };
}

function syncBugRedStateForTicket(repoDir, isBug) {
  try {
    const dirs = getMemoryLayerDirs(repoDir);
    fs.mkdirSync(dirs.stateDir, { recursive: true });
    const redFile = path.join(dirs.stateDir, "bug-red-state.json");
    if (isBug) {
      fs.writeFileSync(
        redFile,
        JSON.stringify({ required: true, proved: false, createdAt: new Date().toISOString() }, null, 2),
        "utf8"
      );
    } else if (fs.existsSync(redFile)) {
      fs.unlinkSync(redFile);
    }
  } catch {}
}

/**
 * Advances a `separate` multi-Jira batch queue to the next pending ticket:
 *   1. Marks current active ticket completed in `batch-queue.json`
 *   2. Checks out `baseBranch` (`main`/`master`/`develop`) if working tree has no dirty tracked edits
 *   3. Switches `state.json` `activeIssueKey` & `issueDir` to the next queued ticket
 *   4. Resets `bug-red-state.json` according to the next ticket's type
 */
export function advanceBatchQueue({ repo = process.cwd(), baseBranch = "" } = {}) {
  const runRoot = computeWorkspaceRunRoot(repo);
  const queueFile = path.join(runRoot, "batch-queue.json");
  const stateFile = path.join(runRoot, "state.json");
  if (!fs.existsSync(queueFile)) {
    return { ok: false, hasNext: false, error: "No multi-ticket batch-queue.json exists for this repository." };
  }

  const queueObj = JSON.parse(fs.readFileSync(queueFile, "utf8"));
  const currentKey = queueObj.queue[queueObj.currentIndex];
  if (currentKey && !queueObj.completed.includes(currentKey)) {
    queueObj.completed.push(currentKey);
  }
  const nextIndex = queueObj.currentIndex + 1;
  if (nextIndex >= queueObj.queue.length) {
    queueObj.currentIndex = queueObj.queue.length;
    queueObj.finishedAt = new Date().toISOString();
    fs.writeFileSync(queueFile, JSON.stringify(queueObj, null, 2), "utf8");
    return {
      ok: true,
      hasNext: false,
      completed: queueObj.completed,
      total: queueObj.queue.length,
    };
  }

  const nextKey = queueObj.queue[nextIndex];
  queueObj.currentIndex = nextIndex;
  queueObj.updatedAt = new Date().toISOString();
  fs.writeFileSync(queueFile, JSON.stringify(queueObj, null, 2), "utf8");

  // Reset git branch back to clean trunk/baseCommitSha and pre-cut the next ticket's isolated branch
  // so PR #2 is NEVER stacked on PR #1's commits even if Ticket #1 committed before branching!
  let checkedOutBranch = "";
  const nextIssueDir = path.join(runRoot, nextKey);
  const nextCtxFile = path.join(nextIssueDir, "jira-context.json");
  const nextTicket = fs.existsSync(nextCtxFile) ? JSON.parse(fs.readFileSync(nextCtxFile, "utf8")) : null;
  try {
    const dirty = execSync("git status --porcelain --untracked-files=no", { cwd: repo, encoding: "utf8" }).trim();
    if (!dirty) {
      const startPoint = queueObj.baseCommitSha || baseBranch || queueObj.baseBranch || "main";
      const prefix = /bug/i.test(nextTicket?.issueType || "") ? "fix" : "feat";
      const nextBranchName = `${prefix}/${nextKey.toLowerCase().replace(/[^a-z0-9._-]+/g, "-")}`;
      execSync(`git checkout -B "${nextBranchName}" "${startPoint}"`, { cwd: repo, stdio: "ignore" });
      checkedOutBranch = nextBranchName;
    }
  } catch {}

  syncBugRedStateForTicket(repo, /bug/i.test(nextTicket?.issueType || ""));

  const nextState = {
    activeIssueKey: nextKey,
    activePhase: "SCOUTING",
    deliveryMode: "separate",
    batchProgress: `${nextIndex + 1}/${queueObj.queue.length}`,
    issueDir: nextIssueDir,
    updatedAt: new Date().toISOString(),
  };
  fs.writeFileSync(stateFile, JSON.stringify(nextState, null, 2), "utf8");

  return {
    ok: true,
    hasNext: true,
    previousIssueKey: currentKey,
    activeIssueKey: nextKey,
    batchProgress: nextState.batchProgress,
    remainingIssues: queueObj.queue.slice(nextIndex),
    checkedOutBranch: checkedOutBranch || null,
    issueDir: nextIssueDir,
    ticket: nextTicket,
  };
}

async function main() {
  const args = parseArgs(process.argv);
  const runRoot = computeWorkspaceRunRoot(args.repo);
  fs.mkdirSync(runRoot, { recursive: true });

  if (args.advanceQueue) {
    const adv = advanceBatchQueue({ repo: args.repo, baseBranch: args.baseBranch });
    process.stdout.write(`${JSON.stringify(adv, null, 2)}\n`);
    process.exitCode = adv.ok ? 0 : 1;
    return;
  }

  let rawText = args.text;
  if (!rawText && args.textFile && fs.existsSync(args.textFile)) {
    rawText = fs.readFileSync(args.textFile, "utf8");
  }

  const refs = extractTicketReferences(args.issues, rawText);
  const combinedInputText = [...args.issues, rawText].filter(Boolean).join("\n").trim();

  if (refs.length === 0 && !combinedInputText) {
    process.stderr.write(
      `${JSON.stringify({ ok: false, error: "No Jira issue URL/key or pasted ticket content provided." }, null, 2)}\n`
    );
    process.exitCode = 1;
    return;
  }

  const effectiveRefs =
    refs.length > 0 ? refs : [{ key: `LOCAL-${Date.now()}`, url: "" }];
  const perTicketTextMap = splitPastedTextByTicket(rawText, effectiveRefs.map((r) => r.key));

  const tickets = [];
  for (const ref of effectiveRefs) {
    let fetched = null;
    if (process.env.JIRA_TOKEN || (ref.url && /^https?:\/\//i.test(ref.url) && !rawText)) {
      try {
        fetched = await fetchFromJiraApi(ref);
      } catch (err) {
        if (!rawText) {
          process.stderr.write(
            `${JSON.stringify(
              {
                ok: false,
                failedIssue: ref.key,
                error: err.message,
                hint: "Set JIRA_BASE_URL & JIRA_TOKEN or pass pasted ticket text via --text / --text-file.",
              },
              null,
              2
            )}\n`
          );
          process.exitCode = 1;
          return;
        }
      }
    }
    if (!fetched) {
      const seg = perTicketTextMap.get(ref.key) || rawText || ref.url || ref.key;
      fetched = buildOfflineTicketPayload(ref, seg);
    }
    tickets.push(fetched);
  }

  const modeInfo = inferDeliveryMode(args.deliveryMode, tickets, combinedInputText);
  const stateFile = path.join(runRoot, "state.json");
  const queueFile = path.join(runRoot, "batch-queue.json");

  // Always write each individual ticket's context folder so switching between combined & separate is instant
  for (const t of tickets) {
    const figmaInspection = await inspectFigmaTargets(
      t.figmaUrls || [],
      [t.summary || "", t.description || "", ...(t.comments || []).map((c) => c.body)].join("\n")
    );
    t.figmaTargets = figmaInspection.figmaTargets;
    t.figmaScreenResolutionRequired = figmaInspection.figmaScreenResolutionRequired;
    t.figmaBlockerReason = figmaInspection.figmaBlockerReason;

    const singleDir = path.join(runRoot, t.issueKey);
    fs.mkdirSync(singleDir, { recursive: true });
    const singlePayload = {
      ...t,
      deliveryMode: modeInfo.mode === "separate" ? "separate" : "single",
      issueKeys: [t.issueKey],
      issues: [
        {
          issueKey: t.issueKey,
          issueUrl: t.issueUrl,
          issueType: t.issueType,
          status: t.status,
          summary: t.summary,
          description: t.description,
          comments: t.comments || [],
          figmaUrls: t.figmaUrls || [],
          figmaTargets: t.figmaTargets || [],
          figmaScreenResolutionRequired: t.figmaScreenResolutionRequired,
        },
      ],
    };
    fs.writeFileSync(path.join(singleDir, "jira-context.json"), JSON.stringify(singlePayload, null, 2), "utf8");
  }

  if (modeInfo.mode === "separate" && tickets.length > 1) {
    let baseCommitSha = "";
    let detectedBaseBranch = args.baseBranch || "";
    try {
      baseCommitSha = execSync("git rev-parse HEAD", {
        cwd: args.repo,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
      }).trim();
      if (!detectedBaseBranch) {
        detectedBaseBranch = execSync("git symbolic-ref --short HEAD", {
          cwd: args.repo,
          encoding: "utf8",
          stdio: ["ignore", "pipe", "ignore"],
        }).trim();
      }
    } catch {}

    const first = tickets[0];
    // Pre-cut isolated branch for Ticket #1 off clean trunk so `main` never moves!
    try {
      const dirty = execSync("git status --porcelain --untracked-files=no", { cwd: args.repo, encoding: "utf8" }).trim();
      if (!dirty && baseCommitSha) {
        const prefix = /bug/i.test(first.issueType || "") ? "fix" : "feat";
        const firstBranch = `${prefix}/${first.issueKey.toLowerCase().replace(/[^a-z0-9._-]+/g, "-")}`;
        execSync(`git checkout -B "${firstBranch}" "${baseCommitSha}"`, { cwd: args.repo, stdio: "ignore" });
      }
    } catch {}

    const queueObj = {
      deliveryMode: "separate",
      baseBranch: detectedBaseBranch || "main",
      baseCommitSha,
      queue: tickets.map((t) => t.issueKey),
      completed: [],
      currentIndex: 0,
      createdAt: new Date().toISOString(),
    };
    fs.writeFileSync(queueFile, JSON.stringify(queueObj, null, 2), "utf8");

    const firstDir = path.join(runRoot, first.issueKey);
    syncBugRedStateForTicket(args.repo, /bug/i.test(first.issueType || ""));

    const state = {
      activeIssueKey: first.issueKey,
      activePhase: "SCOUTING",
      deliveryMode: "separate",
      batchProgress: `1/${tickets.length}`,
      issueDir: firstDir,
      updatedAt: new Date().toISOString(),
    };
    fs.writeFileSync(stateFile, JSON.stringify(state, null, 2), "utf8");

    process.stdout.write(
      `${JSON.stringify(
        {
          ok: true,
          deliveryMode: "separate",
          deliveryModeReason: modeInfo.reason,
          deliveryModeDecisionRequired: false,
          figmaScreenResolutionRequired: Boolean(first.figmaScreenResolutionRequired),
          figmaBlockerReason: first.figmaBlockerReason || undefined,
          totalTickets: tickets.length,
          batchQueue: queueObj.queue,
          activeIssueKey: first.issueKey,
          batchProgress: state.batchProgress,
          runRoot,
          issueDir: firstDir,
          stateFile,
          ticket: first,
        },
        null,
        2
      )}\n`
    );
    return;
  }

  // Remove any stale `batch-queue.json` when running in `single` or `combined` mode
  if (fs.existsSync(queueFile)) {
    fs.unlinkSync(queueFile);
  }

  const activePayload =
    tickets.length > 1 ? buildCombinedTicketPayload(tickets) : JSON.parse(
      fs.readFileSync(path.join(runRoot, tickets[0].issueKey, "jira-context.json"), "utf8")
    );

  const primaryDir = path.join(runRoot, activePayload.issueKey);
  fs.mkdirSync(primaryDir, { recursive: true });
  fs.writeFileSync(path.join(primaryDir, "jira-context.json"), JSON.stringify(activePayload, null, 2), "utf8");

  const state = {
    activeIssueKey: activePayload.issueKey,
    issueKeys: activePayload.issueKeys,
    activePhase: "SCOUTING",
    deliveryMode: modeInfo.mode,
    issueDir: primaryDir,
    updatedAt: new Date().toISOString(),
  };
  fs.writeFileSync(stateFile, JSON.stringify(state, null, 2), "utf8");

  process.stdout.write(
    `${JSON.stringify(
      {
        ok: true,
        deliveryMode: modeInfo.mode,
        deliveryModeReason: modeInfo.reason,
        deliveryModeDecisionRequired: modeInfo.decisionRequired,
        figmaScreenResolutionRequired: Boolean(activePayload.figmaScreenResolutionRequired),
        figmaBlockerReason: activePayload.figmaBlockerReason || undefined,
        totalTickets: tickets.length,
        issueKeys: activePayload.issueKeys,
        runRoot,
        issueDir: primaryDir,
        stateFile,
        ticket: activePayload,
      },
      null,
      2
    )}\n`
  );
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
