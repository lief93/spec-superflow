#!/usr/bin/env node
/**
 * Platform-Agnostic Dual-Gate Verifier with Complete 5-Dimension Pure-Math Visual Diagnostics
 * ZERO Vision Models! 100% Open-Source (Mapbox pixelmatch + ssim.js + jimp).
 * Works identically for Android (Paparazzi), iOS (SnapshotTesting), and HarmonyOS screenshots.
 *
 * Usage:
 *   node verify_dual_gate.mjs <figma_gt.png> <rendered.png> [manifest.json]
 *
 * Exit code:
 *   0 = PASS (all graphic assets, components, and 4x8 tiles within threshold)
 *   1 = FAIL (prints exact 5-dim pure-math text diagnostics for text-only Copilot to fix!)
 */
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";

const __verifyDir = path.dirname(fileURLToPath(import.meta.url));

let Jimp;
let pixelmatch;
let ssim;

async function ensureVisualDepsLoaded() {
  if (Jimp && pixelmatch && ssim) return;
  try {
    const [jMod, pMod, sMod] = await Promise.all([import("jimp"), import("pixelmatch"), import("ssim.js")]);
    Jimp = jMod.Jimp || jMod.default?.Jimp;
    pixelmatch = pMod.default || pMod;
    ssim = sMod.ssim || sMod.default?.ssim;
    return;
  } catch (err) {
    const searchDirs = [
      ...(process.env.NODE_PATH ? process.env.NODE_PATH.split(path.delimiter).filter(Boolean) : []),
      path.resolve(__verifyDir, "../node_modules"),
      path.join(os.homedir(), ".agent-workflow/skills/sf-figma/node_modules"),
      path.join(os.homedir(), ".copilot/skills/sf-figma/node_modules"),
      path.join(os.homedir(), ".copilot/skills/figma-to-ui/node_modules"),
      path.join(os.homedir(), ".agents/skills/sf-figma/node_modules"),
      path.join(os.homedir(), ".claude/skills/sf-figma/node_modules"),
      path.join(os.homedir(), ".cursor/skills/sf-figma/node_modules"),
      path.join(os.homedir(), ".gemini/antigravity/scratch/compose-figma-experiment/pipeline/oss/node_modules"),
    ];
    const { createRequire } = await import("node:module");
    for (const dir of searchDirs) {
      const probe = path.join(dir, "jimp", "package.json");
      if (fs.existsSync(probe)) {
        const req = createRequire(probe);
        const jMod = req("jimp");
        const pMod = await import(pathToFileURL(req.resolve("pixelmatch")).href);
        const sMod = await import(pathToFileURL(req.resolve("ssim.js")).href);
        Jimp = jMod.Jimp || jMod.default?.Jimp;
        pixelmatch = pMod.default || pMod;
        ssim = sMod.ssim || sMod.default?.ssim;
        return;
      }
    }
    throw err;
  }
}

const rawCli = process.argv.slice(2);
const posCli = [];
let cliCompPx = null;
let cliCompSsim = null;
let cliRepo = "";
let cliReportOut = "";
for (let i = 0; i < rawCli.length; i++) {
  const a = rawCli[i];
  if (a === "--component-px" && rawCli[i + 1]) cliCompPx = Number(rawCli[++i]);
  else if (a === "--component-ssim" && rawCli[i + 1]) cliCompSsim = Number(rawCli[++i]);
  else if (a === "--repo" && rawCli[i + 1]) cliRepo = rawCli[++i];
  else if (a === "--report-out" && rawCli[i + 1]) cliReportOut = rawCli[++i];
  else if (!a.startsWith("--")) posCli.push(a);
}
const [figmaPath, renderedPath, manifestPath] = posCli;
if (!figmaPath || !renderedPath) {
  console.error(
    "Usage: node verify_dual_gate.mjs <figma_gt.png> <rendered.png> [manifest.json] [--component-px <num>] [--component-ssim <num>] [--repo <dir>] [--report-out <file>]"
  );
  process.exit(2);
}

function sha256File(filePath) {
  try {
    return crypto.createHash("sha256").update(fs.readFileSync(filePath)).digest("hex");
  } catch {
    return "";
  }
}

function detectGitTop(explicitRepo, fallbackDir) {
  const candidates = [explicitRepo, fallbackDir, process.cwd()].filter(Boolean);
  for (const dir of candidates) {
    try {
      const absDir = path.resolve(dir);
      if (!fs.existsSync(absDir)) continue;
      const top = execSync("git rev-parse --show-toplevel", {
        cwd: absDir,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
      }).trim();
      if (top) return fs.existsSync(top) ? fs.realpathSync(top) : top;
    } catch {}
  }
  return "";
}

async function computeRepoFingerprints(gitTop) {
  const empty = {
    diffFingerprint: "",
    threeDotPatchFingerprint: "",
    committedDiffFingerprint: "",
    committedThreeDotFingerprint: "",
    productionDiffFingerprint: "",
    productionThreeDotFingerprint: "",
    committedProductionDiffFingerprint: "",
    committedProductionThreeDotFingerprint: "",
  };
  if (!gitTop) return empty;
  const candidates = [
    path.join(gitTop, ".audit", ".runtime", "scripts", "feature-list.mjs"),
    path.resolve(__verifyDir, "../../../tools/copilot-chat-workflow/scripts/feature-list.mjs"),
    path.resolve(__verifyDir, "../../scripts/feature-list.mjs"),
    path.join(os.homedir(), ".agent-workflow/scripts/feature-list.mjs"),
  ];
  for (const cand of candidates) {
    if (!fs.existsSync(cand)) continue;
    try {
      const mod = await import(pathToFileURL(cand).href);
      if (typeof mod.computeRepoDiffFingerprint === "function" && typeof mod.computeThreeDotPatchFingerprint === "function") {
        return {
          diffFingerprint: mod.computeRepoDiffFingerprint(gitTop, "", { committedOnly: false }) || "",
          threeDotPatchFingerprint: mod.computeThreeDotPatchFingerprint(gitTop, "", { committedOnly: false }) || "",
          committedDiffFingerprint: mod.computeRepoDiffFingerprint(gitTop, "", { committedOnly: true }) || "",
          committedThreeDotFingerprint: mod.computeThreeDotPatchFingerprint(gitTop, "", { committedOnly: true }) || "",
          productionDiffFingerprint:
            typeof mod.computeProductionDiffFingerprint === "function"
              ? mod.computeProductionDiffFingerprint(gitTop, "", { committedOnly: false }) || ""
              : "",
          productionThreeDotFingerprint:
            typeof mod.computeProductionThreeDotFingerprint === "function"
              ? mod.computeProductionThreeDotFingerprint(gitTop, "", { committedOnly: false }) || ""
              : "",
          committedProductionDiffFingerprint:
            typeof mod.computeProductionDiffFingerprint === "function"
              ? mod.computeProductionDiffFingerprint(gitTop, "", { committedOnly: true }) || ""
              : "",
          committedProductionThreeDotFingerprint:
            typeof mod.computeProductionThreeDotFingerprint === "function"
              ? mod.computeProductionThreeDotFingerprint(gitTop, "", { committedOnly: true }) || ""
              : "",
        };
      }
    } catch {}
  }
  return empty;
}

function rgbToHex(r, g, b) {
  return `#${r.toString(16).padStart(2, "0")}${g.toString(16).padStart(2, "0")}${b.toString(16).padStart(2, "0")}`.toUpperCase();
}

function colorDist(a, b) {
  return Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
}

function dominantUnmaskedBg(img, maskImg = null, x0 = 0, y0 = 0, x1 = img.bitmap.width, y1 = img.bitmap.height) {
  const { width: w, height: h, data } = img.bitmap;
  const md = maskImg ? maskImg.bitmap.data : null;
  const sx = Math.max(0, Math.floor(x0)), sy = Math.max(0, Math.floor(y0));
  const ex = Math.min(w, Math.ceil(x1)), ey = Math.min(h, Math.ceil(y1));
  const buckets = new Map();
  let unmaskedCnt = 0;
  for (let y = sy; y < ey; y++) {
    for (let x = sx; x < ex; x++) {
      const idx = (y * w + x) * 4;
      if (md && md[idx] !== 0) continue;
      unmaskedCnt++;
      const key = ((data[idx] >> 3) << 10) | ((data[idx + 1] >> 3) << 5) | (data[idx + 2] >> 3);
      buckets.set(key, (buckets.get(key) || 0) + 1);
    }
  }
  if (unmaskedCnt < 40) return null;
  let bestKey = 0, bestCnt = -1;
  for (const [k, cnt] of buckets) {
    if (cnt > bestCnt) { bestCnt = cnt; bestKey = k; }
  }
  const center = [((bestKey >> 10) & 31) * 8 + 4, ((bestKey >> 5) & 31) * 8 + 4, (bestKey & 31) * 8 + 4];
  let br = 0, bgG = 0, bb = 0, nearCnt = 0;
  for (let y = sy; y < ey; y++) {
    for (let x = sx; x < ex; x++) {
      const idx = (y * w + x) * 4;
      if (md && md[idx] !== 0) continue;
      const r = data[idx], g = data[idx + 1], b = data[idx + 2];
      if (colorDist([r, g, b], center) <= 14) {
        br += r; bgG += g; bb += b; nearCnt++;
      }
    }
  }
  const bg = nearCnt > 0 ? [Math.round(br / nearCnt), Math.round(bgG / nearCnt), Math.round(bb / nearCnt)] : center;
  return { bg, unmaskedCnt, bgFraction: nearCnt / unmaskedCnt };
}

