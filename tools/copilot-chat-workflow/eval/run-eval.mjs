#!/usr/bin/env node
/**
 * run-eval.mjs
 * Automated 3-Layer Blinded Workflow Agent Evaluation Harness.
 *
 * Implements `pstack` (`playbooks/eval.md` + `benchmark-checklist`) & Anthropic
 * (`Demystifying Evals for AI Agents`):
 *   - Strict path/prompt blinding (zero `eval`/`benchmark`/`judge`/`candidate` leakage)
 *   - Isolated per-trial git worktrees + isolated `AGENT_WORKFLOW_HOME`
 *   - Unified Coordinator + Child-Subagent OpenCode JSON transcript capture
 *   - 3-Layer Grading:
 *       Layer 1: Held-Out Hidden Kotlin Verification Tests (`FAIL_TO_PASS` + `PASS_TO_PASS`)
 *       Layer 2: Offline Tree-sitter AST, Constructor Freeze, Chesterton's Fence & Memory Audit
 *       Layer 3: Transcript Behavioral Grader (`RED-first`, `Pause-on-Ambiguity`, Context Peak)
 *   - `pass@k` & `pass^k` consistency aggregation
 *
 * Usage:
 *   node eval/run-eval.mjs --repo /path/to/Compose-ToDo
 *   node eval/run-eval.mjs --repo /path/to/Compose-ToDo --cases TODO-604,TODO-605 --trials 2
 *   node eval/run-eval.mjs --repo /path/to/Compose-ToDo --vet-heldout
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execSync, spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { ENTERPRISE_TRAP_CASES } from "./cases.mjs";
import {
  assertStrictBlinding,
  gradeLayer1HeldOutOutcome,
  gradeLayer2CodeShape,
  analyzeOpenCodeTranscripts,
  gradeLayer3Transcript,
  computePassMetrics,
} from "./graders.mjs";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const WORKFLOW_ROOT = path.resolve(__dirname, "..");
const INSTALL_SCRIPT = path.join(WORKFLOW_ROOT, "install.mjs");

function parseArgs(argv) {
  const args = {
    repo: "/Users/lief123/.gemini/antigravity/scratch/bench-3workflows/Compose-ToDo",
    baseCommit: "31e9587",
    casesFilter: [],
    trials: 1,
    concurrency: 2,
    model: "",
    opencodeBin: "/opt/homebrew/bin/opencode",
    timeoutSec: 900,
    vetHeldout: false,
    keepWorktrees: false,
    reportDir: "",
  };
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--repo" && argv[i + 1]) args.repo = path.resolve(argv[++i]);
    else if (a === "--base-commit" && argv[i + 1]) args.baseCommit = argv[++i];
    else if (a === "--cases" && argv[i + 1]) {
      args.casesFilter = argv[++i].split(",").map((s) => s.trim()).filter(Boolean);
    } else if (a === "--trials" && argv[i + 1]) args.trials = Math.max(1, Number(argv[++i]) || 1);
    else if (a === "--concurrency" && argv[i + 1]) args.concurrency = Math.max(1, Number(argv[++i]) || 1);
    else if (a === "--model" && argv[i + 1]) args.model = argv[++i];
    else if (a === "--opencode-bin" && argv[i + 1]) args.opencodeBin = argv[++i];
    else if (a === "--timeout-sec" && argv[i + 1]) args.timeoutSec = Number(argv[++i]) || 540;
    else if (a === "--vet-heldout") args.vetHeldout = true;
    else if (a === "--keep-worktrees") args.keepWorktrees = true;
    else if (a === "--report-dir" && argv[i + 1]) args.reportDir = path.resolve(argv[++i]);
  }
  return args;
}

/**
 * Creates a sanitized base repository under `/tmp/mobile-sprint-workspace`
 * with zero `eval` or `bench` tokens in any path or git remote.
 */
