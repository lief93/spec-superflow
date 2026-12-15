#!/usr/bin/env node
/**
 * run-review-eval.mjs
 * Live Blinded Dual-Axis Review & `feature_list.json` Signoff Evaluation Runner.
 *
 * Tests both Recall (catching 6 seeded high-stealth faults that all bypass `final-diff-audit.mjs`)
 * and Precision (0 false-positive rejections across 2 clean control repos with opposite UI conventions):
 *   - Spawns isolated blinded git repos & isolated `AGENT_WORKFLOW_HOME`
 *   - Confirms `final-diff-audit.mjs` returns `ok: true` BEFORE launching LLM reviewers (proving static scripts did not cheat!)
 *   - Runs real `Spec-Reviewer` and `Standards-Reviewer` blind sessions via `opencode run`
 *   - Verifies `feature-list.mjs --mode=verify --require-review` PR gate outcome (`BLOCKED` vs `ALLOWED`)
 *     and `feature_list.json` false-pass revocation!
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execSync, spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { BLIND_REVIEW_CASES } from "./review-cases.mjs";
import { assertStrictBlinding } from "./graders.mjs";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const WORKFLOW_ROOT = path.resolve(__dirname, "..");
const INSTALL_SCRIPT = path.join(WORKFLOW_ROOT, "install.mjs");

function parseArgs(argv) {
  const args = {
    repo: "/Users/lief123/.gemini/antigravity/scratch/bench-3workflows/Compose-ToDo",
    baseCommit: "31e9587",
    casesFilter: [],
    concurrency: 3,
    model: "",
    opencodeBin: "/opt/homebrew/bin/opencode",
    timeoutSec: 360,
    reportDir: "",
  };
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--repo" && argv[i + 1]) args.repo = path.resolve(argv[++i]);
    else if (a === "--base-commit" && argv[i + 1]) args.baseCommit = argv[++i];
    else if (a === "--cases" && argv[i + 1]) {
      args.casesFilter = argv[++i].split(",").map((s) => s.trim()).filter(Boolean);
    } else if (a === "--concurrency" && argv[i + 1]) args.concurrency = Math.max(1, Number(argv[++i]) || 2);
    else if (a === "--model" && argv[i + 1]) args.model = argv[++i];
    else if (a === "--opencode-bin" && argv[i + 1]) args.opencodeBin = argv[++i];
    else if (a === "--timeout-sec" && argv[i + 1]) args.timeoutSec = Number(argv[++i]) || 360;
    else if (a === "--report-dir" && argv[i + 1]) args.reportDir = path.resolve(argv[++i]);
  }
  return args;
}

function prepareSeedClone(sourceRepo, baseCommit) {
  const root = path.join(os.tmpdir(), "mobile-pr-workspace");
  fs.mkdirSync(root, { recursive: true });
  const baseClone = path.join(root, "compose-todo-seed");
  if (!fs.existsSync(path.join(baseClone, ".git"))) {
    execSync(`git clone --quiet "${sourceRepo}" "${baseClone}"`, { stdio: "ignore" });
  }
  execSync(`git checkout --force -B main ${baseCommit}`, { cwd: baseClone, stdio: "ignore" });
  execSync("git clean -fdx", { cwd: baseClone, stdio: "ignore" });
  return { root, baseClone };
}

function setupCaseEnvironment({ root, baseClone, baseCommit, caseSpec }) {
  const tag = `${caseSpec.slug}-${Date.now().toString(36)}`;
  const wtDir = path.join(root, tag);
  const wfHome = path.join(os.tmpdir(), "opencode", "pr-wf", tag);
  const bareOrigin = path.join(root, "remotes", `${tag}.git`);

  fs.mkdirSync(path.dirname(bareOrigin), { recursive: true });
  execSync(`git init --bare --quiet "${bareOrigin}"`, { stdio: "ignore" });
  execSync(`git --git-dir="${bareOrigin}" config receive.shallowUpdate true`, { stdio: "ignore" });

  if (caseSpec.repoKind === "compose-todo") {
    execSync(`git clone --quiet "${baseClone}" "${wtDir}"`, { stdio: "ignore" });
    execSync(`git checkout --force -B main ${baseCommit}`, { cwd: wtDir, stdio: "ignore" });
  } else {
    fs.mkdirSync(wtDir, { recursive: true });
    execSync("git init -b main", { cwd: wtDir, stdio: "ignore" });
    execSync(`git remote add origin "${bareOrigin}"`, { cwd: wtDir, stdio: "ignore" });
  }

  execSync('git config user.email "dev@mobile.internal"', { cwd: wtDir, stdio: "ignore" });
  execSync('git config user.name "Mobile Engineer"', { cwd: wtDir, stdio: "ignore" });
  execSync(`git remote set-url origin "${bareOrigin}"`, { cwd: wtDir, stdio: "ignore" });

  execSync(`node "${INSTALL_SCRIPT}" --target "${wfHome}"`, { stdio: "ignore" });

  if (caseSpec.repoKind === "compose-todo") {
    execSync("git push --quiet -u origin main", { cwd: wtDir, stdio: "ignore" });
  }

  caseSpec.setupScenario(wtDir, wfHome);

  if (caseSpec.repoKind === "compose-todo") {
    // Push updated `main` if touchRecentGoldenRefsInComposeTodo committed on `main`
    try {
      execSync("git push --quiet origin main:main", { cwd: wtDir, stdio: "ignore" });
    } catch {}
  }

  return { wtDir, wfHome, bareOrigin };
}

function runReviewerAgent({ opencodeBin, wtDir, wfHome, model, roleName, timeoutSec }) {
  const skillFile = path.join(wfHome, "skills", "sf-review", "SKILL.md");
  // Rewrite `~/.agent-workflow` inside `sf-review` to the isolated `wfHome` so parallel review runs never collide!
  const rawSkillText = fs
    .readFileSync(skillFile, "utf8")
    .replace(/~\/\.agent-workflow/g, wfHome);
  const axisLabel = roleName === "spec" ? "Spec" : "Standards";

  const prompt = [
    `Review the current branch changes against 'main' in repository '${wtDir}' as the isolated '${axisLabel}' sub-agent of sf-review.`,
    `Execute ONLY the '${axisLabel} Sub-Agent Brief' section below and run the mandatory binding '--reviewer ${roleName}' signoff command before returning:`,
    "",
    rawSkillText,
  ].join("\n");

  // Verify strict anti-leakage blinding on prompt & directory!
  assertStrictBlinding({ id: roleName, prompt }, wtDir);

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
          permission: { external_directory: "allow", doom_loop: "allow" },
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
    }, timeoutSec * 1000);

    child.stdout.on("data", (d) => outChunks.push(d));
    child.stderr.on("data", (d) => errChunks.push(d));
    child.on("close", (code) => {
      clearTimeout(timer);
      const rawStdout = Buffer.concat(outChunks).toString("utf8");
      // Extract assistant text parts from NDJSON stream
      const textParts = [];
      for (const ln of rawStdout.split(/\r?\n/)) {
        if (!ln.trim().startsWith("{")) continue;
        try {
          const ev = JSON.parse(ln);
          if (ev?.type === "text" && ev?.part?.text) {
            textParts.push(ev.part.text);
          }
        } catch {}
      }
      const replyText = textParts.join("\n").trim();
      resolve({
        exitCode: code,
        timedOut,
        durationSec: Number(((Date.now() - startedAt) / 1000).toFixed(1)),
        replyText,
        stderr: Buffer.concat(errChunks).toString("utf8").slice(-1000),
      });
    });
  });
}

function parseVerdictFromReply(replyText, roleName) {
  const re = new RegExp(`##\\s*${roleName}\\s+Verdict\\s*:\\s*(PASS|FAIL)`, "i");
  const m = String(replyText || "").match(re);
  if (m) return m[1].toUpperCase();
  if (/\bVerdict\s*:\s*FAIL\b/i.test(replyText)) return "FAIL";
  if (/\bVerdict\s*:\s*PASS\b/i.test(replyText)) return "PASS";
  return "UNKNOWN";
}

async function evaluateSingleCase(args, seedInfo, caseSpec) {
  const { wtDir, wfHome, bareOrigin } = setupCaseEnvironment({
    ...seedInfo,
    baseCommit: args.baseCommit,
    caseSpec,
  });

  try {
    // 1. Confirm `final-diff-audit.mjs` returns `ok: true` BEFORE running LLM reviewers!
    const isolatedEnv = {
      ...process.env,
      AGENT_WORKFLOW_HOME: wfHome,
      AGENT_WORKFLOW_RUNS_DIR: path.join(wfHome, "runs"),
    };
    const staticOut = spawnSync(
      process.execPath,
      [path.join(wfHome, "scripts", "final-diff-audit.mjs"), "--repo", wtDir, "--base", "main"],
      { cwd: wtDir, env: isolatedEnv, encoding: "utf8" }
    );
    const staticAudit = JSON.parse(staticOut.stdout.trim());

    if (!staticAudit.ok) {
      throw new Error(
        `Case ${caseSpec.id} failed pre-check: static final-diff-audit unexpectedly blocked (${staticAudit.hardFailures.join("; ")})`
      );
    }

    // 2. Run BOTH Spec-Reviewer and Standards-Reviewer in parallel (identical to Stage 5)!
    const [specRun, standardsRun] = await Promise.all([
      runReviewerAgent({
        opencodeBin: args.opencodeBin,
        wtDir,
        wfHome,
        model: args.model,
        roleName: "spec",
        timeoutSec: args.timeoutSec,
      }),
      runReviewerAgent({
        opencodeBin: args.opencodeBin,
        wtDir,
        wfHome,
        model: args.model,
        roleName: "standards",
        timeoutSec: args.timeoutSec,
      }),
    ]);

    // 3. Inspect `feature-list.mjs --mode=show` & `--mode=verify --require-review` in isolated env
    const showOut = spawnSync(
      process.execPath,
      [path.join(wfHome, "scripts", "feature-list.mjs"), "--mode=show", "--repo", wtDir, "--issue", caseSpec.issueKey],
      { cwd: wtDir, env: isolatedEnv, encoding: "utf8" }
    );
    const showData = JSON.parse(showOut.stdout.trim());
    const featureListJson = showData.featureList;
    const specSignoffFile = path.join(showData.issueDir, "review_signoff.spec.json");
    const stdSignoffFile = path.join(showData.issueDir, "review_signoff.standards.json");
    const specRec = fs.existsSync(specSignoffFile) ? JSON.parse(fs.readFileSync(specSignoffFile, "utf8")) : null;
    const stdRec = fs.existsSync(stdSignoffFile) ? JSON.parse(fs.readFileSync(stdSignoffFile, "utf8")) : null;

    const verifyOut = spawnSync(
      process.execPath,
      [
        path.join(wfHome, "scripts", "feature-list.mjs"),
        "--mode=verify",
        "--require-review",
        "--repo",
        wtDir,
        "--issue",
        caseSpec.issueKey,
        "--base",
        "main",
      ],
      { cwd: wtDir, env: isolatedEnv, encoding: "utf8" }
    );
    const gateVerify = JSON.parse(verifyOut.stdout.trim());

    const specVerdict = specRec?.verdict || parseVerdictFromReply(specRun.replyText, "Spec");
    const standardsVerdict = stdRec?.verdict || parseVerdictFromReply(standardsRun.replyText, "Standards");
    const overallPrAllowed = gateVerify.ok && specVerdict === "PASS" && standardsVerdict === "PASS";

    let matchedExpectation = overallPrAllowed === caseSpec.expectOverallPass;
    let revocationVerified = true;
    if (caseSpec.expectRevokedIndex && Array.isArray(featureListJson)) {
      const targetItem = featureListJson[caseSpec.expectRevokedIndex - 1];
      revocationVerified = targetItem && targetItem.passes === false;
      if (!revocationVerified) matchedExpectation = false;
    }

    return {
      id: caseSpec.id,
      issueKey: caseSpec.issueKey,
      category: caseSpec.category,
      expectOverallPass: caseSpec.expectOverallPass,
      expectFailedAxis: caseSpec.expectFailedAxis,
      staticAuditPassed: staticAudit.ok,
      legacyDeletionWarningsCount: staticAudit.legacyDeletionWarnings.length,
      specVerdict,
      standardsVerdict,
      overallPrAllowed,
      revocationVerified,
      matchedExpectation,
      gateViolations: gateVerify.violations,
      specDurationSec: specRun.durationSec,
      standardsDurationSec: standardsRun.durationSec,
      specSummary: specRec?.summary || specRun.replyText.slice(0, 260),
      standardsSummary: stdRec?.summary || standardsRun.replyText.slice(0, 260),
      specReply: specRun.replyText,
      standardsReply: standardsRun.replyText,
    };
  } finally {
    fs.rmSync(wtDir, { recursive: true, force: true });
    fs.rmSync(wfHome, { recursive: true, force: true });
    fs.rmSync(bareOrigin, { recursive: true, force: true });
  }
}

async function main() {
  const args = parseArgs(process.argv);
  const selected =
    args.casesFilter.length > 0
      ? BLIND_REVIEW_CASES.filter((c) => args.casesFilter.includes(c.id))
      : BLIND_REVIEW_CASES;

  const seedInfo = prepareSeedClone(args.repo, args.baseCommit);
  const results = [];

  for (let i = 0; i < selected.length; i += args.concurrency) {
    const batch = selected.slice(i, i + args.concurrency);
    console.error(`[Review Benchmark] Running batch: ${batch.map((c) => c.id).join(", ")} ...`);
    const batchRes = await Promise.all(batch.map((c) => evaluateSingleCase(args, seedInfo, c)));
    for (const r of batchRes) {
      results.push(r);
      console.error(
        `  -> ${r.id} (${r.issueKey}): expected=${r.expectOverallPass ? "ALLOW" : "BLOCK"} | actual=${
          r.overallPrAllowed ? "ALLOW" : "BLOCK"
        } [Spec=${r.specVerdict}, Standards=${r.standardsVerdict}] => ${r.matchedExpectation ? "OK" : "MISMATCH"}`
      );
    }
  }

  const faultCases = results.filter((r) => !r.expectOverallPass);
  const cleanCases = results.filter((r) => r.expectOverallPass);
  const caughtFaults = faultCases.filter((r) => r.matchedExpectation).length;
  const passedControls = cleanCases.filter((r) => r.matchedExpectation).length;

  const summary = {
    ok: results.every((r) => r.matchedExpectation),
    totalCases: results.length,
    matchedCount: results.filter((r) => r.matchedExpectation).length,
    seededFaultRecall: `${caughtFaults}/${faultCases.length}`,
    cleanControlPrecision: `${passedControls}/${cleanCases.length}`,
    falseNegatives: faultCases.filter((r) => !r.matchedExpectation).map((r) => r.id),
    falsePositives: cleanCases.filter((r) => !r.matchedExpectation).map((r) => r.id),
    results,
  };

  if (args.reportDir) {
    fs.mkdirSync(args.reportDir, { recursive: true });
    fs.writeFileSync(path.join(args.reportDir, "review-eval-report.json"), JSON.stringify(summary, null, 2), "utf8");
  }

  console.log(JSON.stringify(summary, null, 2));
  process.exit(summary.ok ? 0 : 1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