function evalIconShapeIoU(imgA, imgB, scaleDp) {
  const w = imgA.bitmap.width, h = imgA.bitmap.height;
  const da = imgA.bitmap.data, db = imgB.bitmap.data;
  const a = analyzeBox(imgA), b = analyzeBox(imgB);
  const diagnostics = [];
  const bgDist = colorDist(a.bg, b.bg);
  if (bgDist >= 8.0) {
    diagnostics.push(
      `[2.Color:Bg] Surface background mismatch: Figma=${rgbToHex(...a.bg)} vs Rendered=${rgbToHex(...b.bg)} (delta=${bgDist.toFixed(1)} >= 8.0)`
    );
  }
  const total = Math.max(1, w * h);
  const maskA = new Uint8Array(total);
  const maskB = new Uint8Array(total);
  let cntA = 0, cntB = 0;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const p = y * w + x;
      const idx = p * 4;
      if (colorDist([da[idx], da[idx + 1], da[idx + 2]], a.bg) >= 20) {
        maskA[p] = 1;
        cntA++;
      }
      if (colorDist([db[idx], db[idx + 1], db[idx + 2]], b.bg) >= 20) {
        maskB[p] = 1;
        cntB++;
      }
    }
  }
  const inkRatioA = cntA / total;
  const inkRatioB = cntB / total;
  if (inkRatioA < 0.015 && inkRatioB < 0.015) {
    return { ok: diagnostics.length === 0, iou: 1.0, diagnostics };
  }
  if ((inkRatioA >= 0.02 && inkRatioB < 0.008) || (inkRatioB >= 0.02 && inkRatioA < 0.008)) {
    diagnostics.push(
      `[1.Presence] Icon/graphic presence mismatch: Figma ink=${(inkRatioA * 100).toFixed(1)}% vs Rendered=${(inkRatioB * 100).toFixed(1)}%`
    );
    return { ok: false, iou: 0, diagnostics };
  }
  const fgDist = colorDist(a.coreFg, b.coreFg);
  if (fgDist >= 32) {
    diagnostics.push(
      `[2.Color:Fg] Icon foreground color mismatch: Figma~${rgbToHex(...a.coreFg)} vs Rendered~${rgbToHex(...b.coreFg)} (delta=${fgDist.toFixed(1)} >= 32.0)`
    );
  }
  const dilate1 = (src) => {
    const out = new Uint8Array(total);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        if (!src[y * w + x]) continue;
        const y0 = Math.max(0, y - 1), y1 = Math.min(h - 1, y + 1);
        const x0 = Math.max(0, x - 1), x1 = Math.min(w - 1, x + 1);
        for (let ny = y0; ny <= y1; ny++) {
          for (let nx = x0; nx <= x1; nx++) out[ny * w + nx] = 1;
        }
      }
    }
    return out;
  };
  const dilA = dilate1(maskA);
  const dilB = dilate1(maskB);
  const maxShiftPx = Math.max(1, Math.round(scaleDp * 1.5));
  let bestIoU = 0;
  for (let dy = -maxShiftPx; dy <= maxShiftPx; dy++) {
    for (let dx = -maxShiftPx; dx <= maxShiftPx; dx++) {
      let matchedA = 0, matchedB = 0;
      for (let y = 0; y < h; y++) {
        const by = y + dy;
        for (let x = 0; x < w; x++) {
          const p = y * w + x;
          if (maskA[p]) {
            const bx = x + dx;
            if (bx >= 0 && bx < w && by >= 0 && by < h && dilB[by * w + bx]) matchedA++;
          }
          if (maskB[p]) {
            const ax = x - dx, ay = y - dy;
            if (ax >= 0 && ax < w && ay >= 0 && ay < h && dilA[ay * w + ax]) matchedB++;
          }
        }
      }
      const inter = Math.min(matchedA, matchedB);
      const union = cntA + cntB - inter;
      const iou = union > 0 ? inter / union : 1;
      if (iou > bestIoU) bestIoU = iou;
    }
  }
  if (bestIoU < 0.62) {
    diagnostics.push(
      `[Icon:ShapeMismatch] Icon/graphic glyph shape mismatch (inkIoU=${(bestIoU * 100).toFixed(1)}% < 62.0% min after rigid ±1.5dp alignment) -> wrong icon glyph/direction/size; render exact Figma vector or exported asset PNG instead of guessing a system icon!`
    );
  }
  return { ok: diagnostics.length === 0, iou: bestIoU, diagnostics };
}

function countBorderStrokeSides(img, maskImg, scaleDp) {
  const { width: w, height: h, data } = img.bitmap;
  const md = maskImg ? maskImg.bitmap.data : null;
  const coreInfo = dominantUnmaskedBg(img, maskImg, w * 0.2, h * 0.2, w * 0.8, h * 0.8);
  if (!coreInfo || coreInfo.bgFraction < 0.5) return 0;
  const coreBg = coreInfo.bg;
  const borderBandPx = Math.max(2, Math.round(scaleDp * 2.5));
  const insetStart = borderBandPx + 2;
  const insetEnd = borderBandPx + Math.max(4, Math.round(scaleDp * 3));
  if (w <= insetEnd * 2 + 4 || h <= insetEnd * 2 + 4) return 0;

  const xMid0 = Math.floor(w * 0.25), xMid1 = Math.ceil(w * 0.75);
  const yMid0 = Math.floor(h * 0.25), yMid1 = Math.ceil(h * 0.75);
  let strokeSides = 0;

  const checkHorizontalSide = (isTop) => {
    let colsTotal = 0, colsWithStroke = 0;
    let insetTotal = 0, insetMatch = 0;
    for (let x = xMid0; x < xMid1; x++) {
      let sawUnmasked = false, sawStroke = false;
      for (let d = 0; d < borderBandPx; d++) {
        const y = isTop ? d : h - 1 - d;
        const idx = (y * w + x) * 4;
        if (md && md[idx] !== 0) continue;
        sawUnmasked = true;
        if (colorDist([data[idx], data[idx + 1], data[idx + 2]], coreBg) >= 14) sawStroke = true;
      }
      if (sawUnmasked) {
        colsTotal++;
        if (sawStroke) colsWithStroke++;
      }
      for (let d = insetStart; d <= insetEnd; d++) {
        const y = isTop ? d : h - 1 - d;
        const idx = (y * w + x) * 4;
        if (md && md[idx] !== 0) continue;
        insetTotal++;
        if (colorDist([data[idx], data[idx + 1], data[idx + 2]], coreBg) < 8) insetMatch++;
      }
    }
    return colsTotal >= 8 && insetTotal >= 8 && colsWithStroke / colsTotal >= 0.5 && insetMatch / insetTotal >= 0.7;
  };

  const checkVerticalSide = (isLeft) => {
    let rowsTotal = 0, rowsWithStroke = 0;
    let insetTotal = 0, insetMatch = 0;
    for (let y = yMid0; y < yMid1; y++) {
      let sawUnmasked = false, sawStroke = false;
      for (let d = 0; d < borderBandPx; d++) {
        const x = isLeft ? d : w - 1 - d;
        const idx = (y * w + x) * 4;
        if (md && md[idx] !== 0) continue;
        sawUnmasked = true;
        if (colorDist([data[idx], data[idx + 1], data[idx + 2]], coreBg) >= 14) sawStroke = true;
      }
      if (sawUnmasked) {
        rowsTotal++;
        if (sawStroke) rowsWithStroke++;
      }
      for (let d = insetStart; d <= insetEnd; d++) {
        const x = isLeft ? d : w - 1 - d;
        const idx = (y * w + x) * 4;
        if (md && md[idx] !== 0) continue;
        insetTotal++;
        if (colorDist([data[idx], data[idx + 1], data[idx + 2]], coreBg) < 8) insetMatch++;
      }
    }
    return rowsTotal >= 8 && insetTotal >= 8 && rowsWithStroke / rowsTotal >= 0.5 && insetMatch / insetTotal >= 0.7;
  };

  if (checkHorizontalSide(true)) strokeSides++;
  if (checkHorizontalSide(false)) strokeSides++;
  if (checkVerticalSide(true)) strokeSides++;
  if (checkVerticalSide(false)) strokeSides++;
  return strokeSides;
}

function checkSurfaceBgAndBorder(aCropNT, bCropNT, maskCrop, boxW_dp, boxH_dp, scaleDp) {
  const diagnostics = [];
  const infoA = dominantUnmaskedBg(aCropNT, maskCrop);
  const infoB = dominantUnmaskedBg(bCropNT, maskCrop);
  if (infoA && infoB && infoA.bgFraction >= 0.35 && infoB.bgFraction >= 0.35) {
    const bgDelta = colorDist(infoA.bg, infoB.bg);
    if (bgDelta >= 8.0) {
      diagnostics.push(
        `[2.Color:Bg] Surface background mismatch: Figma=${rgbToHex(...infoA.bg)} vs Rendered=${rgbToHex(...infoB.bg)} (delta=${bgDelta.toFixed(1)} >= 8.0)`
      );
    } else if (boxW_dp >= 48 && boxH_dp >= 28) {
      const strokeSidesA = countBorderStrokeSides(aCropNT, maskCrop, scaleDp);
      const strokeSidesB = countBorderStrokeSides(bCropNT, maskCrop, scaleDp);
      if ((strokeSidesA >= 3 && strokeSidesB === 0) || (strokeSidesA === 0 && strokeSidesB >= 3)) {
        diagnostics.push(
          `[5.Shape:Border] Container border mismatch: Figma has ${
            strokeSidesA >= 3 ? "a perimeter border stroke" : "NO border stroke (flat surface)"
          } while Rendered has ${
            strokeSidesB >= 3 ? "an unrequested perimeter border stroke" : "missing border stroke"
          }!`
        );
      }
    }
  }
  return diagnostics;
}

