#!/usr/bin/env node
/**
 * Platform-Agnostic Figma Fetcher & Deterministic Normalizer (Android / iOS / HarmonyOS)
 * 100% Official Figma Web REST API (NO Desktop Plugin needed!) + Open-Source Framelink denoiser.
 *
 * Usage:
 *   FIGMA_TOKEN=figd_xxx node figma_fetch.mjs <fileKey> <nodeId> <outDir> [component_registry.json]
 *   FIGMA_TOKEN=figd_xxx node figma_fetch.mjs --discover <fileKey> [--query "<screen keywords>"]
 *
 * Outputs (platform-agnostic):
 *   <outDir>/framelink.json       - Untouched Framelink denoised tree (nodes + globalVars)
 *   <outDir>/math_hints.json      - 3 universal math normalizations (corner clamp, Scale fontSize, viewport bg)
 *   <outDir>/assets/*.png         - Native isolated transparent 2x PNG exports for 6-primitive non-text graphics
 *   <outDir>/assets_manifest.json - Platform-agnostic mapping (node_id -> box_dp + local PNG path)
 *   <outDir>/ground_truth.png     - Native 2x PNG render of the whole screen for dual-gate verification
 */
import fs from "node:fs";
import path from "node:path";

const rawArgs = process.argv.slice(2);
const isDiscoverMode = rawArgs[0] === "--discover";
let fileKey = "";
let rawNodeId = "";
let outDir = "./figma_out";
let registryPath = "";
let discoverQuery = "";

if (isDiscoverMode) {
  fileKey = rawArgs[1] || "";
  for (let i = 2; i < rawArgs.length; i++) {
    if (rawArgs[i] === "--query" && rawArgs[i + 1]) discoverQuery = rawArgs[++i];
    else if (rawArgs[i].startsWith("--query=")) discoverQuery = rawArgs[i].slice("--query=".length);
  }
} else {
  [fileKey, rawNodeId, outDir = "./figma_out", registryPath = ""] = rawArgs;
}

const nodeId = rawNodeId ? decodeURIComponent(rawNodeId).replace(/-/g, ":") : "";
const token = process.env.FIGMA_TOKEN;
const FIGMA_API_BASE = (process.env.FIGMA_API_BASE || "https://api.figma.com").replace(/\/+$/, "");
if (!fileKey || (!isDiscoverMode && !nodeId) || !token) {
  console.error(
    "Usage:\n" +
      "  FIGMA_TOKEN=figd_xxx node figma_fetch.mjs <fileKey> <nodeId> [outDir] [component_registry.json]\n" +
      "  FIGMA_TOKEN=figd_xxx node figma_fetch.mjs --discover <fileKey> [--query \"<screen keywords>\"]\n" +
      "[BLOCKER] A concrete single-screen <nodeId> and FIGMA_TOKEN are mandatory. NEVER guess UI from Jira text if <nodeId> is missing!"
  );
  process.exit(2);
}

function listCandidateScreenFrames(docRoot, query = "", limit = 15) {
  const terms = String(query || "")
    .toLowerCase()
    .match(/[a-z0-9]{2,}|[\u4e00-\u9fa5]{2,}/g) || [];
  const frames = [];

  function pushCandidate(n, pageName, sectionName = "") {
    const b = n.absoluteBoundingBox;
    const w = b?.width ? Math.round(b.width) : null;
    const h = b?.height ? Math.round(b.height) : null;
    if (w !== null && h !== null && (w < 160 || h < 160 || w > 2400)) return;
    const hay = `${pageName} ${sectionName} ${n.name || ""}`.toLowerCase();
    let score = 0;
    for (const t of terms) {
      if (String(n.name || "").toLowerCase().includes(t)) score += 3;
      else if (hay.includes(t)) score += 1;
    }
    frames.push({
      nodeId: n.id,
      urlNodeId: String(n.id || "").replace(/:/g, "-"),
      frameName: n.name || "Untitled",
      pageName,
      sectionName: sectionName || undefined,
      type: n.type,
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
            pushCandidate(inner, pageName, top.name || "");
          }
        }
      } else if (["FRAME", "COMPONENT", "COMPONENT_SET"].includes(top.type)) {
        pushCandidate(top, pageName);
      }
    }
  }
  frames.sort((a, b) => b.matchScore - a.matchScore);
  return frames.slice(0, limit);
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

