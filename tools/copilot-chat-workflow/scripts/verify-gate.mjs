#!/usr/bin/env node
/**
 * verify-gate.mjs
 * Deterministic Verification Gate Executor & Evidence Recorder.
 *
 * Executes real repository build/test commands (`--kind build-test`) and real
 * device/emulator runtime E2E verification (`--kind runtime-e2e`), then writes
 * diff-fingerprint-bound evidence files (`build_test_evidence.json` and
 * `runtime_e2e_evidence.json`) into the active `.audit/<issue>/` directory.
 */
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { pathToFileURL } from "node:url";
import { ensureWorkflowAuthorization } from "./auth-guard.mjs";
import {
  resolveFeatureListPaths,
  computeRepoDiffFingerprint,
  computeThreeDotPatchFingerprint,
  computeProductionDiffFingerprint,
  computeProductionThreeDotFingerprint,
} from "./feature-list.mjs";

const WALK_SKIP_DIRS = new Set([
  ".git",
  ".audit",
  ".agents",
  ".gradle",
  ".kotlin",
  ".idea",
  "node_modules",
  "build",
  "dist",
  "target",
  "out",
  "Pods",
  "DerivedData",
  "oh_modules",
]);

function decodeXmlEntities(str) {
  return String(str || "")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, dec) => String.fromCharCode(Number(dec)))
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex) => String.fromCharCode(parseInt(hex, 16)));
}

function detectPlatformFromRepo(gitTop, cmdTokens = []) {
  const joinedCmd = cmdTokens.join(" ");
  if (/\badb\b/.test(joinedCmd)) return "android";
  if (/\bhdc\b/.test(joinedCmd)) return "harmony";
  if (/\b(?:xcrun|xcodebuild)\b/.test(joinedCmd)) return "ios";

  let foundAndroid = false;
  let foundHarmony = false;
  let foundIos = false;

  const walk = (dir, depth) => {
    if (depth > 3 || (foundAndroid && foundHarmony && foundIos)) return;
    let entries = [];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      const name = ent.name;
      if (name === "AndroidManifest.xml") foundAndroid = true;
      else if (name === "hvigorfile.ts" || name === "hvigorfile.js" || name === "module.json5") foundHarmony = true;
      else if (name.endsWith(".xcodeproj") || name.endsWith(".xcworkspace")) foundIos = true;

      if (ent.isDirectory() && !WALK_SKIP_DIRS.has(name) && !name.endsWith(".xcodeproj") && !name.endsWith(".xcworkspace")) {
        walk(path.join(dir, name), depth + 1);
      }
    }
  };
  walk(gitTop, 0);

  if (foundAndroid) return "android";
  if (foundHarmony) return "harmony";
  if (foundIos) return "ios";
  return "custom";
}

function parseCliArgs(argv) {
  const args = {
    kind: "",
    repo: process.cwd(),
    issue: "",
    indexRaw: "",
    platform: "",
    device: String(process.env.ANDROID_SERIAL || "").trim(),
    packageName: "",
    base: "",
    noCache: false,
    expectTexts: [],
    forbidTexts: [],
    command: [],
  };
  let i = 2;
  for (; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--") {
      args.command = argv.slice(i + 1);
      break;
    }
    if (a.startsWith("--kind=")) args.kind = a.slice("--kind=".length).trim();
    else if (a === "--kind" && argv[i + 1]) args.kind = argv[++i].trim();
    else if (a === "--repo" && argv[i + 1]) args.repo = path.resolve(argv[++i]);
    else if (a === "--issue" && argv[i + 1]) args.issue = argv[++i].trim();
    else if (a.startsWith("--index=")) args.indexRaw = a.slice("--index=".length).trim();
    else if (a === "--index" && argv[i + 1] !== undefined) args.indexRaw = String(argv[++i]).trim();
    else if (a.startsWith("--platform=")) args.platform = a.slice("--platform=".length).trim().toLowerCase();
    else if (a === "--platform" && argv[i + 1]) args.platform = argv[++i].trim().toLowerCase();
    else if (a === "--device" && argv[i + 1]) args.device = argv[++i].trim();
    else if (a === "--package" && argv[i + 1]) args.packageName = argv[++i].trim();
    else if (a === "--base" && argv[i + 1]) args.base = argv[++i].trim();
    else if (a === "--no-cache") args.noCache = true;
    else if (a === "--expect-text" && argv[i + 1] !== undefined) args.expectTexts.push(String(argv[++i]));
    else if (a === "--forbid-text" && argv[i + 1] !== undefined) args.forbidTexts.push(String(argv[++i]));
  }
  return args;
}

