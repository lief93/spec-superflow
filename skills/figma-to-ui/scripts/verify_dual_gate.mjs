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
import fs from "node:fs";
import path from "node:path";
import { Jimp } from "jimp";
import pixelmatch from "pixelmatch";
import { ssim } from "ssim.js";

const [figmaPath, renderedPath, manifestPath] = process.argv.slice(2);
if (!figmaPath || !renderedPath) {
  console.error("Usage: node verify_dual_gate.mjs <figma_gt.png> <rendered.png> [manifest.json]");
  process.exit(2);
}

function rgbToHex(r, g, b) {
  return `#${r.toString(16).padStart(2, "0")}${g.toString(16).padStart(2, "0")}${b.toString(16).padStart(2, "0")}`.toUpperCase();
}

function colorDist(a, b) {
  return Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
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
    const isKeyboard = /keyboard|keypad/i.test(name) && ry >= vpH * 0.5 && rh >= 160;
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

function checkTextContract(fg, cp, tb, vpW, vpH, scaleDp) {
  const [rx, ry, rw, rh] = tb.box_dp || tb.box || [];
  if (rw < 12 || rh < 10) return null;
  const padBox = [Math.max(0, rx - 2), Math.max(0, ry - 2), rw + 4, rh + 4];
  const a = safeCrop(fg, padBox, vpW, vpH);
  const b = safeCrop(cp, padBox, vpW, vpH);
  if (!a || !b) return null;
  const sa = analyzeBox(a), sb = analyzeBox(b);
  const errs = [];
  if (sa.inkRatio > 0.03 && sb.inkRatio < sa.inkRatio * 0.40) {
    errs.push(`[Text:Missing] Figma ink=${(sa.inkRatio * 100).toFixed(1)}% vs Rendered=${(sb.inkRatio * 100).toFixed(1)}%`);
  }
  const dxDp = +((sb.cx - sa.cx) / scaleDp).toFixed(1);
  const dyDp = +((sb.cy - sa.cy) / scaleDp).toFixed(1);
  if (sa.inkRatio > 0.02 && sb.inkRatio > 0.02) {
    if (Math.abs(dyDp) >= 3.0) errs.push(`[Text:ShiftY] dy=${dyDp >= 0 ? "+" : ""}${dyDp}dp (check lineHeight / vertical alignment)`);
    if (Math.abs(dxDp) >= 10.0) errs.push(`[Text:ShiftX] dx=${dxDp >= 0 ? "+" : ""}${dxDp}dp (check horizontal alignment / wrap)`);
    // Physics-based AA-invariant text color check: P - B = alpha * (C - B)
    // 1) Direction angle(va, vb) cancels alpha completely (immune to font weight / AA halo)
    // 2) Contrast ratio ||vb|| / ||va|| is scale-normalized (works equally on high & low contrast)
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
    if (sa.inkH >= 10 * scaleDp && sb.inkH >= 4) {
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
  const cp = await Jimp.read(renderedPath);
  const fg = (await Jimp.read(figmaPath)).resize({ w: cp.bitmap.width, h: cp.bitmap.height });
  const manifest = manifestPath && fs.existsSync(manifestPath) ? JSON.parse(fs.readFileSync(manifestPath, "utf8")) : null;
  const assetById = new Map((manifest?.assets || []).map((a) => [a.node_id, a]));
  const rawIndex = loadRawIndex(manifestPath);
  const [vpW, vpH] = manifest?.viewport_dp || manifest?.viewport || [375, 812];
  const scaleDp = cp.bitmap.width / vpW;
  const textBoxes = manifest?.text_boxes || [];
  const chromeBoxes = detectSystemChromeBoxes(manifest, rawIndex, vpW, vpH);
  const { fgNT, cpNT, mask } = buildNonTextPair(fg, cp, textBoxes, vpW, vpH, chromeBoxes);

  const wholeRaw = evalPair(fg, cp, scaleDp);
  const wholeNT = evalPair(fgNT, cpNT, scaleDp, mask);
  console.log(`\n=== DUAL-LAYER ORTHOGONAL GATE (NON-TEXT + TEXT CONTRACT, ZERO VISION MODEL) ===`);
  if (chromeBoxes.length) console.log(`SYSTEM CHROME EXEMPTED : ${chromeBoxes.map((c) => `${c.kind}(${c.name})`).join(", ")}`);
  console.log(`WHOLE SCREEN (RAW)     : px=${wholeRaw.px}% | SSIM=${wholeRaw.ssim}`);
  console.log(`WHOLE SCREEN (NON-TEXT): px=${wholeNT.px}% | SSIM=${wholeNT.ssim} (0% font-family noise)`);

  let failNonTextComp = 0;
  let failTextNodes = 0;
  let failNonTextTiles = 0;

  // GATE 1: Tight Sub-Component + Exported Asset ROI (Non-Text Layer, zero arbitrary size cutoff!)
  const seenGate1 = new Set();
  const gate1Items = [...(manifest?.components || []), ...(manifest?.assets || [])].filter((item) => {
    const box = item?.box_dp || item?.box;
    if (!box) return false;
    if (isInsideChrome(box, chromeBoxes)) return false;
    if (item.node_id && seenGate1.has(item.node_id)) return false;
    if (item.node_id) seenGate1.add(item.node_id);
    return true;
  });
  if (gate1Items.length) {
    console.log(`\n--- GATE 1: TIGHT COMPONENT & ASSET ROI [NON-TEXT LAYER] (${gate1Items.length} items) ---`);
    for (const c of gate1Items) {
      const box = c.box_dp || c.box;
      const a = safeCrop(fgNT, box, vpW, vpH), b = safeCrop(cpNT, box, vpW, vpH), mc = safeCrop(mask, box, vpW, vpH);
      if (!a || !b) continue;
      const r = evalPair(a, b, scaleDp, mc);
      const ok = r.ssim >= 0.88 && r.px >= 94.0;
      if (!ok) {
        failNonTextComp++;
        console.log(`  [FAIL][NonText] ${(c.name || c.component_name).padEnd(28)} id=${c.node_id || "?"} box=${JSON.stringify(box)} | px=${r.px}% SSIM=${r.ssim}`);
        r.diagnostics.forEach((h) => console.log(`         -> ${h}`));
        if (c.node_id && assetById.has(c.node_id)) {
          const a = assetById.get(c.node_id);
          console.log(`         -> ASSET_SPEC: ${JSON.stringify({ id: a.node_id, name: a.name, box_dp: a.box_dp, file: path.basename(a.file) })}`);
        } else if (rawIndex && c.node_id && rawIndex.byId.has(c.node_id)) {
          console.log(`         -> RAW_NODE_SPEC: ${JSON.stringify(summarizeRawNode(rawIndex.byId.get(c.node_id), rawIndex.rb, 0))}`);
        }
      }
    }
    if (failNonTextComp === 0) console.log(`  ALL ${gate1Items.length} COMPONENTS & ASSETS PASSED NON-TEXT GATE (px>=94%, SSIM>=0.88)!`);
  }

  // GATE 2: Text Contract Check (Cross-Font Invariants: Presence, Y-Align, Color, Wrap/Scale)
  const activeTextBoxes = textBoxes.filter((tb) => !isInsideChrome(tb.box_dp || tb.box, chromeBoxes));
  if (activeTextBoxes.length) {
    console.log(`\n--- GATE 2: TEXT CONTRACT [CROSS-FONT INVARIANTS] (${activeTextBoxes.length} text nodes) ---`);
    for (const tb of activeTextBoxes) {
      const errs = checkTextContract(fg, cp, tb, vpW, vpH, scaleDp);
      if (errs) {
        failTextNodes++;
        console.log(`  [FAIL][Text] id=${tb.node_id} text=${JSON.stringify(tb.text)} box=${JSON.stringify(tb.box_dp)}`);
        errs.forEach((e) => console.log(`         -> ${e}`));
        if (rawIndex && tb.node_id && rawIndex.byId.has(tb.node_id)) {
          console.log(`         -> RAW_NODE_SPEC: ${JSON.stringify(summarizeRawNode(rawIndex.byId.get(tb.node_id), rawIndex.rb, 0))}`);
        }
      }
    }
    if (failTextNodes === 0) console.log(`  ALL ${textBoxes.length} TEXT NODES PASSED CROSS-FONT CONTRACT!`);
  }

  // GATE 3: 4x8 Tiled Block Comparison (Non-Text Layer, catches anything outside component boxes!)
  console.log(`\n--- GATE 3: 4x8 TILED BLOCKS [NON-TEXT LAYER] (32 blocks, zero exemptions) ---`);
  const cols = 4, rows = 8;
  const bw = Math.floor(cp.bitmap.width / cols), bh = Math.floor(cp.bitmap.height / rows);
  for (let row = 0; row < rows; row++) {
    for (let col = 0; col < cols; col++) {
      const a = fgNT.clone().crop({ x: col * bw, y: row * bh, w: bw, h: bh });
      const b = cpNT.clone().crop({ x: col * bw, y: row * bh, w: bw, h: bh });
      const mc = mask.clone().crop({ x: col * bw, y: row * bh, w: bw, h: bh });
      const r = evalPair(a, b, scaleDp, mc);
      if (r.ssim < 0.85 || r.px < 94.0) {
        failNonTextTiles++;
        const boxDp = [Math.round((col / cols) * vpW), Math.round((row / rows) * vpH), Math.round(vpW / cols), Math.round(vpH / rows)];
        console.log(`  [FAIL][NonText] Tile(${row},${col}) box_dp=${JSON.stringify(boxDp)} | px=${r.px}% SSIM=${r.ssim}`);
        r.diagnostics.forEach((h) => console.log(`         -> ${h}`));
      }
    }
  }
  if (failNonTextTiles === 0) console.log("  ALL 32 NON-TEXT TILES PASSED (px>=94%, SSIM>=0.85)!");

  const totalFail = failNonTextComp + failTextNodes + failNonTextTiles;
  console.log(`\nFINAL VERDICT: ${totalFail === 0 ? "PASS (0 failures)" : `FAIL (NonTextComp=${failNonTextComp}, TextContract=${failTextNodes}, NonTextTiles=${failNonTextTiles})`}`);
  process.exit(totalFail === 0 ? 0 : 1);
}

main().catch((e) => { console.error(e); process.exit(1); });
