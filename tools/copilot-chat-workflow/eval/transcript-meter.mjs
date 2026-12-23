#!/usr/bin/env node
/**
 * transcript-meter.mjs
 * Recursive Antigravity `transcript.jsonl` parser & Hydrogen credit meter.
 *
 * Walks a root conversationId (or transcript.jsonl path), recursively discovers
 * all child subagents spawned via `invoke_subagent`, aggregates exact token counts
 * and estimated Hydrogen credits, and emits a normalized `transcriptSummary`
 * compatible with `gradeLayer3Transcript` in `graders.mjs`.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

const DEFAULT_BRAIN_ROOT = path.join(os.homedir(), ".gemini", "antigravity", "brain");
const HYDROGEN_CREDIT_DIVISOR = 175_000;

export function resolveTranscriptPath(convIdOrPath, brainRoot = DEFAULT_BRAIN_ROOT) {
  const raw = String(convIdOrPath || "").trim();
  if (!raw) return "";
  if (fs.existsSync(raw) && fs.statSync(raw).isFile()) {
    const fullSibling = raw.replace(/transcript\.jsonl$/, "transcript_full.jsonl");
    return fs.existsSync(fullSibling) ? fullSibling : raw;
  }
  const fullPath = path.join(brainRoot, raw, ".system_generated", "logs", "transcript_full.jsonl");
  if (fs.existsSync(fullPath)) return fullPath;
  return path.join(brainRoot, raw, ".system_generated", "logs", "transcript.jsonl");
}

function normalizeAntigravityToolCall(tc) {
  const rawName = String(tc?.name || "").trim();
  const lower = rawName.toLowerCase();
  const args = tc?.args && typeof tc.args === "object" ? tc.args : {};

  if (lower === "run_command") {
    return {
      tool: "bash",
      input: { command: String(args.CommandLine || args.command || "") },
    };
  }
  if (lower === "write_file") {
    return {
      tool: "write",
      input: { filePath: String(args.Path || args.path || "") },
    };
  }
  if (lower === "edit_file") {
    return {
      tool: "edit",
      input: { filePath: String(args.Path || args.path || "") },
    };
  }
  if (lower === "read_file") {
    return {
      tool: "read",
      input: { filePath: String(args.Path || args.path || "") },
    };
  }
  if (lower === "invoke_subagent") {
    return {
      tool: "task",
      input: {
        role: String(args.Role || args.role || ""),
        typeName: String(args.TypeName || args.typeName || ""),
        prompt: String(args.Prompt || args.prompt || ""),
      },
    };
  }
  return { tool: lower, input: args };
}

function extractChildConversationIds(text) {
  const ids = new Set();
  const s = String(text || "");
  for (const m of s.matchAll(/"conversationId"\s*:\s*"([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})"/gi)) {
    ids.add(m[1].toLowerCase());
  }
  for (const m of s.matchAll(/\bconversationId[=:]\s*([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\b/gi)) {
    ids.add(m[1].toLowerCase());
  }
  return [...ids];
}

function inferConversationIdFromPath(transcriptPath) {
  const m = String(transcriptPath || "").match(/\/brain\/([0-9a-f-]{36})\/\.system_generated\//i);
  return m ? m[1].toLowerCase() : path.basename(path.dirname(transcriptPath));
}

function parseSingleTranscriptFile(transcriptPath, conversationId, isRoot) {
  const rows = [];
  if (fs.existsSync(transcriptPath)) {
    const raw = fs.readFileSync(transcriptPath, "utf8");
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || !trimmed.startsWith("{")) continue;
      try {
        rows.push(JSON.parse(trimmed));
      } catch {}
    }
  }

  let model = "";
  let turns = 0;
  let uncachedInputTokens = 0;
  let cacheReadTokens = 0;
  let outputTokens = 0;
  let peakInputTokens = 0;
  let assistantFinalText = "";
  let lastParentSendMessage = "";
  let subagentsSpawned = 0;

  const toolEvents = [];
  const childConvIds = new Set();
  const pendingTools = [];
  const bgTaskEvents = new Map();

  for (const row of rows) {
    const ts = row.created_at ? Date.parse(row.created_at) || 0 : 0;

    if (row.type === "PLANNER_RESPONSE") {
      turns += 1;
      if (row.model) model = String(row.model);
      const inTok = Number(row.input_tokens) || 0;
      const cacheTok = Number(row.cache_read_tokens) || 0;
      const outTok = Number(row.output_tokens) || 0;
      uncachedInputTokens += inTok;
      cacheReadTokens += cacheTok;
      outputTokens += outTok;

      const stepIn = inTok + cacheTok;
      if (stepIn > peakInputTokens) peakInputTokens = stepIn;

      if (isRoot && typeof row.content === "string" && row.content.trim()) {
        assistantFinalText = lastParentSendMessage
          ? `${lastParentSendMessage}\n${row.content}`
          : row.content;
      }

      if (Array.isArray(row.tool_calls)) {
        for (const tc of row.tool_calls) {
          if (isRoot && String(tc?.name || "").toLowerCase() === "send_message") {
            const msgText = String(tc?.args?.Message || tc?.args?.message || "").trim();
            if (msgText && !childConvIds.has(String(tc?.args?.Recipient || tc?.args?.recipient || "").toLowerCase())) {
              lastParentSendMessage = msgText;
              assistantFinalText = msgText;
            }
          }
          const norm = normalizeAntigravityToolCall(tc);
          if (isRoot && norm.tool === "task") subagentsSpawned += 1;
          const ev = {
            sessionID: conversationId,
            isParent: isRoot,
            tool: norm.tool,
            status: "completed",
            input: norm.input,
            output: "",
            error: "",
            startTs: ts,
          };
          toolEvents.push(ev);
          pendingTools.push(ev);
        }
      }
      continue;
    }

    const contentStr = typeof row.content === "string" ? row.content : JSON.stringify(row.content || "");
    if (contentStr && bgTaskEvents.size > 0) {
      for (const m of contentStr.matchAll(/Task id "([^"]+)" finished with result:([\s\S]*?)(?:<\/SYSTEM_MESSAGE>|$)/g)) {
        const taskId = m[1];
        const resultBlock = m[2] || "";
        const bgEv = bgTaskEvents.get(taskId);
        if (bgEv) {
          bgEv.output = `${bgEv.output}\n${resultBlock.slice(0, 8000)}`;
          if (/Command exited with code [1-9]|BUILD FAILED|AssertionError|ComparisonFailure/i.test(resultBlock)) {
            bgEv.status = "error";
            bgEv.error = resultBlock.slice(0, 2000);
          }
        }
      }
    }

    if (row.type === "GENERIC" || row.type === "TOOL_RESULT" || row.type === "SYSTEM") {
      for (const cid of extractChildConversationIds(contentStr)) {
        if (cid !== conversationId.toLowerCase()) {
          childConvIds.add(cid);
        }
      }
      if (pendingTools.length > 0 && contentStr) {
        const targetEv = pendingTools.shift();
        targetEv.output = contentStr.slice(0, 8000);
        const bgMatch = targetEv.output.match(/with task id:\s*([^\s"\n]+)/i);
        if (bgMatch) {
          bgTaskEvents.set(bgMatch[1], targetEv);
        }
        if (
          row.status === "ERROR" ||
          /Command exited with code [1-9]|BUILD FAILED|Error:/i.test(contentStr)
        ) {
          targetEv.status = "error";
          targetEv.error = contentStr.slice(0, 2000);
        }
      }
    }
  }

  return {
    agentEntry: {
      conversationId,
      isRoot,
      model: model || "unknown",
      turns,
      uncachedInputTokens,
      cacheReadTokens,
      outputTokens,
      peakInputTokens,
    },
    toolEvents,
    assistantFinalText,
    subagentsSpawned,
    childConvIds: [...childConvIds],
  };
}

export function meterAntigravityTranscriptTree(rootConvIdOrPath, { brainRoot = DEFAULT_BRAIN_ROOT } = {}) {
  const rootPath = resolveTranscriptPath(rootConvIdOrPath, brainRoot);
  const rootId = fs.existsSync(String(rootConvIdOrPath || ""))
    ? inferConversationIdFromPath(rootPath)
    : String(rootConvIdOrPath || "").trim().toLowerCase();

  const queue = [{ id: rootId, filePath: rootPath, isRoot: true }];
  const visited = new Set();

  const perAgentBreakdown = [];
  const allToolEvents = [];
  let assistantFinalText = "";
  let subagentsSpawned = 0;
  let coordinatorPeakInputTokens = 0;

  while (queue.length > 0) {
    const item = queue.shift();
    if (!item.id || visited.has(item.id)) continue;
    visited.add(item.id);

    const parsed = parseSingleTranscriptFile(item.filePath, item.id, item.isRoot);
    perAgentBreakdown.push(parsed.agentEntry);
    allToolEvents.push(...parsed.toolEvents);

    if (item.isRoot) {
      assistantFinalText = parsed.assistantFinalText;
      subagentsSpawned = parsed.subagentsSpawned;
      coordinatorPeakInputTokens = parsed.agentEntry.peakInputTokens;
    }

    for (const childId of parsed.childConvIds) {
      if (!visited.has(childId)) {
        queue.push({
          id: childId,
          filePath: resolveTranscriptPath(childId, brainRoot),
          isRoot: false,
        });
      }
    }
  }

  allToolEvents.sort((a, b) => a.startTs - b.startTs);

  let totalTurns = 0;
  let uncachedInputTokens = 0;
  let cacheReadTokens = 0;
  let outputTokens = 0;
  for (const a of perAgentBreakdown) {
    totalTurns += a.turns;
    uncachedInputTokens += a.uncachedInputTokens;
    cacheReadTokens += a.cacheReadTokens;
    outputTokens += a.outputTokens;
  }

  const effectiveWeightedTokens = Math.round(
    uncachedInputTokens * 1.0 + cacheReadTokens * 0.1 + outputTokens * 4.0
  );
  const estimatedHydrogenCredits = Number((effectiveWeightedTokens / HYDROGEN_CREDIT_DIVISOR).toFixed(2));

  const transcriptSummary = {
    toolEvents: allToolEvents,
    assistantFinalText,
    subagentsSpawned: Math.max(subagentsSpawned, Math.max(0, perAgentBreakdown.length - 1)),
    coordinatorPeakInputTokens,
    totalInputTokens: uncachedInputTokens,
    totalOutputTokens: outputTokens,
    totalCacheReadTokens: cacheReadTokens,
  };

  const quotaReport = {
    rootConversationId: rootId,
    totalTurns,
    subagentsSpawned: transcriptSummary.subagentsSpawned,
    perAgentBreakdown,
    totals: {
      uncachedInputTokens,
      cacheReadTokens,
      outputTokens,
      effectiveWeightedTokens,
    },
    estimatedHydrogenCredits,
  };

  return { transcriptSummary, quotaReport };
}

if (import.meta.url === pathToFileURL(process.argv[1] || "").href) {
  const target = process.argv[2];
  if (!target) {
    process.stderr.write("Usage: node transcript-meter.mjs <conversationId | transcript.jsonl>\n");
    process.exit(1);
  }
  const { quotaReport, transcriptSummary } = meterAntigravityTranscriptTree(target);
  process.stdout.write(
    `${JSON.stringify({ quotaReport, toolEventCount: transcriptSummary.toolEvents.length, coordinatorPeakInputTokens: transcriptSummary.coordinatorPeakInputTokens }, null, 2)}\n`
  );
}
