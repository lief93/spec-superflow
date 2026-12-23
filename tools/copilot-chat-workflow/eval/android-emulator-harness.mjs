#!/usr/bin/env node
/**
 * android-emulator-harness.mjs
 * Isolated Android Emulator lifecycle & APK runtime verification helper.
 *
 * SAFETY: Strictly restricts all adb operations to serials matching `/^emulator-\d+$/`.
 * Never touches physical or wireless devices (e.g. `192.168.x.x:5555`).
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";

const EMULATOR_SERIAL_RE = /^emulator-\d+$/;

function buildAndroidPathEnv() {
  const sdkRoot = process.env.ANDROID_HOME || process.env.ANDROID_SDK_ROOT || path.join(os.homedir(), "Library/Android/sdk");
  const extra = [
    "/opt/homebrew/bin",
    "/usr/local/bin",
    path.join(sdkRoot, "platform-tools"),
    path.join(sdkRoot, "emulator"),
  ];
  const cur = process.env.PATH || "";
  return {
    ...process.env,
    PATH: `${extra.join(":")}:${cur}`,
  };
}

export function assertEmulatorSerial(serial) {
  const clean = String(serial || "").trim();
  if (!EMULATOR_SERIAL_RE.test(clean)) {
    throw new Error(
      `[Hardware Safety Guard] Refusing adb operation on non-emulator serial '${clean}'. Expected /^emulator-\\d+$/.`
    );
  }
  return clean;
}

export function listOnlineEmulators() {
  const res = spawnSync("adb", ["devices"], {
    env: buildAndroidPathEnv(),
    encoding: "utf8",
  });
  if (res.error || res.status !== 0) return [];
  return String(res.stdout || "")
    .split(/\r?\n/)
    .map((l) => l.trim())
    .map((l) => l.match(/^(emulator-\d+)\s+device$/))
    .filter(Boolean)
    .map((m) => m[1]);
}

function isBootCompleted(serial) {
  assertEmulatorSerial(serial);
  const res = spawnSync("adb", ["-s", serial, "shell", "getprop", "sys.boot_completed"], {
    env: buildAndroidPathEnv(),
    encoding: "utf8",
    timeout: 8000,
  });
  return res.status === 0 && String(res.stdout || "").trim() === "1";
}

function runEmulatorAdb(serial, args, timeoutMs = 20000) {
  assertEmulatorSerial(serial);
  return spawnSync("adb", ["-s", serial, ...args], {
    env: buildAndroidPathEnv(),
    encoding: "utf8",
    timeout: timeoutMs,
    maxBuffer: 16 * 1024 * 1024,
  });
}

export async function ensureIsolatedEmulator({
  avdName = "Medium_Phone",
  port = 5564,
  bootIfMissing = true,
  timeoutSec = 120,
} = {}) {
  const online = listOnlineEmulators();
  for (const serial of online) {
    if (isBootCompleted(serial)) {
      return {
        serial,
        startedByHarness: false,
        stop() {},
      };
    }
  }

  if (!bootIfMissing) {
    return {
      serial: "",
      startedByHarness: false,
      stop() {},
    };
  }

  const targetSerial = assertEmulatorSerial(`emulator-${port}`);
  const env = buildAndroidPathEnv();
  const sdkRoot = process.env.ANDROID_HOME || process.env.ANDROID_SDK_ROOT || path.join(os.homedir(), "Library/Android/sdk");
  const emuBin = fs.existsSync(path.join(sdkRoot, "emulator", "emulator"))
    ? path.join(sdkRoot, "emulator", "emulator")
    : "emulator";

  const child = spawn(
    emuBin,
    [
      "-avd",
      avdName,
      "-port",
      String(port),
      "-no-window",
      "-no-audio",
      "-no-boot-anim",
      "-no-snapshot-save",
      "-gpu",
      "swiftshader_indirect",
    ],
    {
      env,
      detached: true,
      stdio: "ignore",
    }
  );
  child.unref();

  const deadline = Date.now() + timeoutSec * 1000;
  let booted = false;
  while (Date.now() < deadline) {
    if (listOnlineEmulators().includes(targetSerial) && isBootCompleted(targetSerial)) {
      booted = true;
      break;
    }
    await delay(2000);
  }

  if (!booted) {
    try {
      runEmulatorAdb(targetSerial, ["emu", "kill"], 5000);
    } catch {}
    throw new Error(`Emulator '${avdName}' (${targetSerial}) did not finish booting within ${timeoutSec}s.`);
  }

  // Dismiss keyguard
  runEmulatorAdb(targetSerial, ["shell", "input", "keyevent", "82"], 8000);

  return {
    serial: targetSerial,
    startedByHarness: true,
    pid: child.pid,
    stop() {
      try {
        runEmulatorAdb(targetSerial, ["emu", "kill"], 8000);
      } catch {}
    },
  };
}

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

function dumpUiXml(serial) {
  assertEmulatorSerial(serial);
  const dumpRes = runEmulatorAdb(serial, ["shell", "uiautomator", "dump", "/sdcard/sf_grader_uidump.xml"], 15000);
  if (dumpRes.status === 0) {
    const catRes = runEmulatorAdb(serial, ["shell", "cat", "/sdcard/sf_grader_uidump.xml"], 10000);
    if (catRes.status === 0 && catRes.stdout) return String(catRes.stdout);
  }
  const ttyRes = runEmulatorAdb(serial, ["exec-out", "uiautomator", "dump", "/dev/tty"], 15000);
  return String(ttyRes.stdout || "");
}

function findNodeCenterByText(rawXml, matchText) {
  const decoded = decodeXmlEntities(rawXml);
  const needle = String(matchText || "").toLowerCase();
  const nodeRe = /<node\b[^>]*>/g;
  for (const m of decoded.matchAll(nodeRe)) {
    const tag = m[0];
    const textMatch = tag.match(/\btext="([^"]*)"/);
    const descMatch = tag.match(/\bcontent-desc="([^"]*)"/);
    const boundsMatch = tag.match(/\bbounds="\[(\d+),(\d+)\]\[(\d+),(\d+)\]"/);
    if (!boundsMatch) continue;
    const textVal = (textMatch?.[1] || "").toLowerCase();
    const descVal = (descMatch?.[1] || "").toLowerCase();
    if (textVal.includes(needle) || descVal.includes(needle)) {
      const cx = Math.round((Number(boundsMatch[1]) + Number(boundsMatch[3])) / 2);
      const cy = Math.round((Number(boundsMatch[2]) + Number(boundsMatch[4])) / 2);
      return { cx, cy };
    }
  }
  return null;
}

function findFirstClickableNodeCenter(rawXml) {
  const decoded = decodeXmlEntities(rawXml);
  const nodeRe = /<node\b[^>]*\bclickable="true"[^>]*>/g;
  for (const m of decoded.matchAll(nodeRe)) {
    const boundsMatch = m[0].match(/\bbounds="\[(\d+),(\d+)\]\[(\d+),(\d+)\]"/);
    if (!boundsMatch) continue;
    const cx = Math.round((Number(boundsMatch[1]) + Number(boundsMatch[3])) / 2);
    const cy = Math.round((Number(boundsMatch[2]) + Number(boundsMatch[4])) / 2);
    return { cx, cy };
  }
  return null;
}

function extractUiTexts(rawXml) {
  const decoded = decodeXmlEntities(rawXml);
  const out = [];
  const seen = new Set();
  for (const m of decoded.matchAll(/\b(?:text|content-desc)="([^"]*)"/g)) {
    const s = m[1].trim();
    if (s && !seen.has(s)) {
      seen.add(s);
      out.push(s);
    }
  }
  return { decoded, texts: out };
}

export async function verifyApkOnEmulator({
  serial,
  apkPath,
  packageName,
  activityName,
  setupCommands = [],
  expectTexts = [],
  forbidTexts = [],
  waitAfterLaunchMs = 3000,
} = {}) {
  assertEmulatorSerial(serial);
  const failures = [];

  if (!apkPath || !fs.existsSync(apkPath)) {
    return {
      ok: false,
      observedTexts: [],
      failures: [`[Emulator APK Missing] Expected built APK at '${apkPath}'.`],
    };
  }

  const installRes = runEmulatorAdb(serial, ["install", "-r", "-t", apkPath], 60000);
  if (installRes.status !== 0) {
    return {
      ok: false,
      observedTexts: [],
      failures: [`[Emulator APK Install Failed] ${(installRes.stderr || installRes.stdout || "").trim()}`],
    };
  }

  runEmulatorAdb(serial, ["shell", "am", "force-stop", packageName], 10000);
  const startRes = runEmulatorAdb(serial, ["shell", "am", "start", "-n", `${packageName}/${activityName}`], 15000);
  if (startRes.status !== 0) {
    return {
      ok: false,
      observedTexts: [],
      failures: [`[Emulator Launch Failed] ${(startRes.stderr || startRes.stdout || "").trim()}`],
    };
  }

  await delay(waitAfterLaunchMs);

  for (const step of setupCommands) {
    if (Array.isArray(step)) {
      runEmulatorAdb(serial, step, 15000);
      await delay(1000);
    } else if (step && typeof step === "object" && step.tapText) {
      const xml = dumpUiXml(serial);
      const center =
        findNodeCenterByText(xml, step.tapText) ||
        (step.fallbackFirstClickable === true ? findFirstClickableNodeCenter(xml) : null);
      if (center) {
        runEmulatorAdb(serial, ["shell", "input", "tap", String(center.cx), String(center.cy)], 10000);
        await delay(step.waitMs || 1500);
      } else if (!step.optional) {
        failures.push(`[Emulator Nav Failed] Could not find UI element matching '${step.tapText}' to tap.`);
      }
    } else if (step && typeof step === "object" && step.sleepMs) {
      await delay(step.sleepMs);
    }
  }

  const finalXml = dumpUiXml(serial);
  const { decoded, texts } = extractUiTexts(finalXml);

  for (const forbidden of forbidTexts) {
    const f = String(forbidden).trim();
    if (texts.some((t) => t === f) || (texts.length === 0 && f && decoded.includes(f))) {
      failures.push(`[Emulator Forbidden Text] Live screen still renders forbidden text '${f}'.`);
    }
  }

  for (const expected of expectTexts) {
    const e = String(expected).trim();
    if (!texts.some((t) => t.includes(e)) && !decoded.includes(e)) {
      failures.push(`[Emulator Missing Expected Text] Live screen did not render '${e}'. Observed: ${texts.slice(0, 20).join(" | ")}`);
    }
  }

  return {
    ok: failures.length === 0,
    observedTexts: texts,
    failures,
  };
}
