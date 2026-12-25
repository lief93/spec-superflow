#!/usr/bin/env node
/**
 * Platform-Agnostic Figma Fetcher & Deterministic Normalizer (Android / iOS / HarmonyOS)
 * 100% Official Figma Web REST API (NO Desktop Plugin needed!) + Open-Source Framelink denoiser.
 *
 * Usage (online requests inherit FIGMA_TOKEN):
 *   node figma_fetch.mjs <fileKey> <nodeId> <outDir> [component_registry.json] [--repo <repoDir>]
 *   node figma_fetch.mjs --discover <fileKey> [--query "<screen keywords>"]
 *   node figma_fetch.mjs --check-siblings <fileKey> [--component-id <id>] [--name "<pattern>"] [--exclude-node <nodeId>]
 *   node figma_fetch.mjs --reapply-registry <outDir> [--repo <repoDir>] [--registry <component_registry.json>]
 *
 * Outputs (platform-agnostic):
 *   <outDir>/probe_summary.json   - <2KB denoised semantic outline & component candidates for Step 1/2 probing/architecture (0 coordinates/colors)
 *   <outDir>/framelink.json       - Untouched Framelink denoised tree (nodes + globalVars) for Step 3 UI layout
 *   <outDir>/math_hints.json      - Math normalizations + matched_components + figma_component_candidates + component_registry_path
 *   <outDir>/assets/*.png         - Native isolated transparent 2x PNG exports for 6-primitive non-text graphics
 *   <outDir>/assets_manifest.json - Platform-agnostic mapping + matched_components + component_thresholds
 *   <outDir>/ground_truth.png     - Native 2x PNG render of the whole screen for dual-gate verification
 */
import crypto from "node:crypto";
import os from "node:os";
import fs from "node:fs";
import path from "node:path";
import { execSync } from "node:child_process";

const DEFAULT_COMPONENT_THRESHOLDS = {
  px: 80.0,
  ssim: 0.72,
  page_shell_px: 80.0,
  page_shell_ssim: 0.72,
  min_ink_ratio_factor: 0.25,
  max_text_dy_dp: 10.0,
  relax_text_color: false,
};

function realPathSafe(p) {
  try {
    return fs.realpathSync(p);
  } catch {
    return path.resolve(p);
  }
}

