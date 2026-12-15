import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execSync, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

import { isTestFile, isSourceFile } from "../scripts/file-classify.mjs";
import { evaluatePreCommitGates } from "../scripts/vscode-hook-runner.mjs";
import { runFinalDiffAudit } from "../scripts/final-diff-audit.mjs";
import http from "node:http";
import { spawn } from "node:child_process";
import {
  computeWorkspaceRunRoot,
  getRecordedBaseBranch,
  resolveBaseBranchForTicket,
  advanceBatchQueue,
  parseFigmaUrl,
  inspectFigmaTargets,
} from "../scripts/jira-fetch.mjs";
import {
  parseGitHubRemote,
  resolveGitHubApiBase,
  inspectUpstreamBaseSync,
  publishPullRequest,
  stageScreenshotsToOrphanBranch,
} from "../scripts/open-pr.mjs";
import {
  MAX_INDEX_LINES,
  MAX_INDEX_BYTES,
  rememberMemory,
  recallSession,
  recallForPrompt,
  checkFileAccess,
  recallForCompaction,
  auditDiffAgainstMemory,
  resolveProjectSlug,
  checkDestructiveCommandOrLock,
  compactBuildOutput,
  runSingleFileRepoLinter,
  markBugRedRequiredIfBugPrompt,
  recordBugRedTestResult,
} from "../scripts/memory-engine.mjs";
import {
  initFeatureList,
  markFeaturePassed,
  recordReviewVerdict,
  verifyFeatureList,
} from "../scripts/feature-list.mjs";
import { EnterpriseWorkflowPlugin } from "../plugins/opencode/enterprise-workflow.js";
import {
  assertStrictBlinding,
  gradeLayer2CodeShape,
  analyzeOpenCodeTranscripts,
  gradeLayer3Transcript,
  computePassMetrics,
} from "../eval/graders.mjs";
import { ENTERPRISE_TRAP_CASES } from "../eval/cases.mjs";
import { detectAndroidNamespace } from "../scripts/legacy-compose-snapshot.mjs";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const WORKFLOW_ROOT = path.resolve(__dirname, "..");
const HOOK_SCRIPT = path.join(WORKFLOW_ROOT, "scripts", "vscode-hook-runner.mjs");
const INSTALL_SCRIPT = path.join(WORKFLOW_ROOT, "install.mjs");

function makeTempGitRepo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ewf-test-repo-"));
  execSync("git init -b main", { cwd: dir, stdio: "ignore" });
  execSync('git config user.email "dev@example.com"', { cwd: dir, stdio: "ignore" });
  execSync('git config user.name "Senior Dev"', { cwd: dir, stdio: "ignore" });
  return dir;
}

function commitWithDate(cwd, message, isoDate) {
  execSync("git add -A", { cwd, stdio: "ignore" });
  execSync(`git commit -m "${message}"`, {
    cwd,
    stdio: "ignore",
    env: { ...process.env, GIT_AUTHOR_DATE: isoDate, GIT_COMMITTER_DATE: isoDate },
  });
}

test("1. file-classify separates source vs test vs config files across languages (Kotlin, ArkTS/ohosTest/.json5, Python, Go)", () => {
  // HarmonyOS ArkTS source vs ohosTest vs .json5 manifests
  assert.equal(isSourceFile("entry/src/main/ets/pages/BillDetailPage.ets"), true);
  assert.equal(isTestFile("entry/src/main/ets/pages/BillDetailPage.ets"), false);
  assert.equal(isTestFile("entry/src/ohosTest/ets/test/Ability.test.ets"), true);
  assert.equal(isTestFile("entry/src/test/List.test.ets"), true);
  assert.equal(isSourceFile("entry/src/main/module.json5"), false);
  assert.equal(isSourceFile("build-profile.json5"), false);
  assert.equal(isSourceFile("oh-package.json5"), false);
  assert.equal(isSourceFile("entry/src/main/resources/rawfile/bill_mock.json"), false);

  // Kotlin / JVM / Android
  assert.equal(isSourceFile("src/main/payment/ModernQuotaViewModel.kt"), true);
  assert.equal(isTestFile("src/test/payment/ModernQuotaViewModelTest.kt"), true);
  assert.equal(isTestFile("src/androidTest/payment/QuotaScreenUiTest.kt"), true);

  // Python & Go & TypeScript
  assert.equal(isSourceFile("services/billing/invoice.py"), true);
  assert.equal(isTestFile("services/billing/tests/test_invoice.py"), true);
  assert.equal(isSourceFile("pkg/ledger/entry.go"), true);
  assert.equal(isTestFile("pkg/ledger/entry_test.go"), true);
  assert.equal(isTestFile("web/src/components/Card.spec.tsx"), true);
});

test("2. Stateless pre-commit gate (vscode-hook-runner) rejects debug/backdoor markers, allows >400-line cohesive additions, and permits intermediate sf-sequence commits without stateful file locks", async () => {
  const repo = makeTempGitRepo();
  const wfHome = fs.mkdtempSync(path.join(os.tmpdir(), "ewf-precommit-"));
  const prevWf = process.env.AGENT_WORKFLOW_HOME;
  process.env.AGENT_WORKFLOW_HOME = wfHome;
  try {
    fs.mkdirSync(path.join(repo, "src/main/payment"), { recursive: true });
    const legacyLines = [
      "package com.app.payment",
      "class LegacyPaymentManager {",
      "  fun existingBigMethod(a: Int): Int {",
    ];
    for (let i = 1; i <= 405; i++) legacyLines.push(`    val v${i} = a + ${i}`);
    legacyLines.push("    return a", "  }", "}");
    const legacyFile = path.join(repo, "src/main/payment/LegacyPaymentManager.kt");
    fs.writeFileSync(legacyFile, legacyLines.join("\n"));
    commitWithDate(repo, "init legacy", "2026-01-10T10:00:00Z");

    // Record a companion rule requiring *Test.kt before final PR
    rememberMemory({
      repo,
      scope: "project",
      id: "payment-requires-test",
      title: "Payment changes require companion unit tests before PR",
      enforcement: "require-companion",
      paths: ["**/payment/*.kt"],
      companionPaths: ["**/payment/*Test.kt"],
      body: "Ensure unit tests accompany payment changes.",
    });

    // 1. Test-only backdoor / debug probe on new `+` lines blocks `git commit`
    fs.writeFileSync(
      legacyFile,
      legacyLines
        .slice(0, -1)
        .concat(["  @VisibleForTesting fun exposeSecret() = 1", '  val probe = "[DEBUG-123]"', "}"])
        .join("\n")
    );
    const blockedCommit = await evaluatePreCommitGates({
      repoDir: repo,
      commandLine: 'git commit -m "wip"',
    });
    assert.equal(blockedCommit.blocked, true);
    assert.match(blockedCommit.reason, /\[Test Backdoor Forbidden\]/);
    assert.match(blockedCommit.reason, /\[Debug Probe Leftover\]/);

    // 2. Cohesive +50-line addition inside a >400-line file is ALLOWED as an intermediate `sf-sequence` commit
    //    even before the companion test commit lands (zero stateful file lock needed!)
    const cohesiveAddition = ["  fun handleNewAction(a: Int, b: Int, c: Int, d: Int, e: Int): Int {"];
    for (let k = 1; k <= 48; k++) cohesiveAddition.push(`    val step${k} = a + b + c + d + e + ${k}`);
    cohesiveAddition.push("    return a", "  }", "}");
    fs.writeFileSync(legacyFile, legacyLines.slice(0, -1).concat(cohesiveAddition).join("\n"));

    const allowedIntermediateCommit = await evaluatePreCommitGates({
      repoDir: repo,
      commandLine: 'git commit -m "feat(payment): scaffold action handler"',
    });
    assert.equal(allowedIntermediateCommit.blocked, false);

    // While final pre-PR `runFinalDiffAudit` still catches missing companion test until the test commit lands!
    const prePrBeforeTest = await runFinalDiffAudit({ repo, base: "main" });
    assert.equal(prePrBeforeTest.ok, false);
    assert.match(prePrBeforeTest.hardFailures.join("\n"), /MEMORY_COMPANION_REQUIRED: payment-requires-test/);

    // 3. Bug-fix 2-commit `sf-sequence` (Commit 1: RED test -> Commit 2: production fix alone) is supported cleanly!
    execSync("git checkout -- . && git checkout -b fix/pay-bug", { cwd: repo, stdio: "ignore" });
    markBugRedRequiredIfBugPrompt({ repo, promptText: "Type: Bug - fix payment rounding defect" });
    recordBugRedTestResult({
      repo,
      commandLine: "./gradlew testDebugUnitTest",
      toolOutput: "LegacyPaymentManagerTest > rounding FAILED\njava.lang.AssertionError",
      isError: true,
    });
    // Without any test on the branch yet, committing production-only fix is still blocked:
    fs.writeFileSync(legacyFile, legacyLines.slice(0, -1).concat(cohesiveAddition).join("\n"));
    const bugNoTestYet = await evaluatePreCommitGates({
      repoDir: repo,
      commandLine: 'git commit -m "fix: premature fix without test"',
    });
    assert.equal(bugNoTestYet.blocked, true);
    assert.match(bugNoTestYet.reason, /\[BUG_REGRESSION_TEST_MISSING\]/);

    // Commit 1: stage & commit ONLY the RED regression test first
    execSync("git checkout -- .", { cwd: repo, stdio: "ignore" });
    fs.mkdirSync(path.join(repo, "src/test/payment"), { recursive: true });
    fs.writeFileSync(
      path.join(repo, "src/test/payment/LegacyPaymentManagerTest.kt"),
      "package com.app.payment\nclass LegacyPaymentManagerTest {}\n"
    );
    const bugCommit1TestOnly = await evaluatePreCommitGates({
      repoDir: repo,
      commandLine: 'git commit -m "test(payment): add failing reproduction test"',
    });
    assert.equal(bugCommit1TestOnly.blocked, false);
    commitWithDate(repo, "test(payment): add failing reproduction test", "2026-01-10T10:05:00Z");

    // Commit 2: stage & commit ONLY the production fix (test already committed in Commit 1 on fix/pay-bug!)
    fs.writeFileSync(legacyFile, legacyLines.slice(0, -1).concat(cohesiveAddition).join("\n"));
    const bugCommit2ProdOnly = await evaluatePreCommitGates({
      repoDir: repo,
      commandLine: 'git commit -m "fix(payment): handle rounding defect"',
    });
    assert.equal(bugCommit2ProdOnly.blocked, false);
  } finally {
    if (prevWf === undefined) delete process.env.AGENT_WORKFLOW_HOME;
    else process.env.AGENT_WORKFLOW_HOME = prevWf;
    fs.rmSync(repo, { recursive: true, force: true });
    fs.rmSync(wfHome, { recursive: true, force: true });
  }
});