function validateItemIndex(indexRaw, listPath) {
  const raw = String(indexRaw || "").trim();
  if (!raw) return { ok: true, itemIndex: null };
  if (!/^[1-9]\d*$/.test(raw)) {
    return {
      ok: false,
      exitCode: 1,
      stage: "SINGLE_INDEX_REQUIRED",
      error:
        "[SINGLE_INDEX_REQUIRED] verify-gate.mjs accepts only a single 1-based --index <k> per invocation (batch comma lists or ranges are forbidden).",
    };
  }
  const itemIndex = Number(raw);
  if (listPath && fs.existsSync(listPath)) {
    try {
      const list = JSON.parse(fs.readFileSync(listPath, "utf8"));
      if (Array.isArray(list) && (itemIndex < 1 || itemIndex > list.length)) {
        return {
          ok: false,
          exitCode: 1,
          stage: "INVALID_ITEM_INDEX",
          error: `[INVALID_ITEM_INDEX] --index ${itemIndex} is out of range for feature_list.json (1..${list.length}).`,
        };
      }
    } catch {}
  }
  return { ok: true, itemIndex };
}

function matchesWorkingFingerprints(entry, fps, mode = "full") {
  if (!entry || typeof entry !== "object") return false;
  const workingFullSet = new Set([fps.diffFingerprint, fps.threeDotPatchFingerprint].filter(Boolean));
  if (mode === "production") {
    const workingProdSet = new Set(
      [fps.productionDiffFingerprint, fps.productionThreeDotFingerprint].filter(Boolean)
    );
    const entryProdFps = [entry.productionDiffFingerprint, entry.productionThreeDotFingerprint].filter(Boolean);
    if (entryProdFps.length > 0) {
      return entryProdFps.some((fp) => workingProdSet.has(fp));
    }
  }
  const entryFullFps = [entry.diffFingerprint, entry.threeDotPatchFingerprint].filter(Boolean);
  return entryFullFps.some((fp) => workingFullSet.has(fp));
}

function filterMatchingVerifiedItems(prevVerifiedItems, fps, { mode = "full" } = {}) {
  const out = {};
  if (!prevVerifiedItems || typeof prevVerifiedItems !== "object") return out;
  for (const [k, entry] of Object.entries(prevVerifiedItems)) {
    if (matchesWorkingFingerprints(entry, fps, mode)) {
      out[k] = entry;
    }
  }
  return out;
}

function computeAllFingerprints(gitTop, base = "") {
  return {
    diffFingerprint: computeRepoDiffFingerprint(gitTop, base, { committedOnly: false }),
    threeDotPatchFingerprint: computeThreeDotPatchFingerprint(gitTop, base, { committedOnly: false }),
    committedDiffFingerprint: computeRepoDiffFingerprint(gitTop, base, { committedOnly: true }),
    committedThreeDotFingerprint: computeThreeDotPatchFingerprint(gitTop, base, { committedOnly: true }),
    productionDiffFingerprint: computeProductionDiffFingerprint(gitTop, base, { committedOnly: false }),
    productionThreeDotFingerprint: computeProductionThreeDotFingerprint(gitTop, base, { committedOnly: false }),
    committedProductionDiffFingerprint: computeProductionDiffFingerprint(gitTop, base, { committedOnly: true }),
    committedProductionThreeDotFingerprint: computeProductionThreeDotFingerprint(gitTop, base, { committedOnly: true }),
  };
}