function getGitTopOrNull(repoDir) {
  try {
    const top = execSync("git rev-parse --show-toplevel", {
      cwd: repoDir || process.cwd(),
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    return top ? realPathSafe(top) : null;
  } catch {
    return null;
  }
}

function resolveProjectSlug(repoDir) {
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

function resolveWorkspaceMirrorRegistryPath(repoDir) {
  try {
    const top = execSync("git rev-parse --show-toplevel", {
      cwd: repoDir,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    if (!top) return "";
    return path.join(fs.realpathSync(top), ".audit", ".runtime", "component_registry.json");
  } catch {
    return "";
  }
}

function syncWorkspaceRegistryBidirectional(externalRegistryPath, workspaceRegistryPath) {
  if (!externalRegistryPath || !workspaceRegistryPath) return;
  try {
    const extExists = fs.existsSync(externalRegistryPath);
    const wsExists = fs.existsSync(workspaceRegistryPath);
    if (wsExists && (!extExists || fs.statSync(workspaceRegistryPath).mtimeMs > fs.statSync(externalRegistryPath).mtimeMs + 50)) {
      // Agent edited `.audit/.runtime/component_registry.json` inside the workspace -> persist to external memory!
      fs.mkdirSync(path.dirname(externalRegistryPath), { recursive: true });
      fs.copyFileSync(workspaceRegistryPath, externalRegistryPath);
    } else if (extExists && (!wsExists || fs.statSync(externalRegistryPath).mtimeMs > fs.statSync(workspaceRegistryPath).mtimeMs + 50)) {
      // Mirror external memory registry into workspace `.audit/.runtime/component_registry.json` for zero-popup reading/editing
      fs.mkdirSync(path.dirname(workspaceRegistryPath), { recursive: true });
      fs.copyFileSync(externalRegistryPath, workspaceRegistryPath);
    }
  } catch {}
}

function resolveDefaultRegistryPath(repoDir) {
  const wfHome = process.env.AGENT_WORKFLOW_HOME
    ? path.resolve(process.env.AGENT_WORKFLOW_HOME)
    : path.join(os.homedir(), ".agent-workflow");
  const slug = resolveProjectSlug(repoDir);
  return path.join(wfHome, "memory", "projects", slug, "component_registry.json");
}

const rawArgs = process.argv.slice(2);
const isDiscoverMode = rawArgs[0] === "--discover";
const isReapplyMode = rawArgs[0] === "--reapply-registry";
const isSiblingCheckMode = rawArgs[0] === "--check-siblings";
let fileKey = "";
let rawNodeId = "";
let outDir = "./figma_out";
let registryPath = "";
let repoDir = process.cwd();
let discoverQuery = "";
let siblingCompId = "";
let siblingNamePattern = "";
let siblingExcludeNode = "";
let isForceRefresh = false;

const positional = [];
for (let i = 0; i < rawArgs.length; i++) {
  const a = rawArgs[i];
  if (a === "--discover" || a === "--reapply-registry" || a === "--check-siblings") continue;
  if (a === "--force") {
    isForceRefresh = true;
    continue;
  }
  if (a === "--repo" && rawArgs[i + 1]) repoDir = path.resolve(rawArgs[++i]);
  else if (a === "--registry" && rawArgs[i + 1]) registryPath = path.resolve(rawArgs[++i]);
  else if (a === "--query" && rawArgs[i + 1]) discoverQuery = rawArgs[++i];
  else if (a.startsWith("--query=")) discoverQuery = a.slice("--query=".length);
  else if (a === "--component-id" && rawArgs[i + 1]) siblingCompId = rawArgs[++i].replace(/-/g, ":");
  else if (a === "--name" && rawArgs[i + 1]) siblingNamePattern = rawArgs[++i];
  else if (a === "--exclude-node" && rawArgs[i + 1]) siblingExcludeNode = rawArgs[++i].replace(/-/g, ":");
  else if (!a.startsWith("--")) positional.push(a);
}

if (isDiscoverMode || isSiblingCheckMode) {
  fileKey = positional[0] || "";
} else if (isReapplyMode) {
  outDir = positional[0] || "./figma_out";
  if (!registryPath && positional[1]) registryPath = path.resolve(positional[1]);
} else {
  [fileKey = "", rawNodeId = "", outDir = "./figma_out"] = positional;
  if (!registryPath && positional[3]) registryPath = path.resolve(positional[3]);
}
if (!registryPath) {
  registryPath = resolveDefaultRegistryPath(repoDir);
}

function hasCompleteLocalFigmaCache(targetOutDir, expectedNodeId) {
  try {
    const requiredFiles = [
      "raw_v1.json",
      "framelink.json",
      "math_hints.json",
      "assets_manifest.json",
      "ground_truth.png",
    ];
    for (const f of requiredFiles) {
      if (!fs.existsSync(path.join(targetOutDir, f))) return false;
    }
    const rawObj = JSON.parse(fs.readFileSync(path.join(targetOutDir, "raw_v1.json"), "utf8"));
    const root = rawObj.document || rawObj;
    if (!root || (expectedNodeId && root.id !== expectedNodeId)) return false;

    const mf = JSON.parse(fs.readFileSync(path.join(targetOutDir, "assets_manifest.json"), "utf8"));
    for (const asset of mf.assets || []) {
      const relFile = asset.file || "";
      const resolvedAssetPath = relFile
        ? path.isAbsolute(relFile)
          ? relFile
          : path.join(targetOutDir, relFile)
        : "";
      if (resolvedAssetPath && !fs.existsSync(resolvedAssetPath)) return false;
    }
    return true;
  } catch {
    return false;
  }
}

const nodeId = rawNodeId ? decodeURIComponent(rawNodeId).replace(/-/g, ":") : "";
const token = process.env.FIGMA_TOKEN;
const FIGMA_API_BASE = (process.env.FIGMA_API_BASE || "https://api.figma.com").replace(/\/+$/, "");
const canUseLocalCache =
  !isDiscoverMode &&
  !isSiblingCheckMode &&
  !isReapplyMode &&
  !isForceRefresh &&
  Boolean(nodeId && outDir && hasCompleteLocalFigmaCache(outDir, nodeId));

if (isReapplyMode) {
  if (!outDir || !fs.existsSync(path.join(outDir, "raw_v1.json"))) {
    console.error("Usage: node figma_fetch.mjs --reapply-registry <outDir> [--repo <repoDir>] [--registry <path>]");
    process.exit(2);
  }
} else if (!canUseLocalCache && (!fileKey || (!isDiscoverMode && !isSiblingCheckMode && !nodeId) || !token)) {
  console.error(
    "Usage:\n" +
      "  node figma_fetch.mjs <fileKey> <nodeId> [outDir] [component_registry.json] [--repo <repoDir>] [--force]\n" +
      "  node figma_fetch.mjs --discover <fileKey> [--query \"<screen keywords>\"]\n" +
      "  node figma_fetch.mjs --check-siblings <fileKey> [--component-id <id>] [--name \"<pattern>\"]\n" +
      "  node figma_fetch.mjs --reapply-registry <outDir> [--repo <repoDir>]\n" +
      "[BLOCKER] " + (!token
        ? "Online requests require FIGMA_TOKEN in the process environment."
        : "Provide a file key. For a screen fetch, specify the exact node ID; never guess it from Jira text.")
  );
  process.exit(2);
}

const STRUCTURAL_OUTLINE_TYPES = new Set([
  "CANVAS",
  "SECTION",
  "FRAME",
  "GROUP",
  "COMPONENT",
  "COMPONENT_SET",
  "INSTANCE",
]);

function outlineFigmaNodes(container, query = "", maxDepth = 3, depth = 0, maxPerLevel = 50) {
  if (!container || depth >= maxDepth || !Array.isArray(container.children)) return [];
  const needle = String(query || "").trim().toLowerCase();
  const structural = container.children.filter(
    (c) => c && c.visible !== false && STRUCTURAL_OUTLINE_TYPES.has(c.type)
  );
  const items = [];
  for (const child of structural) {
    const b = child.absoluteBoundingBox;
    const dimensions =
      b && typeof b.width === "number" && typeof b.height === "number"
        ? `${Math.round(b.width)}x${Math.round(b.height)}`
        : undefined;
    const nested = outlineFigmaNodes(child, query, maxDepth, depth + 1, maxPerLevel);
    const selfMatches = !needle || String(child.name || "").toLowerCase().includes(needle);
    if (selfMatches || nested.length > 0) {
      items.push({
        nodeId: child.id,
        urlNodeId: String(child.id || "").replace(/:/g, "-"),
        name: child.name || "",
        type: child.type,
        ...(dimensions ? { dimensions } : {}),
        ...(nested.length > 0 ? { children: selfMatches && needle ? outlineFigmaNodes(child, "", maxDepth, depth + 1, maxPerLevel) : nested } : {}),
      });
      if (items.length >= maxPerLevel) break;
    }
  }
  return items;
}

const HEADERS = { "X-Figma-Token": token };

async function figmaGet(url) {
  const res = await fetch(url, { headers: HEADERS });
  if (!res.ok) throw new Error(`Figma API ${res.status}: ${await res.text()}`);
  return res.json();
}

async function downloadFile(url, destPath) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`Download failed ${res.status}: ${url}`);
  fs.writeFileSync(destPath, Buffer.from(await res.arrayBuffer()));
}

function rgbaToHex(c) {
  if (!c) return null;
  const r = Math.round((c.r || 0) * 255).toString(16).padStart(2, "0");
  const g = Math.round((c.g || 0) * 255).toString(16).padStart(2, "0");
  const b = Math.round((c.b || 0) * 255).toString(16).padStart(2, "0");
  return `#${r}${g}${b}`.toUpperCase();
}

function hasTextDesc(n) {
  if (!n || n.visible === false || n.opacity === 0) return false;
  if (n.type === "TEXT") return (n.style?.fontSize ?? 12) >= 6;
  return (n.children || []).some(hasTextDesc);
}

// Universal 6-Primitive Expressibility Boundary (VECTOR/BOOLEAN, isMask, IMAGE, blendMode, BLUR, complex gradient)
function hasUnexpressiblePrimitive(n) {
  if (!n || n.visible === false || n.opacity === 0) return false;
  if (["VECTOR", "BOOLEAN_OPERATION", "STAR", "POLYGON"].includes(n.type)) return true;
  if (n.isMask === true) return true;
  if (n.blendMode && !["NORMAL", "PASS_THROUGH"].includes(n.blendMode)) return true;
  const visFills = (n.fills || []).filter((f) => f.visible !== false && (f.opacity === undefined || f.opacity > 0));
  if (visFills.some((f) => ["IMAGE", "GRADIENT_ANGULAR", "GRADIENT_DIAMOND"].includes(f.type))) return true;
  const visEffects = (n.effects || []).filter((e) => e.visible !== false);
  if (visEffects.some((e) => ["LAYER_BLUR", "BACKGROUND_BLUR"].includes(e.type))) return true;
  return (n.children || []).some(hasUnexpressiblePrimitive);
}

function collectChildCompIds(n, outSet) {
  if (!n || n.visible === false) return;
  if (n.type === "INSTANCE" && n.componentId) outSet.add(n.componentId);
  for (const c of n.children || []) collectChildCompIds(c, outSet);
}

function extractProps(n) {
  if (!n.componentProperties) return undefined;
  const out = {};
  for (const [k, v] of Object.entries(n.componentProperties)) {
    if (v && v.value !== undefined) out[k.replace(/#[\d:]+$/, "")] = v.value;
  }
  return Object.keys(out).length ? out : undefined;
}

function evaluateComponentRegistry(root, rb, figmaCompMeta, figmaCompSets, registry) {
  const matchedComponents = [];
  const figmaComponentCandidates = [];
  const matchedNodeIds = new Set();

  const resolvedThresholds = {
    ...DEFAULT_COMPONENT_THRESHOLDS,
    ...(registry?.component_thresholds || {}),
  };

  function isStatusBarLike(n, box, depth) {
    if (!box) return false;
    const [, ry, rw, rh] = box;
    return depth <= 2 && (/^status\s*bar$/i.test(n.name || "") || (ry <= 2 && rh <= 46 && rw >= rb.width * 0.85 && !hasTextDesc(n)));
  }

  function isTopBarRegion(n, box, depth) {
    if (!box || depth < 1 || depth > 2) return false;
    const [, ry, rw, rh] = box;
    if (/^status\s*bar$/i.test(n.name || "")) return false;
    return ry <= 64 && rh >= 28 && rh <= 88 && rw >= rb.width * 0.7;
  }

  function detectShellHeaderHeightDp(n, box) {
    if (!box) return Math.min(96, Math.round(rb.height * 0.15));
    // If this node itself is already a top header band (< 45% screen height), its bottom is the header height
    if (box[3] < rb.height * 0.45) {
      return +(box[1] + box[3]).toFixed(1);
    }
    // If this node is a full-screen background shell instance (e.g. `Principal Page version_1` [0,0,393,852]
    // containing a rounded content sheet child starting at y=129), auto-detect the content sheet's top Y!
    for (const ch of n.children || []) {
      if (!ch || ch.visible === false || !ch.absoluteBoundingBox) continue;
      const cb = ch.absoluteBoundingBox;
      const cry = +(cb.y - rb.y).toFixed(1);
      const crw = +cb.width.toFixed(1);
      const crh = +cb.height.toFixed(1);
      if (cry >= 36 && cry <= rb.height * 0.35 && crw >= rb.width * 0.85 && crh >= rb.height * 0.5) {
        return cry;
      }
    }
    return Math.min(120, Math.round(rb.height * 0.15));
  }

  function matchRegistryTopDown(n, depth = 0) {
    if (!registry?.components?.length || !n || n.visible === false || n.opacity === 0) return;
    const b = n.absoluteBoundingBox;
    const box = b ? [+(b.x - rb.x).toFixed(1), +(b.y - rb.y).toFixed(1), +b.width.toFixed(1), +b.height.toFixed(1)] : null;
    const cid = n.componentId || null;
    const cmeta = cid ? figmaCompMeta[cid] : null;
    const ckey = cmeta?.key || null;
    const csetId = cmeta?.componentSetId || null;
    const csetKey = csetId && figmaCompSets[csetId]?.key ? figmaCompSets[csetId].key : null;
    const lname = String(n.name || "").toLowerCase();
    const isFullScreenFrame = box && box[2] >= rb.width - 2 && box[3] >= rb.height * 0.8;

    let hit = null;
    let matchBy = null;

    if (depth >= 1) {
      // Priority 1: Exact componentSetKey/Id or componentKey/Id (allowed on full-screen `page_shell` INSTANCEs too!)
      if (cid) {
        hit = registry.components.find((rc) => {
          if (isFullScreenFrame && rc.tier !== "page_shell") return false;
          return (
            (csetKey && (rc.figma_component_set_keys || []).includes(csetKey)) ||
            (csetId && (rc.figma_component_set_ids || []).includes(csetId)) ||
            (ckey && (rc.figma_component_keys || []).includes(ckey)) ||
            (rc.figma_component_ids || []).includes(cid)
          );
        });
        if (hit) {
          if (csetKey && (hit.figma_component_set_keys || []).includes(csetKey)) matchBy = "componentSetKey";
          else if (csetId && (hit.figma_component_set_ids || []).includes(csetId)) matchBy = "componentSetId";
          else if (ckey && (hit.figma_component_keys || []).includes(ckey)) matchBy = "componentKey";
          else matchBy = "componentId";
        }
      }

      // Priority 2: Structural child_component_ids fingerprint for detached business composite frames
      if (!hit && !isFullScreenFrame && n.type === "FRAME" && n.children?.length && box && box[3] < rb.height * 0.55) {
        const childIds = new Set();
        collectChildCompIds(n, childIds);
        hit = registry.components.find(
          (rc) => rc.child_component_ids?.length && rc.child_component_ids.every((id) => childIds.has(id))
        );
        if (hit) matchBy = "child_component_ids_fingerprint";
      }

      // Priority 3: Exact or substring name fallback + `page_shell` top_bar region matching
      if (!hit && (n.type === "INSTANCE" || n.type === "FRAME" || n.type === "COMPONENT" || n.type === "GROUP")) {
        hit = registry.components.find((rc) => {
          if (isFullScreenFrame && rc.tier !== "page_shell") return false;
          if ((rc.figma_name_fallback || []).some((kw) => lname === String(kw).toLowerCase())) return true;
          if (rc.tier !== "business_composite" && (rc.figma_name_contains || []).some((kw) => lname.includes(String(kw).toLowerCase()))) return true;
          if (!isFullScreenFrame && rc.figma_box_region === "top_bar" && isTopBarRegion(n, box, depth) && !isStatusBarLike(n, box, depth)) {
            return true;
          }
          return false;
        });
        if (hit) matchBy = hit.figma_box_region === "top_bar" && isTopBarRegion(n, box, depth) ? "page_shell_top_bar" : "name_fallback";
      }
    }

    if (hit && box) {
      matchedNodeIds.add(n.id);
      const tier = hit.tier || "atomic";
      const effectiveBox =
        tier === "page_shell" && isFullScreenFrame
          ? [0, 0, rb.width, Number(hit.shell_header_height_dp) || detectShellHeaderHeightDp(n, box)]
          : box;
      const defaultTierThresholds =
        tier === "page_shell"
          ? { px: resolvedThresholds.page_shell_px, ssim: resolvedThresholds.page_shell_ssim }
          : { px: resolvedThresholds.px, ssim: resolvedThresholds.ssim };
      matchedComponents.push({
        node_id: n.id,
        figma_name: n.name,
        component_id: cid,
        component_key: ckey,
        component_set_id: csetId,
        component_set_key: csetKey,
        component_properties: extractProps(n),
        use_code_component: hit.name,
        tier,
        import: hit.import,
        signature: hit.signature,
        notes: hit.notes || undefined,
        explicit_thresholds: hit.thresholds || undefined,
        thresholds: { ...defaultTierThresholds, ...(hit.thresholds || {}) },
        match_by: matchBy,
        box_dp: effectiveBox,
      });
      if (tier === "page_shell" && Number(hit.shell_footer_height_dp) > 0) {
        const fh = Number(hit.shell_footer_height_dp);
        matchedComponents.push({
          node_id: `${n.id}__footer`,
          figma_name: `${n.name} (Shell Footer Band)`,
          use_code_component: hit.name,
          tier: "page_shell",
          import: hit.import,
          signature: hit.signature,
          thresholds: { ...defaultTierThresholds, ...(hit.thresholds || {}) },
          match_by: `${matchBy}_footer`,
          box_dp: [0, +(rb.height - fh).toFixed(1), rb.width, fh],
        });
      }
      if (tier === "business_composite" || (tier === "page_shell" && !isFullScreenFrame)) return;
    }
    for (const c of n.children || []) matchRegistryTopDown(c, depth + 1);
  }

  if (registry) matchRegistryTopDown(root, 0);

  // Fallback: if registry defines a `page_shell` with `figma_box_region: "top_bar"` and the screen had loose header text/icons
  // without a single wrapper header frame, synthesize the top_bar shell band so `page_shell` still activates cleanly!
  if (registry?.components?.length && !matchedComponents.some((m) => m.tier === "page_shell")) {
    const shellDef = registry.components.find((rc) => rc.tier === "page_shell" && rc.figma_box_region === "top_bar");
    if (shellDef) {
      const headerH = Number(shellDef.shell_header_height_dp) || 96;
      matchedComponents.push({
        node_id: "__page_shell_top_bar__",
        figma_name: "Synthesized Top Bar Region",
        use_code_component: shellDef.name,
        tier: "page_shell",
        import: shellDef.import,
        signature: shellDef.signature,
        thresholds: {
          px: resolvedThresholds.page_shell_px,
          ssim: resolvedThresholds.page_shell_ssim,
          ...(shellDef.thresholds || {}),
        },
        match_by: "page_shell_top_bar_band",
        box_dp: [0, 0, rb.width, headerH],
      });
    }
  }

  // Also collect distinct candidate Figma components/instances/top-bars across the full screen tree
  // (deduplicated by componentSetId / componentId so repeated list icons never crowd out components lower on the screen!)
  const candidateByKey = new Map();
  function collectCandidates(n, depth = 0) {
    if (!n || n.visible === false || n.opacity === 0) return;
    const b = n.absoluteBoundingBox;
    const box = b ? [+(b.x - rb.x).toFixed(1), +(b.y - rb.y).toFixed(1), +b.width.toFixed(1), +b.height.toFixed(1)] : null;
    const isFullScreenFrame = box && box[2] >= rb.width - 2 && box[3] >= rb.height * 0.8;
    if (depth >= 1 && box && box[2] >= 8 && box[3] >= 8 && (!isFullScreenFrame || n.type === "INSTANCE" || n.type === "COMPONENT")) {
      const cid = n.componentId || null;
      const cmeta = cid ? figmaCompMeta[cid] : null;
      const csetId = cmeta?.componentSetId || null;
      const isCandidate =
        n.type === "INSTANCE" ||
        n.type === "COMPONENT" ||
        (!isFullScreenFrame && isTopBarRegion(n, box, depth)) ||
        (!isFullScreenFrame && depth <= 2 && n.type === "FRAME" && box[3] <= 96 && box[2] >= rb.width * 0.5);
      if (isCandidate) {
        const dedupKey = csetId ? `set:${csetId}` : cid ? `comp:${cid}` : `node:${n.id}`;
        const existing = candidateByKey.get(dedupKey);
        if (existing) {
          existing.instance_count = (existing.instance_count || 1) + 1;
          existing.matched = existing.matched || matchedNodeIds.has(n.id);
        } else if (figmaComponentCandidates.length < 60) {
          const childIds = new Set();
          collectChildCompIds(n, childIds);
          const entry = {
            node_id: n.id,
            figma_name: n.name,
            type: n.type,
            instance_count: 1,
            is_page_shell_candidate: isFullScreenFrame || isTopBarRegion(n, box, depth) || undefined,
            detected_shell_header_height_dp: isFullScreenFrame ? detectShellHeaderHeightDp(n, box) : undefined,
            component_id: cid,
            component_key: cmeta?.key || null,
            component_set_id: csetId,
            component_set_key: csetId && figmaCompSets[csetId]?.key ? figmaCompSets[csetId].key : null,
            component_set_name: csetId && figmaCompSets[csetId]?.name ? figmaCompSets[csetId].name : null,
            component_properties: extractProps(n),
            child_component_ids: childIds.size > 0 ? [...childIds] : undefined,
            box_dp: box,
            matched: matchedNodeIds.has(n.id),
          };
          candidateByKey.set(dedupKey, entry);
          figmaComponentCandidates.push(entry);
        }
      }
    }
    if (depth < 10) {
      for (const c of n.children || []) collectCandidates(c, depth + 1);
    }
  }
  collectCandidates(root, 0);

  return { matchedComponents, figmaComponentCandidates, resolvedThresholds };
}

function findSiblingScreensUsingPattern(docRoot, { compId = "", namePattern = "", excludeNodeId = "" } = {}) {
  const lowerPat = String(namePattern || "").toLowerCase().trim();
  const screens = [];
  const collectFrames = (container, pageName = "") => {
    if (!container || !Array.isArray(container.children)) return;
    for (const ch of container.children) {
      if (!ch || ch.visible === false) continue;
      if (ch.type === "CANVAS") {
        collectFrames(ch, ch.name || "Page");
      } else if (ch.type === "SECTION") {
        collectFrames(ch, pageName);
      } else if (["FRAME", "COMPONENT", "COMPONENT_SET"].includes(ch.type)) {
        screens.push({
          nodeId: ch.id,
          urlNodeId: String(ch.id || "").replace(/:/g, "-"),
          frameName: ch.name || "Untitled",
          pageName: pageName || "Page",
          node: ch,
        });
      }
    }
  };
  if (docRoot?.type === "DOCUMENT") collectFrames(docRoot, "");
  else if (docRoot) collectFrames(docRoot, docRoot.name || "Page");

  const matches = [];
  for (const sc of screens) {
    if (excludeNodeId && sc.nodeId === excludeNodeId) continue;
    const frameNode = sc.node;
    const rb = frameNode.absoluteBoundingBox;
    const hitsInScreen = [];
    const scan = (n, depth = 0) => {
      if (!n || n.visible === false) return;
      if (depth >= 1) {
        const cidMatch = compId && (n.componentId === compId || n.id === compId);
        const nameMatch = lowerPat && String(n.name || "").toLowerCase().includes(lowerPat);
        if (cidMatch || nameMatch) {
          const b = n.absoluteBoundingBox;
          hitsInScreen.push({
            nodeId: n.id,
            name: n.name,
            type: n.type,
            componentId: n.componentId || null,
            box_dp:
              b && rb
                ? [+(b.x - rb.x).toFixed(1), +(b.y - rb.y).toFixed(1), +b.width.toFixed(1), +b.height.toFixed(1)]
                : undefined,
          });
        }
      }
      if (depth < 5) {
        for (const c of n.children || []) scan(c, depth + 1);
      }
    };
    scan(frameNode, 0);
    if (hitsInScreen.length > 0) {
      matches.push({
        screenNodeId: sc.nodeId,
        screenUrlNodeId: sc.urlNodeId,
        screenName: sc.frameName,
        pageName: sc.pageName,
        matchedNodes: hitsInScreen.slice(0, 5),
      });
    }
  }
  return matches;
}

function buildFileFrameCatalog(docRoot, currentNodeId = "", maxPerLevel = 80) {
  if (!docRoot || typeof docRoot !== "object") return [];
  const targetId = String(currentNodeId || "").trim();

  function containsTarget(node, depth = 0) {
    if (!node || node.visible === false || depth > 4) return false;
    if (targetId && node.id === targetId) return true;
    if (node.type === "FRAME" || node.type === "COMPONENT" || node.type === "COMPONENT_SET") return false;
    for (const ch of node.children || []) {
      if (containsTarget(ch, depth + 1)) return true;
    }
    return false;
  }

  function summarizeContainer(node, depth = 0) {
    if (!node || node.visible === false || depth > 4) return null;
    if (node.type === "FRAME" || node.type === "COMPONENT" || node.type === "COMPONENT_SET") {
      return {
        nodeId: node.id,
        urlNodeId: String(node.id || "").replace(/:/g, "-"),
        name: String(node.name || "").trim(),
        type: node.type,
        ...(targetId && node.id === targetId ? { current: true } : {}),
      };
    }
    if (node.type !== "DOCUMENT" && node.type !== "CANVAS" && node.type !== "SECTION") {
      return null;
    }
    const items = [];
    for (const ch of node.children || []) {
      if (items.length >= maxPerLevel) break;
      const s = summarizeContainer(ch, depth + 1);
      if (s) items.push(s);
    }
    if (items.length === 0) return null;
    return {
      nodeId: node.id,
      urlNodeId: String(node.id || "").replace(/:/g, "-"),
      name: String(node.name || "").trim(),
      type: node.type,
      children: items,
    };
  }

  const rawPages = docRoot.type === "DOCUMENT" ? docRoot.children || [] : [docRoot];
  const pages = [];
  for (const page of rawPages) {
    if (pages.length >= maxPerLevel) break;
    const summary = summarizeContainer(page, 1);
    if (summary) pages.push({ summary, hasCurrent: containsTarget(page, 1) });
  }
  pages.sort((a, b) => Number(b.hasCurrent) - Number(a.hasCurrent));
  return pages.map((p) => p.summary);
}

function markCurrentInCatalog(catalog, currentNodeId) {
  const targetId = String(currentNodeId || "").trim();
  if (!Array.isArray(catalog)) return [];
  const walk = (nodes) =>
    nodes.map((n) => {
      if (!n || typeof n !== "object") return n;
      const copy = { ...n };
      delete copy.current;
      if (targetId && copy.nodeId === targetId) copy.current = true;
      if (Array.isArray(copy.children)) copy.children = walk(copy.children);
      return copy;
    });
  const marked = walk(catalog);
  const hasCurrent = (n) => Boolean(n?.current || (Array.isArray(n?.children) && n.children.some(hasCurrent)));
  marked.sort((a, b) => Number(hasCurrent(b)) - Number(hasCurrent(a)));
  return marked;
}

/**
 * Builds a zero-coordinate, zero-style semantic summary (`probe_summary.json`)
 * for Step 1 (`sf-how`) codebase probing and Step 2 (`sf-design` / `architect`) domain modeling.
 * Preserves full semantic text & empty/hidden slot names while collapsing identical repeated rows via `repeat_count`.
 */
function buildProbeSummary(
  root,
  { matchedComponents = [], figmaComponentCandidates = [], registryExists = false, registryPath = "", fileFrameCatalog = null } = {}
) {
  const GENERIC_WRAPPER_RE = /^(frame|group|auto\s*layout|container|wrapper|content|body|list|column|row|section)(\s+\d+)?$/i;
  const SYSTEM_CHROME_RE = /^(status\s*bar|home\s*indicator)$/i;

  function formatSemanticText(n) {
    const t = String(n?.characters || "").replace(/\s+/g, " ").trim().slice(0, 280);
    if (!t) return "";
    const nm = String(n?.name || "").replace(/\s+/g, " ").trim();
    if (nm && nm !== t && !/^text(\s+\d+)?$/i.test(nm) && !GENERIC_WRAPPER_RE.test(nm)) {
      return `${nm}: ${t}`.slice(0, 280);
    }
    return t;
  }

  function pushUnique(arr, val) {
    if (val && !arr.includes(val)) arr.push(val);
  }

  function collectDirectOrLeafTexts(n, out, slotOut) {
    if (!n || n.opacity === 0) return;
    const nm = String(n.name || "").replace(/\s+/g, " ").trim();
    if (SYSTEM_CHROME_RE.test(nm)) return;
    if (n.visible === false) {
      if (
        slotOut &&
        (n.type === "TEXT" || n.type === "INSTANCE" || n.type === "FRAME") &&
        nm &&
        !GENERIC_WRAPPER_RE.test(nm)
      ) {
        pushUnique(slotOut, `${nm} (hidden)`);
      }
      return;
    }
    if (n.type === "TEXT") {
      const formatted = formatSemanticText(n);
      if (formatted) {
        pushUnique(out, formatted);
      } else if (slotOut && nm) {
        pushUnique(slotOut, `${nm} (empty)`);
      }
      return;
    }
    for (const ch of n.children || []) collectDirectOrLeafTexts(ch, out, slotOut);
  }

  function summarizeNode(n, depth = 0) {
    if (!n || n.visible === false || n.opacity === 0) return null;
    if (SYSTEM_CHROME_RE.test(String(n.name || "").trim())) return null;
    if (n.type === "VECTOR" || n.type === "BOOLEAN_OPERATION" || n.type === "LINE" || n.type === "ELLIPSE") return null;

    const allKids = n.children || [];
    const visibleKids = allKids.filter((c) => c && c.visible !== false && c.opacity !== 0);
    const directEmptyOrHiddenSlots = [];
    for (const c of allKids) {
      if (!c || c.opacity === 0) continue;
      const cName = String(c.name || "").replace(/\s+/g, " ").trim();
      if (!cName || SYSTEM_CHROME_RE.test(cName)) continue;
      if (c.visible === false) {
        if ((c.type === "TEXT" || c.type === "INSTANCE" || c.type === "FRAME") && !GENERIC_WRAPPER_RE.test(cName)) {
          pushUnique(directEmptyOrHiddenSlots, `${cName} (hidden)`);
        }
      } else if (c.type === "TEXT" && String(c.characters || "").trim() === "") {
        pushUnique(directEmptyOrHiddenSlots, `${cName} (empty)`);
      }
    }

    // Unwrap trivial single-child generic layout wrappers (only when no hidden/empty sibling slots would be lost)
    if (
      depth >= 1 &&
      visibleKids.length === 1 &&
      directEmptyOrHiddenSlots.length === 0 &&
      n.type !== "INSTANCE" &&
      n.type !== "COMPONENT" &&
      GENERIC_WRAPPER_RE.test(String(n.name || "").trim())
    ) {
      return summarizeNode(visibleKids[0], depth);
    }

    if (n.type === "TEXT") {
      const t = formatSemanticText(n);
      return t ? { text: t } : null;
    }

    const props = n.componentProperties ? extractProps(n) : undefined;
    if (depth >= 3 || n.type === "INSTANCE" || n.type === "COMPONENT") {
      const texts = [];
      const slots = [...directEmptyOrHiddenSlots];
      collectDirectOrLeafTexts(n, texts, slots);
      const childInstNames = [];
      const scanChildInstances = (sub) => {
        for (const c of sub.children || []) {
          if (!c || c.visible === false || c.opacity === 0) continue;
          if (c.type === "INSTANCE" || c.type === "COMPONENT") {
            const nm = String(c.name || "").trim();
            if (nm && !childInstNames.includes(nm)) childInstNames.push(nm);
          } else {
            scanChildInstances(c);
          }
        }
      };
      scanChildInstances(n);
      if (!texts.length && !slots.length && !childInstNames.length && n.type !== "INSTANCE" && n.type !== "COMPONENT") return null;
      const leaf = { name: String(n.name || n.type).trim() };
      if (n.type === "INSTANCE" || n.type === "COMPONENT") leaf.kind = "component_instance";
      if (props && Object.keys(props).length > 0) leaf.variant_props = props;
      if (texts.length > 0) leaf.sample_texts = texts;
      if (slots.length > 0) leaf.empty_or_hidden_slots = slots;
      if (childInstNames.length > 0) leaf.sub_components = childInstNames;
      return leaf;
    }

    const childSummaries = [];
    for (const ch of visibleKids) {
      const s = summarizeNode(ch, depth + 1);
      if (s) childSummaries.push(s);
    }

    // Deduplicate structurally AND textually identical sibling items while keeping distinct variants/values separate
    const dedupedChildren = [];
    const seenShapeIdx = new Map();
    for (const item of childSummaries) {
      if (item.text && Object.keys(item).length === 1) {
        dedupedChildren.push(item);
        continue;
      }
      const shapeSig = JSON.stringify({
        name: item.name || "",
        kind: item.kind || "",
        props: item.variant_props || null,
        texts: item.sample_texts || [],
        slots: item.empty_or_hidden_slots || [],
        subs: item.sub_components || [],
        childNames: (item.children || []).map((c) => c.name || (c.text ? c.text : "")),
      });
      if (seenShapeIdx.has(shapeSig)) {
        const target = dedupedChildren[seenShapeIdx.get(shapeSig)];
        target.repeat_count = (target.repeat_count || 1) + 1;
      } else {
        seenShapeIdx.set(shapeSig, dedupedChildren.length);
        dedupedChildren.push(item);
      }
    }

    if (dedupedChildren.length === 0 && directEmptyOrHiddenSlots.length === 0) return null;
    // Collapse pure text-only leaf blocks into compact sample_texts
    if (dedupedChildren.every((c) => c.text && Object.keys(c).length === 1)) {
      const block = {
        name: String(n.name || "block").trim(),
      };
      if (dedupedChildren.length > 0) block.sample_texts = dedupedChildren.map((c) => c.text);
      if (directEmptyOrHiddenSlots.length > 0) block.empty_or_hidden_slots = directEmptyOrHiddenSlots;
      return block;
    }
    const section = {
      name: String(n.name || "section").trim(),
      children: dedupedChildren,
    };
    if (directEmptyOrHiddenSlots.length > 0) section.empty_or_hidden_slots = directEmptyOrHiddenSlots;
    return section;
  }

  const rootSummary = summarizeNode(root, 0);
  const matchedByCode = new Map();
  for (const m of matchedComponents) {
    if (!matchedByCode.has(m.use_code_component)) {
      matchedByCode.set(m.use_code_component, {
        use_code_component: m.use_code_component,
        tier: m.tier,
        signature: m.signature || undefined,
        matched_figma_name: m.figma_name,
      });
    }
  }

  const unmatchedCandidates = figmaComponentCandidates
    .filter((c) => !c.matched)
    .slice(0, 25)
    .map((c) => ({
      figma_name: c.figma_name,
      ...(c.component_set_name ? { component_set_name: c.component_set_name } : {}),
      ...(c.instance_count > 1 ? { instance_count: c.instance_count } : {}),
      ...(c.is_page_shell_candidate ? { is_page_shell_candidate: true } : {}),
      ...(c.component_properties && Object.keys(c.component_properties).length > 0
        ? { variant_props: c.component_properties }
        : {}),
    }));

  return {
    screen_name: root.name,
    note: "Complete zero-coordinate semantic text & slot outline for Step 1/2 codebase probing & architecture (0 coordinates/styles). Read framelink.json, math_hints.json, and assets_manifest.json in Step 4 UI implementation.",
    ...(Array.isArray(fileFrameCatalog) && fileFrameCatalog.length > 0 ? { file_frame_catalog: fileFrameCatalog } : {}),
    component_registry_exists: registryExists,
    ...(workspaceRegistryPath ? { workspace_registry_path: workspaceRegistryPath } : {}),
    component_registry_path: registryPath,
    matched_repo_components: [...matchedByCode.values()],
    unmatched_figma_candidates: unmatchedCandidates,
    structure_outline: rootSummary ? rootSummary.children || [rootSummary] : [],
  };
}

const workspaceRegistryPath = resolveWorkspaceMirrorRegistryPath(repoDir);
if (!isDiscoverMode && !isSiblingCheckMode && workspaceRegistryPath && registryPath === resolveDefaultRegistryPath(repoDir)) {
  syncWorkspaceRegistryBidirectional(registryPath, workspaceRegistryPath);
}

async function main() {
  if (isReapplyMode || canUseLocalCache) {
    const rawObj = JSON.parse(fs.readFileSync(path.join(outDir, "raw_v1.json"), "utf8"));
    const root = rawObj.document || rawObj;
    const rb = root.absoluteBoundingBox;
    const figmaCompMeta = rawObj.components || {};
    const figmaCompSets = rawObj.componentSets || {};
    const registryExists = Boolean(registryPath && fs.existsSync(registryPath));
    const registry = registryExists ? JSON.parse(fs.readFileSync(registryPath, "utf8")) : null;
    const { matchedComponents, figmaComponentCandidates, resolvedThresholds } = evaluateComponentRegistry(
      root,
      rb,
      figmaCompMeta,
      figmaCompSets,
      registry
    );

    const hintsPath = path.join(outDir, "math_hints.json");
    const hints = fs.existsSync(hintsPath) ? JSON.parse(fs.readFileSync(hintsPath, "utf8")) : {};
    hints.component_registry_path = registryPath;
    if (workspaceRegistryPath) hints.workspace_registry_path = workspaceRegistryPath;
    hints.component_registry_exists = registryExists;
    hints.component_thresholds = resolvedThresholds;
    hints.matched_components = matchedComponents;
    hints.figma_component_candidates = figmaComponentCandidates;
    fs.writeFileSync(hintsPath, JSON.stringify(hints, null, 2));
    const manifestPath = path.join(outDir, "assets_manifest.json");
    if (fs.existsSync(manifestPath)) {
      const mf = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
      mf.component_registry_path = registryPath;
      mf.component_thresholds = resolvedThresholds;
      mf.matched_components = matchedComponents;
      fs.writeFileSync(manifestPath, JSON.stringify(mf, null, 2));
    }
    let existingCatalog = null;
    const existingProbePath = path.join(outDir, "probe_summary.json");
    if (fs.existsSync(existingProbePath)) {
      try {
        const prevProbe = JSON.parse(fs.readFileSync(existingProbePath, "utf8"));
        if (Array.isArray(prevProbe?.file_frame_catalog) && prevProbe.file_frame_catalog.length > 0) {
          existingCatalog = prevProbe.file_frame_catalog;
        }
      } catch {}
    }
    if (!existingCatalog && fileKey) {
      const catalogCachePath = path.join(path.dirname(path.resolve(outDir)), `.figma_file_catalog_${fileKey}.json`);
      if (fs.existsSync(catalogCachePath)) {
        try {
          const cached = JSON.parse(fs.readFileSync(catalogCachePath, "utf8"));
          if (Array.isArray(cached) && cached.length > 0) {
            existingCatalog = markCurrentInCatalog(cached, root?.id || nodeId);
          }
        } catch {}
      }
    }
    fs.writeFileSync(
      existingProbePath,
      JSON.stringify(
        buildProbeSummary(root, {
          matchedComponents,
          figmaComponentCandidates,
          registryExists,
          registryPath,
          fileFrameCatalog: existingCatalog,
        }),
        null,
        2
      )
    );
    console.log(
      JSON.stringify(
        {
          ok: true,
          mode: isReapplyMode ? "reapply-registry" : "cache-hit",
          cached: canUseLocalCache,
          outDir: path.resolve(outDir),
          ...(workspaceRegistryPath ? { workspace_registry_path: workspaceRegistryPath } : {}),
          component_registry_path: registryPath,
          component_registry_exists: registryExists,
          matched_count: matchedComponents.length,
          matched_components: matchedComponents,
        },
        null,
        2
      )
    );
    return;
  }

  if (isSiblingCheckMode) {
    const fileJson = await figmaGet(`${FIGMA_API_BASE}/v1/files/${fileKey}?depth=5`);
    const matchingSiblingScreens = findSiblingScreensUsingPattern(fileJson.document, {
      compId: siblingCompId,
      namePattern: siblingNamePattern,
      excludeNodeId: siblingExcludeNode,
    });
    console.log(
      JSON.stringify(
        {
          ok: true,
          mode: "check-siblings",
          fileKey,
          fileName: fileJson.name || "",
          componentId: siblingCompId || undefined,
          namePattern: siblingNamePattern || undefined,
          matchingSiblingScreens,
        },
        null,
        2
      )
    );
    return;
  }

  if (isDiscoverMode) {
    const fileJson = await figmaGet(`${FIGMA_API_BASE}/v1/files/${fileKey}?depth=3`);
    const children = outlineFigmaNodes(fileJson.document, discoverQuery, 3);
    console.log(
      JSON.stringify(
        {
          ok: true,
          mode: "discover",
          fileKey,
          fileName: fileJson.name || "",
          query: discoverQuery || undefined,
          children,
        },
        null,
        2
      )
    );
    return;
  }

  const assetsDir = path.join(outDir, "assets");
  fs.mkdirSync(assetsDir, { recursive: true });

  // 1. Official Figma Web REST API: fetch 100% lossless JSON_REST_V1
  const apiResp = await figmaGet(
    `${FIGMA_API_BASE}/v1/files/${fileKey}/nodes?ids=${encodeURIComponent(nodeId)}`
  );
  const nodeWrapper = apiResp.nodes[nodeId];
  const root = nodeWrapper?.document;
  if (!root) throw new Error(`Node ${nodeId} not found in file ${fileKey}`);
  if (["DOCUMENT", "CANVAS", "SECTION"].includes(root.type) || !root.absoluteBoundingBox) {
    const children = outlineFigmaNodes(root, "", 2);
    console.error(
      JSON.stringify(
        {
          ok: false,
          error: "FIGMA_CONTAINER_NODE_NOT_RENDERABLE",
          fileKey,
          nodeId,
          nodeName: root.name,
          nodeType: root.type,
          children,
        },
        null,
        2
      )
    );
    process.exitCode = 3;
    return;
  }
  const rb = root.absoluteBoundingBox;
  const figmaCompMeta = nodeWrapper?.components || {};
  const figmaCompSets = nodeWrapper?.componentSets || {};
  fs.writeFileSync(path.join(outDir, "raw_v1.json"), JSON.stringify({ document: root, components: figmaCompMeta, componentSets: figmaCompSets }, null, 2));

  // Deterministic Top-Down Component Registry matcher (auto-resolved from external ~/.agent-workflow/memory/projects/<slug>/component_registry.json)
  const registryExists = Boolean(registryPath && fs.existsSync(registryPath));
  const registry = registryExists ? JSON.parse(fs.readFileSync(registryPath, "utf8")) : null;
  const { matchedComponents, figmaComponentCandidates, resolvedThresholds } = evaluateComponentRegistry(
    root,
    rb,
    figmaCompMeta,
    figmaCompSets,
    registry
  );

  // 2. Official Open-Source Framelink Deterministic Denoiser (lazy-loaded across all installed skill node_modules locations!)
  let framelinkMod;
  try {
    framelinkMod = await import("figma-developer-mcp");
  } catch (err) {
    const { createRequire } = await import("node:module");
    const { pathToFileURL } = await import("node:url");
    const searchDirs = [
      ...(process.env.NODE_PATH ? process.env.NODE_PATH.split(path.delimiter).filter(Boolean) : []),
      path.join(os.homedir(), ".agent-workflow/skills/sf-figma/node_modules"),
      path.join(os.homedir(), ".copilot/skills/sf-figma/node_modules"),
      path.join(os.homedir(), ".copilot/skills/figma-to-ui/node_modules"),
      path.join(os.homedir(), ".agents/skills/sf-figma/node_modules"),
      path.join(os.homedir(), ".claude/skills/sf-figma/node_modules"),
      path.join(os.homedir(), ".cursor/skills/sf-figma/node_modules"),
      path.join(os.homedir(), ".gemini/antigravity/scratch/compose-figma-experiment/pipeline/oss/node_modules"),
    ];
    for (const dir of searchDirs) {
      const probe = path.join(dir, "figma-developer-mcp", "package.json");
      if (fs.existsSync(probe)) {
        const req = createRequire(probe);
        framelinkMod = await import(pathToFileURL(req.resolve("figma-developer-mcp")).href);
        break;
      }
    }
    if (!framelinkMod) throw err;
  }
  const { simplifyRawFigmaObject, allExtractors, collapseSvgContainers } = framelinkMod;
  const framelink = await simplifyRawFigmaObject(apiResp, allExtractors, {
    afterChildren: collapseSvgContainers,
  });
  fs.writeFileSync(path.join(outDir, "framelink.json"), JSON.stringify(framelink, null, 2));

  // 3. Universal Math Normalizations + 6-Primitive Asset Discovery + Component ROI Boxes
  const assetNodes = [];
  const clampedRadii = [];
  const scaledTexts = [];
  const boxes = {};
  const textBoxes = [];
  const components = [];
  const seenCompBoxes = [];
  const systemChromeBoxes = [];
  let viewportBgColor = rgbaToHex((root.fills || []).find((f) => f.visible !== false && f.type === "SOLID")?.color) || "#FFFFFF";

  function addComponentIfUnique(n, rx, ry, rw, rh) {
    const cx1 = Math.max(0, rx), cy1 = Math.max(0, ry);
    const cx2 = Math.min(rb.width, rx + rw), cy2 = Math.min(rb.height, ry + rh);
    const cw = +(cx2 - cx1).toFixed(1), ch = +(cy2 - cy1).toFixed(1);
    if (cw < 8 || ch < 8) return;
    if (cw >= rb.width - 2 && ch >= rb.height - 2) return;
    const box = [+cx1.toFixed(1), +cy1.toFixed(1), cw, ch];
    if (seenCompBoxes.some((b) => Math.abs(b[0] - box[0]) <= 2 && Math.abs(b[1] - box[1]) <= 2 && Math.abs(b[2] - box[2]) <= 2 && Math.abs(b[3] - box[3]) <= 2)) return;
    seenCompBoxes.push(box);
    components.push({ node_id: n.id, name: n.name, type: n.type, box_dp: box });
  }

  function walk(n, depth = 0) {
    if (!n || n.visible === false || n.opacity === 0) return;
    const b = n.absoluteBoundingBox;
    if (!b) return;
    const rx = +(b.x - rb.x).toFixed(1), ry = +(b.y - rb.y).toFixed(1);
    const rw = +b.width.toFixed(1), rh = +b.height.toFixed(1);
    if (rx + rw <= 0 || ry + rh <= 0 || rx >= rb.width || ry >= rb.height) return;
    if (depth >= 1 && (n.type === "TEXT" || depth <= 3 || n.type === "INSTANCE")) {
      boxes[n.id] = { name: n.name, box: [rx, ry, rw, rh] };
    }
    if (n.type === "TEXT" && (n.style?.fontSize ?? 12) >= 6) {
      textBoxes.push({ node_id: n.id, text: String(n.characters || "").slice(0, 60), box_dp: [rx, ry, rw, rh] });
    }

    // Math Rule 1: Scrolled/overlapping full-width parent background color inheritance
    if (depth >= 1 && depth <= 3 && rw >= rb.width - 2 && ry <= 0 && ry + rh >= rb.height) {
      const solid = (n.fills || []).find((f) => f.visible !== false && f.type === "SOLID" && (f.opacity ?? 1) > 0.9);
      if (solid?.color) viewportBgColor = rgbaToHex(solid.color);
    }

    // Math Rule 2: True CSS/Figma proportional corner-radius scaling (preserves asymmetric D-pills like [200,14,14,200]!)
    if (n.rectangleCornerRadii && n.rectangleCornerRadii.length === 4) {
      const [tl, tr, br, bl] = n.rectangleCornerRadii;
      const f = Math.min(1, rw / Math.max(1e-6, tl + tr), rw / Math.max(1e-6, bl + br), rh / Math.max(1e-6, tl + bl), rh / Math.max(1e-6, tr + br));
      if (f < 0.999) {
        clampedRadii.push({ node_id: n.id, name: n.name, raw: n.rectangleCornerRadii, clamped: [tl, tr, br, bl].map((r) => +(r * f).toFixed(1)) });
      }
    } else if (n.cornerRadius && n.cornerRadius > Math.min(rw, rh) / 2) {
      clampedRadii.push({ node_id: n.id, name: n.name, raw: n.cornerRadius, clamped: +(Math.min(rw, rh) / 2).toFixed(1) });
    }

    // Math Rule 3: Correct Figma Scale-tool (K) scaled single-line text fontSize (ignore multi-line wraps!)
    if (n.type === "TEXT" && n.style?.fontSize && n.style?.lineHeightPx) {
      const ratio = rh / n.style.lineHeightPx;
      const isMultiLineWrap = Math.round(ratio) >= 2 && Math.abs(ratio - Math.round(ratio)) < 0.08;
      if (ratio >= 1.2 && ratio <= 2.5 && !isMultiLineWrap && !String(n.characters || "").includes("\n")) {
        scaledTexts.push({
          node_id: n.id,
          text: n.characters,
          raw_fontSize: +n.style.fontSize.toFixed(2),
          effective_fontSize: +(n.style.fontSize * ratio).toFixed(2),
          effective_lineHeight: +rh.toFixed(2),
          scale_factor: +ratio.toFixed(2),
        });
      }
    }

    // 6-Primitive non-text atomic asset discovery
    const hasText = hasTextDesc(n);
    const isStatusBar = depth <= 2 && (/^status\s*bar$/i.test(n.name || "") || (ry <= 2 && rh <= 46 && rw >= rb.width * 0.85));
    const isHomeInd = /home\s*indicator/i.test(n.name || "") || (ry >= rb.height - 34 && rh <= 34 && rw >= 120 && !hasText);
    const nodeName = n.name || "";
    const isCustomInAppPad = /(?:^|[^a-z])(?:pin|amount|passcode|numeric|calculator|custom|numpad)/i.test(nodeName);
    const isOsKeyboard =
      !isCustomInAppPad &&
      (/(?:system|ios|android|os|virtual|soft)\s*keyboard|\b(?:ime|gboard)\b/i.test(nodeName) ||
        (/\bkeyboard\b/i.test(nodeName) && !/keypad/i.test(nodeName))) &&
      ry >= rb.height * 0.5 &&
      rh >= 160;
    if (isStatusBar || isHomeInd || isOsKeyboard) {
      systemChromeBoxes.push({ node_id: n.id, name: n.name, kind: isStatusBar ? "status_bar" : isHomeInd ? "home_indicator" : "keyboard", box_dp: [rx, ry, rw, rh] });
    }
    const visFills = (n.fills || []).filter((f) => f.visible !== false && (f.opacity === undefined || f.opacity > 0));
    const visStrokes = (n.strokes || []).filter((s) => s.visible !== false && (s.opacity === undefined || s.opacity > 0));
    const isPlainDivider = n.type === "RECTANGLE" && !visFills.some((f) => f.type === "IMAGE") && (rh <= 3 || rw <= 3);

    // Collect tight semantic sub-components (INSTANCE or styled FRAME/COMPONENT controls)
    if (depth >= 1 && (n.type === "INSTANCE" || ((n.type === "FRAME" || n.type === "COMPONENT") && (depth === 1 || visFills.length > 0 || visStrokes.length > 0)))) {
      addComponentIfUnique(n, rx, ry, rw, rh);
    }

    if (isStatusBar || (!hasText && !isHomeInd && !isPlainDivider && depth >= 1 && hasUnexpressiblePrimitive(n))) {
      const ab = n.absoluteRenderBounds || b;
      const arx = +(ab.x - rb.x).toFixed(1), ary = +(ab.y - rb.y).toFixed(1);
      const arw = +ab.width.toFixed(1), arh = +ab.height.toFixed(1);
      assetNodes.push({ node_id: n.id, name: n.name, box_dp: [arx, ary, arw, arh] });
      return;
    }

    for (const ch of n.children || []) walk(ch, depth + 1);
  }
  walk(root, 0);

  // 4. Batch native isolated transparent 2x PNG export via Official Figma Images API
  const allIds = [nodeId, ...assetNodes.map((a) => a.node_id)];
  const imgResp = await figmaGet(
    `${FIGMA_API_BASE}/v1/images/${fileKey}?ids=${encodeURIComponent(allIds.join(","))}&format=png&scale=2`
  );
  const urls = imgResp.images || {};

  const gtPath = path.join(outDir, "ground_truth.png");
  if (urls[nodeId]) await downloadFile(urls[nodeId], gtPath);

  const exportedAssets = [];
  for (const a of assetNodes) {
    const u = urls[a.node_id];
    if (!u) continue;
    const fname = `asset_${a.node_id.replace(/[^a-zA-Z0-9]+/g, "_")}.png`;
    const dest = path.join(assetsDir, fname);
    await downloadFile(u, dest);
    exportedAssets.push({ ...a, file: path.resolve(dest) });
  }

  fs.writeFileSync(
    path.join(outDir, "math_hints.json"),
    JSON.stringify(
      {
        viewport_dp: [rb.width, rb.height],
        viewport_bg_color: viewportBgColor,
        component_registry_path: registryPath,
        ...(workspaceRegistryPath ? { workspace_registry_path: workspaceRegistryPath } : {}),
        component_registry_exists: registryExists,
        component_thresholds: resolvedThresholds,
        matched_components: matchedComponents,
        figma_component_candidates: figmaComponentCandidates,
        clamped_radii: clampedRadii,
        scaled_texts: scaledTexts,
        boxes,
      },
      null,
      2
    )
  );
  fs.writeFileSync(
    path.join(outDir, "assets_manifest.json"),
    JSON.stringify(
      {
        screen_id: nodeId,
        name: root.name,
        viewport_dp: [rb.width, rb.height],
        ground_truth_png: path.resolve(gtPath),
        component_registry_path: registryPath,
        component_thresholds: resolvedThresholds,
        matched_components: matchedComponents,
        assets: exportedAssets,
        components,
        text_boxes: textBoxes,
        system_chrome_boxes: systemChromeBoxes,
      },
      null,
      2
    )
  );

  let fileFrameCatalog = null;
  const catalogCachePath = path.join(path.dirname(path.resolve(outDir)), `.figma_file_catalog_${fileKey}.json`);
  if (fs.existsSync(catalogCachePath)) {
    try {
      const cached = JSON.parse(fs.readFileSync(catalogCachePath, "utf8"));
      if (Array.isArray(cached) && cached.length > 0) {
        fileFrameCatalog = markCurrentInCatalog(cached, nodeId);
      }
    } catch {}
  } else {
    try {
      const fileCatalogJson = await figmaGet(`${FIGMA_API_BASE}/v1/files/${fileKey}?depth=4`);
      if (fileCatalogJson?.document) {
        fileFrameCatalog = buildFileFrameCatalog(fileCatalogJson.document, nodeId);
        if (fileFrameCatalog.length > 0) {
          fs.writeFileSync(catalogCachePath, JSON.stringify(fileFrameCatalog, null, 2));
        }
      }
    } catch {}
  }

  fs.writeFileSync(
    path.join(outDir, "probe_summary.json"),
    JSON.stringify(
      buildProbeSummary(root, {
        matchedComponents,
        figmaComponentCandidates,
        registryExists,
        registryPath,
        fileFrameCatalog,
      }),
      null,
      2
    )
  );

  console.log(
    `✅ Fetched ${root.name}: probe_summary.json + framelink.json + ${exportedAssets.length} native PNGs + ${matchedComponents.length} matched repo components (registry=${registryExists ? "loaded" : `missing -> bootstrap ${registryPath}`}) -> ${outDir}`
  );
}

main().catch((e) => { console.error(e); process.exit(1); });