async function main() {
  if (isDiscoverMode) {
    const fileJson = await figmaGet(`${FIGMA_API_BASE}/v1/files/${fileKey}?depth=3`);
    const candidateFrames = listCandidateScreenFrames(fileJson.document, discoverQuery, 15);
    console.log(
      JSON.stringify(
        {
          ok: true,
          mode: "discover",
          fileKey,
          fileName: fileJson.name || "",
          query: discoverQuery || undefined,
          candidateFrames,
          instruction:
            "STOP and confirm the exact target screen Frame nodeId with the user before coding if more than one screen could match.",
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
    const candidateFrames = listCandidateScreenFrames(root, "", 20);
    console.error(
      JSON.stringify(
        {
          ok: false,
          error: "FIGMA_MULTI_SCREEN_CONTAINER_BLOCKED",
          fileKey,
          nodeId,
          nodeName: root.name,
          nodeType: root.type,
          message:
            `Node ${nodeId} ("${root.name}") is a ${root.type} container (whole page/section), NOT a single UI screen Frame. ` +
            "STOP immediately and ask the user to confirm which specific child screen Frame nodeId to build—NEVER guess UI from Jira text!",
          candidateFrames,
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

  // Optional deterministic Top-Down Component Registry matcher (componentSetId/Key + componentId/Key + componentProperties!)
  const registry = registryPath && fs.existsSync(registryPath) ? JSON.parse(fs.readFileSync(registryPath, "utf8")) : null;
  const matchedComponents = [];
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

    // Priority 1: Exact componentSetKey/Id (all variants of a multi-state component!) or componentKey/Id
    let hit = null, matchBy = null;
    if (cid) {
      hit = registry.components.find((rc) =>
        (csetKey && (rc.figma_component_set_keys || []).includes(csetKey)) ||
        (csetId && (rc.figma_component_set_ids || []).includes(csetId)) ||
        (ckey && (rc.figma_component_keys || []).includes(ckey)) ||
        (rc.figma_component_ids || []).includes(cid)
      );
      if (hit) {
        if (csetKey && (hit.figma_component_set_keys || []).includes(csetKey)) matchBy = "componentSetKey";
        else if (csetId && (hit.figma_component_set_ids || []).includes(csetId)) matchBy = "componentSetId";
        else if (ckey && (hit.figma_component_keys || []).includes(ckey)) matchBy = "componentKey";
        else matchBy = "componentId";
      }
    }

    // Priority 2: Structural child_component_ids fingerprint for detached business composite frames (skip root/page shells!)
    if (!hit && depth >= 1 && n.type === "FRAME" && n.children?.length && box && box[3] < rb.height * 0.55) {
      const childIds = new Set();
      collectChildCompIds(n, childIds);
      hit = registry.components.find((rc) => rc.child_component_ids?.length && rc.child_component_ids.every((id) => childIds.has(id)));
      if (hit) matchBy = "child_component_ids_fingerprint";
    }

    // Priority 3: Name fallback (for detached instances)
    if (!hit && depth >= 1 && (n.type === "INSTANCE" || n.type === "FRAME")) {
      hit = registry.components.find((rc) => (rc.figma_name_fallback || []).some((kw) => lname === kw.toLowerCase()));
      if (hit) matchBy = "name_fallback";
    }

    if (hit) {
      matchedComponents.push({
        node_id: n.id,
        figma_name: n.name,
        component_id: cid,
        component_set_id: csetId,
        component_properties: extractProps(n),
        use_code_component: hit.name,
        tier: hit.tier || "atomic",
        import: hit.import,
        signature: hit.signature,
        match_by: matchBy,
        box_dp: box,
      });
      if (hit.tier === "business_composite") return;
    }
    for (const c of n.children || []) matchRegistryTopDown(c, depth + 1);
  }
  if (registry) matchRegistryTopDown(root, 0);

  // 2. Official Open-Source Framelink Deterministic Denoiser (lazy-loaded so `--discover` & container guard work with 0 node_modules!)
  const { simplifyRawFigmaObject, allExtractors, collapseSvgContainers } = await import("figma-developer-mcp");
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
    if (cw < 24 || ch < 24) return;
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
    const isOsKeyboard = /keyboard|keypad/i.test(n.name || "") && ry >= rb.height * 0.5 && rh >= 160;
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
    JSON.stringify({ viewport_dp: [rb.width, rb.height], viewport_bg_color: viewportBgColor, clamped_radii: clampedRadii, scaled_texts: scaledTexts, matched_components: matchedComponents, boxes }, null, 2)
  );
  fs.writeFileSync(
    path.join(outDir, "assets_manifest.json"),
    JSON.stringify({ screen_id: nodeId, name: root.name, viewport_dp: [rb.width, rb.height], ground_truth_png: path.resolve(gtPath), assets: exportedAssets, components, text_boxes: textBoxes, system_chrome_boxes: systemChromeBoxes }, null, 2)
  );

  console.log(`✅ Fetched ${root.name}: framelink.json + ${exportedAssets.length} native PNGs + math_hints.json -> ${outDir}`);
}

main().catch((e) => { console.error(e); process.exit(1); });