// Compute dominant background color (quantized mode) + foreground ink stats in one pass
function analyzeBox(img) {
  const { width: w, height: h, data } = img.bitmap;
  const buckets = new Map();
  for (let i = 0; i < data.length; i += 4) {
    const key = ((data[i] >> 3) << 10) | ((data[i + 1] >> 3) << 5) | (data[i + 2] >> 3);
    buckets.set(key, (buckets.get(key) || 0) + 1);
  }
  let bestKey = 0, bestCnt = -1;
  for (const [k, cnt] of buckets) {
    if (cnt > bestCnt) { bestCnt = cnt; bestKey = k; }
  }
  const bg = [((bestKey >> 10) & 31) * 8 + 4, ((bestKey >> 5) & 31) * 8 + 4, (bestKey & 31) * 8 + 4];
  // Compute adaptive ink threshold so smooth gradient backgrounds (span ~25-40) are never mistaken for high-contrast text ink!
  let maxDist = 0;
  for (let i = 0; i < data.length; i += 4) {
    const d = colorDist([data[i], data[i + 1], data[i + 2]], bg);
    if (d > maxDist) maxDist = d;
  }
  const inkThresh = Math.max(22, maxDist * 0.35);
  // Refine exact average of pixels close to dominant bg
  let br = 0, bgG = 0, bb = 0, bCnt = 0;
  let inkCnt = 0, sumX = 0, sumY = 0, fgR = 0, fgG = 0, fgB = 0;
  let minX = w, minY = h, maxX = -1, maxY = -1;
  const inkPixels = [];

  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const idx = (y * w + x) * 4;
      const r = data[idx], g = data[idx + 1], b = data[idx + 2];
      const d = colorDist([r, g, b], bg);
      if (d < inkThresh) {
        br += r; bgG += g; bb += b; bCnt++;
      } else {
        inkCnt++;
        sumX += x; sumY += y;
        fgR += r; fgG += g; fgB += b;
        inkPixels.push([d, r, g, b]);
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
      }
    }
  }
  const exactBg = bCnt > 0 ? [Math.round(br / bCnt), Math.round(bgG / bCnt), Math.round(bb / bCnt)] : bg;
  const fgAvg = inkCnt > 0 ? [Math.round(fgR / inkCnt), Math.round(fgG / inkCnt), Math.round(fgB / inkCnt)] : exactBg;
  // Core stroke color: average of top 8% highest-contrast ink pixels (avoids AA halo bias on thin 12sp fonts)
  let coreFg = fgAvg;
  if (inkPixels.length >= 4) {
    inkPixels.sort((p1, p2) => p2[0] - p1[0]);
    const topN = Math.max(1, Math.floor(inkPixels.length * 0.08));
    let cr = 0, cg = 0, cb = 0;
    for (let k = 0; k < topN; k++) { cr += inkPixels[k][1]; cg += inkPixels[k][2]; cb += inkPixels[k][3]; }
    coreFg = [Math.round(cr / topN), Math.round(cg / topN), Math.round(cb / topN)];
  }
  return {
    bg: exactBg,
    fg: fgAvg,
    coreFg,
    inkRatio: inkCnt / (w * h),
    inkW: maxX >= minX ? maxX - minX + 1 : 0,
    inkH: maxY >= minY ? maxY - minY + 1 : 0,
    cx: inkCnt > 0 ? sumX / inkCnt : w / 2,
    cy: inkCnt > 0 ? sumY / inkCnt : h / 2,
  };
}

// Complete 5-Dimension Pure-Math Visual Diagnostics (Presence, Color, Position, Scale, 9-Grid Shape)
function diagnose5Dim(imgA, imgB, diffBuf, scaleDp) {
  const { width: w, height: h } = imgA.bitmap;
  const a = analyzeBox(imgA);
  const b = analyzeBox(imgB);
  const hints = [];

  // 1) Presence
  if (a.inkRatio > 0.03 && b.inkRatio < a.inkRatio * 0.45) {
    hints.push(`[1.Presence] Missing/clipped content: Figma ink=${(a.inkRatio * 100).toFixed(1)}% vs Rendered=${(b.inkRatio * 100).toFixed(1)}%`);
  } else if (a.inkRatio < 0.02 && b.inkRatio > 0.06) {
    hints.push(`[1.Presence] Extra unexpected content/placeholder rendered (Figma empty, Rendered ink=${(b.inkRatio * 100).toFixed(1)}%)`);
  }

  // 2) Color (Background & Foreground)
  const bgDist = colorDist(a.bg, b.bg);
  if (bgDist >= 4) {
    hints.push(`[2.Color:Bg] Background mismatch: Figma=${rgbToHex(...a.bg)} vs Rendered=${rgbToHex(...b.bg)} (delta=${bgDist.toFixed(1)})`);
  }
  const fgDist = colorDist(a.fg, b.fg);
  if (a.inkRatio > 0.02 && b.inkRatio > 0.02 && fgDist >= 28) {
    hints.push(`[2.Color:Fg] Foreground color mismatch: Figma~${rgbToHex(...a.fg)} vs Rendered~${rgbToHex(...b.fg)} (delta=${fgDist.toFixed(1)})`);
  }

  // 3) Position (Centroid shift in dp)
  const dxDp = +((b.cx - a.cx) / scaleDp).toFixed(1);
  const dyDp = +((b.cy - a.cy) / scaleDp).toFixed(1);
  if (Math.abs(dxDp) >= 2.0 || Math.abs(dyDp) >= 2.0) {
    hints.push(`[3.Position] Content shifted by dx=${dxDp >= 0 ? "+" : ""}${dxDp}dp, dy=${dyDp >= 0 ? "+" : ""}${dyDp}dp`);
  }

  // 4) Scale (Ink bounding-box width/height ratio)
  if (a.inkH >= 6 && b.inkH >= 4) {
    const hRatio = b.inkH / a.inkH;
    const wRatio = a.inkW > 0 ? b.inkW / a.inkW : 1;
    if (hRatio < 0.82 || hRatio > 1.22) {
      hints.push(`[4.Scale:Height] Ink height mismatch: Figma=${(a.inkH / scaleDp).toFixed(1)}dp vs Rendered=${(b.inkH / scaleDp).toFixed(1)}dp (ratio=${hRatio.toFixed(2)}x -> adjust fontSize/height by ${(1 / hRatio).toFixed(2)}x)`);
    }
    if (wRatio < 0.82 || wRatio > 1.22) {
      hints.push(`[4.Scale:Width] Ink width mismatch: Figma=${(a.inkW / scaleDp).toFixed(1)}dp vs Rendered=${(b.inkW / scaleDp).toFixed(1)}dp (ratio=${wRatio.toFixed(2)}x)`);
    }
  }

  // 5) Shape (9-grid diff distribution: Corners vs Edges vs Center)
  let corners = 0, edges = 0, center = 0, totalDiff = 0;
  for (let y = 0; y < h; y++) {
    const ry = y < h * 0.25 ? 0 : y > h * 0.75 ? 2 : 1;
    for (let x = 0; x < w; x++) {
      const i = (y * w + x) * 4;
      // pixelmatch marks diff pixels as red (255,0,0) or yellow (255,255,0)
      if (diffBuf[i] > 200 && diffBuf[i + 2] < 80) {
        totalDiff++;
        const rx = x < w * 0.25 ? 0 : x > w * 0.75 ? 2 : 1;
        if (rx !== 1 && ry !== 1) corners++;
        else if (rx === 1 && ry === 1) center++;
        else edges++;
      }
    }
  }
  if (totalDiff > 10) {
    const cPct = corners / totalDiff, ePct = edges / totalDiff;
    if (cPct >= 0.42) hints.push(`[5.Shape:Corners] ${(cPct * 100).toFixed(0)}% of diff pixels concentrated in 4 corners -> check cornerRadius / asymmetric radii!`);
    else if (ePct >= 0.55) hints.push(`[5.Shape:Edges] ${(ePct * 100).toFixed(0)}% of diff pixels along borders -> check stroke/border/padding!`);
  }

  return hints.length > 0 ? hints : ["Minor anti-aliasing / system font-family glyph width difference"];
}

function evalPair(imgA, imgB, scaleDp, maskImg = null) {
  const w = imgA.bitmap.width, h = imgA.bitmap.height;
  const da = imgA.bitmap.data, db = imgB.bitmap.data;
  const diff = new Uint8Array(w * h * 4);
  pixelmatch(da, db, diff, w, h, { threshold: 0.12, includeAA: false });

  // Symmetric ±3dp neighborhood tolerance on flagged pixels only:
  // eliminates false alarms from sub-pixel jitter, high-frequency photos, and 2-3dp responsive centering diffs,
  // while preserving 100% sensitivity to missing elements, color errors, wrong shapes, and real layout shifts.
  const rad = Math.max(1, Math.min(8, Math.round(scaleDp * 3.0)));
  const colorTol = 28;
  const md = maskImg ? maskImg.bitmap.data : null;
  let denom = 0;
  let diffPx = 0;

  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const idx = (y * w + x) * 4;
      if (md && md[idx] !== 0) continue;
      denom++;
      // pixelmatch marks diff pixels as red (255,0,0) or yellow (255,255,0)
      if (!(diff[idx] > 200 && diff[idx + 2] < 80)) continue;

      const ar = da[idx], ag = da[idx + 1], ab = da[idx + 2];
      const br = db[idx], bg = db[idx + 1], bb = db[idx + 2];
      const y0 = Math.max(0, y - rad), y1 = Math.min(h - 1, y + rad);
      const x0 = Math.max(0, x - rad), x1 = Math.min(w - 1, x + rad);

      let aInB = false, bInA = false;
      for (let ny = y0; ny <= y1 && !(aInB && bInA); ny++) {
        for (let nx = x0; nx <= x1; nx++) {
          const ni = (ny * w + nx) * 4;
          if (!aInB && Math.hypot(ar - db[ni], ag - db[ni + 1], ab - db[ni + 2]) <= colorTol) aInB = true;
          if (!bInA && Math.hypot(br - da[ni], bg - da[ni + 1], bb - da[ni + 2]) <= colorTol) bInA = true;
          if (aInB && bInA) break;
        }
      }
      if (aInB && bInA) {
        diff[idx] = diff[idx + 1] = diff[idx + 2] = 0;
      } else {
        diffPx++;
      }
    }
  }
  if (denom === 0) denom = w * h;
  const px = +(((denom - diffPx) / denom) * 100).toFixed(2);
  let s = 1.0;
  if (w >= 12 && h >= 12) {
    try { s = +ssim({ data: da, width: w, height: h }, { data: db, width: w, height: h }).mssim.toFixed(4); } catch { s = 0; }
    // Consistent with ±3dp pixel tolerance: if zero-offset SSIM < 0.88, check 1dp-stepped alignment within ±sRad
    const sRad = Math.min(rad, Math.floor((Math.min(w, h) - 11) / 2));
    if (s < 0.88 && sRad >= 1) {
      const iw = w - 2 * sRad, ih = h - 2 * sRad;
      const aIn = imgA.clone().crop({ x: sRad, y: sRad, w: iw, h: ih });
      const step = Math.max(1, Math.round(scaleDp));
      const offsets = [];
      for (let d = -sRad; d <= sRad; d += step) offsets.push(d);
      if (!offsets.includes(0)) offsets.push(0);
      if (!offsets.includes(sRad)) offsets.push(sRad);
      outer: for (const dy of offsets) {
        for (const dx of offsets) {
          if (dx === 0 && dy === 0) continue;
          try {
            const bIn = imgB.clone().crop({ x: sRad + dx, y: sRad + dy, w: iw, h: ih });
            const sv = +ssim({ data: aIn.bitmap.data, width: iw, height: ih }, { data: bIn.bitmap.data, width: iw, height: ih }).mssim.toFixed(4);
            if (sv > s) s = sv;
            if (s >= 0.88) break outer;
          } catch {}
        }
      }
    }
  }
  return { px, ssim: s, diff, diagnostics: s < 0.90 || px < 94.0 ? diagnose5Dim(imgA, imgB, diff, scaleDp) : [] };
}

