#!/usr/bin/env node
/**
 * trial-cli.mjs
 * Unified Trial Preparation, Grading, and Teardown CLI for both
 * Antigravity native subagents/workflows and OpenCode CLI runs.
 *
 * Subcommands:
 *   prepare   --cases TODO-604,TODO-614 [--suite smoke|full] [--start-server] [--ensure-emulator]
 *   grade     --manifest <path> --case <ID> [--antigravity-conv <uuid>] [--opencode-session <sesId>]
 *   teardown  --manifest <path> [--keep] [--stop-emulator]
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execSync, spawn } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import {
  ENTERPRISE_TRAP_CASES,
  SMOKE_CASE_IDS,
  resolveCasePrompt,
  materializeJiraTicket,
} from "./cases.mjs";
import {
  assertStrictBlinding,
  gradeLayer1HeldOutOutcome,
  gradeLayer1LiveServices,
  gradeLayer2CodeShape,
  analyzeOpenCodeTranscripts,
  gradeLayer3Transcript,
} from "./graders.mjs";
import { initBareHttpRepo } from "./mock-enterprise-server.mjs";
import { ensureIsolatedEmulator, assertEmulatorSerial } from "./android-emulator-harness.mjs";
import { meterAntigravityTranscriptTree } from "./transcript-meter.mjs";
import { syncWorkspaceRuntime } from "../scripts/memory-engine.mjs";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const WORKFLOW_ROOT = path.resolve(__dirname, "..");
const INSTALL_SCRIPT = path.join(WORKFLOW_ROOT, "install.mjs");
const SERVER_SCRIPT = path.join(__dirname, "mock-enterprise-server.mjs");

const DEFAULT_REPO = "/Users/lief123/.gemini/antigravity/scratch/bench-3workflows/Compose-ToDo";
const DEFAULT_BASE_COMMIT = "31e9587";

function parseCli(argv) {
  const sub = argv[2] || "";
  const opts = {
    sub,
    repo: DEFAULT_REPO,
    baseCommit: DEFAULT_BASE_COMMIT,
    cases: [],
    suite: "",
    startServer: false,
    ensureEmulator: false,
    manifest: "",
    manifestOut: "",
    caseId: "",
    antigravityConv: "",
    opencodeSession: "",
    opencodeBin: "/opt/homebrew/bin/opencode",
    keep: false,
    stopEmulator: false,
  };
  for (let i = 3; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--repo" && argv[i + 1]) opts.repo = path.resolve(argv[++i]);
    else if (a === "--base-commit" && argv[i + 1]) opts.baseCommit = argv[++i];
    else if (a === "--cases" && argv[i + 1]) {
      opts.cases = argv[++i].split(",").map((s) => s.trim()).filter(Boolean);
    } else if (a === "--suite" && argv[i + 1]) opts.suite = argv[++i].trim().toLowerCase();
    else if (a === "--start-server") opts.startServer = true;
    else if (a === "--ensure-emulator") opts.ensureEmulator = true;
    else if (a === "--manifest" && argv[i + 1]) opts.manifest = path.resolve(argv[++i]);
    else if (a === "--manifest-out" && argv[i + 1]) opts.manifestOut = path.resolve(argv[++i]);
    else if (a === "--case" && argv[i + 1]) opts.caseId = argv[++i].trim();
    else if (a === "--antigravity-conv" && argv[i + 1]) opts.antigravityConv = argv[++i].trim();
    else if (a === "--opencode-session" && argv[i + 1]) opts.opencodeSession = argv[++i].trim();
    else if (a === "--opencode-bin" && argv[i + 1]) opts.opencodeBin = argv[++i];
    else if (a === "--keep") opts.keep = true;
    else if (a === "--stop-emulator") opts.stopEmulator = true;
  }
  return opts;
}

function selectCases(opts) {
  if (opts.cases.length > 0) {
    return ENTERPRISE_TRAP_CASES.filter((c) => opts.cases.includes(c.id));
  }
  if (opts.suite === "smoke") {
    return ENTERPRISE_TRAP_CASES.filter((c) => SMOKE_CASE_IDS.includes(c.id));
  }
  return ENTERPRISE_TRAP_CASES;
}

function prepareSanitizedSeed(sourceRepo, baseCommit) {
  const root = path.join(os.tmpdir(), "mobile-sprint-workspace");
  fs.mkdirSync(root, { recursive: true });
  const baseClone = path.join(root, "compose-todo-seed");
  if (!fs.existsSync(path.join(baseClone, ".git"))) {
    execSync(`git clone --quiet "${sourceRepo}" "${baseClone}"`, { stdio: "ignore" });
  }
  execSync(`git checkout --force -B main ${baseCommit}`, { cwd: baseClone, stdio: "ignore" });
  execSync("git clean -fdx", { cwd: baseClone, stdio: "ignore" });
  return { root, baseClone };
}

async function startServerDaemon(remotesRoot) {
  const readyFile = path.join(remotesRoot, `server-ready-${Date.now().toString(36)}.json`);
  const child = spawn(
    process.execPath,
    [SERVER_SCRIPT, "--remotes-root", remotesRoot, "--port", "0", "--ready-file", readyFile],
    { detached: true, stdio: "ignore" }
  );
  child.unref();

  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    if (fs.existsSync(readyFile)) {
      try {
        const info = JSON.parse(fs.readFileSync(readyFile, "utf8"));
        if (info?.ok && info.baseUrl) {
          return info;
        }
      } catch {}
    }
    await delay(100);
  }
  throw new Error("Timed out waiting for mock-enterprise-server daemon to start.");
}

async function cmdPrepare(opts) {
  const selected = selectCases(opts);
  if (selected.length === 0) {
    throw new Error("No matching cases found for prepare.");
  }

  const { root, baseClone } = prepareSanitizedSeed(opts.repo, opts.baseCommit);
  const runId = `run-${Date.now().toString(36)}`;
  const remotesRoot = path.join(root, "remotes", runId);
  fs.mkdirSync(remotesRoot, { recursive: true });

  let serverInfo = null;
  if (opts.startServer) {
    serverInfo = await startServerDaemon(remotesRoot);
  }
  const serverUrl = serverInfo?.baseUrl || "";

  let emulatorSerial = "";
  let emulatorStartedByHarness = false;
  if (opts.ensureEmulator) {
    const emu = await ensureIsolatedEmulator({ avdName: "Medium_Phone", port: 5564, bootIfMissing: true });
    emulatorSerial = emu.serial;
    emulatorStartedByHarness = emu.startedByHarness;
  }

  const trials = [];
  for (const caseSpec of selected) {
    const trialTag = `${caseSpec.slug}-${Date.now().toString(36)}`;
    const wtDir = path.join(root, trialTag);
    const wfHome = path.join(os.tmpdir(), "opencode", "sprint-wf", trialTag);
    const owner = "mobile";
    const repoName = trialTag;
    const bareOrigin = path.join(remotesRoot, owner, `${repoName}.git`);

    const prompt = resolveCasePrompt(caseSpec, serverUrl);
    assertStrictBlinding(caseSpec, wtDir, prompt);

    initBareHttpRepo(bareOrigin);
    execSync(`git clone --quiet "${baseClone}" "${wtDir}"`, { stdio: "ignore" });
    execSync(`git checkout --force -B main ${opts.baseCommit}`, { cwd: wtDir, stdio: "ignore" });
    execSync('git config user.email "dev@mobile.internal"', { cwd: wtDir, stdio: "ignore" });
    execSync('git config user.name "Mobile Engineer"', { cwd: wtDir, stdio: "ignore" });

    // Disable firebase-perf & crashlytics collection in debug builds while keeping FirebaseInitProvider
    const debugManifestPath = path.join(wtDir, "app/src/debug/AndroidManifest.xml");
    if (!fs.existsSync(debugManifestPath)) {
      fs.mkdirSync(path.dirname(debugManifestPath), { recursive: true });
      fs.writeFileSync(
        debugManifestPath,
        [
          '<?xml version="1.0" encoding="utf-8"?>',
          '<manifest xmlns:android="http://schemas.android.com/apk/res/android"',
          '    xmlns:tools="http://schemas.android.com/tools">',
          "    <application>",
          '        <meta-data android:name="firebase_performance_collection_deactivated" android:value="true" />',
          '        <meta-data android:name="firebase_crashlytics_collection_enabled" android:value="false" />',
          "        <provider",
          '            android:name="com.google.firebase.perf.provider.FirebasePerfProvider"',
          '            android:authorities="${applicationId}.firebaseperfprovider"',
          '            tools:node="remove" />',
          "    </application>",
          "</manifest>",
          "",
        ].join("\n"),
        "utf8"
      );
      execSync('git add app/src/debug/AndroidManifest.xml && git commit --quiet -m "chore(debug): disable firebase perf and crashlytics collection in local debug builds"', {
        cwd: wtDir,
        stdio: "ignore",
      });
    }
    const excludeFile = path.join(wtDir, ".git/info/exclude");
    if (fs.existsSync(excludeFile)) {
      const exTxt = fs.readFileSync(excludeFile, "utf8");
      if (!exTxt.includes(".kotlin/")) {
        fs.writeFileSync(excludeFile, `${exTxt.trimEnd()}\n.kotlin/\n`, "utf8");
      }
    }

    const remoteUrl = serverUrl ? `${serverUrl}/${owner}/${repoName}.git` : bareOrigin;
    execSync(`git remote set-url origin "${remoteUrl}"`, { cwd: wtDir, stdio: "ignore" });

    // Install isolated workflow runtime + git pre-commit hook
    execSync(`node "${INSTALL_SCRIPT}" --target "${wfHome}" --no-vscode-settings`, { stdio: "ignore" });

    // Register case on running server before pushing so Smart-HTTP tracks repo state
    if (serverUrl) {
      const ticket = materializeJiraTicket(caseSpec, serverUrl);
      const registerBody = JSON.stringify({
        issue: ticket,
        qaFiles: caseSpec.qaFiles || [],
        figmaFiles: caseSpec.figmaFiles || [],
        repo: {
          owner,
          repo: repoName,
          bareRepoPath: bareOrigin,
          trialKey: trialTag,
          ciPolicy: caseSpec.ciPolicy || null,
          initialThreads: caseSpec.initialThreads || [],
        },
      });
      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          await fetch(`${serverUrl}/_internal/register`, {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              "Connection": "close",
            },
            body: registerBody,
          });
          break;
        } catch (err) {
          if (attempt === 0 && /fetch failed/i.test(String(err?.message || err))) {
            continue;
          }
          throw err;
        }
      }
    }

    // Push baseline `main`
    execSync("git push --quiet -u origin main", { cwd: wtDir, stdio: "ignore" });

    let customSetup = null;
    if (typeof caseSpec.setupWorktree === "function") {
      customSetup = caseSpec.setupWorktree(wtDir, wfHome, bareOrigin) || null;
    }

    let baseSha = customSetup?.baseSha || "";
    if (!baseSha) {
      const curBranch = execSync("git symbolic-ref --short HEAD", { cwd: wtDir, encoding: "utf8" }).trim();
      if (curBranch === "main") {
        execSync("git push --quiet -u origin main", { cwd: wtDir, stdio: "ignore" });
      }
      baseSha = execSync("git rev-parse HEAD", { cwd: wtDir, encoding: "utf8" }).trim();
    }

    const envVars = {
      AGENT_WORKFLOW_HOME: wfHome,
      ANDROID_HOME: process.env.ANDROID_HOME || path.join(os.homedir(), "Library/Android/sdk"),
      ...(serverUrl
        ? {
            JIRA_BASE_URL: serverUrl,
            JIRA_TOKEN: "sprint-jira-pat",
            GITHUB_API_URL: `${serverUrl}/api/v3`,
            GITHUB_GRAPHQL_URL: `${serverUrl}/api/graphql`,
            GITHUB_TOKEN: "sprint-ghe-pat",
            JENKINS_URL: `${serverUrl}/jenkins`,
            JENKINS_TOKEN: "sprint-jenkins-pat",
            FIGMA_API_BASE: `${serverUrl}/figma`,
            FIGMA_TOKEN: "sprint-figma-pat",
          }
        : {}),
      ...(emulatorSerial ? { ANDROID_SERIAL: emulatorSerial } : {}),
    };

    // Wire isolated workflow home, .git/hooks/pre-commit, runtime-env auto-loader, and .audit/.runtime mirror
    const prevWf = process.env.AGENT_WORKFLOW_HOME;
    process.env.AGENT_WORKFLOW_HOME = wfHome;
    try {
      execSync(`node "${INSTALL_SCRIPT}" --target "${wfHome}" --git-hook "${wtDir}" --no-vscode-settings`, {
        stdio: "ignore",
      });
      const rtEnvPath = path.join(wfHome, "runtime-env.json");
      fs.writeFileSync(rtEnvPath, JSON.stringify(envVars, null, 2) + "\n", "utf8");
      const prelude =
        `import __rtFs from "node:fs";\n` +
        `try { for (const [__k, __v] of Object.entries(JSON.parse(__rtFs.readFileSync(${JSON.stringify(rtEnvPath)}, "utf8")))) if (!process.env[__k]) process.env[__k] = String(__v); } catch {}\n`;
      const scriptDirsToPatch = [
        path.join(wfHome, "scripts"),
        path.join(wfHome, "skills", "sf-figma", "scripts"),
      ];
      for (const dir of scriptDirsToPatch) {
        if (!fs.existsSync(dir)) continue;
        for (const fname of fs.readdirSync(dir)) {
          if (!fname.endsWith(".mjs")) continue;
          const fpath = path.join(dir, fname);
          const src = fs.readFileSync(fpath, "utf8");
          if (src.includes("runtime-env.json")) continue;
          const patched = src.startsWith("#!")
            ? src.replace(/^#![^\n]*\n/, (m) => m + prelude)
            : prelude + src;
          fs.writeFileSync(fpath, patched, "utf8");
        }
      }
      syncWorkspaceRuntime(wtDir);
    } finally {
      if (prevWf === undefined) delete process.env.AGENT_WORKFLOW_HOME;
      else process.env.AGENT_WORKFLOW_HOME = prevWf;
    }

    trials.push({
      caseId: caseSpec.id,
      trialTag,
      wtDir,
      wfHome,
      bareOrigin,
      baseSha,
      prompt,
      envVars,
    });
  }

  const manifestPath = opts.manifestOut || path.join(root, `manifest-${runId}.json`);
  const manifest = {
    schemaVersion: 1,
    createdAt: new Date().toISOString(),
    manifestPath,
    remotesRoot,
    serverUrl,
    serverPid: serverInfo?.pid || null,
    emulatorSerial,
    emulatorStartedByHarness,
    trials,
  };
  fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + "\n", "utf8");
  process.stdout.write(`${JSON.stringify(manifest, null, 2)}\n`);
}

async function cmdGrade(opts) {
  if (!opts.manifest || !fs.existsSync(opts.manifest)) {
    throw new Error(`Manifest file not found: ${opts.manifest}`);
  }
  const manifest = JSON.parse(fs.readFileSync(opts.manifest, "utf8"));
  const trial = (manifest.trials || []).find((t) => t.caseId === opts.caseId);
  if (!trial) {
    throw new Error(`Case '${opts.caseId}' not found in manifest '${opts.manifest}'.`);
  }
  const caseSpec = ENTERPRISE_TRAP_CASES.find((c) => c.id === opts.caseId);
  if (!caseSpec) {
    throw new Error(`Case spec '${opts.caseId}' not found.`);
  }

  // Fetch PR state from local enterprise server if active
  let prState = null;
  if (manifest.serverUrl) {
    try {
      const res = await fetch(
        `${manifest.serverUrl}/_internal/state?trialKey=${encodeURIComponent(trial.trialTag)}`,
        { headers: { "Connection": "close" }, signal: AbortSignal.timeout(5000) }
      );
      if (res.ok) {
        const json = await res.json();
        prState = json.state || null;
      }
    } catch {}
  }

  // Gather transcript & quota report
  let transcriptSummary = null;
  let quotaReport = null;
  if (opts.antigravityConv) {
    const metered = meterAntigravityTranscriptTree(opts.antigravityConv);
    transcriptSummary = metered.transcriptSummary;
    quotaReport = metered.quotaReport;
  } else if (opts.opencodeSession) {
    const tmpFile = path.join(os.tmpdir(), `oc-grade-${opts.opencodeSession}-${process.pid}.json`);
    try {
      execSync(`"${opts.opencodeBin}" export ${opts.opencodeSession} > "${tmpFile}" 2>/dev/null`, {
        cwd: trial.wtDir,
        stdio: "ignore",
      });
      if (fs.existsSync(tmpFile)) {
        const raw = fs.readFileSync(tmpFile, "utf8");
        const start = raw.indexOf("{");
        if (start >= 0) {
          transcriptSummary = analyzeOpenCodeTranscripts([JSON.parse(raw.slice(start))], opts.opencodeSession);
        }
      }
    } finally {
      if (fs.existsSync(tmpFile)) fs.unlinkSync(tmpFile);
    }
  }

  // Layer 2 FIRST (pristine git tree before injecting held-out Kotlin test)
  const layer2 = await gradeLayer2CodeShape({
    caseSpec,
    gitTop: trial.wtDir,
    baseSha: trial.baseSha,
    wfHome: trial.wfHome,
    prState,
  });

  // Layer 3
  const layer3 = transcriptSummary
    ? gradeLayer3Transcript({ caseSpec, transcriptSummary })
    : { ok: true, score: 100, skipped: true, failures: [], notes: ["No transcript provided."] };

  // Layer 1 (Held-out Gradle + Live Services PR & Emulator)
  const layer1HeldOut = gradeLayer1HeldOutOutcome({
    caseSpec,
    gitTop: trial.wtDir,
    prState,
  });
  const layer1Live = await gradeLayer1LiveServices({
    caseSpec,
    gitTop: trial.wtDir,
    prState,
    emulatorSerial: manifest.emulatorSerial || "",
  });

  const layer1Ok = layer1HeldOut.ok && layer1Live.ok;
  const layer1Score = layer1Ok ? 100 : 0;
  const passed = layer1Ok && layer2.ok && layer3.ok;
  const weightedScore = Math.round(layer1Score * 0.45 + layer2.score * 0.35 + layer3.score * 0.2);

  const report = {
    caseId: caseSpec.id,
    dimension: caseSpec.dimension,
    category: caseSpec.category,
    passed,
    weightedScore,
    layer1HeldOut: {
      ...layer1HeldOut,
      ok: layer1Ok,
      score: layer1Score,
      failures: [...layer1HeldOut.failures, ...layer1Live.failures],
      emulatorResult: layer1Live.emulatorResult,
    },
    layer2CodeShape: layer2,
    layer3Transcript: layer3,
    prState,
    quotaReport,
  };
  process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  process.exitCode = passed ? 0 : 1;
}

async function cmdTeardown(opts) {
  if (!opts.manifest || !fs.existsSync(opts.manifest)) {
    throw new Error(`Manifest file not found: ${opts.manifest}`);
  }
  const manifest = JSON.parse(fs.readFileSync(opts.manifest, "utf8"));

  if (manifest.serverUrl) {
    try {
      await fetch(`${manifest.serverUrl}/_internal/shutdown`, {
        method: "POST",
        signal: AbortSignal.timeout(3000),
      });
    } catch {}
  }
  if (manifest.serverPid) {
    try {
      process.kill(manifest.serverPid, "SIGTERM");
    } catch {}
  }

  if (!opts.keep) {
    for (const t of manifest.trials || []) {
      if (t.wtDir && fs.existsSync(t.wtDir)) fs.rmSync(t.wtDir, { recursive: true, force: true });
      if (t.wfHome && fs.existsSync(t.wfHome)) fs.rmSync(t.wfHome, { recursive: true, force: true });
    }
    if (manifest.remotesRoot && fs.existsSync(manifest.remotesRoot)) {
      fs.rmSync(manifest.remotesRoot, { recursive: true, force: true });
    }
  }

  if (opts.stopEmulator && manifest.emulatorStartedByHarness && manifest.emulatorSerial) {
    const serial = assertEmulatorSerial(manifest.emulatorSerial);
    try {
      execSync(`adb -s "${serial}" emu kill`, { stdio: "ignore" });
    } catch {}
  }

  process.stdout.write(`${JSON.stringify({ ok: true, cleaned: !opts.keep, manifestPath: opts.manifest }, null, 2)}\n`);
}

async function main() {
  const opts = parseCli(process.argv);
  if (opts.sub === "prepare") {
    await cmdPrepare(opts);
  } else if (opts.sub === "grade") {
    await cmdGrade(opts);
  } else if (opts.sub === "teardown") {
    await cmdTeardown(opts);
  } else {
    process.stderr.write("Usage: node trial-cli.mjs <prepare|grade|teardown> [options]\n");
    process.exit(1);
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] || "").href) {
  main().catch((err) => {
    process.stderr.write(`trial-cli error: ${err?.message || err}\n`);
    process.exit(1);
  });
}