function readPreviousMatchingEvidence(filePath, fps, { mode = "full" } = {}) {
  if (!fs.existsSync(filePath)) return null;
  try {
    const prev = JSON.parse(fs.readFileSync(filePath, "utf8"));
    if (!prev || prev.ok !== true) return null;
    if (matchesWorkingFingerprints(prev, fps, mode)) return prev;
  } catch {}
  return null;
}

function mergeUniqueStrings(prevList, nextList) {
  const out = [];
  for (const item of [...(Array.isArray(prevList) ? prevList : []), ...(Array.isArray(nextList) ? nextList : [])]) {
    if (item && !out.includes(item)) out.push(item);
  }
  return out;
}

function checkOnlineDevice(platform, device, gitTop) {
  if (platform === "android") {
    const res = spawnSync("adb", ["devices"], { cwd: gitTop, encoding: "utf8" });
    if (res.error || res.status !== 0) {
      return {
        ok: false,
        error: `[NO_ACTIVE_DEVICE_OR_EMULATOR] Failed to query 'adb devices': ${(res.error?.message || res.stderr || "adb unavailable").trim()}`,
      };
    }
    const lines = String(res.stdout || "")
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => /^\S+\s+device$/.test(l));
    const matched = device
      ? lines.filter((l) => l.split(/\s+/)[0] === device)
      : lines;
    if (matched.length === 0) {
      return {
        ok: false,
        error: device
          ? `[NO_ACTIVE_DEVICE_OR_EMULATOR] Android device '${device}' is not online in 'adb devices'.`
          : "[NO_ACTIVE_DEVICE_OR_EMULATOR] No online Android device or emulator found in 'adb devices'.",
      };
    }
    return { ok: true, target: matched[0].split(/\s+/)[0] };
  }

  if (platform === "ios") {
    const res = spawnSync("xcrun", ["simctl", "list", "devices", "booted"], { cwd: gitTop, encoding: "utf8" });
    if (res.error || res.status !== 0) {
      return {
        ok: false,
        error: `[NO_ACTIVE_DEVICE_OR_EMULATOR] Failed to query booted iOS simulators: ${(res.error?.message || res.stderr || "xcrun unavailable").trim()}`,
      };
    }
    const out = String(res.stdout || "");
    const hasBooted = device
      ? out.split(/\r?\n/).some((l) => l.includes("(Booted)") && l.includes(device))
      : out.includes("(Booted)");
    if (!hasBooted) {
      return {
        ok: false,
        error: "[NO_ACTIVE_DEVICE_OR_EMULATOR] No booted iOS simulator found in 'xcrun simctl list devices booted'.",
      };
    }
    return { ok: true, target: device || "booted-simulator" };
  }

  if (platform === "harmony") {
    const res = spawnSync("hdc", ["list", "targets"], { cwd: gitTop, encoding: "utf8" });
    if (res.error || res.status !== 0) {
      return {
        ok: false,
        error: `[NO_ACTIVE_DEVICE_OR_EMULATOR] Failed to query 'hdc list targets': ${(res.error?.message || res.stderr || "hdc unavailable").trim()}`,
      };
    }
    const lines = String(res.stdout || "")
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l && !/\[Empty\]/i.test(l));
    const matched = device ? lines.filter((l) => l === device) : lines;
    if (matched.length === 0) {
      return {
        ok: false,
        error: "[NO_ACTIVE_DEVICE_OR_EMULATOR] No online HarmonyOS target found in 'hdc list targets'.",
      };
    }
    return { ok: true, target: matched[0] };
  }

  return { ok: true, target: "custom" };
}