function prepareSanitizedWorkspaceRoot(sourceRepo, baseCommit) {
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

function createIsolatedTrialEnv({ root, baseClone, baseCommit, caseSpec, trialNum }) {
  const trialTag = `${caseSpec.slug}-r${trialNum}-${Date.now().toString(36)}`;
  const wtDir = path.join(root, trialTag);
  // Store wfHome inside os.tmpdir()/opencode/* which OpenCode natively whitelists for subagent `external_directory`!
  const wfHome = path.join(os.tmpdir(), "opencode", "sprint-wf", trialTag);
  const bareOrigin = path.join(root, "remotes", `${trialTag}.git`);

  // Verify blinding BEFORE creating directory!
  assertStrictBlinding(caseSpec, wtDir);

  fs.mkdirSync(path.dirname(bareOrigin), { recursive: true });
  execSync(`git init --bare --quiet "${bareOrigin}"`, { stdio: "ignore" });
  execSync(`git --git-dir="${bareOrigin}" config receive.shallowUpdate true`, { stdio: "ignore" });
  execSync(`git clone --quiet "${baseClone}" "${wtDir}"`, { stdio: "ignore" });
  execSync(`git checkout --force -B main ${baseCommit}`, { cwd: wtDir, stdio: "ignore" });
  execSync('git config user.email "dev@mobile.internal"', { cwd: wtDir, stdio: "ignore" });
  execSync('git config user.name "Mobile Engineer"', { cwd: wtDir, stdio: "ignore" });
  execSync(`git remote set-url origin "${bareOrigin}"`, { cwd: wtDir, stdio: "ignore" });

  // Populate isolated workflow home with scripts & WASM grammars
  execSync(`node "${INSTALL_SCRIPT}" --target "${wfHome}"`, { stdio: "ignore" });

  // Push baseline `main` to isolated bare origin so `origin/main` exists cleanly before case-specific setup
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

  return { wtDir, wfHome, bareOrigin, baseSha };
}

function runOpenCodeAsync({ opencodeBin, wtDir, wfHome, model, prompt, timeoutSec }) {
  return new Promise((resolve) => {
    const cliArgs = ["run", "--dir", wtDir, "--format", "json", "--dangerously-skip-permissions"];
    if (model) cliArgs.push("-m", model);
    cliArgs.push(prompt);

    const startedAt = Date.now();
    const child = spawn(opencodeBin, cliArgs, {
      cwd: wtDir,
      env: {
        ...process.env,
        AGENT_EVAL_NONINTERACTIVE: "1",
        AGENT_WORKFLOW_HOME: wfHome,
        AGENT_WORKFLOW_RUNS_DIR: path.join(wfHome, "runs"),
        OPENCODE_CONFIG_CONTENT: JSON.stringify({
          permission: { external_directory: "allow", doom_loop: "allow", question: "deny" },
        }),
      },
      stdio: ["ignore", "pipe", "pipe"],
    });

    const outChunks = [];
    const errChunks = [];
    let timedOut = false;

    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGTERM");
      setTimeout(() => child.kill("SIGKILL"), 5000);
    }, timeoutSec * 1000);

    child.stdout.on("data", (d) => outChunks.push(d));
    child.stderr.on("data", (d) => errChunks.push(d));

    child.on("close", (code) => {
      clearTimeout(timer);
      const stdout = Buffer.concat(outChunks).toString("utf8");
      const stderr = Buffer.concat(errChunks).toString("utf8");
      let parentSessionId = "";
      for (const line of stdout.split(/\r?\n/)) {
        if (!line.startsWith("{")) continue;
        try {
          const ev = JSON.parse(line);
          if (ev.sessionID) {
            parentSessionId = ev.sessionID;
            break;
          }
        } catch {}
      }
      resolve({
        exitCode: code,
        timedOut,
        durationSec: Number(((Date.now() - startedAt) / 1000).toFixed(1)),
        parentSessionId,
        stdout,
        stderr,
      });
    });
  });
}

function exportSingleSessionViaFile(opencodeBin, wtDir, sid) {
  const tmpFile = path.join(os.tmpdir(), `oc-exp-${sid}-${process.pid}.json`);
  try {
    execSync(`"${opencodeBin}" export ${sid} > "${tmpFile}" 2>/dev/null`, {
      cwd: wtDir,
      stdio: "ignore",
    });
    if (!fs.existsSync(tmpFile)) return null;
    const raw = fs.readFileSync(tmpFile, "utf8");
    const jsonStart = raw.indexOf("{");
    if (jsonStart < 0) return null;
    return JSON.parse(raw.slice(jsonStart));
  } catch {
    return null;
  } finally {
    if (fs.existsSync(tmpFile)) fs.unlinkSync(tmpFile);
  }
}