function safeCrop(img, box, vpW, vpH) {
  const sx = img.bitmap.width / vpW, sy = img.bitmap.height / vpH;
  const x = Math.max(0, Math.min(img.bitmap.width - 2, Math.round(box[0] * sx)));
  const y = Math.max(0, Math.min(img.bitmap.height - 2, Math.round(box[1] * sy)));
  const w = Math.max(2, Math.min(img.bitmap.width - x, Math.round(box[2] * sx)));
  const h = Math.max(2, Math.min(img.bitmap.height - y, Math.round(box[3] * sy)));
  if (w < 2 || h < 2) return null;
  return img.clone().crop({ x, y, w, h });
}

function buildNonTextPair(fg, cp, textBoxes, vpW, vpH, chromeBoxes = []) {
  const fgNT = fg.clone();
  const cpNT = cp.clone();
  const w = fg.bitmap.width, h = fg.bitmap.height;
  const mask = new Jimp({ width: w, height: h, color: 0x000000ff });
  const sx = w / vpW, sy = h / vpH;
  const maskBox = (box, padX, padY) => {
    const [rx, ry, rw, rh] = box || [];
    if (rw === undefined) return;
    const x1 = Math.max(0, Math.floor((rx - padX) * sx));
    const y1 = Math.max(0, Math.floor((ry - padY) * sy));
    const x2 = Math.min(w - 1, Math.ceil((rx + rw + padX) * sx));
    const y2 = Math.min(h - 1, Math.ceil((ry + rh + padY) * sy));
    for (let y = y1; y <= y2; y++) {
      for (let x = x1; x <= x2; x++) {
        const i = (y * w + x) * 4;
        fgNT.bitmap.data[i] = cpNT.bitmap.data[i] = 240;
        fgNT.bitmap.data[i + 1] = cpNT.bitmap.data[i + 1] = 240;
        fgNT.bitmap.data[i + 2] = cpNT.bitmap.data[i + 2] = 240;
        fgNT.bitmap.data[i + 3] = cpNT.bitmap.data[i + 3] = 255;
        mask.bitmap.data[i] = 255;
      }
    }
  };
  for (const tb of textBoxes || []) maskBox(tb.box_dp || tb.box, 2.0, 1.5);
  for (const cb of chromeBoxes || []) maskBox(cb.box_dp || cb.box, 0, 0);
  return { fgNT, cpNT, mask };
}

function detectSystemChromeBoxes(manifest, rawIndex, vpW, vpH) {
  if (manifest?.system_chrome_boxes?.length) return manifest.system_chrome_boxes;
  const out = [];
  if (!rawIndex) return out;
  const { rb, byId } = rawIndex;
  for (const n of byId.values()) {
    if (!n || n.visible === false || !n.absoluteBoundingBox) continue;
    const b = n.absoluteBoundingBox;
    const rx = +(b.x - rb.x).toFixed(1), ry = +(b.y - rb.y).toFixed(1);
    const rw = +b.width.toFixed(1), rh = +b.height.toFixed(1);
    if (rw >= vpW - 1 && rh >= vpH - 1) continue;
    const name = n.name || "";
    const isStatusBar = /^status\s*bar$/i.test(name) || (ry <= 2 && rh >= 20 && rh <= 46 && rw >= vpW * 0.85);
    const isHomeInd = /home\s*indicator/i.test(name) || (ry >= vpH - 34 && rh <= 34 && rw >= 120 && ry + rh >= vpH - 2 && !n.characters);
    const isCustomInAppPad = /(?:^|[^a-z])(?:pin|amount|passcode|numeric|calculator|custom|numpad)/i.test(name);
    const isKeyboard =
      !isCustomInAppPad &&
      (/(?:system|ios|android|os|virtual|soft)\s*keyboard|\b(?:ime|gboard)\b/i.test(name) ||
        (/\bkeyboard\b/i.test(name) && !/keypad/i.test(name))) &&
      ry >= vpH * 0.5 &&
      rh >= 160;
    if (isStatusBar || isHomeInd || isKeyboard) {
      out.push({ node_id: n.id, name, kind: isStatusBar ? "status_bar" : isHomeInd ? "home_indicator" : "keyboard", box_dp: [rx, ry, rw, rh] });
    }
  }
  return out;
}

function isInsideChrome(box, chromeBoxes) {
  if (!box || !chromeBoxes?.length) return false;
  const cx = box[0] + box[2] / 2, cy = box[1] + box[3] / 2;
  return chromeBoxes.some((cb) => {
    const [x, y, w, h] = cb.box_dp || cb.box || [];
    return cx >= x - 1 && cx <= x + w + 1 && cy >= y - 1 && cy <= y + h + 1;
  });
}

function findEnclosingMatchedComponent(box, matchedComponents) {
  if (!box || !matchedComponents?.length) return null;
  const cx = box[0] + box[2] / 2;
  const cy = box[1] + box[3] / 2;
  for (const mc of matchedComponents) {
    const [x, y, w, h] = mc.box_dp || mc.box || [];
    if (w === undefined) continue;
    if (cx >= x - 2 && cx <= x + w + 2 && cy >= y - 2 && cy <= y + h + 2) {
      return mc;
    }
  }
  return null;
}

/**
 * When a screen uses a registered repository `page_shell` (e.g. unified TopBar + loading/error/retry scaffold)
 * or omits OS Status Bar in headless snapshot rendering, the shell's top chrome height often differs from
 * Figma's mock StatusBar+Header by 8-48dp, rigidly shifting the entire `content` slot vertically.
 * Estimates that 1D rigid vertical shift on the `content` region (`y >= contentTopDp`) so `content` is
 * still audited at strict +-3dp / 94% / 0.88 without requiring fake spacer hacks in production code!
 */
function estimatePageShellContentShiftDp(fg, cp, contentTopDp, vpW, vpH) {
  const w = fg.bitmap.width;
  const h = fg.bitmap.height;
  const sy = h / vpH;
  // Use normalized cross-correlation (NCC) of intra-row horizontal edge energy over the interior content band
  // (immune to out-of-bounds boundary truncation and unrendered bottom tab bars!)
  const startY = Math.max(1, Math.round((contentTopDp + 4) * sy));
  const endY = Math.min(h - 1, Math.round((vpH - Math.min(84, vpH * 0.12)) * sy));
  if (endY - startY < Math.round(80 * sy)) return 0;

  const rowEdgeEnergy = (img) => {
    const prof = new Float32Array(h);
    const rowMeans = new Float32Array(h * 3);
    const d = img.bitmap.data;
    const cnt = Math.max(1, Math.ceil(w / 2));
    for (let y = 0; y < h; y++) {
      let edge = 0, mr = 0, mg = 0, mb = 0;
      let prevLum = -1;
      for (let x = 0; x < w; x += 2) {
        const i = (y * w + x) * 4;
        mr += d[i];
        mg += d[i + 1];
        mb += d[i + 2];
        const lum = d[i] * 0.3 + d[i + 1] * 0.59 + d[i + 2] * 0.11;
        if (prevLum >= 0) edge += Math.abs(lum - prevLum);
        prevLum = lum;
      }
      rowMeans[y * 3] = mr / cnt;
      rowMeans[y * 3 + 1] = mg / cnt;
      rowMeans[y * 3 + 2] = mb / cnt;
      const vDiff =
        y > 0
          ? Math.abs(rowMeans[y * 3] - rowMeans[(y - 1) * 3]) +
            Math.abs(rowMeans[y * 3 + 1] - rowMeans[(y - 1) * 3 + 1]) +
            Math.abs(rowMeans[y * 3 + 2] - rowMeans[(y - 1) * 3 + 2])
          : 0;
      prof[y] = edge / cnt + vDiff * 1.5;
    }
    return prof;
  };

  const eFg = rowEdgeEnergy(fg);
  const eCp = rowEdgeEnergy(cp);
  const maxShiftDp = Math.min(140, Math.round(vpH * 0.2));
  const corrAtShiftPx = (dyPx) => {
    let dot = 0, normA = 0, normB = 0, n = 0;
    for (let y = startY; y <= endY; y++) {
      const yc = y + dyPx;
      if (yc < 0 || yc >= h) continue;
      const a = eFg[y];
      const b = eCp[yc];
      dot += a * b;
      normA += a * a;
      normB += b * b;
      n++;
    }
    if (n < 40 || normA < 1e-3 || normB < 1e-3) return 0;
    return dot / Math.sqrt(normA * normB);
  };

  const zeroCorr = corrAtShiftPx(0);
  let bestDp = 0;
  let bestCorr = zeroCorr;
  for (let dp = -maxShiftDp; dp <= maxShiftDp; dp++) {
    if (dp === 0) continue;
    const c = corrAtShiftPx(Math.round(dp * sy));
    if (c > bestCorr) {
      bestCorr = c;
      bestDp = dp;
    }
  }
  if (Math.abs(bestDp) >= 3 && bestCorr >= zeroCorr + 0.12 && bestCorr >= 0.35) {
    return bestDp;
  }
  return 0;
}