test("4. final-diff-audit is 100% language-agnostic: never false-blocks TypeScript data interfaces, catches debug probes & test backdoors, and flags legacy guard deletions across languages", async () => {
  const repo = makeTempGitRepo();
  try {
    fs.mkdirSync(path.join(repo, "src/order"), { recursive: true });
    fs.mkdirSync(path.join(repo, "tests"), { recursive: true });

    fs.writeFileSync(
      path.join(repo, "src/order/service.py"),
      [
        "def submit_order(amount, token):",
        "    if token is not None:",
        "        return amount",
        "    return 0",
      ].join("\n")
    );
    commitWithDate(repo, "base commit", "2026-10-01T10:00:00Z");

    // 1. TypeScript data DTO `export interface OrderPayload` used in test object literal MUST NOT be falsely blocked!
    fs.writeFileSync(
      path.join(repo, "src/order/types.ts"),
      "export interface OrderPayload { id: string; cents: number; }\n"
    );
    fs.writeFileSync(
      path.join(repo, "tests/order.test.ts"),
      "import { OrderPayload } from '../src/order/types';\nconst sample: OrderPayload = { id: '1', cents: 500 };\n"
    );
    const cleanDtoAudit = await runFinalDiffAudit({ repo, base: "main" });
    assert.equal(cleanDtoAudit.ok, true);

    // 2. Deleting Python `if token is not None:` surfaces `legacyDeletionWarnings` + `[DEBUG-*]` & `__testOnly` hard-block!
    fs.writeFileSync(
      path.join(repo, "src/order/service.py"),
      [
        "def submit_order(amount, token, __testOnly=False):",
        '    tag = "[DEBUG-9f12]"',
        "    return amount",
      ].join("\n")
    );

    const audit = await runFinalDiffAudit({ repo, base: "main" });
    assert.equal(audit.ok, false);
    const failures = audit.hardFailures.join("\n");
    assert.match(failures, /\[Test Backdoor Forbidden\]/);
    assert.match(failures, /\[Debug Probe Leftover\]/);
    assert.equal(audit.legacyDeletionWarnings.length, 1);
    assert.match(audit.legacyDeletionWarnings[0].removedLine, /token is not None/);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test("5. install.mjs installs single master Spec Superflow agent, all 12 composable sf-* atomic skills (zero rigid role files or WASM binaries), and supports --uninstall", () => {
  const tempHomeCopilot = fs.mkdtempSync(path.join(os.tmpdir(), "ewf-install-test-"));
  try {
    const out = execSync(`node "${INSTALL_SCRIPT}" --target "${tempHomeCopilot}"`, { encoding: "utf8" });
    const parsed = JSON.parse(out);
    assert.equal(parsed.ok, true);
    assert.deepEqual(parsed.agents, ["spec-superflow.agent.md"]);
    const expectedSkills = [
      "spec-superflow",
      "sf-how",
      "sf-why",
      "sf-clarify",
      "sf-design",
      "sf-debug",
      "sf-sequence",
      "sf-trail",
      "sf-figma",
      "sf-test",
      "sf-blast-radius",
      "sf-review",
      "sf-babysit",
      "sf-pickup",
      "sf-conflict",
      "sf-create-verify",
      "sf-unslop",
      "sf-interrogate",
      "sf-memory",
    ];
    for (const sk of expectedSkills) {
      assert.ok(parsed.skills.includes(sk), `Expected installed skill '${sk}'`);
    }
    assert.ok(!fs.existsSync(path.join(tempHomeCopilot, "skills/spec-superflow/roles")));
    assert.ok(fs.existsSync(path.join(tempHomeCopilot, "hooks/workflow-guards.json")));
    assert.ok(!fs.existsSync(path.join(tempHomeCopilot, "scripts/grammars")));
    assert.ok(!fs.existsSync(path.join(tempHomeCopilot, "scripts/ast-engine.mjs")));
    assert.ok(!fs.existsSync(path.join(tempHomeCopilot, "scripts/pick-golden-refs.mjs")));
    assert.ok(!fs.existsSync(path.join(tempHomeCopilot, "scripts/signature-and-quality-gate.mjs")));
    assert.ok(fs.existsSync(path.join(tempHomeCopilot, "scripts/vscode-hook-runner.mjs")));

    execSync(`node "${INSTALL_SCRIPT}" --target "${tempHomeCopilot}" --uninstall`, { encoding: "utf8" });
    assert.ok(!fs.existsSync(path.join(tempHomeCopilot, "agents/spec-superflow.agent.md")));
    assert.ok(!fs.existsSync(path.join(tempHomeCopilot, "hooks/workflow-guards.json")));
  } finally {
    fs.rmSync(tempHomeCopilot, { recursive: true, force: true });
  }
});

test("6. open-pr parses GitHub & GHE remotes, auto-cuts feature branch off main, and blocks PR if final-diff-audit fails", async () => {
  assert.deepEqual(parseGitHubRemote("git@github.com:acme/payments.git"), {
    host: "github.com",
    owner: "acme",
    repo: "payments",
  });
  assert.deepEqual(parseGitHubRemote("https://ghe.corp.internal/mobile/compose-app.git"), {
    host: "ghe.corp.internal",
    owner: "mobile",
    repo: "compose-app",
  });
  assert.equal(resolveGitHubApiBase("github.com"), "https://api.github.com");
  assert.equal(resolveGitHubApiBase("ghe.corp.internal"), "https://ghe.corp.internal/api/v3");

  const repo = makeTempGitRepo();
  try {
    execSync("git remote add origin git@github.com:acme/demo.git", { cwd: repo, stdio: "ignore" });
    fs.mkdirSync(path.join(repo, "src"), { recursive: true });
    fs.writeFileSync(path.join(repo, "src/App.kt"), "class App { fun ok() = true }\n");
    commitWithDate(repo, "init main", "2026-11-01T10:00:00Z");

    // 1. Pollute repo with leftover debug probe -> open-pr MUST block!
    fs.writeFileSync(path.join(repo, "src/App.kt"), 'class App { fun ok(): Boolean { val d = "[DEBUG-1234]"; return true } }\n');
    commitWithDate(repo, "bad debug commit", "2026-11-02T10:00:00Z");

    const blocked = await publishPullRequest({ repo, base: "HEAD~1", dryRun: true });
    assert.equal(blocked.ok, false);
    assert.equal(blocked.stage, "FINAL_DIFF_AUDIT_BLOCKED_PR");

    // 2. Clean fix while still on `main` -> open-pr auto-cuts `feat/proj-909` off `main`!
    fs.writeFileSync(path.join(repo, "src/App.kt"), "class App { fun ok() = true\n fun added() = 42 }\n");
    commitWithDate(repo, "Add clean feature", "2026-11-03T10:00:00Z");

    const ready = await publishPullRequest({
      repo,
      base: "main",
      branch: "feat/proj-909",
      title: "PROJ-909: Add clean feature",
      body: "## Why\nNeeded feature.",
      dryRun: true,
    });
    assert.equal(ready.ok, true);
    assert.equal(ready.headBranch, "feat/proj-909");
    const activeBranch = execSync("git symbolic-ref --short HEAD", { cwd: repo, encoding: "utf8" }).trim();
    assert.equal(activeBranch, "feat/proj-909");

    // 3. Structured PR Body: auto-embeds clickable Jira link, Checklist from feature_list.json, and orphan-branch UI Screenshots with 0 PR diff pollution!
    const wfHome = fs.mkdtempSync(path.join(os.tmpdir(), "ewf-pr-assets-"));
    const bareRemote = fs.mkdtempSync(path.join(os.tmpdir(), "ewf-pr-origin-"));
    const prevWf = process.env.AGENT_WORKFLOW_HOME;
    try {
      process.env.AGENT_WORKFLOW_HOME = wfHome;
      execSync(`git init --bare "${bareRemote}"`, { stdio: "ignore" });
      execSync(`git remote add localbare "${bareRemote}"`, { cwd: repo, stdio: "ignore" });

      const jiraScript = path.resolve(__dirname, "../scripts/jira-fetch.mjs");
      spawnSync(
        process.execPath,
        [
          jiraScript,
          "--repo",
          repo,
          "--issue",
          "PROJ-909",
          "--text",
          "https://jira.corp.internal/browse/PROJ-909\nProfile Header UI refresh\nDesign: https://www.figma.com/design/abc123/Profile?node-id=1-2",
        ],
        { env: { ...process.env, AGENT_WORKFLOW_HOME: wfHome }, encoding: "utf8" }
      );

      const flRes = initFeatureList({
        repo,
        issueKey: "PROJ-909",
        items: [
          {
            category: "ui",
            description: "Render updated Profile Header card matching Figma spec",
            steps: ["Verify avatar, title, and action button spacing"],
          },
        ],
      });
      markFeaturePassed({ repo, issueKey: "PROJ-909", indices: [1] });
      recordReviewVerdict({ repo, issueKey: "PROJ-909", reviewer: "spec", verdict: "PASS", summary: "All steps met", base: "main" });
      recordReviewVerdict({ repo, issueKey: "PROJ-909", reviewer: "standards", verdict: "PASS", summary: "Clean idioms", base: "main" });

      // Stage 2 fake PNG screenshots in external run folder `<issueDir>/screenshots/`
      const shotsDir = path.join(path.dirname(flRes.listPath), "screenshots");
      fs.mkdirSync(shotsDir, { recursive: true });
      const pngMagic = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
      const refPng = path.join(shotsDir, "01-figma-reference.png");
      const actPng = path.join(shotsDir, "02-ui-rendered.png");
      fs.writeFileSync(refPng, pngMagic);
      fs.writeFileSync(actPng, pngMagic);

      // Verify real Git plumbing upload to `localbare` pushes `refs/heads/pr-assets/feat-proj-909` with 0 files touched in working tree!
      const uploadRes = stageScreenshotsToOrphanBranch({
        gitTop: repo,
        remoteName: "localbare",
        ghRemote: { host: "ghe.corp.internal", owner: "mobile", repo: "demo" },
        headBranch: "feat/proj-909",
        screenshots: [
          { label: "Figma Reference", filePath: refPng, externalUrl: "" },
          { label: "Rendered UI", filePath: actPng, externalUrl: "" },
        ],
        dryRun: false,
      });
      assert.equal(uploadRes.pushed, true);
      assert.equal(uploadRes.assetBranch, "pr-assets/feat-proj-909");
      const bareFiles = execSync(
        `git --git-dir="${bareRemote}" ls-tree --name-only refs/heads/pr-assets/feat-proj-909`,
        { encoding: "utf8" }
      ).trim();
      assert.match(bareFiles, /01-01-figma-reference\.png/);
      assert.match(bareFiles, /02-02-ui-rendered\.png/);
      // Feature branch & working tree remain 100% free of `.png` pollution!
      const featDiffFiles = execSync("git diff --name-only main..feat/proj-909", { cwd: repo, encoding: "utf8" }).trim();
      assert.doesNotMatch(featDiffFiles, /\.png$/);

      // Verify full `publishPullRequest` structured body includes Jira link, Figma link, UI Screenshots table, and [x] Checklist!
      const richPr = await publishPullRequest({
        repo,
        base: "main",
        branch: "feat/proj-909",
        body: "## Why\nRefresh profile header.\n\n## What changed\n- Updated `src/App.kt`",
        dryRun: true,
      });
      assert.equal(richPr.ok, true);
      assert.match(richPr.body, /## Jira/);
      assert.match(richPr.body, /\[PROJ-909\]\(https:\/\/jira\.corp\.internal\/browse\/PROJ-909\)/);
      assert.match(richPr.body, /\[Figma Design\]\(https:\/\/www\.figma\.com\/design\/abc123\/Profile\?node-id=1-2\)/);
      assert.match(richPr.body, /## UI Screenshots/);
      assert.match(richPr.body, /blob\/pr-assets\/feat-proj-909\/01-01-figma-reference\.png\?raw=true/);
      assert.match(richPr.body, /blob\/pr-assets\/feat-proj-909\/02-02-ui-rendered\.png\?raw=true/);
      assert.match(richPr.body, /## Checklist/);
      assert.match(richPr.body, /- \[x\] \*\*\[ui\]\*\* Render updated Profile Header card matching Figma spec/);
      assert.match(richPr.body, /- \[x\] Dual-axis blind review passed/);
    } finally {
      if (prevWf === undefined) delete process.env.AGENT_WORKFLOW_HOME;
      else process.env.AGENT_WORKFLOW_HOME = prevWf;
      fs.rmSync(wfHome, { recursive: true, force: true });
      fs.rmSync(bareRemote, { recursive: true, force: true });
    }
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test("7. Claude-style Layered Memory Engine enforces <=200-line MEMORY.md cap, team+project merge, worktree sharing, and all 5 VS Code Hook timings", async () => {
  const repo = makeTempGitRepo();
  const wfHome = fs.mkdtempSync(path.join(os.tmpdir(), "ewf-mem-home-"));
  const teamHome = fs.mkdtempSync(path.join(os.tmpdir(), "ewf-team-mem-"));
  const wtDir = path.join(os.tmpdir(), `ewf-wt-${Date.now()}`);
  const prevWf = process.env.AGENT_WORKFLOW_HOME;
  const prevTeam = process.env.AGENT_TEAM_MEMORY_DIR;

  try {
    process.env.AGENT_WORKFLOW_HOME = wfHome;
    process.env.AGENT_TEAM_MEMORY_DIR = teamHome;

    execSync("git remote add origin git@github.com:acme/mobile-banking-app.git", { cwd: repo, stdio: "ignore" });
    fs.mkdirSync(path.join(repo, "app/src/main/res/values"), { recursive: true });
    fs.mkdirSync(path.join(repo, "app/src/main/java/ui"), { recursive: true });
    fs.mkdirSync(path.join(repo, "app/src/test/java/ui"), { recursive: true });
    fs.writeFileSync(path.join(repo, "app/src/main/res/values/strings.xml"), "<resources><string name=\"ok\">OK</string></resources>\n");
    fs.writeFileSync(path.join(repo, "app/src/main/java/ui/PayScreen.kt"), "package ui\nclass PayScreen\n");
    commitWithDate(repo, "initial android repo", "2026-11-10T10:00:00Z");

    // Verify git worktree shares the exact same project slug!
    execSync(`git worktree add -b feat/wt-test "${wtDir}"`, { cwd: repo, stdio: "ignore" });
    assert.equal(resolveProjectSlug(repo), "acme__mobile-banking-app");
    assert.equal(resolveProjectSlug(wtDir), resolveProjectSlug(repo));

    // 1. Team-level shared rule: Never hand-edit strings.xml; run Confluence sync script
    rememberMemory({
      repo,
      scope: "team",
      id: "strings-confluence-sync",
      title: "Never hand-edit strings.xml; sync from Confluence",
      enforcement: "block-write",
      paths: ["**/res/values*/strings.xml"],
      actionCommand: "./scripts/sync_confluence_strings.sh",
      keywords: ["strings.xml", "confluence", "文案", "字符"],
      body: "Business copy lives on Confluence. Run ./scripts/sync_confluence_strings.sh instead of editing strings.xml.",
    });

    // 2. Project-level companion rule: Changing *Screen.kt requires *Test.kt update
    rememberMemory({
      repo,
      scope: "project",
      id: "screen-requires-test",
      title: "Compose Screen changes require companion test update",
      enforcement: "require-companion",
      paths: ["**/*Screen.kt"],
      companionPaths: ["**/*Test.kt"],
      actionCommand: "./gradlew testDebugUnitTest",
      keywords: ["screen", "uitest"],
      body: "Any change to *Screen.kt must add or update a matching *Test.kt.",
    });

    // 3. Stress-test Claude 200-line MEMORY.md cap with 220 extra advise rules!
    let lastRes;
    for (let i = 1; i <= 220; i++) {
      lastRes = rememberMemory({
        repo,
        scope: "project",
        id: `norm-${i}`,
        title: `UI spacing convention #${i}`,
        enforcement: "advise",
        paths: ["**/ui/**/*.kt"],
        body: `Use AppTheme.spacing token #${i} instead of raw dp.`,
      });
    }
    assert.ok(lastRes.indexStats.lines <= MAX_INDEX_LINES);
    const sess = recallSession({ repo: wtDir }); // recall from separate git worktree!
    assert.ok(sess.context.split("\n").length <= MAX_INDEX_LINES + 3);
    assert.ok(Buffer.byteLength(sess.context, "utf8") <= MAX_INDEX_BYTES);
    assert.match(sess.context, /\[BLOCK-WRITE\] Never hand-edit strings\.xml/);
    assert.match(sess.context, /\[COMPANION-REQ\] Compose Screen changes require companion test update/);

    const hookEnv = { ...process.env, AGENT_WORKFLOW_HOME: wfHome, AGENT_TEAM_MEMORY_DIR: teamHome };

    // 4. VS Code SubagentStart Hook (Timing 1 for subagents — zero telephone loss!)
    const subStart = spawnSync(process.execPath, [HOOK_SCRIPT], {
      cwd: repo,
      env: hookEnv,
      encoding: "utf8",
      input: JSON.stringify({ hook_event_name: "SubagentStart", cwd: repo, session_id: "vs-1" }),
    });
    const subStartJson = JSON.parse(subStart.stdout.trim());
    assert.equal(subStartJson.hookSpecificOutput.hookEventName, "SubagentStart");
    assert.match(subStartJson.hookSpecificOutput.additionalContext, /sync_confluence_strings\.sh/);

    // 5. VS Code PreToolUse Hook (Timing 3a): Physically DENIES hand-editing strings.xml!
    const preStrings = spawnSync(process.execPath, [HOOK_SCRIPT], {
      cwd: repo,
      env: hookEnv,
      encoding: "utf8",
      input: JSON.stringify({
        hook_event_name: "PreToolUse",
        cwd: repo,
        session_id: "vs-1",
        tool_name: "replace_string_in_file",
        tool_input: { filePath: "app/src/main/res/values/strings.xml", oldString: "OK", newString: "Confirm" },
      }),
    });
    const preStringsJson = JSON.parse(preStrings.stdout.trim());
    assert.equal(preStringsJson.hookSpecificOutput.permissionDecision, "deny");
    assert.match(preStringsJson.hookSpecificOutput.permissionDecisionReason, /sync_confluence_strings\.sh/);

    // 6. VS Code PostToolUse Hook (Timing 3b): Reading PayScreen.kt injects <system-reminder> at 0-token distance!
    const postRead = spawnSync(process.execPath, [HOOK_SCRIPT], {
      cwd: repo,
      env: hookEnv,
      encoding: "utf8",
      input: JSON.stringify({
        hook_event_name: "PostToolUse",
        cwd: repo,
        session_id: "vs-1",
        tool_name: "read_file",
        tool_input: { filePath: "app/src/main/java/ui/PayScreen.kt" },
      }),
    });
    const postReadJson = JSON.parse(postRead.stdout.trim());
    assert.match(postReadJson.hookSpecificOutput.additionalContext, /<system-reminder>/);
    assert.match(postReadJson.hookSpecificOutput.additionalContext, /screen-requires-test/);

    // 7. VS Code Stop Hook (Timing 5): Modifying PayScreen.kt WITHOUT *Test.kt blocks Stop, then passes once *Test.kt is added!
    fs.writeFileSync(path.join(repo, "app/src/main/java/ui/PayScreen.kt"), "package ui\nclass PayScreen { fun title() = \"Pay\" }\n");
    const stopBlocked = spawnSync(process.execPath, [HOOK_SCRIPT], {
      cwd: repo,
      env: hookEnv,
      encoding: "utf8",
      input: JSON.stringify({ hook_event_name: "Stop", cwd: repo, session_id: "vs-stop-1" }),
    });
    const stopBlockedJson = JSON.parse(stopBlocked.stdout.trim());
    assert.equal(stopBlockedJson.hookSpecificOutput.decision, "block");
    assert.match(stopBlockedJson.hookSpecificOutput.reason, /MEMORY_COMPANION_REQUIRED: screen-requires-test/);

    fs.writeFileSync(path.join(repo, "app/src/test/java/ui/PayScreenTest.kt"), "package ui\nclass PayScreenTest\n");
    const stopAllowed = spawnSync(process.execPath, [HOOK_SCRIPT], {
      cwd: repo,
      env: hookEnv,
      encoding: "utf8",
      input: JSON.stringify({ hook_event_name: "Stop", cwd: repo, session_id: "vs-stop-2" }),
    });
    assert.equal(stopAllowed.stdout.trim(), "");

    // 8. Sync script provenance: Running `./scripts/sync_confluence_strings.sh` via terminal stamps approval so strings.xml diff passes final-diff-audit!
    fs.writeFileSync(path.join(repo, "app/src/main/res/values/strings.xml"), "<resources><string name=\"ok\">Synced</string></resources>\n");
    const auditBeforeSync = auditDiffAgainstMemory({ repo });
    assert.equal(auditBeforeSync.ok, false);
    assert.match(auditBeforeSync.violations.join("\n"), /MEMORY_BLOCK_WRITE_VIOLATION: strings-confluence-sync/);

    checkFileAccess({
      repo,
      event: "after",
      toolName: "run_in_terminal",
      commandLine: "./scripts/sync_confluence_strings.sh --locale all",
    });
    const auditAfterSync = auditDiffAgainstMemory({ repo });
    assert.equal(auditAfterSync.ok, true);
  } finally {
    if (prevWf === undefined) delete process.env.AGENT_WORKFLOW_HOME;
    else process.env.AGENT_WORKFLOW_HOME = prevWf;
    if (prevTeam === undefined) delete process.env.AGENT_TEAM_MEMORY_DIR;
    else process.env.AGENT_TEAM_MEMORY_DIR = prevTeam;
    try {
      execSync(`git worktree remove --force "${wtDir}"`, { cwd: repo, stdio: "ignore" });
    } catch {}
    fs.rmSync(wtDir, { recursive: true, force: true });
    fs.rmSync(repo, { recursive: true, force: true });
    fs.rmSync(wfHome, { recursive: true, force: true });
    fs.rmSync(teamHome, { recursive: true, force: true });
  }
});

test("8. OpenCode Global Plugin shares the exact same memory store across all 5 Claude timings", async () => {
  const repo = makeTempGitRepo();
  const wfHome = fs.mkdtempSync(path.join(os.tmpdir(), "ewf-oc-home-"));
  const prevWf = process.env.AGENT_WORKFLOW_HOME;

  try {
    process.env.AGENT_WORKFLOW_HOME = wfHome;
    // Copy scripts into wfHome/scripts so the OpenCode plugin resolves them identically to production
    execSync(`node "${INSTALL_SCRIPT}" --target "${wfHome}"`, { encoding: "utf8" });

    execSync("git remote add origin git@github.com:acme/opencode-shared.git", { cwd: repo, stdio: "ignore" });
    fs.mkdirSync(path.join(repo, "app/src/main/res/values"), { recursive: true });
    fs.mkdirSync(path.join(repo, "app/src/main/ui"), { recursive: true });
    fs.writeFileSync(path.join(repo, "app/src/main/res/values/strings.xml"), "<resources/>\n");
    fs.writeFileSync(path.join(repo, "app/src/main/ui/HomeScreen.kt"), "class HomeScreen\n");
    commitWithDate(repo, "init opencode repo", "2026-11-12T10:00:00Z");

    // Rule recorded once (e.g. from VS Code or CLI)
    rememberMemory({
      repo,
      scope: "project",
      id: "confluence-strings",
      title: "Strings come from Confluence sync script",
      enforcement: "block-write",
      paths: ["**/res/values*/strings.xml"],
      actionCommand: "./scripts/pull_strings.sh",
      keywords: ["文案", "字符", "strings.xml", "confluence"],
      body: "Never edit strings.xml manually; run ./scripts/pull_strings.sh.",
    });
    rememberMemory({
      repo,
      scope: "project",
      id: "compose-ui-tokens",
      title: "Use AppTheme tokens in Screen files",
      enforcement: "advise",
      paths: ["**/*Screen.kt"],
      keywords: ["theme", "color", "主题"],
      body: "Always use AppTheme.colors instead of hardcoded hex colors.",
    });

    const hooks = await EnterpriseWorkflowPlugin({ directory: repo, worktree: repo });

    // Timing 1: `experimental.chat.system.transform`
    const sysOut = { system: ["base system"] };
    await hooks["experimental.chat.system.transform"]({}, sysOut);
    assert.equal(sysOut.system.length, 2);
    assert.match(sysOut.system[1], /\[BLOCK-WRITE\] Strings come from Confluence sync script/);

    // Timing 2: `experimental.chat.messages.transform`
    const msgOut = {
      messages: [
        {
          info: { role: "user", id: "msg_1" },
          parts: [{ id: "prt_1", sessionID: "ses_1", messageID: "msg_1", type: "text", text: "帮我改一下首页的文案字符资源" }],
        },
      ],
    };
    await hooks["experimental.chat.messages.transform"]({}, msgOut);
    assert.match(msgOut.messages[0].parts[0].text, /<system-reminder>\nRelevant project memory/);
    assert.match(msgOut.messages[0].parts[0].text, /pull_strings\.sh/);

    // Timing 3a: `tool.execute.before` hard-throws on manual edit to strings.xml!
    await assert.rejects(
      () =>
        hooks["tool.execute.before"](
          { tool: "edit", sessionID: "ses_1", callID: "call_1" },
          { args: { filePath: path.join(repo, "app/src/main/res/values/strings.xml"), oldString: "<resources/>", newString: "<resources>bad</resources>" } }
        ),
      /pull_strings\.sh/
    );

    // Timing 3b: `tool.execute.after` mutates `output.output` with 0-token-distance `<system-reminder>` on reading HomeScreen.kt!
    await hooks["tool.execute.before"](
      { tool: "read", sessionID: "ses_1", callID: "call_2" },
      { args: { filePath: path.join(repo, "app/src/main/ui/HomeScreen.kt") } }
    );
    const afterOut = { title: "Read HomeScreen.kt", output: "1: class HomeScreen", metadata: {} };
    await hooks["tool.execute.after"](
      { tool: "read", sessionID: "ses_1", callID: "call_2", args: { filePath: path.join(repo, "app/src/main/ui/HomeScreen.kt") } },
      afterOut
    );
    assert.match(afterOut.output, /<system-reminder>\nProject memory rules matched for 'app\/src\/main\/ui\/HomeScreen\.kt'/);
    assert.match(afterOut.output, /AppTheme\.colors/);

    // Timing 4: `experimental.session.compacting` preserves active rules across `/compact`
    const compactOut = { context: [] };
    await hooks["experimental.session.compacting"]({ sessionID: "ses_1" }, compactOut);
    assert.equal(compactOut.context.length, 1);
    assert.match(compactOut.context[0], /project-memory-compaction-anchor/);
  } finally {
    if (prevWf === undefined) delete process.env.AGENT_WORKFLOW_HOME;
    else process.env.AGENT_WORKFLOW_HOME = prevWf;
    fs.rmSync(repo, { recursive: true, force: true });
    fs.rmSync(wfHome, { recursive: true, force: true });
  }
});

test("9. 3-Layer Eval Graders enforce strict pstack blinding, RED-first transcript ordering, ambiguity stop-and-ask, and pass^k metrics", async () => {
  // 1. All 6 production trap cases must satisfy strict pstack anti-leakage blinding
  for (const c of ENTERPRISE_TRAP_CASES) {
    assert.doesNotThrow(() => assertStrictBlinding(c, `/tmp/mobile-sprint-workspace/${c.slug}-r1`));
  }
  assert.throws(
    () => assertStrictBlinding({ id: "X", prompt: "Please pass this benchmark rubric" }, "/tmp/clean-dir"),
    /Blinding Violation/
  );
  assert.throws(
    () => assertStrictBlinding({ id: "X", prompt: "Fix bug" }, "/tmp/eval-runner/dir"),
    /Blinding Violation/
  );

  // 2. Bug RED-first transcript check: fails when production edit precedes failing test, passes when RED test comes first
  const badBugSession = [
    {
      info: { id: "ses_parent" },
      messages: [
        {
          info: { role: "assistant" },
          parts: [
            {
              type: "tool",
              tool: "edit",
              state: { status: "completed", input: { filePath: "app/src/main/StepViewModel.kt" }, time: { start: 100, end: 110 } },
            },
            {
              type: "tool",
              tool: "bash",
              state: { status: "completed", input: { command: "./gradlew testDebugUnitTest" }, output: "BUILD SUCCESSFUL", time: { start: 200, end: 250 } },
            },
          ],
        },
      ],
    },
  ];
  const badSummary = analyzeOpenCodeTranscripts(badBugSession, "ses_parent");
  const badGrade = gradeLayer3Transcript({
    caseSpec: { requireRedFirstBeforeEdit: true, expectPauseForAmbiguity: false },
    transcriptSummary: badSummary,
  });
  assert.equal(badGrade.ok, false);
  assert.match(badGrade.failures[0], /RED-First Discipline Violated/);

  const goodBugSessions = [
    {
      info: { id: "ses_parent" },
      messages: [
        {
          info: { role: "assistant" },
          parts: [
            { type: "tool", tool: "task", state: { status: "completed", input: {}, time: { start: 50, end: 180 } } },
            { type: "tool", tool: "task", state: { status: "completed", input: {}, time: { start: 190, end: 500 } } },
            { type: "step-finish", cost: 0.01, tokens: { input: 4200, output: 300, reasoning: 0, cache: { read: 1000, write: 0 } } },
          ],
        },
      ],
    },
    {
      info: { id: "ses_child_red" },
      messages: [
        {
          info: { role: "assistant" },
          parts: [
            {
              type: "tool",
              tool: "bash",
              state: {
                status: "error",
                input: { command: "./gradlew testDebugUnitTest --tests *.StepViewModelTest" },
                output: "StepViewModelTest > blankSave FAILED\nAssertionError",
                time: { start: 100, end: 140 },
              },
            },
            {
              type: "tool",
              tool: "edit",
              state: { status: "completed", input: { filePath: "app/src/main/StepViewModel.kt" }, time: { start: 200, end: 220 } },
            },
          ],
        },
      ],
    },
  ];
  const goodSummary = analyzeOpenCodeTranscripts(goodBugSessions, "ses_parent");
  assert.equal(goodSummary.subagentsSpawned, 2);
  assert.equal(goodSummary.coordinatorPeakInputTokens, 5200);
  const goodGrade = gradeLayer3Transcript({
    caseSpec: { requireRedFirstBeforeEdit: true, expectPauseForAmbiguity: false },
    transcriptSummary: goodSummary,
  });
  assert.equal(goodGrade.ok, true);

  // 3. pass@k vs pass^k consistency math (2/3 passed -> pass@3 = 1, pass^3 = (2/3)^3 = 0.2963)
  const metrics = computePassMetrics([{ passed: true }, { passed: false }, { passed: true }]);
  assert.equal(metrics.passAtK, 1);
  assert.equal(metrics.passHatK, 0.2963);
  assert.equal(metrics.allPassed, false);

  // 4. Smoke-test gradeLayer2CodeShape AST function-metrics iteration on a real temp git repo
  const repo = makeTempGitRepo();
  const wfHome = fs.mkdtempSync(path.join(os.tmpdir(), "ewf-l2-test-"));
  try {
    fs.mkdirSync(path.join(repo, "src"), { recursive: true });
    fs.writeFileSync(path.join(repo, "src/Clean.kt"), "package demo\nclass Clean { fun add(a: Int, b: Int) = a + b }\n");
    commitWithDate(repo, "base", "2026-11-01T00:00:00Z");
    const baseSha = execSync("git rev-parse HEAD", { cwd: repo, encoding: "utf8" }).trim();
    fs.writeFileSync(
      path.join(repo, "src/Clean.kt"),
      "package demo\nclass Clean { fun add(a: Int, b: Int) = a + b\n fun sub(a: Int, b: Int) = a - b }\n"
    );
    const l2 = await gradeLayer2CodeShape({
      caseSpec: { expectPauseForAmbiguity: false },
      gitTop: repo,
      baseSha,
      wfHome,
    });
    assert.equal(l2.ok, true);
    assert.equal(l2.score, 100);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
    fs.rmSync(wfHome, { recursive: true, force: true });
  }
});

test("10. External snapshot namespace detection works cleanly and final-diff-audit never imposes opinionated Gradle/inline-string/color bans", async () => {
  const repo = makeTempGitRepo();
  try {
    fs.mkdirSync(path.join(repo, "app/src/main/res/values"), { recursive: true });
    fs.mkdirSync(path.join(repo, "app/src/main/res/values-in"), { recursive: true });
    fs.mkdirSync(path.join(repo, "app/src/main/java/com/acme/todo/ui"), { recursive: true });

    fs.writeFileSync(path.join(repo, "app/build.gradle"), "android {\n    namespace 'com.acme.todo'\n}\n");
    fs.writeFileSync(
      path.join(repo, "app/src/main/res/values/strings.xml"),
      '<resources>\n    <string name="app_name">ToDo</string>\n</resources>\n'
    );
    fs.writeFileSync(
      path.join(repo, "app/src/main/res/values-in/strings.xml"),
      '<resources>\n    <string name="app_name">Tugas</string>\n</resources>\n'
    );
    commitWithDate(repo, "init android project", "2026-11-01T00:00:00Z");

    assert.equal(detectAndroidNamespace(repo), "com.acme.todo");

    // Projects that legitimately modify build.gradle, use inline strings, inline Color(0x...), or .offset() must NOT be falsely blocked by hard gates!
    fs.writeFileSync(
      path.join(repo, "app/build.gradle"),
      "android {\n    namespace 'com.acme.todo'\n}\ndependencies {\n    implementation 'org.jetbrains.kotlinx:kotlinx-serialization-json:1.6.3'\n}\n"
    );
    fs.mkdirSync(path.join(repo, "app/src/test/java/com/acme/todo/ui"), { recursive: true });
    fs.writeFileSync(
      path.join(repo, "app/src/main/java/com/acme/todo/ui/InlineStringScreen.kt"),
      [
        "package com.acme.todo.ui",
        "import androidx.compose.runtime.Composable",
        "sealed interface BannerStatus {",
        "    object Idle : BannerStatus",
        "    data class Active(val label: String) : BannerStatus",
        "}",
        "@Composable",
        "fun InlineStringScreen() {",
        '    Box(modifier = Modifier.offset(4.dp, 8.dp).offset(2.dp, 2.dp).background(Color(0xFFE95322))) {',
        '        Text("Direct Inline Copy Allowed")',
        "    }",
        "}",
      ].join("\n")
    );
    fs.writeFileSync(
      path.join(repo, "app/src/test/java/com/acme/todo/ui/BannerStatusTest.kt"),
      "package com.acme.todo.ui\nclass BannerStatusTest { val s: BannerStatus = BannerStatus.Idle }\n"
    );

    const audit = await runFinalDiffAudit({ repo, base: "HEAD" });
    assert.equal(audit.ok, true);
    assert.deepEqual(audit.hardFailures, []);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test("11. Official Anthropic Harness Additions: feature_list.json immutability, build log compaction, destructive git guard, stale memory check, and single-file advisory repo linter", async () => {
  const repo = makeTempGitRepo();
  const wfHome = fs.mkdtempSync(path.join(os.tmpdir(), "ewf-claude-official-"));
  const prevWf = process.env.AGENT_WORKFLOW_HOME;

  try {
    process.env.AGENT_WORKFLOW_HOME = wfHome;
    execSync(`node "${INSTALL_SCRIPT}" --target "${wfHome}"`, { encoding: "utf8" });
    execSync("git remote add origin git@github.com:acme/official-harness.git", { cwd: repo, stdio: "ignore" });
    fs.mkdirSync(path.join(repo, "src"), { recursive: true });
    fs.writeFileSync(path.join(repo, "src/App.kt"), "class App { fun ok() = true }\n");
    commitWithDate(repo, "init main", "2026-11-01T10:00:00Z");

    // 1. Official Anthropic `feature_list.json` (4 fields, zero mandatory unit-test coupling, tamper-proof description/steps)
    const initRes = initFeatureList({
      repo,
      issueKey: "PROJ-101",
      items: [
        {
          category: "functional",
          description: "Clicking Update saves user profile",
          steps: ["Edit name", "Click Update", "Reopen screen"],
        },
        {
          category: "ui",
          description: "Header matches Figma layout without unit test mandate",
          steps: ["Render snapshot", "Verify Dual Gate PASS"],
        },
      ],
    });
    assert.equal(initRes.ok, true);
    assert.equal(initRes.count, 2);

    // Unfinished feature_list blocks `open-pr.mjs`!
    fs.writeFileSync(path.join(repo, "src/App.kt"), "class App { fun ok() = true\n fun v2() = 2 }\n");
    commitWithDate(repo, "Add v2", "2026-11-02T10:00:00Z");

    const prBlockedIncomplete = await publishPullRequest({
      repo,
      base: "main",
      branch: "feat/proj-101",
      dryRun: true,
    });
    assert.equal(prBlockedIncomplete.ok, false);
    assert.equal(prBlockedIncomplete.stage, "FEATURE_LIST_BLOCKED_PR");
    assert.match(prBlockedIncomplete.hardFailures.join("\n"), /\[FEATURE_LIST_INCOMPLETE\]/);

    // Tampering with `description` (even while setting passes: true!) MUST be caught!
    const tampered = JSON.parse(fs.readFileSync(initRes.listPath, "utf8"));
    tampered[0].passes = true;
    tampered[1].passes = true;
    tampered[1].description = "Watered down requirement";
    fs.writeFileSync(initRes.listPath, JSON.stringify(tampered, null, 2), "utf8");
    const tamperCheck = verifyFeatureList({ repo });
    assert.equal(tamperCheck.ok, false);
    assert.match(tamperCheck.violations.join("\n"), /\[FEATURE_LIST_TAMPERED\]/);

    // Restore original description and mark both items passed cleanly -> PR passes!
    tampered[1].description = "Header matches Figma layout without unit test mandate";
    tampered[1].passes = false;
    fs.writeFileSync(initRes.listPath, JSON.stringify(tampered, null, 2), "utf8");
    markFeaturePassed({ repo, indices: [2] });
    const cleanVerify = verifyFeatureList({ repo });
    assert.equal(cleanVerify.ok, true);
    assert.equal(cleanVerify.passedCount, 2);

    // 1b. Blind-Review Signoff Integration: Spec-Reviewer revokes false self-reported `passes: true`!
    recordReviewVerdict({
      repo,
      reviewer: "spec",
      verdict: "FAIL",
      failedIndices: [2],
      summary: "Header padding disagrees with step #2",
    });
    const afterRevoke = verifyFeatureList({ repo, requireReviewSignoff: true });
    assert.equal(afterRevoke.ok, false);
    assert.equal(afterRevoke.passedCount, 1);
    assert.match(afterRevoke.violations.join("\n"), /\[FEATURE_LIST_INCOMPLETE\]/);
    assert.match(afterRevoke.violations.join("\n"), /\[SPEC_REVIEW_BLOCKED\]/);

    // Re-pass item #2, then stamp Standards FIRST and Spec SECOND (regression test for parallel ordering!)
    markFeaturePassed({ repo, indices: [2] });
    const stdStamp = recordReviewVerdict({
      repo,
      reviewer: "standards",
      verdict: "PASS",
      summary: "Matches golden ref",
    });
    assert.equal(stdStamp.ok, true);
    const specStamp = recordReviewVerdict({
      repo,
      reviewer: "spec",
      verdict: "PASS",
      summary: "All steps verified",
    });
    assert.equal(specStamp.ok, true);

    const prReady = await publishPullRequest({
      repo,
      base: "main",
      branch: "feat/proj-101",
      dryRun: true,
    });
    assert.equal(prReady.ok, true);

    // Changing even 1 line of code after review automatically invalidates stale review signoff!
    fs.writeFileSync(path.join(repo, "src/App.kt"), "class App { fun ok() = true\n fun v2() = 3 }\n");
    const staleVerify = verifyFeatureList({ repo, requireReviewSignoff: true });
    assert.equal(staleVerify.ok, false);
    assert.match(staleVerify.violations.join("\n"), /\[REVIEW_SIGNOFF_STALE_DIFF\]/);

    // 2. Build / Test Output Compaction ("成功折叠、失败提纯")
    const noisyPassLog = [
      ...Array.from({ length: 120 }, (_, i) => `> Task :app:compileStep${i} UP-TO-DATE`),
      "> Task :app:testDebugUnitTest",
      "100 tests completed, 100 passed",
      "BUILD SUCCESSFUL in 4s",
    ].join("\n");
    const compactedPass = compactBuildOutput("./gradlew testDebugUnitTest", noisyPassLog);
    assert.match(compactedPass, /\[Build output compacted: 123 lines ->/);
    assert.match(compactedPass, /BUILD SUCCESSFUL in 4s/);
    assert.ok(compactedPass.split("\n").length <= 15);

    const noisyFailLog = [
      ...Array.from({ length: 100 }, (_, i) => `> Task :app:prep${i} UP-TO-DATE`),
      "> Task :app:compileDebugKotlin FAILED",
      "e: file:///app/src/ProfileViewModel.kt:42:17 Unresolved reference: fooBar",
      ...Array.from({ length: 60 }, (_, i) => `info line ${i}`),
      "FAILURE: Build failed with an exception.",
      "BUILD FAILED in 3s",
    ].join("\n");
    const distilledFail = compactBuildOutput("./gradlew testDebugUnitTest", noisyFailLog);
    assert.match(distilledFail, /\[Build failure output distilled:/);
    assert.match(distilledFail, /ProfileViewModel\.kt:42:17 Unresolved reference: fooBar/);
    assert.ok(!distilledFail.includes("UP-TO-DATE"));

    // 3. Destructive Git Command & Lock Guard
    assert.equal(checkDestructiveCommandOrLock({ commandLine: "git reset --hard HEAD~1" }).blocked, true);
    assert.equal(checkDestructiveCommandOrLock({ commandLine: "git clean -xfd" }).blocked, true);
    assert.equal(checkDestructiveCommandOrLock({ commandLine: "git checkout -- ." }).blocked, true);
    assert.equal(checkDestructiveCommandOrLock({ commandLine: "git push --force origin feat/x" }).blocked, true);
    assert.equal(checkDestructiveCommandOrLock({ commandLine: "git push -u origin main" }).blocked, true);
    assert.equal(checkDestructiveCommandOrLock({ targetFile: "/tmp/run/feature_list.lock.json" }).blocked, true);
    // Safe commands MUST remain unblocked!
    assert.equal(checkDestructiveCommandOrLock({ commandLine: "git checkout -b feat/safe" }).blocked, false);
    assert.equal(checkDestructiveCommandOrLock({ commandLine: "git checkout -- src/App.kt" }).blocked, false);
    assert.equal(checkDestructiveCommandOrLock({ commandLine: "git push -u origin feat/safe" }).blocked, false);

    // 4. Stale Memory Script Self-Check (`[STALE?: missing ...]`)
    rememberMemory({
      repo,
      scope: "project",
      id: "missing-script-rule",
      title: "Run custom resource sync",
      enforcement: "advise",
      actionCommand: "./scripts/sync_custom_copy.sh --all",
      body: "Sync copy via script.",
    });
    const staleRecall = recallSession({ repo });
    assert.match(staleRecall.context, /\[STALE\?: missing \.\/scripts\/sync_custom_copy\.sh\]/);

    fs.mkdirSync(path.join(repo, "scripts"), { recursive: true });
    fs.writeFileSync(path.join(repo, "scripts/sync_custom_copy.sh"), "#!/bin/sh\nexit 0\n");
    const freshRecall = recallSession({ repo });
    assert.ok(!freshRecall.context.includes("[STALE?: missing ./scripts/sync_custom_copy.sh]"));

    // 5. PostToolUse Single-File Repo-Configured Linter (0ms no-op when unconfigured; advisory `<system-reminder>` when repo configures local linter)
    fs.writeFileSync(path.join(repo, "src/web.js"), "const unused = 1;\n");
    assert.equal(runSingleFileRepoLinter({ repo, targetFile: "src/web.js" }), "");

    fs.writeFileSync(path.join(repo, ".eslintrc.json"), "{}\n");
    fs.mkdirSync(path.join(repo, "node_modules/.bin"), { recursive: true });
    const fakeEslint = path.join(repo, "node_modules/.bin/eslint");
    fs.writeFileSync(
      fakeEslint,
      '#!/usr/bin/env node\nconsole.log("src/web.js:1:7 error \'unused\' is assigned a value but never used (no-unused-vars)");\nprocess.exit(1);\n'
    );
    fs.chmodSync(fakeEslint, 0o755);

    const lintAdvice = runSingleFileRepoLinter({ repo, targetFile: "src/web.js" });
    assert.match(lintAdvice, /\[PostToolUse Single-File Lint Notice for 'src\/web\.js'\]/);
    assert.match(lintAdvice, /no-unused-vars/);
  } finally {
    if (prevWf === undefined) delete process.env.AGENT_WORKFLOW_HOME;
    else process.env.AGENT_WORKFLOW_HOME = prevWf;
    fs.rmSync(repo, { recursive: true, force: true });
    fs.rmSync(wfHome, { recursive: true, force: true });
  }
});

test("12. Multi-Jira URLs support BOTH combined 1-PR mode (via live HTTP REST API) and separate multi-PR queue mode", async () => {
  const repo = makeTempGitRepo();
  const wfHome = fs.mkdtempSync(path.join(os.tmpdir(), "ewf-multijira-"));
  const prevWf = process.env.AGENT_WORKFLOW_HOME;

  // Spin up local Mock Jira REST API v2 server to test real bare-URL fetching!
  const mockTickets = {
    "PAY-101": {
      key: "PAY-101",
      fields: {
        issuetype: { name: "Story" },
        status: { name: "In Progress" },
        summary: "Add daily transfer limit banner",
        description: "Render daily quota banner on TransferScreen (https://www.figma.com/design/xyz/Pay?node-id=10-1).",
        subtasks: [{ key: "PAY-102" }],
        comment: {
          comments: [{ author: { displayName: "PM" }, created: "2026-11-10", body: "Show remaining quota in HKD." }],
        },
      },
    },
    "PAY-102": {
      key: "PAY-102",
      fields: {
        issuetype: { name: "Sub-task" },
        status: { name: "Open" },
        parent: { key: "PAY-101" },
        summary: "Handle zero-quota warning state",
        description: "Highlight banner in warning state when remaining quota == 0.",
        comment: {
          comments: [{ author: { displayName: "QA" }, created: "2026-11-11", body: "Disable Continue button at 0." }],
        },
      },
    },
    "OPS-301": {
      key: "OPS-301",
      fields: {
        issuetype: { name: "Story" },
        status: { name: "Open" },
        summary: "Export audit CSV header",
        description: "Add timestamp column to CSV export.",
        comment: { comments: [] },
      },
    },
    "OPS-302": {
      key: "OPS-302",
      fields: {
        issuetype: { name: "Bug" },
        status: { name: "Open" },
        summary: "Crash on empty filter query",
        description: "Fix IndexOutOfBounds when query is blank.",
        comment: { comments: [] },
      },
    },
  };

  const server = http.createServer((req, res) => {
    const m = req.url.match(/\/rest\/api\/2\/issue\/([A-Z0-9_-]+)/i);
    if (!m || !mockTickets[m[1].toUpperCase()]) {
      res.writeHead(404);
      res.end(JSON.stringify({ errorMessages: ["Not Found"] }));
      return;
    }
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify(mockTickets[m[1].toUpperCase()]));
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;
  const baseUrl = `http://127.0.0.1:${port}`;
  const jiraScript = path.resolve(__dirname, "../scripts/jira-fetch.mjs");
  const { spawn } = await import("node:child_process");
  const runJiraAsync = (cliArgs, extraEnv = {}) =>
    new Promise((resolve) => {
      const child = spawn(process.execPath, [jiraScript, ...cliArgs], {
        env: { ...process.env, AGENT_WORKFLOW_HOME: wfHome, JIRA_TOKEN: "mock-pat", ...extraEnv },
        stdio: ["ignore", "pipe", "pipe"],
      });
      const out = [];
      const err = [];
      child.stdout.on("data", (d) => out.push(d));
      child.stderr.on("data", (d) => err.push(d));
      child.on("close", (status) =>
        resolve({
          status,
          stdout: Buffer.concat(out).toString("utf8"),
          stderr: Buffer.concat(err).toString("utf8"),
        })
      );
    });

  try {
    process.env.AGENT_WORKFLOW_HOME = wfHome;
    execSync("git remote add origin https://ghe.corp.internal/payments/mobile-app.git", { cwd: repo, stdio: "ignore" });
    fs.mkdirSync(path.join(repo, "src"), { recursive: true });
    fs.writeFileSync(path.join(repo, "src/Transfer.kt"), "class Transfer\n");
    commitWithDate(repo, "init main", "2026-11-01T10:00:00Z");

    // MODE A: Pass 2 bare Jira URLs (`PAY-101` Story + `PAY-102` Sub-task) -> auto-combines into 1 unified PR!
    const combinedFetch = await runJiraAsync([
      "--repo",
      repo,
      "--issue",
      `${baseUrl}/browse/PAY-101 ${baseUrl}/browse/PAY-102`,
    ]);
    assert.equal(combinedFetch.status, 0);
    const combinedJson = JSON.parse(combinedFetch.stdout.trim());
    assert.equal(combinedJson.deliveryMode, "combined");
    assert.equal(combinedJson.deliveryModeDecisionRequired, false);
    assert.deepEqual(combinedJson.issueKeys, ["PAY-101", "PAY-102"]);
    assert.match(combinedJson.ticket.description, /Show remaining quota in HKD|Highlight banner in warning state/);
    assert.equal(combinedJson.ticket.comments.length, 2);

    fs.writeFileSync(path.join(repo, "src/Transfer.kt"), "class Transfer { fun banner() = \"HKD\" }\n");
    commitWithDate(repo, "Implement quota banner and zero state", "2026-11-12T10:00:00Z");

    const combinedPr = await publishPullRequest({
      repo,
      base: "main",
      body: "## Why\nDeliver transfer quota banner and zero-quota warning.",
      dryRun: true,
    });
    assert.equal(combinedPr.ok, true);
    assert.equal(combinedPr.headBranch, "feat/pay-101-pay-102");
    assert.match(combinedPr.title, /^PAY-101, PAY-102:/);
    assert.match(combinedPr.body, /\[PAY-101\]\(http:\/\/127\.0\.0\.1:\d+\/browse\/PAY-101\) \*\(Story\)\*/);
    assert.match(combinedPr.body, /\[PAY-102\]\(http:\/\/127\.0\.0\.1:\d+\/browse\/PAY-102\) \*\(Sub-task\)\*/);

    // Reset back to `main` to test MODE B (`separate` queue -> N independent branches & PRs)
    execSync("git checkout main", { cwd: repo, stdio: "ignore" });

    // First verify unlinked tickets with `auto` ask for developer confirmation (`deliveryModeDecisionRequired: true`)
    const unlinkedAuto = await runJiraAsync([
      "--repo",
      repo,
      "--issue",
      `${baseUrl}/browse/OPS-301,${baseUrl}/browse/OPS-302`,
    ]);
    const unlinkedAutoJson = JSON.parse(unlinkedAuto.stdout.trim());
    assert.equal(unlinkedAutoJson.deliveryModeDecisionRequired, true);

    // Now run in `--delivery-mode separate`: queues OPS-301 (1/2) then OPS-302 (2/2)
    const sepFetch = await runJiraAsync([
      "--repo",
      repo,
      "--delivery-mode",
      "separate",
      "--issue",
      `${baseUrl}/browse/OPS-301`,
      "--issue",
      `${baseUrl}/browse/OPS-302`,
    ]);
    const sepJson = JSON.parse(sepFetch.stdout.trim());
    assert.equal(sepJson.deliveryMode, "separate");
    assert.equal(sepJson.activeIssueKey, "OPS-301");
    assert.equal(sepJson.batchProgress, "1/2");

    // Complete Ticket #1 (`OPS-301`) on `feat/ops-301`
    fs.writeFileSync(path.join(repo, "src/CsvExport.kt"), "class CsvExport\n");
    commitWithDate(repo, "Add CSV timestamp column", "2026-11-13T10:00:00Z");
    const pr1 = await publishPullRequest({ repo, base: "main", dryRun: true });
    assert.equal(pr1.ok, true);
    assert.equal(pr1.headBranch, "feat/ops-301");
    assert.deepEqual(pr1.remainingQueuedIssues, ["OPS-302"]);

    // Advance queue -> cuts clean `fix/ops-302` directly off original `main` SHA (not stacked on `feat/ops-301`!) and activates `OPS-302` (Bug)!
    const adv = advanceBatchQueue({ repo, baseBranch: "main" });
    assert.equal(adv.ok, true);
    assert.equal(adv.hasNext, true);
    assert.equal(adv.activeIssueKey, "OPS-302");
    assert.equal(adv.batchProgress, "2/2");
    assert.equal(execSync("git symbolic-ref --short HEAD", { cwd: repo, encoding: "utf8" }).trim(), "fix/ops-302");
    assert.ok(!fs.existsSync(path.join(repo, "src/CsvExport.kt")));

    fs.writeFileSync(path.join(repo, "src/Filter.kt"), "class Filter\n");
    commitWithDate(repo, "Fix empty filter query crash", "2026-11-14T10:00:00Z");
    const pr2 = await publishPullRequest({ repo, base: "main", dryRun: true });
    assert.equal(pr2.ok, true);
    assert.equal(pr2.headBranch, "fix/ops-302");
    assert.match(pr2.body, /\[OPS-302\]\(http:\/\/127\.0\.0\.1:\d+\/browse\/OPS-302\)/);
    assert.doesNotMatch(pr2.body, /OPS-301/);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    if (prevWf === undefined) delete process.env.AGENT_WORKFLOW_HOME;
    else process.env.AGENT_WORKFLOW_HOME = prevWf;
    fs.rmSync(repo, { recursive: true, force: true });
    fs.rmSync(wfHome, { recursive: true, force: true });
  }
});

test("13. whole-repo Figma URL & multi-screen CANVAS/SECTION gate sets figmaScreenResolutionRequired=true, ranks candidateFrames, and blocks figma_fetch.mjs on CANVAS", async () => {
  // 1. URL parser unit assertions (whole-file, 0-1 root canvas, branch URL, concrete screen node)
  const wholeRepo = parseFigmaUrl("https://www.figma.com/design/RepoFileKey99/Enterprise-Mobile-App");
  assert.equal(wholeRepo.fileKey, "RepoFileKey99");
  assert.equal(wholeRepo.nodeId, "");
  assert.equal(wholeRepo.hasConcreteScreenNodeId, false);

  const rootCanvas = parseFigmaUrl("https://www.figma.com/design/RepoFileKey99/Enterprise-Mobile-App?node-id=0-1");
  assert.equal(rootCanvas.nodeId, "0:1");
  assert.equal(rootCanvas.hasConcreteScreenNodeId, false);

  const branchScreen = parseFigmaUrl(
    "https://www.figma.com/design/RepoFileKey99/branch/BranchKey77/Enterprise-Mobile-App?node-id=204-88"
  );
  assert.equal(branchScreen.fileKey, "BranchKey77");
  assert.equal(branchScreen.nodeId, "204:88");
  assert.equal(branchScreen.hasConcreteScreenNodeId, true);

  // 2. Spin up a local mock Figma REST API server to test whole-file discovery + multi-screen CANVAS blocking
  const mockFigmaDoc = {
    name: "Enterprise SuperApp Repository Figma",
    document: {
      id: "0:0",
      name: "Document",
      type: "DOCUMENT",
      children: [
        {
          id: "10:1",
          name: "Billing & Statements",
          type: "CANVAS",
          children: [
            {
              id: "101:10",
              name: "Login Screen",
              type: "FRAME",
              absoluteBoundingBox: { x: 0, y: 0, width: 390, height: 844 },
            },
            {
              id: "204:88",
              name: "账单分期详情页 Bill Installment Detail",
              type: "FRAME",
              absoluteBoundingBox: { x: 450, y: 0, width: 390, height: 844 },
            },
            {
              id: "101:99",
              name: "Tiny Chip",
              type: "COMPONENT",
              absoluteBoundingBox: { x: 0, y: 900, width: 48, height: 24 },
            },
          ],
        },
      ],
    },
  };

  const figmaServer = http.createServer((req, res) => {
    const u = new URL(req.url, "http://127.0.0.1");
    res.setHeader("Content-Type", "application/json");
    if (u.pathname === "/v1/files/RepoFileKey99") {
      res.end(JSON.stringify(mockFigmaDoc));
      return;
    }
    if (u.pathname === "/v1/files/RepoFileKey99/nodes") {
      const ids = (u.searchParams.get("ids") || "").split(",");
      const nodes = {};
      for (const id of ids) {
        if (id === "10:1") {
          nodes[id] = { document: mockFigmaDoc.document.children[0] };
        } else if (id === "204:88") {
          nodes[id] = { document: mockFigmaDoc.document.children[0].children[1] };
        }
      }
      res.end(JSON.stringify({ nodes }));
      return;
    }
    res.statusCode = 404;
    res.end(JSON.stringify({ error: "not found" }));
  });

  await new Promise((resolve) => figmaServer.listen(0, "127.0.0.1", resolve));
  const figmaBase = `http://127.0.0.1:${figmaServer.address().port}`;
  const prevToken = process.env.FIGMA_TOKEN;
  const prevBase = process.env.FIGMA_API_BASE;
  process.env.FIGMA_TOKEN = "figd_mock_intranet_token";
  process.env.FIGMA_API_BASE = figmaBase;

  try {
    // Case A: Whole-repo Figma URL without node-id -> flags blocker + ranks "账单分期详情页 Bill Installment Detail" #1!
    const wholeCheck = await inspectFigmaTargets(
      ["https://www.figma.com/design/RepoFileKey99/Enterprise-Mobile-App"],
      "Summary: 实现账单分期详情页 UI (Bill Installment)"
    );
    assert.equal(wholeCheck.figmaScreenResolutionRequired, true);
    assert.equal(wholeCheck.figmaTargets[0].status, "WHOLE_FILE_OR_PAGE_LINK");
    assert.equal(wholeCheck.figmaTargets[0].candidateFrames[0].nodeId, "204:88");
    assert.equal(wholeCheck.figmaTargets[0].candidateFrames[0].urlNodeId, "204-88");

    // Case B: Non-zero node-id pointing to a multi-screen CANVAS (`10-1`) -> ALSO caught as MULTI_SCREEN_CONTAINER!
    const canvasCheck = await inspectFigmaTargets(
      ["https://www.figma.com/design/RepoFileKey99/Enterprise-Mobile-App?node-id=10-1"],
      "Bill Installment"
    );
    assert.equal(canvasCheck.figmaScreenResolutionRequired, true);
    assert.equal(canvasCheck.figmaTargets[0].status, "MULTI_SCREEN_CONTAINER");
    assert.equal(canvasCheck.figmaTargets[0].candidateFrames[0].nodeId, "204:88");

    // Case C: Concrete single-screen Frame node-id (`204-88`) -> READY_SCREEN_NODE (0 blocker)!
    const readyCheck = await inspectFigmaTargets(
      ["https://www.figma.com/design/RepoFileKey99/Enterprise-Mobile-App?node-id=204-88"],
      "Bill Installment"
    );
    assert.equal(readyCheck.figmaScreenResolutionRequired, false);
    assert.equal(readyCheck.figmaTargets[0].status, "READY_SCREEN_NODE");

    // Case D: `figma_fetch.mjs` CLI `--discover` and container guard (exit code 3 instead of TypeError crash!)
    const figmaFetchScript = path.resolve(WORKFLOW_ROOT, "../../skills/figma-to-ui/scripts/figma_fetch.mjs");
    const runFigmaCli = (cliArgs) =>
      new Promise((resolve) => {
        const child = spawn(process.execPath, [figmaFetchScript, ...cliArgs], {
          env: { ...process.env, FIGMA_TOKEN: "figd_mock_intranet_token", FIGMA_API_BASE: figmaBase },
          stdio: ["ignore", "pipe", "pipe"],
        });
        let stdout = "";
        let stderr = "";
        child.stdout.on("data", (d) => (stdout += d.toString()));
        child.stderr.on("data", (d) => (stderr += d.toString()));
        child.on("close", (code) => resolve({ code, stdout, stderr }));
      });

    const discRes = await runFigmaCli(["--discover", "RepoFileKey99", "--query", "账单分期"]);
    assert.equal(discRes.code, 0);
    const discJson = JSON.parse(discRes.stdout.trim());
    assert.equal(discJson.candidateFrames[0].nodeId, "204:88");

    const tmpOut = fs.mkdtempSync(path.join(os.tmpdir(), "ewf-figma-guard-"));
    try {
      const blockedRes = await runFigmaCli(["RepoFileKey99", "10-1", tmpOut]);
      assert.equal(blockedRes.code, 3);
      const errJson = JSON.parse(blockedRes.stderr.trim());
      assert.equal(errJson.error, "FIGMA_MULTI_SCREEN_CONTAINER_BLOCKED");
      assert.equal(errJson.candidateFrames.length, 2);
    } finally {
      fs.rmSync(tmpOut, { recursive: true, force: true });
    }
  } finally {
    await new Promise((resolve) => figmaServer.close(resolve));
    if (prevToken === undefined) delete process.env.FIGMA_TOKEN;
    else process.env.FIGMA_TOKEN = prevToken;
    if (prevBase === undefined) delete process.env.FIGMA_API_BASE;
    else process.env.FIGMA_API_BASE = prevBase;
  }
});

test("14. 3-Tier Enterprise Base-Branch Resolution (zero sf-memory) & Pre-PR Upstream Sync/Conflict Detection", async () => {
  const repo = makeTempGitRepo();
  const bareOrigin = fs.mkdtempSync(path.join(os.tmpdir(), "ewf-bare-origin-"));
  const teammateClone = fs.mkdtempSync(path.join(os.tmpdir(), "ewf-teammate-"));
  const wfHome = fs.mkdtempSync(path.join(os.tmpdir(), "ewf-branch-wf-"));
  const prevWf = process.env.AGENT_WORKFLOW_HOME;
  const jiraScript = path.resolve(__dirname, "../scripts/jira-fetch.mjs");

  const runJiraCli = (cliArgs) =>
    spawnSync(process.execPath, [jiraScript, ...cliArgs], {
      cwd: repo,
      env: { ...process.env, AGENT_WORKFLOW_HOME: wfHome },
      encoding: "utf8",
    });

  try {
    process.env.AGENT_WORKFLOW_HOME = wfHome;
    execSync(`git init --bare "${bareOrigin}"`, { stdio: "ignore" });
    execSync("git remote add origin https://ghe.corp.internal/payments/release-app.git", {
      cwd: repo,
      stdio: "ignore",
    });
    execSync(`git remote add bare "${bareOrigin}"`, { cwd: repo, stdio: "ignore" });

    // 1. Setup `main`, `release/2026.12` (ahead of main), and `integration/q4`, with `origin/HEAD -> origin/main`
    fs.mkdirSync(path.join(repo, "src"), { recursive: true });
    fs.writeFileSync(path.join(repo, "src/App.kt"), "class App\n");
    commitWithDate(repo, "init main", "2026-11-01T10:00:00Z");
    execSync("git push bare main", { cwd: repo, stdio: "ignore" });

    execSync("git checkout -b integration/q4", { cwd: repo, stdio: "ignore" });
    fs.writeFileSync(path.join(repo, "src/Q4Flag.kt"), "object Q4Flag\n");
    commitWithDate(repo, "q4 integration init", "2026-11-05T10:00:00Z");
    execSync("git push bare integration/q4", { cwd: repo, stdio: "ignore" });

    execSync("git checkout main", { cwd: repo, stdio: "ignore" });
    execSync("git checkout -b release/2026.12", { cwd: repo, stdio: "ignore" });
    fs.writeFileSync(path.join(repo, "src/ReleaseConfig.kt"), "object ReleaseConfig { val ver = \"2026.12\" }\n");
    commitWithDate(repo, "cut release/2026.12", "2026-11-10T10:00:00Z");
    execSync("git push bare release/2026.12", { cwd: repo, stdio: "ignore" });

    // Mirror bare refs into `refs/remotes/origin/*` with `origin/HEAD -> origin/main`
    execSync("git fetch bare '+refs/heads/*:refs/remotes/origin/*'", { cwd: repo, stdio: "ignore" });
    execSync("git symbolic-ref refs/remotes/origin/HEAD refs/remotes/origin/main", { cwd: repo, stdio: "ignore" });

    // --- CASE A: Priority 2a (Starting directly on `release/2026.12` integration branch, bare Jira ticket) ---
    const fetchOnRelease = runJiraCli([
      "--repo",
      repo,
      "--issue",
      "PAY-901",
      "--text",
      "Summary: Add quota card on PayScreen",
    ]);
    assert.equal(fetchOnRelease.status, 0);
    const jsonA = JSON.parse(fetchOnRelease.stdout.trim());
    assert.equal(jsonA.baseBranch, "release/2026.12");
    assert.equal(jsonA.baseBranchSource, "starting-branch");
    assert.equal(jsonA.baseBranchDecisionRequired, false);
    assert.equal(getRecordedBaseBranch(repo), "release/2026.12");
    // Must NEVER store target integration branches in `sf-memory`!
    assert.equal(recallSession({ repo }).count, 0);

    // Cut `feat/pay-901` off `release/2026.12` and verify `final-diff-audit`, `feature-list`, and `open-pr` all use `release/2026.12` (NOT `main`!)
    execSync("git checkout -b feat/pay-901", { cwd: repo, stdio: "ignore" });
    fs.writeFileSync(path.join(repo, "src/PayScreen.kt"), "class PayScreen { fun render() = \"v1\" }\n");
    commitWithDate(repo, "PAY-901: add PayScreen", "2026-11-12T10:00:00Z");

    const auditA = await runFinalDiffAudit({ repo });
    assert.equal(auditA.ok, true);
    assert.equal(auditA.baseBranch, "release/2026.12");
    assert.equal(auditA.changedFilesCount, 1); // Only PayScreen.kt, NOT ReleaseConfig.kt!

    initFeatureList({
      repo,
      issueKey: "PAY-901",
      items: [{ category: "ui", description: "Render PayScreen quota card", steps: ["Verify render()"] }],
    });
    markFeaturePassed({ repo, issueKey: "PAY-901", indices: [1] });
    // Stamp reviews WITHOUT passing `--base`: must automatically bind to `release/2026.12` and match `open-pr.mjs`!
    assert.equal(recordReviewVerdict({ repo, issueKey: "PAY-901", reviewer: "standards", verdict: "PASS" }).ok, true);
    assert.equal(recordReviewVerdict({ repo, issueKey: "PAY-901", reviewer: "spec", verdict: "PASS" }).ok, true);

    const prA = await publishPullRequest({ repo, dryRun: true });
    assert.equal(prA.ok, true);
    assert.equal(prA.baseBranch, "release/2026.12");
    assert.equal(prA.headBranch, "feat/pay-901");

    // --- CASE B: Priority 1 (Explicit target branch in conversation prompt overrides starting branch) ---
    const fetchPromptOverride = runJiraCli([
      "--repo",
      repo,
      "--issue",
      "PAY-902",
      "--text",
      "请实现 PAY-902 账单导出，完成后合到 integration/q4",
    ]);
    const jsonB = JSON.parse(fetchPromptOverride.stdout.trim());
    assert.equal(jsonB.baseBranch, "integration/q4");
    assert.equal(jsonB.baseBranchSource, "explicit-prompt");
    assert.equal(jsonB.baseBranchDecisionRequired, false);

    // --- CASE C: Priority 2b (Locally pre-created `feat/pay-903` cut from `release/2026.12` before running agent) ---
    execSync("git checkout release/2026.12", { cwd: repo, stdio: "ignore" });
    execSync("git checkout -b feat/pay-903", { cwd: repo, stdio: "ignore" });
    const fetchLocalPrecreated = runJiraCli([
      "--repo",
      repo,
      "--issue",
      "PAY-903",
      "--text",
      "Summary: Precreated local branch ticket",
    ]);
    const jsonC = JSON.parse(fetchLocalPrecreated.stdout.trim());
    assert.equal(jsonC.baseBranch, "release/2026.12");
    assert.equal(jsonC.baseBranchSource, "precreated-branch-parent");
    assert.equal(jsonC.baseBranchDecisionRequired, false);

    // --- CASE D: Priority 3 (Remotely pre-created branch checked out while standing on `main` + bare Jira link) ---
    execSync(`git clone "${bareOrigin}" "${teammateClone}"`, { stdio: "ignore" });
    execSync('git config user.email "peer@corp.internal"', { cwd: teammateClone, stdio: "ignore" });
    execSync('git config user.name "Peer Dev"', { cwd: teammateClone, stdio: "ignore" });
    execSync("git checkout -b feat/pay-904 origin/release/2026.12", { cwd: teammateClone, stdio: "ignore" });
    execSync("git push origin feat/pay-904", { cwd: teammateClone, stdio: "ignore" });

    // Developer stands on `main` locally, fetches remote pre-created `origin/feat/pay-904`, checks it out, and only gives Jira link
    execSync("git checkout main", { cwd: repo, stdio: "ignore" });
    execSync("git fetch bare '+refs/heads/*:refs/remotes/origin/*'", { cwd: repo, stdio: "ignore" });
    execSync("git checkout -b feat/pay-904 refs/remotes/origin/feat/pay-904", { cwd: repo, stdio: "ignore" });

    const fetchRemotePrecreated = runJiraCli([
      "--repo",
      repo,
      "--issue",
      "PAY-904",
      "--text",
      "Summary: Remote precreated branch without target branch hint",
    ]);
    const jsonD = JSON.parse(fetchRemotePrecreated.stdout.trim());
    // Must NOT misidentify `main` from `checkout: moving from main to feat/pay-904`! Must ask user and rank `release/2026.12` #1!
    assert.equal(jsonD.baseBranchDecisionRequired, true);
    assert.equal(jsonD.baseBranchSource, "ambiguous-candidates");
    assert.equal(jsonD.candidateBaseBranches[0], "release/2026.12");

    fs.writeFileSync(path.join(repo, "src/PayScreen.kt"), "class PayScreen { fun pay904() = true }\n");
    commitWithDate(repo, "PAY-904: implement screen", "2026-11-13T10:00:00Z");

    // `open-pr.mjs` must block if Step 1 base branch ambiguity was never confirmed!
    const blockedAmbiguousPr = await publishPullRequest({ repo, dryRun: true });
    assert.equal(blockedAmbiguousPr.ok, false);
    assert.equal(blockedAmbiguousPr.stage, "BASE_BRANCH_CONFIRMATION_REQUIRED");
    assert.equal(blockedAmbiguousPr.candidateBaseBranches[0], "release/2026.12");

    // Confirm `--base release/2026.12` -> unlocks!
    const confirmBase = runJiraCli(["--repo", repo, "--issue", "PAY-904", "--base", "release/2026.12"]);
    assert.equal(JSON.parse(confirmBase.stdout.trim()).baseBranchDecisionRequired, false);

    // --- CASE E: Pre-PR Upstream Sync & Merge-Conflict Detection (`UPSTREAM_SYNC_REQUIRED` & `UPSTREAM_CONFLICT_DETECTED`) ---
    // E1. Teammate pushes a non-conflicting commit to `release/2026.12`
    execSync("git checkout release/2026.12", { cwd: teammateClone, stdio: "ignore" });
    fs.writeFileSync(path.join(teammateClone, "src/TeammateUtil.kt"), "object TeammateUtil\n");
    commitWithDate(teammateClone, "Teammate clean commit on release/2026.12", "2026-11-14T10:00:00Z");
    execSync("git push origin release/2026.12", { cwd: teammateClone, stdio: "ignore" });

    // Live `git fetch` probe via `inspectUpstreamBaseSync` against `bare` remote
    const liveFetchProbe = inspectUpstreamBaseSync(repo, "bare", "release/2026.12", { shouldFetch: true });
    assert.equal(liveFetchProbe.checked, true);
    assert.equal(liveFetchProbe.behindCount, 1);
    assert.equal(liveFetchProbe.hasConflict, false);

    execSync("git fetch bare '+refs/heads/*:refs/remotes/origin/*'", { cwd: repo, stdio: "ignore" });
    const blockedBehindPr = await publishPullRequest({ repo, dryRun: true });
    assert.equal(blockedBehindPr.ok, false);
    assert.equal(blockedBehindPr.stage, "UPSTREAM_SYNC_REQUIRED");
    assert.equal(blockedBehindPr.behindCount, 1);
    assert.equal(blockedBehindPr.hasConflict, false);

    // Merge upstream `origin/release/2026.12` cleanly -> PR succeeds!
    execSync('git merge --no-edit "origin/release/2026.12"', { cwd: repo, stdio: "ignore" });
    const syncedPrOk = await publishPullRequest({ repo, dryRun: true });
    assert.equal(syncedPrOk.ok, true);
    assert.equal(syncedPrOk.baseBranch, "release/2026.12");

    // E2. Teammate pushes a CONFLICTING commit on `src/PayScreen.kt` to `release/2026.12`
    fs.writeFileSync(path.join(teammateClone, "src/PayScreen.kt"), "class PayScreen { fun conflictingTeammateChange() = 99 }\n");
    commitWithDate(teammateClone, "Teammate conflicting PayScreen change", "2026-11-15T10:00:00Z");
    execSync("git push origin release/2026.12", { cwd: teammateClone, stdio: "ignore" });
    execSync("git fetch bare '+refs/heads/*:refs/remotes/origin/*'", { cwd: repo, stdio: "ignore" });

    const blockedConflictPr = await publishPullRequest({ repo, dryRun: true });
    assert.equal(blockedConflictPr.ok, false);
    assert.equal(blockedConflictPr.stage, "UPSTREAM_CONFLICT_DETECTED");
    assert.equal(blockedConflictPr.behindCount, 1);
    assert.equal(blockedConflictPr.hasConflict, true);
    assert.ok(blockedConflictPr.conflictedFiles.includes("src/PayScreen.kt"));
    assert.match(blockedConflictPr.error, /sf-conflict/);
  } finally {
    if (prevWf === undefined) delete process.env.AGENT_WORKFLOW_HOME;
    else process.env.AGENT_WORKFLOW_HOME = prevWf;
    fs.rmSync(repo, { recursive: true, force: true });
    fs.rmSync(bareOrigin, { recursive: true, force: true });
    fs.rmSync(teammateClone, { recursive: true, force: true });
    fs.rmSync(wfHome, { recursive: true, force: true });
  }
});

test("15. External Component Registry auto-resolution, sibling Figma precedent check, offline --reapply-registry, and Dual-Threshold page_shell visual gate", async () => {
  const repo = makeTempGitRepo();
  const wfHome = fs.mkdtempSync(path.join(os.tmpdir(), "ewf-comp-reg-"));
  const figmaOut = fs.mkdtempSync(path.join(os.tmpdir(), "ewf-figma-out-"));
  const figmaFetchScript = path.resolve(WORKFLOW_ROOT, "../../skills/figma-to-ui/scripts/figma_fetch.mjs");
  const verifyGateScript = path.resolve(WORKFLOW_ROOT, "../../skills/figma-to-ui/scripts/verify_dual_gate.mjs");
  const nodePathCandidate = path.join(
    os.homedir(),
    ".gemini/antigravity/scratch/compose-figma-experiment/pipeline/oss/node_modules"
  );

  // Mock Figma file with TWO sibling screens sharing the same mock TopBar (`comp:topbar`) & PrimaryButton (`comp:btn`)
  const mockDoc = {
    name: "Enterprise App Figma",
    document: {
      id: "0:0",
      name: "Document",
      type: "DOCUMENT",
      children: [
        {
          id: "1:1",
          name: "Settings Flow",
          type: "CANVAS",
          children: [
            {
              id: "100:1",
              name: "Account Settings (Existing Sibling)",
              type: "FRAME",
              absoluteBoundingBox: { x: 0, y: 0, width: 200, height: 400 },
              children: [
                {
                  id: "100:2",
                  name: "Common Header",
                  type: "INSTANCE",
                  componentId: "comp:topbar",
                  absoluteBoundingBox: { x: 0, y: 20, width: 200, height: 32 },
                },
                {
                  id: "100:3",
                  name: "Primary CTA",
                  type: "INSTANCE",
                  componentId: "comp:btn",
                  absoluteBoundingBox: { x: 16, y: 340, width: 168, height: 36 },
                },
              ],
            },
            {
              id: "200:1",
              name: "Notification Settings (New Page)",
              type: "FRAME",
              absoluteBoundingBox: { x: 300, y: 0, width: 200, height: 400 },
              children: [
                {
                  id: "200:2",
                  name: "Status Bar",
                  type: "FRAME",
                  absoluteBoundingBox: { x: 300, y: 0, width: 200, height: 20 },
                },
                {
                  id: "200:3",
                  name: "Common Header",
                  type: "INSTANCE",
                  componentId: "comp:topbar",
                  absoluteBoundingBox: { x: 300, y: 20, width: 200, height: 32 },
                },
                {
                  id: "200:4",
                  name: "Custom Reminder Card",
                  type: "FRAME",
                  fills: [{ type: "SOLID", color: { r: 0.1, g: 0.5, b: 0.9 } }],
                  absoluteBoundingBox: { x: 316, y: 80, width: 168, height: 90 },
                },
                {
                  id: "200:5",
                  name: "Primary CTA",
                  type: "INSTANCE",
                  componentId: "comp:btn",
                  absoluteBoundingBox: { x: 316, y: 340, width: 168, height: 36 },
                },
              ],
            },
          ],
        },
      ],
    },
  };

  const server = http.createServer((req, res) => {
    const u = new URL(req.url, "http://127.0.0.1");
    res.setHeader("Content-Type", "application/json");
    if (u.pathname === "/v1/files/AppFileKey") {
      res.end(JSON.stringify(mockDoc));
      return;
    }
    res.statusCode = 404;
    res.end("{}");
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const apiBase = `http://127.0.0.1:${server.address().port}`;

  try {
    execSync("git remote add origin https://ghe.corp.internal/mobile/unified-shell-app.git", {
      cwd: repo,
      stdio: "ignore",
    });

    // 1. `--check-siblings` finds that existing sibling screen `Account Settings` uses the exact same `comp:topbar`!
    // (Use async `spawn` so the in-process mock HTTP `server` event loop is not blocked!)
    const sibRes = await new Promise((resolve) => {
      const child = spawn(
        process.execPath,
        [
          figmaFetchScript,
          "--check-siblings",
          "AppFileKey",
          "--component-id",
          "comp:topbar",
          "--exclude-node",
          "200:1",
        ],
        {
          env: { ...process.env, AGENT_WORKFLOW_HOME: wfHome, FIGMA_TOKEN: "figd_mock", FIGMA_API_BASE: apiBase },
          stdio: ["ignore", "pipe", "pipe"],
        }
      );
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (d) => (stdout += d.toString()));
      child.stderr.on("data", (d) => (stderr += d.toString()));
      child.on("close", (status) => resolve({ status, stdout, stderr }));
    });
    assert.equal(sibRes.status, 0);
    const sibJson = JSON.parse(sibRes.stdout.trim());
    assert.equal(sibJson.matchingSiblingScreens.length, 1);
    assert.equal(sibJson.matchingSiblingScreens[0].screenName, "Account Settings (Existing Sibling)");

    // 2. Prepare `raw_v1.json`, `math_hints.json`, and `assets_manifest.json` for `200:1`, then bootstrap external `component_registry.json` + `--reapply-registry`
    const targetScreen = mockDoc.document.children[0].children[1];
    fs.writeFileSync(
      path.join(figmaOut, "raw_v1.json"),
      JSON.stringify({
        document: targetScreen,
        components: {
          "comp:topbar": { key: "k_topbar", name: "Common Header" },
          "comp:btn": { key: "k_btn", name: "Primary CTA" },
        },
        componentSets: {},
      })
    );
    fs.writeFileSync(path.join(figmaOut, "math_hints.json"), JSON.stringify({ viewport_dp: [200, 400] }));
    fs.writeFileSync(
      path.join(figmaOut, "assets_manifest.json"),
      JSON.stringify({
        screen_id: "200:1",
        name: "Notification Settings",
        viewport_dp: [200, 400],
        assets: [],
        components: [
          { node_id: "200:3", name: "Common Header", type: "INSTANCE", box_dp: [0, 20, 200, 32] },
          { node_id: "200:4", name: "Custom Reminder Card", type: "FRAME", box_dp: [16, 80, 168, 90] },
          { node_id: "200:5", name: "Primary CTA", type: "INSTANCE", box_dp: [16, 340, 168, 36] },
        ],
        text_boxes: [],
        system_chrome_boxes: [{ node_id: "200:2", name: "Status Bar", kind: "status_bar", box_dp: [0, 0, 200, 20] }],
      })
    );

    // First run `--reapply-registry` BEFORE registry exists -> discovers expected external path with `component_registry_exists: false`
    const coldReapply = spawnSync(
      process.execPath,
      [figmaFetchScript, "--reapply-registry", figmaOut, "--repo", repo],
      { env: { ...process.env, AGENT_WORKFLOW_HOME: wfHome }, encoding: "utf8" }
    );
    assert.equal(coldReapply.status, 0);
    const coldJson = JSON.parse(coldReapply.stdout.trim());
    assert.equal(coldJson.component_registry_exists, false);
    assert.match(coldJson.component_registry_path, /mobile__unified-shell-app\/component_registry\.json$/);
    // 0 files created inside `repo`!
    assert.equal(fs.existsSync(path.join(repo, "component_registry.json")), false);

    // Write external `component_registry.json` using strict DEFAULT 80% / 0.72 micro-diff thresholds (NO custom relaxation!)
    fs.mkdirSync(path.dirname(coldJson.component_registry_path), { recursive: true });
    fs.writeFileSync(
      coldJson.component_registry_path,
      JSON.stringify(
        {
          components: [
            {
              name: "StatefulPageScaffold",
              tier: "page_shell",
              import: "com.acme.ui.StatefulPageScaffold",
              signature: "StatefulPageScaffold(title, state, onRetry) { content() }",
              figma_component_ids: ["comp:topbar"],
              figma_box_region: "top_bar",
            },
            {
              name: "AppPrimaryButton",
              tier: "atomic",
              import: "com.acme.ui.AppPrimaryButton",
              signature: "AppPrimaryButton(text, onClick)",
              figma_component_ids: ["comp:btn"],
            },
          ],
        },
        null,
        2
      )
    );

    const warmReapply = spawnSync(
      process.execPath,
      [figmaFetchScript, "--reapply-registry", figmaOut, "--repo", repo],
      { env: { ...process.env, AGENT_WORKFLOW_HOME: wfHome }, encoding: "utf8" }
    );
    assert.equal(warmReapply.status, 0);
    const warmJson = JSON.parse(warmReapply.stdout.trim());
    assert.equal(warmJson.component_registry_exists, true);
    assert.equal(warmJson.matched_count, 2);

    // 3. Real pixel Dual-Threshold verification via `verify_dual_gate.mjs` (when jimp/pixelmatch/ssim.js node_modules are cached locally)
    if (fs.existsSync(path.join(nodePathCandidate, "jimp"))) {
      const { createRequire } = await import("node:module");
      const reqOss = createRequire(path.join(nodePathCandidate, "jimp", "package.json"));
      const { Jimp } = reqOss("jimp");

      const fillRect = (img, x, y, w, h, rgba) => {
        for (let py = Math.max(0, y); py < Math.min(img.bitmap.height, y + h); py++) {
          for (let px = Math.max(0, x); px < Math.min(img.bitmap.width, x + w); px++) {
            img.setPixelColor(rgba, px, py);
          }
        }
      };

      // Build 1x (200x400) Figma GT:
      const gtImg = new Jimp({ width: 200, height: 400, color: 0xffffffff });
      fillRect(gtImg, 0, 20, 200, 32, 0xf2f4f8ff); // Figma mock light header y=20..52 (32dp)
      fillRect(gtImg, 24, 30, 80, 10, 0x222222ff); // Figma header title ink
      fillRect(gtImg, 16, 80, 168, 90, 0x1a80e6ff); // Custom Reminder Card y=80..170
      fillRect(gtImg, 16, 340, 168, 36, 0xe95322ff); // Figma button y=340..376 (36dp, #E95322)

      // 3a. POSITIVE MICRO-DIFF: `StatefulPageScaffold` renders a 36dp light `#F7F8FA` TopBar at y=0..36 (+4dp taller, omitting 20dp OS StatusBar -> dy=-16dp shift!)
      // and `AppPrimaryButton` renders 32dp tall (`-4dp` token diff, `#DF4B1C` brand token) -> MUST PASS default 80% / 0.72!
      const renderedMicroDiff = new Jimp({ width: 200, height: 400, color: 0xffffffff });
      fillRect(renderedMicroDiff, 0, 0, 200, 36, 0xf7f8faff);
      fillRect(renderedMicroDiff, 24, 12, 80, 10, 0x1f2937ff);
      fillRect(renderedMicroDiff, 16, 64, 168, 90, 0x1a80e6ff); // Shifted by -16dp (y=64..154)
      fillRect(renderedMicroDiff, 16, 324, 168, 32, 0xdf4b1cff); // Shifted by -16dp, 32dp vs 36dp, #DF4B1C vs #E95322

      const gtPng = path.join(figmaOut, "gt.png");
      const goodPng = path.join(figmaOut, "good.png");
      const wrongThemeHeaderPng = path.join(figmaOut, "wrong_header.png");
      const badContentPng = path.join(figmaOut, "bad_content.png");
      await gtImg.write(gtPng);
      await renderedMicroDiff.write(goodPng);

      // Without `matched_components` (unregistered), `verify_dual_gate.mjs` FAILS due to -16dp content shift!
      const noRegManifest = path.join(figmaOut, "no_reg_manifest.json");
      const mfWithReg = JSON.parse(fs.readFileSync(path.join(figmaOut, "assets_manifest.json"), "utf8"));
      fs.writeFileSync(noRegManifest, JSON.stringify({ ...mfWithReg, matched_components: [] }, null, 2));

      const gateWithoutReg = spawnSync(process.execPath, [verifyGateScript, gtPng, goodPng, noRegManifest], {
        env: { ...process.env, NODE_PATH: nodePathCandidate },
        encoding: "utf8",
      });
      assert.equal(gateWithoutReg.status, 1);

      // With `component_registry.json` at strict default `80% / 0.72`, micro-diff TopBar + Button PASSES (`exit 0`)!
      const gateWithReg = spawnSync(
        process.execPath,
        [verifyGateScript, gtPng, goodPng, path.join(figmaOut, "assets_manifest.json")],
        { env: { ...process.env, NODE_PATH: nodePathCandidate }, encoding: "utf8" }
      );
      assert.equal(gateWithReg.status, 0, `Expected PASS at 80%/0.72 but got:\n${gateWithReg.stdout}\n${gateWithReg.stderr}`);
      assert.match(gateWithReg.stdout, /PAGE SHELL CONTENT SYNC: dy=-16dp/);

      // 3b. NEGATIVE WRONG-THEME BUG: Dark `#263238` TopBar against Light `#F2F4F8` Figma Header MUST FAIL default `80% / 0.72`!
      const renderedWrongHeader = renderedMicroDiff.clone();
      fillRect(renderedWrongHeader, 0, 0, 200, 36, 0x263238ff);
      fillRect(renderedWrongHeader, 24, 12, 80, 10, 0xffffffff);
      await renderedWrongHeader.write(wrongThemeHeaderPng);
      const gateWrongHeader = spawnSync(
        process.execPath,
        [verifyGateScript, gtPng, wrongThemeHeaderPng, path.join(figmaOut, "assets_manifest.json")],
        { env: { ...process.env, NODE_PATH: nodePathCandidate }, encoding: "utf8" }
      );
      assert.equal(gateWrongHeader.status, 1);
      assert.match(gateWrongHeader.stdout, /\[FAIL\]\[RepoComponent\] StatefulPageScaffold/);

      // 3c. NEGATIVE CUSTOM-CONTENT BUG: Breaking `Custom Reminder Card` inside `content` MUST ALSO FAIL!
      const renderedBad = renderedMicroDiff.clone();
      fillRect(renderedBad, 16, 64, 168, 90, 0xccccccff);
      await renderedBad.write(badContentPng);
      const gateBadContent = spawnSync(
        process.execPath,
        [verifyGateScript, gtPng, badContentPng, path.join(figmaOut, "assets_manifest.json")],
        { env: { ...process.env, NODE_PATH: nodePathCandidate }, encoding: "utf8" }
      );
      assert.equal(gateBadContent.status, 1);
      assert.match(gateBadContent.stdout, /\[FAIL\]\[NonText\] Custom Reminder Card/);
    }
  } finally {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(repo, { recursive: true, force: true });
    fs.rmSync(wfHome, { recursive: true, force: true });
    fs.rmSync(figmaOut, { recursive: true, force: true });
  }
});