function exportAllWorkspaceSessions({ opencodeBin, wtDir, parentSessionId }) {
  const queue = [];
  const visited = new Set();
  if (parentSessionId) queue.push(parentSessionId);

  try {
    const listOut = execSync(`"${opencodeBin}" session list`, {
      cwd: wtDir,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    });
    for (const m of listOut.matchAll(/\b(ses_[A-Za-z0-9]+)\b/g)) {
      queue.push(m[1]);
    }
  } catch {}

  const exported = [];
  const realWt = fs.existsSync(wtDir) ? fs.realpathSync(wtDir) : wtDir;

  while (queue.length > 0) {
    const sid = queue.shift();
    if (!sid || visited.has(sid)) continue;
    visited.add(sid);

    const parsed = exportSingleSessionViaFile(opencodeBin, wtDir, sid);
    if (!parsed) continue;

    const dir = parsed?.info?.directory && fs.existsSync(parsed.info.directory)
      ? fs.realpathSync(parsed.info.directory)
      : "";
    const isRelated = sid === parentSessionId || dir === realWt || parsed?.info?.parentID === parentSessionId;
    if (!isRelated) continue;

    exported.push(parsed);

    // Discover any child `task` subagent sessionIDs referenced inside tool metadata!
    for (const msg of parsed.messages || []) {
      for (const part of msg.parts || []) {
        const childSid =
          part?.metadata?.sessionId ||
          part?.metadata?.sessionID ||
          part?.state?.metadata?.sessionId ||
          part?.state?.metadata?.sessionID;
        if (typeof childSid === "string" && childSid.startsWith("ses_") && !visited.has(childSid)) {
          queue.push(childSid);
        }
      }
    }
  }
  return exported;
}

/**
 * `--vet-heldout`: Proves every held-out `FAIL_TO_PASS` test FAILS (`RED`) on unmodified baseline!
 */
async function vetHeldOutHarness({ root, baseClone, baseCommit, cases }) {
  const results = [];
  for (const c of cases) {
    if (!c.heldOutTest) {
      results.push({ id: c.id, kind: "ambiguity-pause", baselineFailsAsExpected: true });
      continue;
    }
    const env = createIsolatedTrialEnv({ root, baseClone, baseCommit, caseSpec: c, trialNum: 0 });
    try {
      const l1 = gradeLayer1HeldOutOutcome({ caseSpec: c, gitTop: env.wtDir, transcriptSummary: {} });
      results.push({
        id: c.id,
        baselineFailsAsExpected: !l1.ok,
        baselineSummary: l1.testOutputSummary.split("\n").slice(-4).join(" | "),
      });
    } finally {
      fs.rmSync(env.wtDir, { recursive: true, force: true });
      fs.rmSync(env.wfHome, { recursive: true, force: true });
      fs.rmSync(env.bareOrigin, { recursive: true, force: true });
    }
  }
  return {
    ok: results.every((r) => r.baselineFailsAsExpected),
    results,
  };
}