function buildVerticallyAlignedRenderedImage(fg, cp, contentTopDp, shiftDp, vpH) {
  if (!shiftDp) return cp;
  const w = cp.bitmap.width;
  const h = cp.bitmap.height;
  const sy = h / vpH;
  const splitY = Math.max(0, Math.round(contentTopDp * sy));
  const shiftPx = Math.round(shiftDp * sy);
  const aligned = fg.clone(); // initialize header band cleanly; Gate 1B tests raw `cp` for page_shell itself!
  for (let y = 0; y < h; y++) {
    const srcY = y < splitY ? y : y + shiftPx;
    for (let x = 0; x < w; x++) {
      const dstIdx = (y * w + x) * 4;
      if (srcY >= 0 && srcY < h) {
        const srcIdx = (srcY * w + x) * 4;
        aligned.bitmap.data[dstIdx] = cp.bitmap.data[srcIdx];
        aligned.bitmap.data[dstIdx + 1] = cp.bitmap.data[srcIdx + 1];
        aligned.bitmap.data[dstIdx + 2] = cp.bitmap.data[srcIdx + 2];
        aligned.bitmap.data[dstIdx + 3] = cp.bitmap.data[srcIdx + 3];
      }
    }
  }
  return aligned;
}

function checkTextContract(fg, cp, tb, vpW, vpH, scaleDp, opts = {}) {
  const [rx, ry, rw, rh] = tb.box_dp || tb.box || [];
  if (rw < 12 || rh < 10) return null;
  const maxDy = opts.maxDyDp ?? 3.0;
  const relaxColor = Boolean(opts.relaxColor);
  const padY = opts.isRegisteredComponent ? Math.max(2, Math.min(12, Math.round(maxDy))) : 2;
  const padBox = [Math.max(0, rx - 2), Math.max(0, ry - padY), rw + 4, rh + padY * 2];
  const a = safeCrop(fg, padBox, vpW, vpH);
  const b = safeCrop(cp, padBox, vpW, vpH);
  if (!a || !b) return null;
  const sa = analyzeBox(a), sb = analyzeBox(b);
  const errs = [];
  const minInkFactor = opts.isRegisteredComponent ? 0.25 : 0.40;
  if (sa.inkRatio > 0.03 && sb.inkRatio < sa.inkRatio * minInkFactor) {
    errs.push(`[Text:Missing] Figma ink=${(sa.inkRatio * 100).toFixed(1)}% vs Rendered=${(sb.inkRatio * 100).toFixed(1)}%`);
  }
  const dxDp = +((sb.cx - sa.cx) / scaleDp).toFixed(1);
  const dyDp = +((sb.cy - sa.cy) / scaleDp).toFixed(1);
  if (sa.inkRatio > 0.02 && sb.inkRatio > 0.02) {
    if (Math.abs(dyDp) >= maxDy) errs.push(`[Text:ShiftY] dy=${dyDp >= 0 ? "+" : ""}${dyDp}dp (check lineHeight / vertical alignment)`);
    if (!opts.isRegisteredComponent && Math.abs(dxDp) >= 10.0) {
      errs.push(`[Text:ShiftX] dx=${dxDp >= 0 ? "+" : ""}${dxDp}dp (check horizontal alignment / wrap)`);
    }
    if (!relaxColor) {
      const va = [sa.coreFg[0] - sa.bg[0], sa.coreFg[1] - sa.bg[1], sa.coreFg[2] - sa.bg[2]];
      const vb = [sb.coreFg[0] - sb.bg[0], sb.coreFg[1] - sb.bg[1], sb.coreFg[2] - sb.bg[2]];
      const ma = Math.hypot(...va), mb = Math.hypot(...vb);
      if (ma >= 25 && mb >= 25) {
        const cosT = Math.max(-1, Math.min(1, (va[0] * vb[0] + va[1] * vb[1] + va[2] * vb[2]) / (ma * mb)));
        const angleDeg = (Math.acos(cosT) * 180) / Math.PI;
        const ratio = mb / ma;
        const rawDist = colorDist(sa.coreFg, sb.coreFg);
        if (angleDeg >= 18 && rawDist >= 25) {
          errs.push(`[Text:Color:Hue] Figma~${rgbToHex(...sa.coreFg)} vs Rendered~${rgbToHex(...sb.coreFg)} (angle=${angleDeg.toFixed(1)}deg)`);
        } else if ((ratio < 0.58 || ratio > 1.72) && Math.abs(mb - ma) >= 35) {
          errs.push(`[Text:Color:Contrast] Figma~${rgbToHex(...sa.coreFg)} vs Rendered~${rgbToHex(...sb.coreFg)} (contrastRatio=${ratio.toFixed(2)}x)`);
        }
      }
    }
    if (!opts.isRegisteredComponent && sa.inkH >= 10 * scaleDp && sb.inkH >= 4) {
      const hRatio = sb.inkH / sa.inkH;
      if (hRatio < 0.65 || hRatio > 1.45) {
        errs.push(`[Text:Wrap/Scale] height Figma=${(sa.inkH / scaleDp).toFixed(1)}dp vs Rendered=${(sb.inkH / scaleDp).toFixed(1)}dp (${hRatio.toFixed(2)}x)`);
      }
    }
  }
  return errs.length > 0 ? errs : null;
}

function fmtColor(c) {
  if (!c) return null;
  const r = Math.round((c.r || 0) * 255), g = Math.round((c.g || 0) * 255), b = Math.round((c.b || 0) * 255);
  const hex = rgbToHex(r, g, b);
  return c.a !== undefined && c.a < 0.99 ? `${hex}@${(+c.a).toFixed(2)}` : hex;
}

function loadRawIndex(manifestPath) {
  if (!manifestPath) return null;
  const rawPath = path.join(path.dirname(manifestPath), "raw_v1.json");
  if (!fs.existsSync(rawPath)) return null;
  try {
    const raw = JSON.parse(fs.readFileSync(rawPath, "utf8"));
    const root = raw.document || (raw.nodes ? Object.values(raw.nodes)[0]?.document : raw);
    if (!root?.absoluteBoundingBox) return null;
    const rb = root.absoluteBoundingBox;
    const byId = new Map();
    const walk = (n) => {
      if (!n) return;
      if (n.id) byId.set(n.id, n);
      for (const c of n.children || []) walk(c);
    };
    walk(root);
    return { rb, byId };
  } catch {
    return null;
  }
}

function summarizeRawNode(node, rb, depth = 0) {
  if (!node) return null;
  const b = node.absoluteBoundingBox;
  const out = { id: node.id, name: node.name, type: node.type };
  if (b) out.box_dp = [+(b.x - rb.x).toFixed(1), +(b.y - rb.y).toFixed(1), +b.width.toFixed(1), +b.height.toFixed(1)];
  if (node.visible === false) out.visible = false;
  if (node.opacity !== undefined && node.opacity < 0.99) out.opacity = +node.opacity.toFixed(2);
  const fills = (node.fills || []).filter((f) => f.visible !== false).map((f) =>
    f.type === "SOLID" ? { type: "SOLID", color: fmtColor(f.color), opacity: f.opacity } : { type: f.type }
  );
  if (fills.length) out.fills = fills;
  const strokes = (node.strokes || []).filter((s) => s.visible !== false).map((s) =>
    s.type === "SOLID" ? { color: fmtColor(s.color), weight: node.strokeWeight } : { type: s.type, weight: node.strokeWeight }
  );
  if (strokes.length) out.strokes = strokes;
  if (node.rectangleCornerRadii) out.radii = node.rectangleCornerRadii;
  else if (node.cornerRadius) out.cornerRadius = node.cornerRadius;
  if (node.paddingLeft || node.paddingTop || node.paddingRight || node.paddingBottom) {
    out.padding = [node.paddingTop || 0, node.paddingRight || 0, node.paddingBottom || 0, node.paddingLeft || 0];
  }
  if (node.itemSpacing) out.gap = node.itemSpacing;
  if (node.characters !== undefined) out.text = String(node.characters).slice(0, 80);
  if (node.style) {
    out.textStyle = {
      fontSize: node.style.fontSize,
      fontWeight: node.style.fontWeight,
      lineHeightPx: node.style.lineHeightPx ? +node.style.lineHeightPx.toFixed(1) : undefined,
      letterSpacing: node.style.letterSpacing ? +node.style.letterSpacing.toFixed(2) : undefined,
      textAlignHorizontal: node.style.textAlignHorizontal,
    };
  }
  if (depth < 2 && node.children?.length) {
    const kids = node.children.filter((c) => c.visible !== false).slice(0, 8).map((c) => summarizeRawNode(c, rb, depth + 1));
    if (kids.length) out.children = kids;
  }
  return out;
}