function checkAndroidLogcatForCrash(deviceArgs, packageName, gitTop, startTs = "") {
  const hasValidTs = /^\d{2}-\d{2} \d{2}:\d{2}:\d{2}\.\d{3}$/.test(String(startTs || "").trim());
  const logcatArgs = hasValidTs ? ["logcat", "-d", "-T", String(startTs).trim()] : ["logcat", "-d", "-t", "250"];
  const res = spawnSync("adb", [...deviceArgs, ...logcatArgs], {
    cwd: gitTop,
    encoding: "utf8",
  });
  if (res.error || res.status !== 0) return { ok: true };
  const text = String(res.stdout || "");
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!/(FATAL EXCEPTION|ANR in\b)/.test(line)) continue;
    if (!packageName) {
      return {
        ok: false,
        error: `[RUNTIME_CRASH_DETECTED] Detected runtime crash/ANR in logcat: ${line.trim()}`,
      };
    }
    const windowText = lines.slice(i, Math.min(lines.length, i + 12)).join("\n");
    if (windowText.includes(packageName)) {
      return {
        ok: false,
        error: `[RUNTIME_CRASH_DETECTED] Detected runtime crash/ANR for package '${packageName}' in logcat: ${line.trim()}`,
      };
    }
  }
  return { ok: true };
}