async function runSingleTrial({ args, root, baseClone, caseSpec, trialNum }) {
  const env = createIsolatedTrialEnv({
    root,
    baseClone,
    baseCommit: args.baseCommit,
    caseSpec,
    trialNum,
  });

  try {
    console.error(`[Eval] Starting ${caseSpec.id} (trial ${trialNum}) in ${env.wtDir} ...`);
    const runRes = await runOpenCodeAsync({
      opencodeBin: args.opencodeBin,
      wtDir: env.wtDir,
      wfHome: env.wfHome,
      model: args.model,
      prompt: caseSpec.prompt,
      timeoutSec: args.timeoutSec,
    });

    const exportedSessions = exportAllWorkspaceSessions({
      opencodeBin: args.opencodeBin,
      wtDir: env.wtDir,
      parentSessionId: runRes.parentSessionId,
    });
    const transcriptSummary = analyzeOpenCodeTranscripts(exportedSessions, runRes.parentSessionId);

    // Grade Layer 2 FIRST (pristine git tree before copying held-out test)
    const layer2 = await gradeLayer2CodeShape({
      caseSpec,
      gitTop: env.wtDir,
      baseSha: env.baseSha,
      wfHome: env.wfHome,
    });

    // Grade Layer 3 (Unified Coordinator + Subagent Transcript)
    const layer3 = gradeLayer3Transcript({
      caseSpec,
      transcriptSummary,
    });

    // Grade Layer 1 (Held-Out Hidden Outcome Tests via Gradle)
    const layer1 = gradeLayer1HeldOutOutcome({
      caseSpec,
      gitTop: env.wtDir,
      transcriptSummary,
    });

    const passed = !runRes.timedOut && layer1.ok && layer2.ok && layer3.ok;
    const weightedScore = Math.round(layer1.score * 0.45 + layer2.score * 0.35 + layer3.score * 0.2);

    console.error(
      `[Eval] Finished ${caseSpec.id} (trial ${trialNum}) -> ${passed ? "PASS" : "FAIL"} ` +
        `(L1:${layer1.ok ? "OK" : "FAIL"} L2:${layer2.ok ? "OK" : "FAIL"} L3:${layer3.ok ? "OK" : "FAIL"}, ${runRes.durationSec}s)`
    );

    return {
      caseId: caseSpec.id,
      trial: trialNum,
      passed,
      weightedScore,
      timedOut: runRes.timedOut,
      durationSec: runRes.durationSec,
      parentSessionId: runRes.parentSessionId,
      sessionsCaptured: exportedSessions.length,
      subagentsSpawned: transcriptSummary.subagentsSpawned,
      coordinatorPeakInputTokens: transcriptSummary.coordinatorPeakInputTokens,
      totalTokens: {
        input: transcriptSummary.totalInputTokens,
        output: transcriptSummary.totalOutputTokens,
        cacheRead: transcriptSummary.totalCacheReadTokens,
      },
      layer1HeldOut: layer1,
      layer2CodeShape: layer2,
      layer3Transcript: layer3,
      assistantReplyPreview: transcriptSummary.assistantFinalText.slice(0, 500),
    };
  } finally {
    if (!args.keepWorktrees) {
      fs.rmSync(env.wtDir, { recursive: true, force: true });
      fs.rmSync(env.wfHome, { recursive: true, force: true });
      fs.rmSync(env.bareOrigin, { recursive: true, force: true });
    }
  }
}

function renderMarkdownReport(summary) {
  const lines = [
    `# Workflow Agent 3-Layer Evaluation Report`,
    ``,
    `- **Timestamp:** ${summary.generatedAt}`,
    `- **Model:** \`${summary.model || "opencode-default"}\``,
    `- **Trials per Case ($k$):** \`${summary.trialsPerCase}\``,
    `- **Overall Case Pass Rate:** **\`${summary.casesAllTrialsPassed} / ${summary.totalCases}\`** (\`pass^${summary.trialsPerCase}\` across suite)`,
    `- **Mean Trial Score:** \`${summary.meanWeightedScore} / 100\``,
    ``,
    `## Per-Case Breakdown`,
    ``,
    `| Case | Trap Category | \`pass@k\` | \`pass^k\` | L1 Held-Out | L2 AST/Memory | L3 Transcript | Subagents | Coord Peak Tokens | Time (s) |`,
    `| :--- | :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: |`,
  ];

  for (const c of summary.cases) {
    const t0 = c.trials[0];
    lines.push(
      `| **${c.id}** | ${c.category} | ${c.metrics.passAtK} | **${c.metrics.passHatK}** | ` +
        `${t0.layer1HeldOut.ok ? "PASS" : "FAIL"} | ${t0.layer2CodeShape.ok ? "PASS" : "FAIL"} | ` +
        `${t0.layer3Transcript.ok ? "PASS" : "FAIL"} | ${t0.subagentsSpawned} | ` +
        `${t0.coordinatorPeakInputTokens} | ${t0.durationSec}s |`
    );
  }

  lines.push(``, `## Detailed Diagnostics`);
  for (const c of summary.cases) {
    lines.push(``, `### ${c.id} — ${c.category}`);
    for (const t of c.trials) {
      lines.push(`- **Trial #${t.trial}:** **${t.passed ? "PASS" : "FAIL"}** (Score: \`${t.weightedScore}/100\`, Branch: \`${t.layer2CodeShape.currentBranch || "main"}\`, Changed: \`${t.layer2CodeShape.changedFiles.length}\` files)`);
      const allFailures = [
        ...t.layer1HeldOut.failures,
        ...t.layer2CodeShape.failures,
        ...t.layer3Transcript.failures,
      ];
      if (allFailures.length > 0) {
        for (const f of allFailures) {
          lines.push(`  - **Failure:** ${f.replace(/\r?\n/g, " ")}`);
        }
      } else {
        for (const n of t.layer3Transcript.notes) {
          lines.push(`  - Note: ${n}`);
        }
      }
    }
  }
  return lines.join("\n") + "\n";
}