async function main() {
  await ensureVisualDepsLoaded();
  const cpRaw = await Jimp.read(renderedPath);
  const fgOrig = await Jimp.read(figmaPath);
  const fgAspect = fgOrig.bitmap.width / Math.max(1, fgOrig.bitmap.height);
  const cpAspect = cpRaw.bitmap.width / Math.max(1, cpRaw.bitmap.height);
  const aspectDeltaRatio = Math.abs(fgAspect - cpAspect) / Math.max(1e-6, fgAspect);
  const fg = fgOrig.clone().resize({ w: cpRaw.bitmap.width, h: cpRaw.bitmap.height });
  const manifest = manifestPath && fs.existsSync(manifestPath) ? JSON.parse(fs.readFileSync(manifestPath, "utf8")) : null;
  const assetById = new Map((manifest?.assets || []).map((a) => [a.node_id, a]));
  const rawIndex = loadRawIndex(manifestPath);
  const [vpW, vpH] = manifest?.viewport_dp || manifest?.viewport || [375, 812];
  const scaleDp = cpRaw.bitmap.width / vpW;
  const textBoxes = manifest?.text_boxes || [];
  const chromeBoxes = detectSystemChromeBoxes(manifest, rawIndex, vpW, vpH);

  const compThresholds = {
    px: 80.0,
    ssim: 0.72,
    page_shell_px: 80.0,
    page_shell_ssim: 0.72,
    min_ink_ratio_factor: 0.25,
    max_text_dy_dp: 10.0,
    relax_text_color: false,
    ...(manifest?.component_thresholds || {}),
  };
  if (Number.isFinite(cliCompPx)) {
    compThresholds.px = cliCompPx;
    compThresholds.page_shell_px = cliCompPx;
  }
  if (Number.isFinite(cliCompSsim)) {
    compThresholds.ssim = cliCompSsim;
    compThresholds.page_shell_ssim = cliCompSsim;
  }

  const matchedComponents = (manifest?.matched_components || []).filter(
    (mc) => mc?.box_dp && !isInsideChrome(mc.box_dp, chromeBoxes)
  );
  const pageShellMatches = matchedComponents.filter((mc) => mc.tier === "page_shell");
  const contentTopDp = pageShellMatches.length
    ? Math.max(
        0,
        ...pageShellMatches
          .filter((mc) => mc.box_dp[1] < vpH * 0.5)
          .map((mc) => mc.box_dp[1] + mc.box_dp[3])
      )
    : 0;
  const contentBottomDp = pageShellMatches.length
    ? Math.min(
        vpH,
        ...pageShellMatches
          .filter((mc) => mc.box_dp[1] >= vpH * 0.5)
          .map((mc) => mc.box_dp[1])
      )
    : vpH;
  const contentShiftYDp =
    pageShellMatches.length > 0 ? estimatePageShellContentShiftDp(fg, cpRaw, contentTopDp, vpW, vpH) : 0;
  const cp = contentShiftYDp !== 0 ? buildVerticallyAlignedRenderedImage(fg, cpRaw, contentTopDp, contentShiftYDp, vpH) : cpRaw;

  const { fgNT, cpNT, mask } = buildNonTextPair(fg, cp, textBoxes, vpW, vpH, chromeBoxes);

  const wholeRaw = evalPair(fg, cp, scaleDp);
  const wholeNT = evalPair(fgNT, cpNT, scaleDp, mask);
  console.log(`\n=== DUAL-LAYER ORTHOGONAL GATE (NON-TEXT + TEXT CONTRACT, ZERO VISION MODEL) ===`);
  if (chromeBoxes.length) console.log(`SYSTEM CHROME EXEMPTED : ${chromeBoxes.map((c) => `${c.kind}(${c.name})`).join(", ")}`);
  if (matchedComponents.length) {
    console.log(
      `REPO COMPONENTS MATCHED: ${matchedComponents.map((c) => `${c.use_code_component}[${c.tier}]`).join(", ")} (component thresholds active)`
    );
  }
  if (contentShiftYDp !== 0) {
    console.log(
      `PAGE SHELL CONTENT SYNC: dy=${contentShiftYDp >= 0 ? "+" : ""}${contentShiftYDp}dp (aligned content slot below page_shell header y=${contentTopDp}dp)`
    );
  }
  console.log(`WHOLE SCREEN (RAW)     : px=${wholeRaw.px}% | SSIM=${wholeRaw.ssim}`);
  console.log(`WHOLE SCREEN (NON-TEXT): px=${wholeNT.px}% | SSIM=${wholeNT.ssim} (0% font-family noise)`);

  let failSnapshotSource = 0;
  let failViewportAspect = 0;
  let failNonTextComp = 0;
  let failRegisteredComp = 0;
  let failTextNodes = 0;
  let failNonTextTiles = 0;
  const failures = [];

  const figmaDir = path.dirname(path.resolve(figmaPath));
  const resolvedRenderedPath = path.resolve(renderedPath);
  const expectedRenderedPath = path.join(figmaDir, "rendered.png");
  const expectedStatePath = path.join(figmaDir, "rendered_<state>.png");
  const pxW2x = Math.round(vpW * 2);
  const pxH2x = Math.round(vpH * 2);
  const remediationHint = `Do NOT report BLOCKED and do NOT alter the repository's committed snapshot tests/goldens: render a dedicated full-height [${vpW}, ${vpH}]dp (@2x: ${pxW2x}x${pxH2x}px) stateless component snapshot writing PNG bytes directly to '${expectedRenderedPath}' (or '${expectedStatePath}' for multi-state captures, using the 'rendered' prefix inside '${figmaDir}/'; e.g., Paparazzi with DeviceConfig.PIXEL_5.copy(screenWidth = ${pxW2x}, screenHeight = ${pxH2x}, density = Density.XHIGH, softButtons = false), renderingMode = SessionParams.RenderingMode.NORMAL, showSystemUi = false, and custom snapshotHandler calling ImageIO.write(image, "PNG", File("${expectedRenderedPath}")) via testDebugUnitTest; Roborazzi @Config(qualifiers = "w${vpW}dp-h${vpH}dp-xhdpi") + captureRoboImage("${expectedRenderedPath}"); iOS UIGraphicsImageRenderer(size: CGSize(width: ${vpW}, height: ${vpH})) writing to "${expectedRenderedPath}"; HarmonyOS .width(${vpW}).height(${vpH}) + ImagePacker writing to "${expectedRenderedPath}"), move/archive that temporary capture test file into '${figmaDir}/' after the snapshot PNG is written so git status is clean, and re-run verify_dual_gate.mjs with that 'rendered*.png' file inside '${figmaDir}/'.`;

  const LIVE_SCREENCAP_RE =
    /(?:^|[\\/._-])(?:screencap|snapshot_display|simctl[_-]?screenshot|emulator[_-]?screen(?:shot)?|device[_-]?screen(?:shot)?)(?:[\\/._-]|$)|(?:^|[\\/])sdcard(?:[\\/]|$)/i;
  const isLiveScreencap = LIVE_SCREENCAP_RE.test(String(renderedPath || ""));
  if (isLiveScreencap) {
    failSnapshotSource++;
    const baseName = path.basename(renderedPath);
    console.log(
      `  [FAIL][SnapshotSource] Live device/emulator screen capture '${baseName}' is forbidden. ${remediationHint}`
    );
    failures.push({
      gate: "snapshot_source",
      id: "snapshot_source",
      label: baseName,
      box_dp: [0, 0, vpW, vpH],
      px: 0,
      ssim: 0,
      diagnostics: [
        `[Snapshot:LiveScreencapForbidden] Live device/emulator screen capture '${baseName}' cannot be used for Figma visual parity. ${remediationHint}`,
      ],
    });
  }

  const isColocated = path.dirname(resolvedRenderedPath) === figmaDir;
  if (!isColocated) {
    failSnapshotSource++;
    const baseName = path.basename(renderedPath);
    const colocationMsg = `[Snapshot:MustColocateWithGroundTruth] Rendered image '${renderedPath}' is outside the Figma audit directory '${figmaDir}' (never pass the repository's own committed regression/golden screenshots such as src/test/snapshots/, __Snapshots__/, or roborazzi/). ${remediationHint}`;
    console.log(`  [FAIL][SnapshotSource] ${colocationMsg}`);
    failures.push({
      gate: "snapshot_source",
      id: "snapshot_colocation",
      label: baseName,
      box_dp: [0, 0, vpW, vpH],
      px: 0,
      ssim: 0,
      diagnostics: [colocationMsg],
    });
  } else if (
    !isLiveScreencap &&
    /(?:^|[\\/])\.audit(?:[\\/]|$)/.test(figmaDir) &&
    !/^rendered(?:[._-].+)?\.png$/i.test(path.basename(resolvedRenderedPath))
  ) {
    failSnapshotSource++;
    const baseName = path.basename(resolvedRenderedPath);
    const prefixMsg = `[Snapshot:MustUseRenderedPrefix] Rendered image '${baseName}' inside '${figmaDir}' must use the 'rendered' filename prefix (e.g. 'rendered.png' or 'rendered_<state>.png', never 'ground_truth.png' or an arbitrary filename). ${remediationHint}`;
    console.log(`  [FAIL][SnapshotSource] ${prefixMsg}`);
    failures.push({
      gate: "snapshot_source",
      id: "snapshot_rendered_prefix",
      label: baseName,
      box_dp: [0, 0, vpW, vpH],
      px: 0,
      ssim: 0,
      diagnostics: [prefixMsg],
    });
  }

  const vpAspect = vpW > 0 && vpH > 0 ? vpW / vpH : fgAspect;
  const vpAspectDeltaRatio =
    Array.isArray(manifest?.viewport_dp) && manifest.viewport_dp.length >= 2 && vpW > 0 && vpH > 0
      ? Math.abs(cpAspect - vpAspect) / Math.max(1e-6, vpAspect)
      : 0;
  const maxAspectDeltaRatio = Math.max(aspectDeltaRatio, vpAspectDeltaRatio);

  if (maxAspectDeltaRatio > 0.02) {
    failViewportAspect++;
    const pct = (maxAspectDeltaRatio * 100).toFixed(1);
    console.log(
      `  [FAIL][ViewportAspect] Figma (${fgOrig.bitmap.width}x${fgOrig.bitmap.height}) vs Rendered (${cpRaw.bitmap.width}x${cpRaw.bitmap.height}) aspect ratio differs by ${pct}% (max 2.0%). ${remediationHint}`
    );
    failures.push({
      gate: "viewport_aspect",
      id: "viewport",
      label: "Viewport Aspect Ratio",
      box_dp: [0, 0, vpW, vpH],
      px: 0,
      ssim: 0,
      diagnostics: [
        `[Viewport:AspectMismatch] Figma (${fgOrig.bitmap.width}x${fgOrig.bitmap.height}) vs Rendered (${cpRaw.bitmap.width}x${cpRaw.bitmap.height}) aspect ratio differs by ${pct}% (> 2.0% max). ${remediationHint}`,
      ],
    });
  }

  // GATE 1A: Strict Custom Screen Content & Exported Asset ROI (excludes boxes inside matched_components or page_shell header band!)
  const matchedNodeIdSet = new Set(matchedComponents.map((m) => m.node_id).filter(Boolean));
  const seenGate1 = new Set();
  const gate1Items = [...(manifest?.components || []), ...(manifest?.assets || [])].filter((item) => {
    const box = item?.box_dp || item?.box;
    if (!box) return false;
    if (isInsideChrome(box, chromeBoxes)) return false;
    if (item.node_id && matchedNodeIdSet.has(item.node_id)) return false;
    // Also skip full-screen background shell assets when a `page_shell` is registered
    if (pageShellMatches.length > 0 && box[2] >= vpW - 2 && box[3] >= vpH * 0.8) return false;
    if (pageShellMatches.length > 0 && box[1] + box[3] / 2 <= contentTopDp) return false;
    if (pageShellMatches.length > 0 && box[1] + box[3] / 2 >= contentBottomDp) return false;
    if (findEnclosingMatchedComponent(box, matchedComponents)) return false;
    if (item.node_id && seenGate1.has(item.node_id)) return false;
    if (item.node_id) seenGate1.add(item.node_id);
    return true;
  });
  const MAX_CONSOLE_FAILURES = 12;
  let printedFailures = 0;

  if (gate1Items.length) {
    console.log(`\n--- GATE 1A: CUSTOM CONTENT & ASSET ROI [STRICT: px>=94.0%, SSIM>=0.88] (${gate1Items.length} items) ---`);
    for (const c of gate1Items) {
      const box = c.box_dp || c.box;
      const a = safeCrop(fgNT, box, vpW, vpH), b = safeCrop(cpNT, box, vpW, vpH), mc = safeCrop(mask, box, vpW, vpH);
      if (!a || !b) continue;
      const r = evalPair(a, b, scaleDp, mc);
      const extraDiags = [];
      const isSmallIcon = Math.max(box[2], box[3]) <= 64;
      if (isSmallIcon) {
        const iconRes = evalIconShapeIoU(a, b, scaleDp);
        if (!iconRes.ok) extraDiags.push(...iconRes.diagnostics);
      } else {
        extraDiags.push(...checkSurfaceBgAndBorder(a, b, mc, box[2], box[3], scaleDp));
      }
      const ok = r.ssim >= 0.88 && r.px >= 94.0 && extraDiags.length === 0;
      if (!ok) {
        failNonTextComp++;
        const mergedDiags = [...extraDiags];
        for (const h of r.diagnostics) {
          if (!mergedDiags.includes(h)) mergedDiags.push(h);
        }
        let spec = null;
        if (c.node_id && assetById.has(c.node_id)) {
          const aSpec = assetById.get(c.node_id);
          spec = { id: aSpec.node_id, name: aSpec.name, box_dp: aSpec.box_dp, file: path.basename(aSpec.file) };
        } else if (rawIndex && c.node_id && rawIndex.byId.has(c.node_id)) {
          spec = summarizeRawNode(rawIndex.byId.get(c.node_id), rawIndex.rb, 0);
        }
        if (printedFailures < MAX_CONSOLE_FAILURES) {
          printedFailures++;
          console.log(`  [FAIL][NonText] ${(c.name || c.component_name).padEnd(28)} id=${c.node_id || "?"} box=${JSON.stringify(box)} | px=${r.px}% SSIM=${r.ssim}`);
          mergedDiags.forEach((h) => console.log(`         -> ${h}`));
          if (spec) {
            const specTag = c.node_id && assetById.has(c.node_id) ? "ASSET_SPEC" : "RAW_NODE_SPEC";
            console.log(`         -> ${specTag}: ${JSON.stringify(spec)}`);
          }
        }
        failures.push({
          gate: "custom_non_text",
          id: c.node_id || "?",
          label: c.name || c.component_name || "unknown",
          box_dp: box,
          px: r.px,
          ssim: r.ssim,
          diagnostics: mergedDiags,
          ...(spec ? { spec } : {}),
        });
      }
    }
    if (failNonTextComp === 0) console.log(`  ALL ${gate1Items.length} CUSTOM CONTENT ITEMS PASSED STRICT NON-TEXT GATE (px>=94%, SSIM>=0.88)!`);
  }

  // GATE 1B: Registered Repository Components (Component-level configurable thresholds + non-empty presence!)
  if (matchedComponents.length) {
    console.log(`\n--- GATE 1B: REGISTERED REPO COMPONENTS [COMPONENT THRESHOLD] (${matchedComponents.length} items) ---`);
    for (const mcItem of matchedComponents) {
      const box = mcItem.box_dp;
      const isShell = mcItem.tier === "page_shell";
      const minPx = Number.isFinite(cliCompPx)
        ? cliCompPx
        : (mcItem.thresholds?.px ?? (isShell ? compThresholds.page_shell_px : compThresholds.px));
      const minSsim = Number.isFinite(cliCompSsim)
        ? cliCompSsim
        : (mcItem.thresholds?.ssim ?? (isShell ? compThresholds.page_shell_ssim : compThresholds.ssim));

      // For `page_shell` top-bars when OS status bar was omitted or header height differs (`contentShiftYDp !== 0`),
      // bottom-align the crop boxes to each side's header-to-content boundary so page body pixels never bleed into the header crop!
      let fgCropBox = box;
      let cpCropBox = box;
      if (isShell && box[1] <= 8 && contentShiftYDp !== 0) {
        const renderedShellBottom = Math.max(16, +(box[1] + box[3] + contentShiftYDp).toFixed(1));
        const overlapH = Math.max(16, +Math.min(box[3], renderedShellBottom - box[1]).toFixed(1));
        fgCropBox = [box[0], +(box[1] + box[3] - overlapH).toFixed(1), box[2], overlapH];
        cpCropBox = [box[0], +(renderedShellBottom - overlapH).toFixed(1), box[2], overlapH];
      } else if (isShell && contentShiftYDp !== 0) {
        cpCropBox = [box[0], Math.max(0, box[1] + contentShiftYDp), box[2], box[3]];
      }
      const rawFgCrop = safeCrop(fg, fgCropBox, vpW, vpH);
      const rawCpCrop = safeCrop(isShell ? cpRaw : cp, cpCropBox, vpW, vpH);
      if (!rawFgCrop || !rawCpCrop) continue;

      const saRaw = analyzeBox(rawFgCrop);
      const sbRaw = analyzeBox(rawCpCrop);
      const presenceMissing =
        saRaw.inkRatio > 0.025 && sbRaw.inkRatio < Math.min(0.012, saRaw.inkRatio * compThresholds.min_ink_ratio_factor);

      // Build clean local non-text + status-bar-masked pair for this component box so unrendered OS Status Bar
      // or font-family differences inside a colored `page_shell` TopBar never contaminate `px` / `SSIM`!
      const toFgLocalBoxes = (arr, padY = 0) =>
        (arr || [])
          .map((item) => item.box_dp || item.box)
          .filter(Boolean)
          .map(([bx, by, bw, bh]) => [bx - fgCropBox[0], by - fgCropBox[1] - padY, bw, bh + padY * 2])
          .filter(([lx, ly, lw, lh]) => lx + lw > 0 && ly + lh > 0 && lx < fgCropBox[2] && ly < fgCropBox[3]);
      const toCpLocalBoxes = (arr, shiftOnCp = 0, padY = 0) =>
        (arr || [])
          .map((item) => item.box_dp || item.box)
          .filter(Boolean)
          .map(([bx, by, bw, bh]) => [bx - cpCropBox[0], by + shiftOnCp - cpCropBox[1] - padY, bw, bh + padY * 2])
          .filter(([lx, ly, lw, lh]) => lx + lw > 0 && ly + lh > 0 && lx < cpCropBox[2] && ly < cpCropBox[3]);
      const textPadY = isShell ? 6 : 0;
      const localMasks = [
        ...toFgLocalBoxes(chromeBoxes, 0).map((b) => ({ box_dp: b })),
        ...toFgLocalBoxes(textBoxes, textPadY).map((b) => ({ box_dp: b })),
        ...(isShell ? toCpLocalBoxes(textBoxes, contentShiftYDp, textPadY).map((b) => ({ box_dp: b })) : []),
      ];
      const localPair =
        rawFgCrop.bitmap.width === rawCpCrop.bitmap.width && rawFgCrop.bitmap.height === rawCpCrop.bitmap.height
          ? buildNonTextPair(rawFgCrop, rawCpCrop, [], fgCropBox[2], fgCropBox[3], localMasks)
          : null;
      const r = localPair
        ? evalPair(localPair.fgNT, localPair.cpNT, scaleDp, localPair.mask)
        : { px: 100, ssim: 1, diagnostics: [] };

      const ok = !presenceMissing && r.px >= minPx && r.ssim >= minSsim;
      if (!ok) {
        failRegisteredComp++;
        console.log(
          `  [FAIL][RepoComponent] ${mcItem.use_code_component.padEnd(24)} (${mcItem.tier}) box=${JSON.stringify(box)} | px=${r.px}% (min ${minPx}%) SSIM=${r.ssim} (min ${minSsim})`
        );
        const compDiagnostics = [];
        if (presenceMissing) {
          const msg = `[1.Presence] Registered component '${mcItem.use_code_component}' appears missing/blank (Figma ink=${(saRaw.inkRatio * 100).toFixed(1)}% vs Rendered=${(sbRaw.inkRatio * 100).toFixed(1)}%)`;
          compDiagnostics.push(msg);
          console.log(`         -> ${msg}`);
        }
        r.diagnostics.forEach((h) => {
          compDiagnostics.push(h);
          console.log(`         -> ${h}`);
        });
        failures.push({
          gate: "registered_component",
          id: mcItem.node_id || "?",
          label: `${mcItem.use_code_component} (${mcItem.tier})`,
          box_dp: box,
          px: r.px,
          ssim: r.ssim,
          diagnostics: compDiagnostics,
        });
      }
    }
    if (failRegisteredComp === 0) {
      console.log(`  ALL ${matchedComponents.length} REGISTERED REPO COMPONENTS PASSED COMPONENT THRESHOLD!`);
    }
  }

  // GATE 2: Text Contract Check (strict on custom content; presence + relaxed dy/color inside registered repo components)
  const activeTextBoxes = textBoxes.filter((tb) => !isInsideChrome(tb.box_dp || tb.box, chromeBoxes));
  if (activeTextBoxes.length) {
    console.log(`\n--- GATE 2: TEXT CONTRACT [CROSS-FONT INVARIANTS] (${activeTextBoxes.length} text nodes) ---`);
    for (const tb of activeTextBoxes) {
      const enclosingComp = findEnclosingMatchedComponent(tb.box_dp || tb.box, matchedComponents);
      const isShellText = enclosingComp?.tier === "page_shell";
      const adjustedTb =
        isShellText && contentShiftYDp !== 0
          ? {
              ...tb,
              box_dp: [tb.box_dp[0], Math.max(0, tb.box_dp[1] + contentShiftYDp), tb.box_dp[2], tb.box_dp[3]],
            }
          : tb;
      const errs = isShellText
        ? (() => {
            // For `page_shell` TopBar title text, check ink presence across the rendered shell header band `[0, 0, vpW, contentTopDp]`
            const fgCrop = safeCrop(fg, tb.box_dp, vpW, vpH);
            const bandH = Math.max(48, Math.min(96, contentTopDp + Math.min(0, contentShiftYDp) + 16));
            const cpBand = safeCrop(cpRaw, [0, 0, vpW, bandH], vpW, vpH);
            if (!fgCrop || !cpBand) return null;
            const sa = analyzeBox(fgCrop);
            const sb = analyzeBox(cpBand);
            if (sa.inkRatio > 0.03 && sb.inkRatio < 0.004) {
              return [`[Text:Missing] Page shell header text ${JSON.stringify(tb.text)} missing in rendered top bar`];
            }
            return null;
          })()
        : checkTextContract(fg, isShellText ? cpRaw : cp, adjustedTb, vpW, vpH, scaleDp, {
            isRegisteredComponent: Boolean(enclosingComp),
            maxDyDp: enclosingComp ? compThresholds.max_text_dy_dp : 3.0,
            relaxColor: enclosingComp ? compThresholds.relax_text_color : false,
          });
      if (errs) {
        failTextNodes++;
        console.log(`  [FAIL][Text] id=${tb.node_id} text=${JSON.stringify(tb.text)} box=${JSON.stringify(tb.box_dp)}`);
        errs.forEach((e) => console.log(`         -> ${e}`));
        let spec = null;
        if (rawIndex && tb.node_id && rawIndex.byId.has(tb.node_id)) {
          spec = summarizeRawNode(rawIndex.byId.get(tb.node_id), rawIndex.rb, 0);
          console.log(`         -> RAW_NODE_SPEC: ${JSON.stringify(spec)}`);
        }
        failures.push({
          gate: "text_contract",
          id: tb.node_id || "?",
          label: String(tb.text || ""),
          box_dp: tb.box_dp || tb.box || [],
          px: null,
          ssim: null,
          diagnostics: errs,
          ...(spec ? { spec } : {}),
        });
      }
    }
    if (failTextNodes === 0) console.log(`  ALL ${activeTextBoxes.length} TEXT NODES PASSED CROSS-FONT CONTRACT!`);
  }

  // Mask already-audited `matchedComponents` (and `page_shell` top header band) before Gate 3's strict 4x8 custom-content sweep!
  const gate3MaskBoxes = [
    ...chromeBoxes,
    ...matchedComponents.map((m) => ({ box_dp: m.box_dp })),
    ...(pageShellMatches.length > 0 ? [{ box_dp: [0, 0, vpW, contentTopDp] }] : []),
  ];
  const { fgNT: fgGate3, cpNT: cpGate3, mask: maskGate3 } = buildNonTextPair(
    fg,
    cp,
    textBoxes,
    vpW,
    vpH,
    gate3MaskBoxes
  );

  // GATE 3: Adaptive Tiled Block Comparison (Custom Content Non-Text Layer)
  const cols = 4, rows = Math.max(8, Math.round(vpH / 88));
  console.log(`\n--- GATE 3: ${cols}x${rows} TILED BLOCKS [CUSTOM CONTENT NON-TEXT LAYER] (${cols * rows} blocks) ---`);
  const bw = Math.floor(cp.bitmap.width / cols), bh = Math.floor(cp.bitmap.height / rows);
  for (let row = 0; row < rows; row++) {
    for (let col = 0; col < cols; col++) {
      const a = fgGate3.clone().crop({ x: col * bw, y: row * bh, w: bw, h: bh });
      const b = cpGate3.clone().crop({ x: col * bw, y: row * bh, w: bw, h: bh });
      const mc = maskGate3.clone().crop({ x: col * bw, y: row * bh, w: bw, h: bh });
      const r = evalPair(a, b, scaleDp, mc);
      const tileExtraDiags = [];
      const tBgA = dominantUnmaskedBg(a, mc);
      const tBgB = dominantUnmaskedBg(b, mc);
      if (tBgA && tBgB && tBgA.bgFraction >= 0.6 && tBgB.bgFraction >= 0.6) {
        const tileBgDelta = colorDist(tBgA.bg, tBgB.bg);
        if (tileBgDelta >= 8.0) {
          tileExtraDiags.push(
            `[2.Color:Bg] Tile surface background mismatch: Figma=${rgbToHex(...tBgA.bg)} vs Rendered=${rgbToHex(...tBgB.bg)} (delta=${tileBgDelta.toFixed(1)} >= 8.0)`
          );
        }
      }
      if (r.ssim < 0.85 || r.px < 94.0 || tileExtraDiags.length > 0) {
        failNonTextTiles++;
        const boxDp = [Math.round((col / cols) * vpW), Math.round((row / rows) * vpH), Math.round(vpW / cols), Math.round(vpH / rows)];
        const mergedTileDiags = [...tileExtraDiags];
        for (const h of r.diagnostics) {
          if (!mergedTileDiags.includes(h)) mergedTileDiags.push(h);
        }
        if (printedFailures < MAX_CONSOLE_FAILURES) {
          printedFailures++;
          console.log(`  [FAIL][NonText] Tile(${row},${col}) box_dp=${JSON.stringify(boxDp)} | px=${r.px}% SSIM=${r.ssim}`);
          mergedTileDiags.forEach((h) => console.log(`         -> ${h}`));
        }
        failures.push({
          gate: "non_text_tile",
          id: `Tile(${row},${col})`,
          label: `Tile(${row},${col})`,
          box_dp: boxDp,
          px: r.px,
          ssim: r.ssim,
          diagnostics: mergedTileDiags,
        });
      }
    }
  }
  if (failNonTextTiles === 0) console.log(`  ALL ${cols * rows} NON-TEXT TILES PASSED (px>=94%, SSIM>=0.85)!`);
  if (failures.length > MAX_CONSOLE_FAILURES) {
    console.log(`  ... (${failures.length - MAX_CONSOLE_FAILURES} more failures recorded in dual_gate_report.json)`);
  }

  const totalFail =
    failSnapshotSource + failViewportAspect + failNonTextComp + failRegisteredComp + failTextNodes + failNonTextTiles;
  const fallbackDir = path.dirname(path.resolve(manifestPath || figmaPath));
  const gitTop = detectGitTop(cliRepo, fallbackDir);
  const fingerprints = await computeRepoFingerprints(gitTop);
  const reportPath = cliReportOut ? path.resolve(cliReportOut) : path.join(fallbackDir, "dual_gate_report.json");
  const reportPayload = {
    schemaVersion: 1,
    verdict: totalFail === 0 ? "PASS" : "FAIL",
    totalFail,
    counts: {
      snapshotSource: failSnapshotSource,
      viewportAspect: failViewportAspect,
      customNonText: failNonTextComp,
      repoComponents: failRegisteredComp,
      textContract: failTextNodes,
      nonTextTiles: failNonTextTiles,
    },
    wholeRaw: { px: wholeRaw.px, ssim: wholeRaw.ssim },
    wholeNonText: { px: wholeNT.px, ssim: wholeNT.ssim },
    groundTruthSha256: sha256File(figmaPath),
    renderedPngSha256: sha256File(renderedPath),
    ...fingerprints,
    evaluatedAt: new Date().toISOString(),
    failures,
  };
  try {
    fs.mkdirSync(path.dirname(reportPath), { recursive: true });
    fs.writeFileSync(reportPath, JSON.stringify(reportPayload, null, 2) + "\n", "utf8");
  } catch (err) {
    console.error(`Warning: failed to write dual_gate_report.json at ${reportPath}: ${err.message}`);
  }

  console.log(
    `\nFINAL VERDICT: ${
      totalFail === 0
        ? "PASS (0 failures)"
        : `FAIL (SnapshotSource=${failSnapshotSource}, ViewportAspect=${failViewportAspect}, CustomNonText=${failNonTextComp}, RepoComponents=${failRegisteredComp}, TextContract=${failTextNodes}, NonTextTiles=${failNonTextTiles})`
    }`
  );
  process.exit(totalFail === 0 ? 0 : 1);
}

main().catch((e) => { console.error(e); process.exit(1); });