function dumpLiveUiHierarchy(platform, device, gitTop, cmdOutput) {
  if (platform === "android") {
    const deviceArgs = device ? ["-s", device] : [];
    const dumpRes = spawnSync("adb", [...deviceArgs, "shell", "uiautomator", "dump", "/sdcard/sf_uidump.xml"], {
      cwd: gitTop,
      encoding: "utf8",
    });
    let dump = "";
    if (!dumpRes.error && dumpRes.status === 0) {
      const catRes = spawnSync("adb", [...deviceArgs, "shell", "cat", "/sdcard/sf_uidump.xml"], {
        cwd: gitTop,
        encoding: "utf8",
      });
      if (!catRes.error && catRes.status === 0) {
        dump = String(catRes.stdout || "");
      }
    }
    if (!dump.trim()) {
      const ttyRes = spawnSync("adb", [...deviceArgs, "exec-out", "uiautomator", "dump", "/dev/tty"], {
        cwd: gitTop,
        encoding: "utf8",
      });
      dump = String(ttyRes.stdout || "");
    }
    return dump;
  }

  if (platform === "harmony") {
    const deviceArgs = device ? ["-t", device] : [];
    const dumpRes = spawnSync("hdc", [...deviceArgs, "shell", "uitest", "dumpLayout"], {
      cwd: gitTop,
      encoding: "utf8",
    });
    const out = String(dumpRes.stdout || "");
    const m = out.match(/(\/data\/local\/tmp\/[^\s"']+\.json)/);
    if (m && m[1]) {
      const catRes = spawnSync("hdc", [...deviceArgs, "shell", "cat", m[1]], {
        cwd: gitTop,
        encoding: "utf8",
      });
      if (catRes.status === 0 && catRes.stdout) return String(catRes.stdout);
    }
    return out;
  }

  if (platform === "ios") {
    if (cmdOutput && cmdOutput.trim()) return cmdOutput;
    const simRes = spawnSync("xcrun", ["simctl", "list", "devices", "booted"], {
      cwd: gitTop,
      encoding: "utf8",
    });
    return String(simRes.stdout || "");
  }

  return String(cmdOutput || "");
}

function extractUiStrings(rawDump) {
  const decoded = decodeXmlEntities(rawDump);
  const strings = [];
  for (const m of decoded.matchAll(/\b(?:text|content-desc)="([^"]*)"/g)) {
    strings.push(m[1]);
  }
  for (const m of decoded.matchAll(/"(?:text|description)"\s*:\s*"([^"]*)"/g)) {
    strings.push(m[1]);
  }
  return { decoded, strings };
}

function compactFailureTail(stdout, stderr, maxLines = 50) {
  const combined = `${stdout || ""}\n${stderr || ""}`;
  const filtered = combined
    .split(/\r?\n/)
    .map((l) => l.trimEnd())
    .filter((l) => l.trim() && !/^>\s*Task\s+.*\bUP-TO-DATE\b/.test(l) && !/^\s*Downloading\s+/i.test(l));
  return filtered.slice(-maxLines);
}

function runSubcommand(command, gitTop) {
  const [cmd, ...cmdArgs] = command;
  const res = spawnSync(cmd, cmdArgs, {
    cwd: gitTop,
    encoding: "utf8",
    maxBuffer: 32 * 1024 * 1024,
  });
  if (res.error || res.status !== 0) {
    const tail = compactFailureTail(res.stdout, res.stderr, 50);
    if (tail.length > 0) {
      process.stderr.write(`${tail.join("\n")}\n`);
    }
    res.failureTail = tail;
  }
  return res;
}

export function runVerifyGate(args) {
  const kind = String(args.kind || "").trim();
  if (kind !== "build-test" && kind !== "runtime-e2e") {
    return {
      ok: false,
      exitCode: 1,
      error: `Invalid or missing --kind '${kind}'. Expected 'build-test' or 'runtime-e2e'.`,
    };
  }

  const paths = resolveFeatureListPaths(args.repo || process.cwd(), args.issue || "");
  const gitTop = paths.gitTop;
  const command = Array.isArray(args.command) ? args.command : [];
  const cmdString = command.join(" ").trim();
  const idxCheck = validateItemIndex(args.indexRaw || "", paths.listPath);
  if (!idxCheck.ok) {
    return { ...idxCheck, kind };
  }
  const itemIndex = idxCheck.itemIndex;

  if (kind === "build-test") {
    if (command.length === 0) {
      return {
        ok: false,
        exitCode: 1,
        kind,
        error: "verify-gate --kind build-test requires a command after '--'.",
      };
    }
    const evidencePath = path.join(paths.issueDir, "build_test_evidence.json");
    const preFps = computeAllFingerprints(gitTop, args.base || "");
    const prePrev = readPreviousMatchingEvidence(evidencePath, preFps, { mode: "full" });
    if (!args.noCache && prePrev && Array.isArray(prePrev.commands) && prePrev.commands.includes(cmdString)) {
      const commands = mergeUniqueStrings(prePrev.commands, [cmdString]);
      const nowIso = new Date().toISOString();
      const verifiedItems = filterMatchingVerifiedItems(prePrev.verifiedItems, preFps, { mode: "full" });
      if (itemIndex !== null) {
        verifiedItems[String(itemIndex)] = {
          index: itemIndex,
          command: cmdString,
          reusedCachedRun: true,
          ...preFps,
          verifiedAt: nowIso,
        };
      }
      const payload = {
        schemaVersion: 1,
        kind: "build-test",
        ok: true,
        reusedCachedRun: true,
        commands,
        verifiedItems,
        ...preFps,
        verifiedAt: nowIso,
      };
      fs.mkdirSync(paths.issueDir, { recursive: true });
      fs.writeFileSync(evidencePath, JSON.stringify(payload, null, 2) + "\n", "utf8");
      return { ...payload, reusedCachedRun: true, evidencePath, exitCode: 0 };
    }

    const res = runSubcommand(command, gitTop);
    if (res.error || res.status !== 0) {
      return {
        ok: false,
        exitCode: res.status || 1,
        kind,
        command: cmdString,
        ...(Array.isArray(res.failureTail) && res.failureTail.length > 0 ? { failureTail: res.failureTail } : {}),
        error: res.error
          ? `Build/test command failed to spawn: ${res.error.message}`
          : `Build/test command exited with status ${res.status}.`,
      };
    }

    const fps = computeAllFingerprints(gitTop, args.base || "");
    const prev = readPreviousMatchingEvidence(evidencePath, fps, { mode: "full" });
    const commands = mergeUniqueStrings(prev?.commands, [cmdString]);
    const nowIso = new Date().toISOString();
    const verifiedItems = filterMatchingVerifiedItems(prev?.verifiedItems, fps, { mode: "full" });
    if (itemIndex !== null) {
      verifiedItems[String(itemIndex)] = {
        index: itemIndex,
        command: cmdString,
        reusedCachedRun: false,
        ...fps,
        verifiedAt: nowIso,
      };
    }
    const payload = {
      schemaVersion: 1,
      kind: "build-test",
      ok: true,
      reusedCachedRun: false,
      commands,
      verifiedItems,
      ...fps,
      verifiedAt: nowIso,
    };
    fs.mkdirSync(paths.issueDir, { recursive: true });
    fs.writeFileSync(evidencePath, JSON.stringify(payload, null, 2) + "\n", "utf8");
    return { ...payload, reusedCachedRun: false, evidencePath, exitCode: 0 };
  }

  // --kind runtime-e2e
  if (fs.existsSync(paths.listPath) && !itemIndex) {
    return {
      ok: false,
      exitCode: 1,
      kind,
      stage: "ITEM_INDEX_REQUIRED",
      error:
        "[ITEM_INDEX_REQUIRED] verify-gate.mjs --kind runtime-e2e requires --index <1..N> specifying the single feature_list.json item being verified.",
    };
  }
  const expectTexts = Array.isArray(args.expectTexts) ? args.expectTexts : [];
  const forbidTexts = Array.isArray(args.forbidTexts) ? args.forbidTexts : [];
  if (command.length === 0 && expectTexts.length === 0) {
    return {
      ok: false,
      exitCode: 1,
      kind,
      error: "verify-gate --kind runtime-e2e requires a command after '--' or at least one --expect-text check.",
    };
  }

  const platform = args.platform || detectPlatformFromRepo(gitTop, command);
  const effectiveDevice = args.device || (platform === "android" ? process.env.ANDROID_SERIAL || "" : "");
  if (platform === "android" || platform === "ios" || platform === "harmony") {
    const devCheck = checkOnlineDevice(platform, effectiveDevice, gitTop);
    if (!devCheck.ok) {
      return {
        ok: false,
        exitCode: 1,
        kind,
        platform,
        stage: "NO_ACTIVE_DEVICE_OR_EMULATOR",
        error: devCheck.error,
      };
    }
  }

  const androidDeviceArgs = effectiveDevice ? ["-s", effectiveDevice] : [];
  let startTs = "";
  if (command.length > 0 && platform === "android") {
    const tsRes = spawnSync("adb", [...androidDeviceArgs, "shell", "date", "+%m-%d_%H:%M:%S.000"], {
      cwd: gitTop,
      encoding: "utf8",
    });
    const rawTs = tsRes.status === 0 ? String(tsRes.stdout || "").trim().replace("_", " ") : "";
    if (/^\d{2}-\d{2} \d{2}:\d{2}:\d{2}\.\d{3}$/.test(rawTs)) {
      startTs = rawTs;
    }
  }

  const collectUniqueUiTexts = (rawDump) => {
    const { decoded, strings } = extractUiStrings(rawDump);
    const seen = new Set();
    const texts = [];
    for (const s of strings) {
      const trimmed = String(s || "").trim();
      if (trimmed && !seen.has(trimmed)) {
        seen.add(trimmed);
        texts.push(trimmed);
        if (texts.length >= 200) break;
      }
    }
    return { decoded, strings, texts };
  };

  let beforeUiTexts = [];
  if (
    command.length > 0 &&
    (expectTexts.length > 0 || forbidTexts.length > 0) &&
    (platform === "android" || platform === "harmony")
  ) {
    const preDump = dumpLiveUiHierarchy(platform, effectiveDevice, gitTop, "");
    beforeUiTexts = collectUniqueUiTexts(preDump).texts;
  }

  let cmdOutput = "";
  if (command.length > 0) {
    const res = runSubcommand(command, gitTop);
    cmdOutput = `${res.stdout || ""}\n${res.stderr || ""}`;
    if (res.error || res.status !== 0) {
      return {
        ok: false,
        exitCode: res.status || 1,
        kind,
        platform,
        command: cmdString,
        ...(Array.isArray(res.failureTail) && res.failureTail.length > 0 ? { failureTail: res.failureTail } : {}),
        error: res.error
          ? `Runtime E2E command failed to spawn: ${res.error.message}`
          : `Runtime E2E command exited with status ${res.status}.`,
      };
    }
  }

  let observedUiTexts = [];
  if (expectTexts.length > 0 || forbidTexts.length > 0) {
    if (platform === "android") {
      const crashCheck = checkAndroidLogcatForCrash(androidDeviceArgs, args.packageName || "", gitTop, startTs);
      if (!crashCheck.ok) {
        return {
          ok: false,
          exitCode: 1,
          kind,
          platform,
          stage: "RUNTIME_CRASH_DETECTED",
          error: crashCheck.error,
        };
      }
    }

    const rawDump = dumpLiveUiHierarchy(platform, effectiveDevice, gitTop, cmdOutput);
    const { decoded, strings, texts } = collectUniqueUiTexts(rawDump);
    observedUiTexts = texts;

    for (const forbidden of forbidTexts) {
      const trimmedForbidden = String(forbidden).trim();
      const matchedAttr = strings.some((s) => s.trim() === trimmedForbidden);
      const matchedFallback = strings.length === 0 && trimmedForbidden && decoded.includes(trimmedForbidden);
      if (matchedAttr || matchedFallback) {
        return {
          ok: false,
          exitCode: 1,
          kind,
          platform,
          stage: "FORBIDDEN_SCREEN_STATE_DETECTED",
          error: `[FORBIDDEN_SCREEN_STATE_DETECTED] Live UI hierarchy contains forbidden rendered text '${forbidden}'.`,
        };
      }
    }

    for (const expected of expectTexts) {
      const foundInAttr = strings.some((s) => s.includes(expected));
      const foundInRaw = decoded.includes(expected);
      if (!foundInAttr && !foundInRaw) {
        return {
          ok: false,
          exitCode: 1,
          kind,
          platform,
          stage: "TARGET_SCREEN_TEXT_NOT_FOUND",
          error: `[TARGET_SCREEN_TEXT_NOT_FOUND] Expected text '${expected}' was not found in the live UI hierarchy.`,
        };
      }
    }
  }

  const fps = computeAllFingerprints(gitTop, args.base || "");
  const evidencePath = path.join(paths.issueDir, "runtime_e2e_evidence.json");
  const prev = readPreviousMatchingEvidence(evidencePath, fps, { mode: "production" });
  const commands = mergeUniqueStrings(prev?.commands, cmdString ? [cmdString] : []);
  const mergedExpect = mergeUniqueStrings(prev?.expectTexts, expectTexts);
  const mergedForbid = mergeUniqueStrings(prev?.forbidTexts, forbidTexts);
  const nowIso = new Date().toISOString();
  const verifiedItems = filterMatchingVerifiedItems(prev?.verifiedItems, fps, { mode: "production" });
  if (itemIndex !== null) {
    verifiedItems[String(itemIndex)] = {
      index: itemIndex,
      command: cmdString,
      expectTexts,
      forbidTexts,
      ...(command.length > 0 ? { beforeUiTexts } : {}),
      observedUiTexts,
      ...fps,
      verifiedAt: nowIso,
    };
  }
  const payload = {
    schemaVersion: 1,
    kind: "runtime-e2e",
    ok: true,
    platform,
    commands,
    expectTexts: mergedExpect,
    forbidTexts: mergedForbid,
    beforeUiTexts,
    observedUiTexts,
    verifiedItems,
    ...fps,
    verifiedAt: nowIso,
  };
  fs.mkdirSync(paths.issueDir, { recursive: true });
  fs.writeFileSync(evidencePath, JSON.stringify(payload, null, 2) + "\n", "utf8");
  return { ...payload, evidencePath, exitCode: 0 };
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
  const auth = ensureWorkflowAuthorization();
  if (!auth.ok) {
    process.stdout.write(
      `${JSON.stringify({ ok: false, stage: "WORKFLOW_AUTH_DENIED", error: auth.reason }, null, 2)}\n`
    );
    process.exitCode = 1;
  } else {
    const args = parseCliArgs(process.argv);
    const res = runVerifyGate(args);
    const { exitCode, ...out } = res;
    process.stdout.write(`${JSON.stringify(out, null, 2)}\n`);
    process.exitCode = exitCode || (res.ok ? 0 : 1);
  }
}