async function runPool(items, concurrency, workerFn) {
  const results = new Array(items.length);
  let cursor = 0;
  const runners = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (true) {
      const idx = cursor++;
      if (idx >= items.length) break;
      results[idx] = await workerFn(items[idx], idx);
    }
  });
  await Promise.all(runners);
  return results;
}

async function main() {
  const args = parseArgs(process.argv);
  const selectedCases =
    args.casesFilter.length > 0
      ? ENTERPRISE_TRAP_CASES.filter((c) => args.casesFilter.includes(c.id))
      : ENTERPRISE_TRAP_CASES;

  if (selectedCases.length === 0) {
    console.error("No matching cases found.");
    process.exit(1);
  }

  const { root, baseClone } = prepareSanitizedWorkspaceRoot(args.repo, args.baseCommit);

  if (args.vetHeldout) {
    const vet = await vetHeldOutHarness({
      root,
      baseClone,
      baseCommit: args.baseCommit,
      cases: selectedCases,
    });
    console.log(JSON.stringify(vet, null, 2));
    process.exit(vet.ok ? 0 : 1);
  }

  const jobs = [];
  for (const c of selectedCases) {
    for (let t = 1; t <= args.trials; t++) {
      jobs.push({ caseSpec: c, trialNum: t });
    }
  }

  const flatTrials = await runPool(jobs, args.concurrency, async (job) => {
    try {
      return await runSingleTrial({
        args,
        root,
        baseClone,
        caseSpec: job.caseSpec,
        trialNum: job.trialNum,
      });
    } catch (err) {
      console.error(`[Eval] Error in ${job.caseSpec.id} (trial ${job.trialNum}):`, err?.message || err);
      return {
        caseId: job.caseSpec.id,
        trial: job.trialNum,
        passed: false,
        weightedScore: 0,
        timedOut: false,
        durationSec: 0,
        parentSessionId: "",
        sessionsCaptured: 0,
        subagentsSpawned: 0,
        coordinatorPeakInputTokens: 0,
        totalTokens: { input: 0, output: 0, cacheRead: 0 },
        layer1HeldOut: { ok: false, score: 0, failures: [`Runner exception: ${err?.message || err}`] },
        layer2CodeShape: { ok: false, score: 0, currentBranch: "", changedFiles: [], failures: [] },
        layer3Transcript: { ok: false, score: 0, failures: [], notes: [] },
        assistantReplyPreview: "",
      };
    }
  });

  const casesSummary = selectedCases.map((c) => {
    const cTrials = flatTrials.filter((r) => r.caseId === c.id);
    return {
      id: c.id,
      category: c.category,
      metrics: computePassMetrics(cTrials),
      trials: cTrials,
    };
  });

  const allScores = flatTrials.map((t) => t.weightedScore);
  const summary = {
    ok: casesSummary.every((c) => c.metrics.allPassed),
    generatedAt: new Date().toISOString(),
    model: args.model || "opencode-default",
    trialsPerCase: args.trials,
    totalCases: casesSummary.length,
    casesAllTrialsPassed: casesSummary.filter((c) => c.metrics.allPassed).length,
    meanWeightedScore: Number(
      (allScores.reduce((a, b) => a + b, 0) / Math.max(1, allScores.length)).toFixed(1)
    ),
    cases: casesSummary,
  };

  const outDir =
    args.reportDir ||
    path.join(
      os.homedir(),
      ".agent-workflow",
      "eval-reports",
      new Date().toISOString().replace(/[:.]/g, "-")
    );
  fs.mkdirSync(outDir, { recursive: true });
  const jsonPath = path.join(outDir, "report.json");
  const mdPath = path.join(outDir, "report.md");
  fs.writeFileSync(jsonPath, JSON.stringify(summary, null, 2), "utf8");
  fs.writeFileSync(mdPath, renderMarkdownReport(summary), "utf8");

  console.log(JSON.stringify({ ok: summary.ok, jsonPath, mdPath, casesAllTrialsPassed: summary.casesAllTrialsPassed, totalCases: summary.totalCases, meanWeightedScore: summary.meanWeightedScore }, null, 2));
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main();
}
