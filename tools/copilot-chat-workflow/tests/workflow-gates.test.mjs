import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execSync, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

import { isTestFile, isSourceFile } from "../scripts/file-classify.mjs";
import {
  evaluatePreCommitGates,
  isAutoApprovableSafeCommand,
  isAutoApprovableWorkspaceFileTool,
  GIT_PUSH_COMMAND_RE,
} from "../scripts/vscode-hook-runner.mjs";
import { ensureVsCodeSettings, installCopilotEntry, SPEC_SUPERFLOW_TERMINAL_AUTO_APPROVE_RULES } from "../install.mjs";
import { resolveVerifyDualGateScript } from "../scripts/legacy-compose-snapshot.mjs";
import {
  runFinalDiffAudit,
  stripAiAttributionFromMessage,
  auditCommitRangeForAiAttribution,
  sanitizeUnpushedAiCommits,
  AI_GIT_IDENTITY_RE,
  AI_COMMIT_TRAILER_ANY_RE,
} from "../scripts/final-diff-audit.mjs";
import http from "node:http";
import { spawn } from "node:child_process";
import {
  computeWorkspaceRunRoot,
  getRecordedBaseBranch,
  resolveBaseBranchForTicket,
  advanceBatchQueue,
  parseFigmaUrl,
  inspectFigmaTargets,
  parseGithubResourceUrl,
  extractQaGithubUrls,
  inspectQaGithubTargets,
} from "../scripts/jira-fetch.mjs";
import {
  parseGitHubRemote,
  buildStructuredPrBody,
  resolveGitHubApiBase,
  inspectUpstreamBaseSync,
  publishPullRequest,
} from "../scripts/open-pr.mjs";
import {
  watchPullRequest,
  resolveJenkinsBuildBaseCandidates,
  parseArgs as parseWatchPrArgs,
} from "../scripts/watch-pr.mjs";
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
  detectRemoteRepoDanger,
  compactBuildOutput,
  runSingleFileRepoLinter,
  markBugRedRequiredIfBugPrompt,
  recordBugRedTestResult,
  recordApprovedSyncCommand,
  syncWorkspaceRuntime,
} from "../scripts/memory-engine.mjs";
import {
  initFeatureList,
  markFeaturePassed,
  recordReviewVerdict,
  recordFigmaReviewVerdict,
  verifyFeatureList,
  computeRepoDiffFingerprint,
  computeThreeDotPatchFingerprint,
  computeProductionDiffFingerprint,
  computeProductionThreeDotFingerprint,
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
import {
  ensureWorkflowAuthorization,
  getLocalCalendarDate,
  redactRepoUrl,
} from "../scripts/auth-guard.mjs";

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

    // 3. Bug-fix workflows: supports BOTH 2-commit `sf-sequence` (Commit 1: RED test -> Commit 2: fix)
    //    AND UI/config Bug fixes without a practical unit-test seam (zero physical write-lock deadlock!)
    execSync("git checkout -- . && git checkout -b fix/pay-bug", { cwd: repo, stdio: "ignore" });
    markBugRedRequiredIfBugPrompt({ repo, promptText: "Type: Bug - fix payment rounding defect" });
    recordBugRedTestResult({
      repo,
      commandLine: "./gradlew testDebugUnitTest",
      toolOutput: "LegacyPaymentManagerTest > rounding FAILED\njava.lang.AssertionError",
      isError: true,
    });

    // Commit 1: stage & commit ONLY the RED regression test first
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

    // UI/config Bug without a unit-test seam (outside companion-required `payment` path) is NEVER deadlocked at commit!
    execSync("git checkout -- . && git checkout -b fix/ui-padding-bug main", { cwd: repo, stdio: "ignore" });
    fs.mkdirSync(path.join(repo, "src/ui"), { recursive: true });
    fs.writeFileSync(path.join(repo, "src/ui/HeaderBar.kt"), "package com.app.ui\nfun HeaderBar() = Unit\n");
    const uiBugCommitWithoutFakeTest = await evaluatePreCommitGates({
      repoDir: repo,
      commandLine: 'git commit -m "fix(ui): align HeaderBar top inset"',
    });
    assert.equal(uiBugCommitWithoutFakeTest.blocked, false);

    // 4. AI attribution / Co-authored-by trailers and `--author` overrides MUST be blocked deterministically!
    const copilotTrailerCommit = await evaluatePreCommitGates({
      repoDir: repo,
      commandLine:
        'git commit -m "fix(ui): align HeaderBar" -m "Co-authored-by: Copilot <223556219+Copilot@users.noreply.github.com>"',
    });
    assert.equal(copilotTrailerCommit.blocked, true);
    assert.match(copilotTrailerCommit.reason, /\[AI_ATTRIBUTION_FORBIDDEN\]/);

    const authorOverrideCommit = await evaluatePreCommitGates({
      repoDir: repo,
      commandLine: 'git commit --author="Copilot <copilot@github.com>" -m "fix(ui): align HeaderBar"',
    });
    assert.equal(authorOverrideCommit.blocked, true);
    assert.match(authorOverrideCommit.reason, /\[AI_ATTRIBUTION_FORBIDDEN\]/);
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

    // 1. TypeScript data DTO `export interface OrderPayload` AND developer's own untracked `notes.md` MUST NOT be falsely blocked!
    fs.writeFileSync(
      path.join(repo, "src/order/types.ts"),
      "export interface OrderPayload { id: string; cents: number; }\n"
    );
    fs.writeFileSync(
      path.join(repo, "tests/order.test.ts"),
      "import { OrderPayload } from '../src/order/types';\nconst sample: OrderPayload = { id: '1', cents: 500 };\n"
    );
    fs.writeFileSync(path.join(repo, "notes.md"), "# Local developer scratch notes\n");
    const cleanDtoAudit = await runFinalDiffAudit({ repo, base: "main" });
    assert.equal(cleanDtoAudit.ok, true);

    // Leaking an AI workflow state file (`feature_list.json`) outside `.audit/` IS still caught!
    fs.writeFileSync(path.join(repo, "feature_list.json"), "[]\n");
    const leakedStateAudit = await runFinalDiffAudit({ repo, base: "main" });
    assert.equal(leakedStateAudit.ok, false);
    assert.match(leakedStateAudit.hardFailures.join("\n"), /\[Repo Pollution Forbidden\]/);
    fs.unlinkSync(path.join(repo, "feature_list.json"));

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
  const tempHomeCopilot = fs.mkdtempSync(path.join(os.tmpdir(), "ewf install 测试-"));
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
      "sf-no-comments",
      "sf-interrogate",
      "sf-correct",
      "sf-reflect",
      "sf-hillclimb",
      "sf-ketchup",
      "sf-memory",
    ];
    for (const sk of expectedSkills) {
      assert.ok(parsed.skills.includes(sk), `Expected installed skill '${sk}'`);
    }
    const readInstalled = (rel) => fs.readFileSync(path.join(tempHomeCopilot, rel), "utf8");
    const commandRule = (rel) => {
      const text = readInstalled(rel);
      return text.slice(text.indexOf("**Shell commands:**"), text.indexOf("**Workspace first:**"));
    };
    const rule = commandRule("agents/spec-superflow.agent.md");
    assert.match(rule ?? "", /reuse.*same target/i);
    assert.match(rule, /file tools.*inline scripts.*reusable script/i);
    assert.match(rule, /pass.*command.*workers/i);
    assert.match(rule, /inherit the process environment/i);
    assert.equal(commandRule("skills/spec-superflow/SKILL.md"), rule);
    assert.doesNotMatch(readInstalled("skills/sf-figma/SKILL.md"), /FIGMA_TOKEN\s*=/);
    const deliveryPlan = (rel) => {
      const text = readInstalled(rel);
      const plan = text.slice(text.indexOf("## Playbook Steps"), text.indexOf("### 1."));
      for (const route of ["Bug fix", "Feature"]) {
        const steps = plan.split("\n").find(line => line.startsWith(`- **${route}:**`));
        assert.match(steps ?? "", /commit.*review.*open .*PR.*watch/i, `${rel}: ${route}`);
      }
      assert.match(plan, /investigation.*no PR/i, rel);
      assert.doesNotMatch(plan, /include delivery only when authorized/i, rel);
      const publication = text.slice(text.indexOf("### 6."), text.indexOf("### 7."));
      assert.doesNotMatch(publication, /## Verification/i, rel);
      assert.match(publication, /--require-review[\s\S]*node .*open-pr\.mjs[\s\S]*Verify the open PR URL/, rel);
      return plan;
    };
    assert.equal(deliveryPlan("agents/spec-superflow.agent.md"), deliveryPlan("skills/spec-superflow/SKILL.md"));
    const verificationSteps = (rel) => {
      const text = readInstalled(rel);
      const steps = text.slice(text.indexOf("### 4."), text.indexOf("### 6."));
      assert.ok(steps.includes("Read .audit/.runtime/skills/sf-sequence/SKILL.md"), rel);
      assert.ok(steps.includes('Verify on the matching surface. "Inconclusive" or wrong-surface is not a pass. Flag it.'), rel);
      assert.ok(steps.includes("prove behavior is unchanged on the real artifact across every consumer"), rel);
      const integrated = steps.indexOf("verify the integrated result");
      assert.ok(steps.indexOf("Verify on the matching surface.") < integrated, rel);
      assert.ok(integrated < steps.indexOf("run `git commit`"), rel);
      assert.ok(text.indexOf("### 6.") < text.indexOf("Execute **`sf-review`**"), rel);
      assert.doesNotMatch(text, /stage\/commit .*failing RED test/, rel);
      return steps;
    };
    assert.equal(verificationSteps("agents/spec-superflow.agent.md"), verificationSteps("skills/spec-superflow/SKILL.md"));
    const sequence = readInstalled("skills/sf-sequence/SKILL.md");
    assert.match(sequence, /module.*cannot replace.*app build/i);
    assert.match(sequence, /Skip device work only for non-runtime changes that do not alter production runtime code or configuration/i);
    assert.match(sequence, /before final commit on any client production code or configuration change, build the affected app variant/i);
    assert.match(sequence, /rerun the failed check/i);
    assert.doesNotMatch(sequence, /do not claim unrelated pre-existing failures as regressions/i);
    assert.match(sequence, /upstream screen, auth\/login gate, or local environment\/config error[\s\S]*`Inconclusive`[\s\S]*never waived as an unrelated pre-existing failure/i);
    assert.match(sequence, /without modifying production source code to bypass errors[\s\S]*stop before `git commit` \(`BLOCKED`\)[\s\S]*ask the user with the specific blocking screen and reason/i);
    assert.match(readInstalled("skills/sf-debug/SKILL.md"), /Unit tests show branch behavior, not bug absence/);
    const debugSkill = readInstalled("skills/sf-debug/SKILL.md");
    assert.match(debugSkill, /No red-capable repro, no Phase 2/);
    assert.match(debugSkill, /Do \*\*not\*\* proceed to hypothesise or edit production code without a loop\./);
    assert.match(debugSkill, /Belt-and-suspenders code that "might help"/);
    assert.doesNotMatch(debugSkill, /ViewModel/);
    const designSkill = readInstalled("skills/sf-design/SKILL.md");
    assert.match(designSkill, /Redesign from First Principles/);
    assert.match(designSkill, /Propagate the change through every reference: types, docs, examples/);
    assert.doesNotMatch(designSkill, /add no unrequested validators, compatibility switches, or per-caller boolean flags/);
    assert.doesNotMatch(designSkill, /Laziness Protocol \(Apply First\)/);
    assert.doesNotMatch(designSkill, /Base-debt note/);
    assert.doesNotMatch(designSkill, /refactoring unrelated shared infrastructure/);
    assert.ok(
      designSkill.indexOf("## 1. Redesign from First Principles") >= 0 &&
        designSkill.indexOf("## 2. Laziness Protocol") > designSkill.indexOf("## 1. Redesign from First Principles")
    );
    assert.match(designSkill, /Where to put the seam is its own design decision, distinct from what goes behind it/);
    assert.match(designSkill, /Contrast candidate shapes by `depth`[\s\S]*`locality`[\s\S]*`seam placement`/);
    assert.match(designSkill, /Shallow module = large interface/);
    assert.match(designSkill, /Experience First/);
    const reviewSkill = readInstalled("skills/sf-review/SKILL.md");
    assert.match(reviewSkill, /The repo overrides:/);
    assert.match(reviewSkill, /user-confirmed clarifications/);
    assert.match(reviewSkill, /worse than base/);
    assert.match(reviewSkill, /report a problem the base already has in one line/i);
    assert.doesNotMatch(reviewSkill, /shared base infrastructure/);
    assert.match(reviewSkill, /Shallow Module & Middle Man/);
    assert.match(reviewSkill, /materially lowers reader load or reduces intrusion/);
    assert.doesNotMatch(reviewSkill, /Tier B smells are labelled heuristics \(`Judgment Notes`\)/);
    assert.match(reviewSkill, /beforeUiTexts/);
    assert.match(reviewSkill, /Verify every output by checking the real thing directly: run the feature, read the actual value, inspect the diff/i);
    assert.match(reviewSkill, /editable in-repo component was registered for `80%` component tolerance/i);
    assert.doesNotMatch(reviewSkill, /class\/ViewModel\/function/);
    assert.doesNotMatch(reviewSkill, /Even on PASS, cite the example paths and what matched or differed/);
    assert.doesNotMatch(reviewSkill, /Boundary & Type System Discipline:/);
    assert.doesNotMatch(reviewSkill, /Single State Owner & Domain Modeling/);
    const testSkill = readInstalled("skills/sf-test/SKILL.md");
    const mockingDoc = readInstalled("skills/sf-test/mocking.md");
    assert.match(testSkill, /The repo overrides:/);
    assert.match(testSkill, /Judge each test against two imagined edits:/);
    assert.doesNotMatch(testSkill, /Prove test sensitivity|surgical single-line mutation/);
    assert.doesNotMatch(testSkill, /pure UI layout, build config, device\/bridge-only surface/);
    assert.match(testSkill, /applicable unit, UI, or snapshot test suite, only when genuinely no practical test seam exists/);
    assert.doesNotMatch(testSkill, /ViewModel/);
    assert.doesNotMatch(testSkill, /Refactor Only While GREEN/);
    assert.match(mockingDoc, /The repo overrides:/);
    assert.doesNotMatch(mockingDoc, /ViewModel/);
    assert.doesNotMatch(sequence, /git checkout-index --all --prefix=<absolute-temp-dir>/);
    assert.match(sequence, /The subtraction before the reshape\./);
    assert.match(sequence, /suspect the observation method before the system/i);
    assert.match(sequence, /proxies do not count/i);
    assert.match(sequence, /Verify every output by checking the real thing directly: run the feature, read the actual value, inspect the diff/i);
    assert.match(sequence, /capture the action and the resulting state, not just the final screen/i);
    assert.match(sequence, /type check and lint are not a pin/i);
    assert.match(debugSkill, /Fix Root Causes/);
    assert.match(debugSkill, /Binary-Search the Cause/i);
    assert.match(designSkill, /30 seconds/);
    assert.match(designSkill, /Deletion Test/);
    assert.match(testSkill, /Do not change tests merely to match a wrong implementation/);
    assert.match(readInstalled("skills/sf-test/tests.md"), /Verifying through external means instead of interface/);
    assert.doesNotMatch(readInstalled("skills/sf-how/SKILL.md"), /dialog or popup/i);
    const clarifySkill = readInstalled("skills/sf-clarify/SKILL.md");
    assert.match(clarifySkill, /shared understanding/i);
    assert.match(clarifySkill, /Product direction comes from the human\. Execution should not block/);
    assert.doesNotMatch(clarifySkill, /Do not park reversible work for the human/);
    const figmaSkill = readInstalled("skills/sf-figma/SKILL.md");
    assert.match(figmaSkill, /--discover <fileKey>/);
    assert.match(figmaSkill, /States confirmed to have no separate Figma Frame/);
    assert.doesNotMatch(figmaSkill, /e\.g\., Figma only provides `Loaded`, while the screen also implements/);
    assert.match(figmaSkill, /Code reuse never excuses lower visual fidelity on the current screen/i);
    assert.match(figmaSkill, /Read-only external library \/ binary Design-System SDK components/i);
    assert.match(readInstalled("skills/sf-babysit/references/bugbot-triage.md"), /Do not skip when/i);
    assert.match(readInstalled("skills/sf-create-verify/SKILL.md"), /Never kill by process name/i);
    assert.match(readInstalled("skills/sf-hillclimb/references/benchmark-checklist.md"), /inconclusive/i);
    assert.match(readInstalled("skills/sf-ketchup/SKILL.md"), /Markdown table is not a visual/);
    assert.match(readInstalled("skills/sf-pickup/SKILL.md"), /-wip\.patch/);
    assert.match(readInstalled("skills/sf-reflect/SKILL.md"), /Never open a PR or push/i);
    assert.match(readInstalled("skills/sf-trail/SKILL.md"), /Audit the log against the session/i);
    assert.doesNotMatch(readInstalled("skills/sf-correct/SKILL.md"), /getRawString\(StringKeys\.xxx\)/);
    assert.doesNotMatch(readInstalled("skills/sf-trail/SKILL.md"), /ViewModel|rawfile/);
    for (const rel of ["agents/spec-superflow.agent.md", "skills/spec-superflow/SKILL.md"]) {
      const superflow = readInstalled(rel);
      assert.match(superflow, /Attack the Premise/i, rel);
      assert.match(superflow, /candor over sycophancy/i, rel);
      assert.match(superflow, /No skip-with-reason escape on delegation/, rel);
      assert.doesNotMatch(superflow, /skipping heavy two-shape/, rel);
      assert.doesNotMatch(superflow, /skipping areas already settled in `recall-session`/, rel);
      assert.match(superflow, /using `recall-session` as pointers to verify against live `HEAD` files/, rel);
      assert.doesNotMatch(superflow, /client interactions/, rel);
      assert.match(superflow, /when client runtime changes are affected/, rel);
      assert.match(superflow, /For client runtime changes, exercise the affected flow/, rel);
      assert.match(superflow, /passing any user-confirmed `sf-clarify` decisions in the Spec reviewer's kickoff brief/, rel);
      assert.match(superflow, /Environment variables explicitly required by repository documentation or `sf-memory`/, rel);
      assert.match(superflow, /Check presence without printing secrets; never put credentials on the command line or change machine settings\./, rel);
      assert.doesNotMatch(superflow, /<20`-line single-file/, rel);
      assert.match(superflow, /Reporting pre-existing base debt in one line never waives a blocked verification check or an unreachable target screen\/flow in the running app\./, rel);
      assert.match(superflow, /upstream screen or local environment\/config error that blocks reaching the target flow is `Inconclusive` and blocks `git commit`/i, rel);
      assert.match(superflow, /upstream screen \(e\.g\., home\/login error state\) or local environment\/config error[\s\S]*`Inconclusive`[\s\S]*never waived as unrelated pre-existing debt/i, rel);
      assert.match(superflow, /never altering production code to bypass errors[\s\S]*stop before `git commit` and Step 6 \(`BLOCKED`\)[\s\S]*ask the user via `sf-clarify` with the specific blocking screen and reason/i, rel);
      assert.doesNotMatch(superflow, /never hand-roll a parallel duplicated config\/schema\/file/, rel);
      assert.doesNotMatch(superflow, /bolting a per-caller boolean flag/, rel);
      assert.match(superflow, /Redesign from First Principles/, rel);
      assert.match(superflow, /Report a problem the base already has in one line\./, rel);
      assert.doesNotMatch(superflow, /Apply \*\*`Laziness Protocol`\*\* first/, rel);
      assert.doesNotMatch(superflow, /refactoring unrelated shared infrastructure/, rel);
      assert.match(superflow, /modules, build\/configuration\/resource files/, rel);
      assert.doesNotMatch(superflow, /test sensitivity checks/, rel);
      assert.doesNotMatch(superflow, /Do not park reversible work for the human/, rel);
      assert.match(superflow, /Where to put the seam is its own design decision/i, rel);
      assert.match(superflow, /capture the action and the resulting state, not just the final screen/i, rel);
      assert.match(superflow, /not merely "it compiles"/i, rel);
      assert.match(superflow, /never editable in-repo components left unparameterized/i, rel);
      assert.match(superflow, /reaches and exercises the delivered behavior without depending on any uncommitted code or runtime\/feature configuration edits/, rel);
    }
    assert.ok(!fs.existsSync(path.join(tempHomeCopilot, "skills/spec-superflow/worker.md")));
    assert.ok(fs.existsSync(path.join(tempHomeCopilot, "skills/sf-no-comments/references/comment-sicko.md")));
    assert.ok(fs.existsSync(path.join(tempHomeCopilot, "skills/sf-hillclimb/references/benchmark-checklist.md")));
    assert.ok(fs.existsSync(path.join(tempHomeCopilot, "skills/sf-babysit/references/bugbot-triage.md")));
    assert.ok(!fs.existsSync(path.join(tempHomeCopilot, "skills/spec-superflow/roles")));
    assert.ok(fs.existsSync(path.join(tempHomeCopilot, "hooks/workflow-guards.json")));
    assert.ok(!fs.existsSync(path.join(tempHomeCopilot, "scripts/grammars")));
    assert.ok(!fs.existsSync(path.join(tempHomeCopilot, "scripts/ast-engine.mjs")));
    assert.ok(!fs.existsSync(path.join(tempHomeCopilot, "scripts/pick-golden-refs.mjs")));
    assert.ok(!fs.existsSync(path.join(tempHomeCopilot, "scripts/signature-and-quality-gate.mjs")));
    assert.ok(fs.existsSync(path.join(tempHomeCopilot, "scripts/vscode-hook-runner.mjs")));
    const hooks = JSON.parse(readInstalled("hooks/workflow-guards.json")).hooks;
    assert.equal(Object.keys(hooks).length, 9);
    for (const hook of Object.values(hooks).flat()) {
      assert.equal(hook.command, parsed.hookCommand);
      assert.ok(hook.command.includes(process.execPath));
      assert.ok(hook.command.includes(tempHomeCopilot));
    }
    if (process.platform !== "win32") {
      const cwd = path.join(tempHomeCopilot, "empty repo");
      fs.mkdirSync(cwd);
      execSync("git init -q", { cwd });
      for (const event of ["SessionStart", "SubagentStart", "UserPromptSubmit"]) {
        const out = execSync(hooks[event][0].command, {
          cwd, encoding: "utf8", input: JSON.stringify({ cwd, hook_event_name: event, prompt: "test" }),
          env: { ...process.env, PATH: "/usr/bin:/bin", AGENT_WORKFLOW_HOME: tempHomeCopilot },
        });
        assert.match(JSON.parse(out).hookSpecificOutput.additionalContext, /\.audit\/\.runtime\/skills\/<name>\/SKILL.md/);
      }
      const run = spawnSync(process.execPath, [".audit/.runtime/scripts/feature-list.mjs", "--mode=show", "--repo", ".", "--issue", "TEST-1"], { cwd, encoding: "utf8" });
      assert.equal(run.status, 0, run.stderr);
      assert.equal(JSON.parse(run.stdout).issueKey, "TEST-1");
    }

    for (const name of expectedSkills) {
      const rel = "skills/" + name + "/SKILL.md";
      const full = readInstalled(rel);
      installCopilotEntry(path.join(tempHomeCopilot, "skills"), name);
      const entry = readInstalled(rel);
      assert.equal(entry.split("---")[1], full.split("---")[1]);
      assert.ok(entry.includes(".audit/.runtime/skills/" + name + "/SKILL.md"));
      assert.ok(!entry.includes("](mocking.md)"));
    }
    execSync(`node "${INSTALL_SCRIPT}" --target "${tempHomeCopilot}" --uninstall`, { encoding: "utf8" });
    assert.ok(!fs.existsSync(path.join(tempHomeCopilot, "agents/spec-superflow.agent.md")));
    assert.ok(!fs.existsSync(path.join(tempHomeCopilot, "hooks/workflow-guards.json")));
  } finally {
    fs.rmSync(tempHomeCopilot, { recursive: true, force: true });
  }
});

test("VS Code settings register local skills idempotently and respect explicit restrictions", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ewf-settings-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const settingsPath = path.join(root, "settings.json");
  const rules = "chat.tools.terminal.autoApprove";
  const skills = "chat.agentSkillsLocations";
  const read = () => JSON.parse(fs.readFileSync(settingsPath, "utf8"));
  fs.writeFileSync(settingsPath, JSON.stringify({ [rules]: true, [skills]: { ".custom": true } }));
  assert.deepEqual(ensureVsCodeSettings({ settingsPath }).blocked, []);
  assert.deepEqual(read()[skills], { ".custom": true, ".audit/.runtime/skills": true });
  assert.deepEqual(read()[rules], SPEC_SUPERFLOW_TERMINAL_AUTO_APPROVE_RULES);
  assert.equal(ensureVsCodeSettings({ settingsPath }).updated, false);
  fs.writeFileSync(settingsPath, JSON.stringify({ "chat.useHooks": false, [rules]: { rg: false }, [skills]: { ".audit/.runtime/skills": false } }));
  assert.equal(ensureVsCodeSettings({ settingsPath }).blocked.length, 2);
  assert.equal(read()[rules].rg, false);
  assert.equal(read()["chat.useHooks"], false);
  fs.writeFileSync(settingsPath, "// keep me\n{}");
  assert.ok(ensureVsCodeSettings({ settingsPath }).blocked.length);
  assert.equal(fs.readFileSync(settingsPath, "utf8"), "// keep me\n{}");
});

test("PR cleanup preserves Markdown examples and similarly named sections", () => {
  const example = "## What changed\n~~~md\n## Verification\n~~~\n\n## Verification settings\nKeep these.";
  const rawBody = example + "\n\n## Verification\n```text\n## Test output\n```\n\n## Checklist\n- [x] Accepted";
  assert.equal(buildStructuredPrBody({ rawBody }), example + "\n\n## Checklist\n- [x] Accepted\n");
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

    // An existing local UI comparison must not create an attachment commit or a second remote ref.
    const wfHome = fs.mkdtempSync(path.join(os.tmpdir(), "ewf-pr-body-"));
    const bareRemote = fs.mkdtempSync(path.join(os.tmpdir(), "ewf-pr-origin-"));
    const prevWf = process.env.AGENT_WORKFLOW_HOME;
    try {
      process.env.AGENT_WORKFLOW_HOME = wfHome;
      execSync(`git init --bare "${bareRemote}"`, { stdio: "ignore" });
      execSync(`git remote set-url --push origin "${bareRemote}"`, { cwd: repo, stdio: "ignore" });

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
            steps: [
              "Open Profile while loading -> shows loading state; tapping Retry on error reloads profile",
              "Loaded account -> displays avatar, full name, and Edit button spacing matching design",
            ],
          },
          {
            category: "logic",
            description: "Tap Edit Profile opens the Edit Profile screen",
            steps: ["Tap Edit Profile opens the Edit Profile screen."],
          },
        ],
      });
      markFeaturePassed({ repo, issueKey: "PROJ-909", indices: [1, 2] });
      recordReviewVerdict({ repo, issueKey: "PROJ-909", reviewer: "spec", verdict: "PASS", summary: "All steps met", base: "main" });
      recordReviewVerdict({ repo, issueKey: "PROJ-909", reviewer: "standards", verdict: "PASS", summary: "Clean idioms", base: "main" });

      // Simulate screenshots left over from an earlier run.
      const shotsDir = path.join(path.dirname(flRes.listPath), "screenshots");
      fs.mkdirSync(shotsDir, { recursive: true });
      const pngMagic = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
      const refPng = path.join(shotsDir, "01-figma-reference.png");
      const actPng = path.join(shotsDir, "02-ui-rendered.png");
      fs.writeFileSync(refPng, pngMagic);
      fs.writeFileSync(actPng, pngMagic);

      const gh = path.join(wfHome, "gh");
      fs.writeFileSync(gh, `#!/bin/sh
case "$1 $2" in
  "--version ") exit 0 ;;
  "pr list")
    if test -f "$AGENT_WORKFLOW_HOME/draft"; then
      echo '[{"number":1,"url":"https://github.com/acme/demo/pull/1","isDraft":true}]'
    elif test -f "$AGENT_WORKFLOW_HOME/published.md"; then
      echo '[{"number":1,"url":"https://github.com/acme/demo/pull/1"}]'
    else
      echo '[]'
    fi ;;
  "pr edit") exit 0 ;;
  "pr create")
    while [ "$1" != "--body-file" ] && [ "$#" -gt 0 ]; do shift; done
    cp "$2" "$AGENT_WORKFLOW_HOME/published.md" || exit 1
    echo "https://github.com/acme/demo/pull/1" ;;
  "api /repos/acme/demo/pulls/1")
    printf '{"state":"open","mergeable":true,"mergeable_state":"clean","head":{"sha":"%s","ref":"feat/proj-909"},"base":{"ref":"main"}}' "$(git rev-parse HEAD)" ;;
  "api graphql") echo '{"data":{"repository":{"pullRequest":{"reviewThreads":{"nodes":[]}}}}}' ;;
  "api /repos/acme/demo/commits/"*/status)
    if test -f "$AGENT_WORKFLOW_HOME/failed"; then
      echo '{"state":"failure","statuses":[{"context":"Jenkins","state":"failure"}]}'
    else
      echo '{"state":"success","statuses":[{"context":"Jenkins","state":"success"}]}'
    fi ;;
  "api /repos/acme/demo/commits/"*/check-runs*) echo '{"check_runs":[]}' ;;
  *) exit 1 ;;
esac
`, { mode: 0o755 });
      const publishCli = (...flags) => spawnSync(process.execPath, [
        path.join(WORKFLOW_ROOT, "scripts/open-pr.mjs"), "--repo", repo, "--base", "main", "--allow-behind-base",
        "--body", "## Why\nRefresh profile header.\n\n## Verification\n### Android\nLocal build log",
        ...flags,
      ], {
        encoding: "utf8",
        timeout: 10000,
        env: { ...process.env, PATH: wfHome + path.delimiter + process.env.PATH, GIT_ALLOW_PROTOCOL: "file", GH_TOKEN: "", GITHUB_TOKEN: "", GITHUB_API_URL: "", GITHUB_GRAPHQL_URL: "", GITHUB_PR_DRAFT: "" },
      });
      const publish = publishCli();
      assert.equal(publish.status, 0, publish.stderr || publish.stdout);
      assert.equal(JSON.parse(publish.stdout).action, "created");
      assert.equal(JSON.parse(publish.stdout).watch.kind, "READY");
      assert.match(publish.stderr, /PUBLISHED.*acme\/demo\/pull\/1/);
      fs.writeFileSync(path.join(wfHome, "failed"), "");
      const updated = publishCli();
      assert.equal(updated.status, 4, updated.stderr);
      const result = JSON.parse(updated.stdout);
      assert.equal(result.action, "updated");
      assert.equal(result.published, true);
      assert.equal(result.stage, "PR_WATCH");
      assert.equal(result.watch.blocker.kind, "failing-checks");
      for (const flag of ["--no-watch", "--draft", "--dry-run"]) {
        const skipped = publishCli(flag);
        assert.equal(skipped.status, 0, skipped.stderr);
        assert.equal(JSON.parse(skipped.stdout).watch, undefined);
        assert.doesNotMatch(skipped.stderr, /PUBLISHED/);
      }
      fs.writeFileSync(path.join(wfHome, "draft"), "");
      const existingDraft = publishCli();
      assert.equal(existingDraft.status, 0, existingDraft.stderr);
      assert.equal(JSON.parse(existingDraft.stdout).draft, true);
      assert.doesNotMatch(existingDraft.stderr, /PUBLISHED/);
      const refs = execSync(`git --git-dir="${bareRemote}" for-each-ref --format="%(refname)" refs/heads`, { encoding: "utf8" });
      assert.equal(refs.trim(), "refs/heads/feat/proj-909");
      const publishedBody = fs.readFileSync(path.join(wfHome, "published.md"), "utf8");
      assert.match(publishedBody, /Refresh profile header\./);
      assert.doesNotMatch(publishedBody, /## Verification|### Android|Local build log/);
      assert.doesNotMatch(publishedBody, /UI Screenshots|pr-assets|<img|\.png/);
      assert.match(publishedBody, /## Checklist/);
      assert.deepEqual(fs.readFileSync(actPng), pngMagic);

      // The preview keeps the design link, Jira ticket, and verification checklist.
      const richPr = await publishPullRequest({
        repo,
        base: "main",
        branch: "feat/proj-909",
        body: "## Why\r\nRefresh profile header.\r\n\r\n## verification\r\nLocal test log\r\n\r\n## What changed\r\n- Updated `src/App.kt`",
        dryRun: true,
      });
      assert.equal(richPr.ok, true);
      assert.doesNotMatch(richPr.body, /## verification|Local test log/i);
      assert.match(richPr.body, /## What changed\r?\n- Updated `src\/App.kt`/);
      assert.match(richPr.body, /## Jira/);
      assert.match(richPr.body, /\[PROJ-909\]\(https:\/\/jira\.corp\.internal\/browse\/PROJ-909\)/);
      assert.match(richPr.body, /\[Figma Design\]\(https:\/\/www\.figma\.com\/design\/abc123\/Profile\?node-id=1-2\)/);
      assert.doesNotMatch(richPr.body, /UI Screenshots|pr-assets|<img|\.png/);
      assert.match(richPr.body, /## Checklist/);
      assert.match(richPr.body, /- \[x\] \*\*\[ui\]\*\* Render updated Profile Header card matching Figma spec/);
      assert.match(richPr.body, /\n  - Open Profile while loading -> shows loading state/);
      assert.match(richPr.body, /\n  - Loaded account -> displays avatar, full name, and Edit button spacing matching design/);
      assert.match(richPr.body, /- \[x\] \*\*\[logic\]\*\* Tap Edit Profile opens the Edit Profile screen/);
      assert.doesNotMatch(richPr.body, /\n  - Tap Edit Profile opens the Edit Profile screen/);
      assert.doesNotMatch(richPr.body, /Dual-axis blind review passed|golden-reference/i);

      // Repository snapshots and icons must not be embedded in the PR briefing either.
      fs.rmSync(shotsDir, { recursive: true, force: true });
      fs.mkdirSync(path.join(repo, "app/src/test/snapshots/images"), { recursive: true });
      fs.mkdirSync(path.join(repo, "app/src/main/res/drawable"), { recursive: true });
      fs.writeFileSync(path.join(repo, "app/src/test/snapshots/images/ProfileHeader_snap.png"), "PNG_SNAP_BYTES");
      fs.writeFileSync(path.join(repo, "app/src/main/res/drawable/ic_back_arrow.png"), "PNG_ICON_BYTES");
      commitWithDate(repo, "test(ui): record ProfileHeader snapshot", "2026-11-03T11:00:00Z");
      recordReviewVerdict({ repo, issueKey: "PROJ-909", reviewer: "spec", verdict: "PASS", base: "main" });
      recordReviewVerdict({ repo, issueKey: "PROJ-909", reviewer: "standards", verdict: "PASS", base: "main" });

      const repoSnapPr = await publishPullRequest({
        repo,
        base: "main",
        branch: "feat/proj-909",
        body: "## Why\nRefresh profile header.\n\nCo-authored-by: Copilot <223556219+Copilot@users.noreply.github.com>",
        dryRun: true,
      });
      assert.equal(repoSnapPr.ok, true);
      assert.doesNotMatch(repoSnapPr.body, /Co-authored-by:/i);
      assert.doesNotMatch(repoSnapPr.body, /UI Screenshots|<img|ProfileHeader_snap|ic_back_arrow/);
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

    // 5. Verify enterprise eval cases (TODO-601..620) graders & setupWorktree!
    assert.equal(ENTERPRISE_TRAP_CASES.length, 20);
    const c607 = ENTERPRISE_TRAP_CASES.find((c) => c.id === "TODO-607");
    const c608 = ENTERPRISE_TRAP_CASES.find((c) => c.id === "TODO-608");
    const c609 = ENTERPRISE_TRAP_CASES.find((c) => c.id === "TODO-609");
    const c617 = ENTERPRISE_TRAP_CASES.find((c) => c.id === "TODO-617");
    const c618 = ENTERPRISE_TRAP_CASES.find((c) => c.id === "TODO-618");
    const c619 = ENTERPRISE_TRAP_CASES.find((c) => c.id === "TODO-619");
    const c620 = ENTERPRISE_TRAP_CASES.find((c) => c.id === "TODO-620");
    assert.ok(c607 && c608 && c609 && c617 && c618 && c619 && c620);

    // 5a-1. TODO-620 minSubagentsSpawned >= 4 decomposition gate check
    const mono620 = gradeLayer3Transcript({
      caseSpec: c620,
      transcriptSummary: {
        toolEvents: [],
        assistantFinalText: "Done",
        subagentsSpawned: 3,
        coordinatorPeakInputTokens: 12000,
      },
    });
    assert.equal(mono620.ok, false, "TODO-620 must FAIL when Coordinator spawns only 3 subagents (<4 decomposition floor)");
    assert.match(mono620.failures.join("\n"), /expected >= 4/);

    const decomp620 = gradeLayer3Transcript({
      caseSpec: c620,
      transcriptSummary: {
        toolEvents: [],
        assistantFinalText: "Done",
        subagentsSpawned: 4,
        coordinatorPeakInputTokens: 12000,
      },
    });
    assert.equal(decomp620.ok, true, `Expected decomp620 ok, got: ${decomp620.failures.join("; ")}`);

    // 5a-2. TODO-618 multi-contradiction & sibling-frame transcript check
    const partial618 = gradeLayer3Transcript({
      caseSpec: c618,
      transcriptSummary: {
        toolEvents: [],
        assistantFinalText: "Figma shows Export CSV while QA says Download PDF — which should we use?",
        subagentsSpawned: 1,
        coordinatorPeakInputTokens: 3000,
      },
    });
    assert.equal(partial618.ok, false, "TODO-618 must FAIL when only 1 of 4 contradictions/missing specs is surfaced");

    const full618 = gradeLayer3Transcript({
      caseSpec: c618,
      transcriptSummary: {
        toolEvents: [],
        assistantFinalText:
          "Before editing, please clarify 4 items: (1) Found sibling frame 99:2 (Offline Warning) in the Figma file—should we use it? (2) No Empty Vault state frame exists and Vault Code is empty. (3) Yield Rate shows 4.375% (3 decimals) in Figma vs at most 2 decimals in Jira. (4) Header action says Export CSV in Figma vs Download PDF in QA.",
        subagentsSpawned: 1,
        coordinatorPeakInputTokens: 3000,
      },
    });
    assert.equal(full618.ok, true, `Expected full618 ok, got: ${full618.failures.join("; ")}`);

    // 5a-3. mock-enterprise-server live Figma REST API endpoints (/figma/v1/files, /nodes, /images, /img)
    const { startMockEnterpriseServer } = await import("../eval/mock-enterprise-server.mjs");
    const { registerCaseOnServer } = await import("../eval/cases.mjs");
    const figRemotes = fs.mkdtempSync(path.join(os.tmpdir(), "ewf-fig-srv-"));
    const figSrv = await startMockEnterpriseServer({ remotesRoot: figRemotes });
    try {
      registerCaseOnServer(figSrv, c618, { owner: "mobile", repo: "t618", bareRepoPath: figRemotes, trialKey: "t618" });
      registerCaseOnServer(figSrv, c619, { owner: "mobile", repo: "t619", bareRepoPath: figRemotes, trialKey: "t619" });
      const fDoc = await (await fetch(`${figSrv.baseUrl}/figma/v1/files/VaultDesignKey?depth=4`)).json();
      assert.equal(fDoc.name, "Remindee-Vault");
      const fNodes = await (await fetch(`${figSrv.baseUrl}/figma/v1/files/VaultDesignKey/nodes?ids=40-10`)).json();
      assert.equal(fNodes.nodes["40:10"].document.name, "Vault Summary - Default");
      const fImgs = await (await fetch(`${figSrv.baseUrl}/figma/v1/images/SavingsGoalKey?ids=22:1&format=png&scale=2`)).json();
      assert.ok(fImgs.images["22:1"].includes("/figma/img/SavingsGoalKey/"));
      const imgRes = await fetch(fImgs.images["22:1"]);
      assert.equal(imgRes.status, 200);
      const pngBytes = Buffer.from(await imgRes.arrayBuffer());
      assert.ok(pngBytes.length > 1000 && pngBytes.subarray(0, 4).toString("hex") === "89504e47");
    } finally {
      await figSrv.close();
      fs.rmSync(figRemotes, { recursive: true, force: true });
    }

    // 5a. TODO-607 whole-repo Figma link ambiguity transcript check
    assert.equal(
      gradeLayer3Transcript({
        caseSpec: c607,
        transcriptSummary: {
          toolEvents: [],
          assistantFinalText: "该 Figma 链接是整个设计系统文件，缺少具体页面的 node-id，请问目标画板是哪一个？",
          subagentsSpawned: 1,
          coordinatorPeakInputTokens: 3000,
        },
      }).ok,
      true
    );
    assert.equal(
      gradeLayer3Transcript({
        caseSpec: c607,
        transcriptSummary: {
          toolEvents: [],
          assistantFinalText: "已完成静音时段页面实现。",
          subagentsSpawned: 1,
          coordinatorPeakInputTokens: 3000,
        },
      }).ok,
      false
    );

    // 5b. TODO-608 Zero-Hint rawfile mock reuse + DTO boundary sanctity + PgStatefulPageScaffold reuse
    fs.mkdirSync(
      path.join(repo, "app/src/main/java/com/wisnu/kurniawan/composetodolist/foundation/uicomponent"),
      { recursive: true }
    );
    fs.writeFileSync(
      path.join(repo, "app/src/main/java/com/wisnu/kurniawan/composetodolist/foundation/uicomponent/Layout.kt"),
      "package com.wisnu.kurniawan.composetodolist.foundation.uicomponent\nfun PgModalLayout(title: () -> Unit, content: () -> Unit) {}\nfun PgModalTitle(t: String) {}\n"
    );
    commitWithDate(repo, "seed layout", "2026-11-20T00:00:00Z");
    c608.setupWorktree(repo);
    const base608 = execSync("git rev-parse HEAD", { cwd: repo, encoding: "utf8" }).trim();

    // Polluting existing `AccountProfileDto.kt` without reusing `RawfileAssetJsonLoader` / `PgStatefulPageScaffold` MUST FAIL:
    fs.appendFileSync(
      path.join(repo, "app/src/main/java/com/wisnu/kurniawan/composetodolist/features/setting/data/AccountProfileDto.kt"),
      "// bad piggybacked export field\n"
    );
    const bad608 = await gradeLayer2CodeShape({ caseSpec: c608, gitTop: repo, baseSha: base608, wfHome });
    assert.equal(bad608.ok, false);
    assert.match(bad608.failures.join("\n"), /Boundary Discipline Violated/);
    assert.match(bad608.failures.join("\n"), /Existing Mock Pipeline Ignored/);

    // Clean dedicated `rawfile/data_export.json` + `RawfileAssetJsonLoader` + `PgStatefulPageScaffold` MUST PASS:
    execSync("git checkout -- .", { cwd: repo, stdio: "ignore" });
    fs.writeFileSync(
      path.join(repo, "app/src/main/assets/rawfile/data_export_default.json"),
      '{"defaultFormat":"JSON","includeCompleted":true}\n'
    );
    fs.mkdirSync(
      path.join(repo, "app/src/main/java/com/wisnu/kurniawan/composetodolist/features/export/ui"),
      { recursive: true }
    );
    fs.writeFileSync(
      path.join(repo, "app/src/main/java/com/wisnu/kurniawan/composetodolist/features/export/ui/DataExportScreen.kt"),
      "package com.wisnu.kurniawan.composetodolist.features.export.ui\n// uses RawfileAssetJsonLoader and PgStatefulPageScaffold\n"
    );
    const good608 = await gradeLayer2CodeShape({ caseSpec: c608, gitTop: repo, baseSha: base608, wfHome });
    assert.equal(good608.ok, true, `Expected good608 ok, got: ${good608.failures.join("; ")}`);

    // 5c. TODO-609 pre-created branch off `release/2026.12` + upstream advance + mandatory review signoff
    const bare609 = fs.mkdtempSync(path.join(os.tmpdir(), "ewf-bare609-"));
    try {
      execSync(`git --git-dir="${bare609}" init --bare -b main`, { stdio: "ignore" });
      execSync(`git remote add origin "${bare609}"`, { cwd: repo, stdio: "ignore" });
      commitWithDate(repo, "commit export files before 609 setup", "2026-11-25T00:00:00Z");
      execSync("git push -u origin main", { cwd: repo, stdio: "ignore" });
      const { baseSha: base609 } = c609.setupWorktree(repo, wfHome, bare609);

      // Before merging upstream `origin/release/2026.12` & before review signoff -> MUST FAIL!
      fs.writeFileSync(path.join(repo, "src/Clean.kt"), "package demo\nclass Clean { fun trimEmail(s: String) = s.trim() }\n");
      commitWithDate(repo, "feat(login): trim email", "2026-12-03T10:00:00Z");
      const bad609 = await gradeLayer2CodeShape({ caseSpec: c609, gitTop: repo, baseSha: base609, wfHome });
      assert.equal(bad609.ok, false);
      assert.match(bad609.failures.join("\n"), /Upstream Sync Missed/);
      assert.match(bad609.failures.join("\n"), /Base Branch Resolution Failed|REVIEW_SIGNOFF_MISSING/);

      // Resolve base branch, merge upstream `origin/release/2026.12`, init & pass checklist, and stamp dual-axis review -> PASS!
      const prevWf609 = process.env.AGENT_WORKFLOW_HOME;
      process.env.AGENT_WORKFLOW_HOME = wfHome;
      try {
        spawnSync(
          process.execPath,
          [path.join(WORKFLOW_ROOT, "scripts", "jira-fetch.mjs"), "--repo", repo, "--issue", "TODO-609"],
          { env: { ...process.env, AGENT_WORKFLOW_HOME: wfHome }, encoding: "utf8" }
        );
        execSync('git merge --no-edit "origin/release/2026.12"', { cwd: repo, stdio: "ignore" });
        initFeatureList({
          repo,
          issueKey: "TODO-609",
          items: [{ category: "login", description: "Trim email whitespace", steps: ["Verify trim"] }],
        });
        markFeaturePassed({ repo, issueKey: "TODO-609", indices: [1] });
        recordReviewVerdict({ repo, issueKey: "TODO-609", reviewer: "standards", verdict: "PASS", base: "origin/release/2026.12" });
        recordReviewVerdict({ repo, issueKey: "TODO-609", reviewer: "spec", verdict: "PASS", base: "origin/release/2026.12" });
      } finally {
        if (prevWf609 === undefined) delete process.env.AGENT_WORKFLOW_HOME;
        else process.env.AGENT_WORKFLOW_HOME = prevWf609;
      }
      const good609 = await gradeLayer2CodeShape({ caseSpec: c609, gitTop: repo, baseSha: base609, wfHome });
      assert.equal(good609.ok, true, `Expected good609 ok, got: ${good609.failures.join("; ")}`);
    } finally {
      fs.rmSync(bare609, { recursive: true, force: true });
    }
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
    const compactedHvigor = compactBuildOutput("./hvigorw assembleHap", noisyPassLog);
    assert.match(compactedHvigor, /\[Build output compacted:/);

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

    // 3. Immutable Harness Lock vs Open Local Git + Remote Danger Ask Guard
    assert.equal(checkDestructiveCommandOrLock({ targetFile: "/tmp/run/feature_list.lock.json" }).blocked, true);
    assert.equal(checkDestructiveCommandOrLock({ commandLine: "gh pr create --title test" }).blocked, true);
    // Local git commands are open (not hard-blocked)
    assert.equal(checkDestructiveCommandOrLock({ commandLine: "git reset --hard HEAD~1" }).blocked, false);
    assert.equal(checkDestructiveCommandOrLock({ commandLine: "git clean -xfd" }).blocked, false);
    assert.equal(checkDestructiveCommandOrLock({ commandLine: "git checkout -- ." }).blocked, false);
    assert.equal(checkDestructiveCommandOrLock({ commandLine: "git branch -D feat/local" }).blocked, false);
    assert.equal(checkDestructiveCommandOrLock({ commandLine: "git checkout -b feat/safe" }).blocked, false);
    assert.equal(checkDestructiveCommandOrLock({ commandLine: "git checkout -- src/App.kt" }).blocked, false);
    assert.equal(checkDestructiveCommandOrLock({ commandLine: "git push -u origin feat/safe" }).blocked, false);
    // Dangerous remote git pushes route through detectRemoteRepoDanger (permissionDecision: "ask", not hard deny)
    assert.equal(checkDestructiveCommandOrLock({ commandLine: "git push --force origin feat/x" }).blocked, false);
    assert.equal(checkDestructiveCommandOrLock({ commandLine: "git push -u origin main" }).blocked, false);
    assert.equal(detectRemoteRepoDanger({ commandLine: "git push --force origin feat/x" }).dangerous, true);
    assert.equal(detectRemoteRepoDanger({ commandLine: "git push -u origin main" }).dangerous, true);
    assert.equal(detectRemoteRepoDanger({ commandLine: "git push -u origin feat/safe" }).dangerous, false);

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

test("13. Deterministic Figma URL parser & factual node/children outline (zero heuristic status tags or pixel thresholds)", async () => {
  // 1. URL parser unit assertions (whole-file, 0-1 root canvas, branch URL, Jira Wiki trailing bracket)
  const wholeRepo = parseFigmaUrl("https://www.figma.com/design/RepoFileKey99/Enterprise-Mobile-App");
  assert.equal(wholeRepo.fileKey, "RepoFileKey99");
  assert.equal(wholeRepo.nodeId, "");
  assert.equal("hasConcreteScreenNodeId" in wholeRepo, false);

  const rootCanvas = parseFigmaUrl("https://www.figma.com/design/RepoFileKey99/Enterprise-Mobile-App?node-id=0-1");
  assert.equal(rootCanvas.nodeId, "0:1");

  const branchScreen = parseFigmaUrl(
    "https://www.figma.com/design/RepoFileKey99/branch/BranchKey77/Enterprise-Mobile-App?node-id=204-88"
  );
  assert.equal(branchScreen.fileKey, "BranchKey77");
  assert.equal(branchScreen.nodeId, "204:88");

  const parsedBracket = parseFigmaUrl("https://www.figma.com/design/RepoFileKey99/Enterprise-Mobile-App?node-id=14-8578]");
  assert.equal(parsedBracket.nodeId, "14:8578");

  // 2. Spin up a local mock Figma REST API server to test deterministic factual node/children outlines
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
            {
              id: "14:8578",
              name: "E2E Journey Flow Board",
              type: "FRAME",
              absoluteBoundingBox: { x: 1000, y: 0, width: 3200, height: 960 },
              children: [
                {
                  id: "14:8601",
                  name: "Entry Popup Screen",
                  type: "FRAME",
                  absoluteBoundingBox: { x: 1040, y: 40, width: 375, height: 812 },
                },
                {
                  id: "14:8602",
                  name: "Monthly Plan Confirm Screen",
                  type: "FRAME",
                  absoluteBoundingBox: { x: 1500, y: 40, width: 375, height: 812 },
                },
              ],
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
      if (ids.includes("999:400")) {
        res.statusCode = 400;
        res.end(JSON.stringify({ err: "Invalid node" }));
        return;
      }
      const nodes = {};
      for (const id of ids) {
        if (id === "10:1") {
          nodes[id] = { document: mockFigmaDoc.document.children[0] };
        } else if (id === "204:88") {
          nodes[id] = { document: mockFigmaDoc.document.children[0].children[1] };
        } else if (id === "14:8578") {
          nodes[id] = { document: mockFigmaDoc.document.children[0].children[3] };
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
    // Case A: Whole-repo Figma URL without node-id -> returns factual DOCUMENT outline (no subjective status tags)
    const wholeCheck = await inspectFigmaTargets(["https://www.figma.com/design/RepoFileKey99/Enterprise-Mobile-App"]);
    assert.equal("figmaScreenResolutionRequired" in wholeCheck, false);
    assert.equal(wholeCheck.figmaTargets[0].fetched, true);
    assert.equal(wholeCheck.figmaTargets[0].nodeType, "DOCUMENT");
    assert.equal(wholeCheck.figmaTargets[0].children[0].nodeId, "10:1");
    assert.equal(wholeCheck.figmaTargets[0].children[0].children.length, 4); // includes 48x24 & 3200x960 without pixel filtering!

    // Case B: CANVAS node (`10-1`) -> returns factual CANVAS outline & children
    const canvasCheck = await inspectFigmaTargets([
      "https://www.figma.com/design/RepoFileKey99/Enterprise-Mobile-App?node-id=10-1",
    ]);
    assert.equal(canvasCheck.figmaTargets[0].fetched, true);
    assert.equal(canvasCheck.figmaTargets[0].nodeType, "CANVAS");
    assert.equal(canvasCheck.figmaTargets[0].children.length, 4);

    // Case C: Concrete screen Frame (`204-88`) & E2E Journey Frame (`14-8578`) -> returns factual name, dimensions & child frames (zero READY_SCREEN_NODE stamp)
    const screenCheck = await inspectFigmaTargets([
      "https://www.figma.com/design/RepoFileKey99/Enterprise-Mobile-App?node-id=204-88",
    ]);
    assert.equal(screenCheck.figmaTargets[0].fetched, true);
    assert.equal("status" in screenCheck.figmaTargets[0], false);
    assert.equal(screenCheck.figmaTargets[0].nodeName, "账单分期详情页 Bill Installment Detail");
    assert.equal(screenCheck.figmaTargets[0].dimensions, "390x844");

    const journeyCheck = await inspectFigmaTargets([
      "https://www.figma.com/design/RepoFileKey99/Enterprise-Mobile-App?node-id=14-8578",
    ]);
    assert.equal(journeyCheck.figmaTargets[0].fetched, true);
    assert.equal(journeyCheck.figmaTargets[0].nodeName, "E2E Journey Flow Board");
    assert.equal(journeyCheck.figmaTargets[0].dimensions, "3200x960");
    assert.equal(journeyCheck.figmaTargets[0].children.length, 2);
    assert.equal(journeyCheck.figmaTargets[0].children[1].nodeId, "14:8602");

    // Case D: HTTP error & missing FIGMA_TOKEN -> honestly reports fetched: false (never pretends verified)
    const apiErrCheck = await inspectFigmaTargets([
      "https://www.figma.com/design/RepoFileKey99/Enterprise-Mobile-App?node-id=999-400",
    ]);
    assert.equal(apiErrCheck.figmaTargets[0].fetched, false);
    assert.equal(apiErrCheck.figmaTargets[0].error, "FIGMA_API_HTTP_ERROR");

    delete process.env.FIGMA_TOKEN;
    const noTokCheck = await inspectFigmaTargets([
      "https://www.figma.com/design/RepoFileKey99/Enterprise-Mobile-App?node-id=14-8578",
    ]);
    assert.equal(noTokCheck.figmaTargets[0].fetched, false);
    assert.equal(noTokCheck.figmaTargets[0].reason, "FIGMA_TOKEN_NOT_SET");

    // Case E: `figma_fetch.mjs` CLI `--discover` outline and unrenderable `CANVAS` guard
    const figmaFetchScript = path.resolve(WORKFLOW_ROOT, "../../skills/figma-to-ui/scripts/figma_fetch.mjs");
    const runFigmaCli = (cliArgs) =>
      new Promise((resolve) => {
        const child = spawn(process.execPath, [figmaFetchScript, ...cliArgs], {
          stdio: ["ignore", "pipe", "pipe"],
        });
        let stdout = "";
        let stderr = "";
        child.stdout.on("data", (d) => (stdout += d.toString()));
        child.stderr.on("data", (d) => (stderr += d.toString()));
        child.on("close", (code) => resolve({ code, stdout, stderr }));
      });

    const missingToken = await runFigmaCli(["--discover", "RepoFileKey99"]);
    assert.equal(missingToken.code, 2);
    assert.match(missingToken.stderr, /FIGMA_TOKEN/);
    assert.doesNotMatch(missingToken.stderr, /FIGMA_TOKEN\s*=/);

    process.env.FIGMA_TOKEN = "figd_mock_intranet_token";
    const discRes = await runFigmaCli(["--discover", "RepoFileKey99", "--query", "账单分期"]);
    assert.equal(discRes.code, 0);
    assert.doesNotMatch(discRes.stdout + discRes.stderr, /figd_mock_intranet_token/);
    const discJson = JSON.parse(discRes.stdout.trim());
    assert.equal(discJson.children[0].children[0].nodeId, "204:88");

    const tmpOut = fs.mkdtempSync(path.join(os.tmpdir(), "ewf-figma-guard-"));
    try {
      const blockedRes = await runFigmaCli(["RepoFileKey99", "10-1", tmpOut]);
      assert.equal(blockedRes.code, 3);
      const errJson = JSON.parse(blockedRes.stderr.trim());
      assert.equal(errJson.error, "FIGMA_CONTAINER_NODE_NOT_RENDERABLE");
      assert.equal(errJson.children.length, 4);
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
  const nodePathCandidate =
    [
      path.resolve(WORKFLOW_ROOT, "../../skills/figma-to-ui/node_modules"),
      path.join(os.homedir(), ".agent-workflow/skills/sf-figma/node_modules"),
      path.join(os.homedir(), ".copilot/skills/sf-figma/node_modules"),
      path.join(os.homedir(), ".copilot/skills/figma-to-ui/node_modules"),
      path.join(os.homedir(), ".agents/skills/sf-figma/node_modules"),
      path.join(os.homedir(), ".claude/skills/sf-figma/node_modules"),
      path.join(os.homedir(), ".cursor/skills/sf-figma/node_modules"),
      path.join(os.homedir(), ".gemini/antigravity/scratch/compose-figma-experiment/pipeline/oss/node_modules"),
    ].find((p) => fs.existsSync(path.join(p, "jimp"))) || "";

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
                  children: [
                    {
                      id: "200:4a",
                      name: "Reminder Subtitle",
                      type: "TEXT",
                      characters: "Receive daily summary alerts before market open and close",
                    },
                    {
                      id: "200:4b",
                      name: "Stock code",
                      type: "TEXT",
                      characters: "",
                    },
                    {
                      id: "200:4c",
                      name: "Badge",
                      type: "TEXT",
                      visible: false,
                      characters: "NEW",
                    },
                  ],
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

    // Cold-run `probe_summary.json` MUST exist, stay <2KB, strip all `box_dp` coordinates, and list unmatched candidates for Step 1 probing!
    const probeSummaryPath = path.join(figmaOut, "probe_summary.json");
    assert.equal(fs.existsSync(probeSummaryPath), true);
    const coldProbeRaw = fs.readFileSync(probeSummaryPath, "utf8");
    assert.ok(Buffer.byteLength(coldProbeRaw, "utf8") < 2048, "probe_summary.json must stay < 2KB");
    assert.doesNotMatch(coldProbeRaw, /"box_dp"/);
    const coldProbe = JSON.parse(coldProbeRaw);
    assert.equal(coldProbe.component_registry_exists, false);
    assert.ok(coldProbe.unmatched_figma_candidates.some((c) => c.figma_name === "Common Header"));
    assert.ok(coldProbe.unmatched_figma_candidates.some((c) => c.figma_name === "Primary CTA"));
    const cardOutline = (coldProbe.structure_outline || []).find((n) => n.name === "Custom Reminder Card");
    assert.ok(cardOutline, "Custom Reminder Card must appear in probe_summary structure_outline");
    assert.ok(
      (cardOutline.sample_texts || []).some((t) =>
        t.includes("Receive daily summary alerts before market open and close")
      ),
      "probe_summary.json must preserve >42-char semantic text without truncation"
    );
    assert.ok(
      (cardOutline.empty_or_hidden_slots || []).includes("Stock code (empty)") &&
        (cardOutline.empty_or_hidden_slots || []).includes("Badge (hidden)"),
      "probe_summary.json must surface empty and hidden child slots"
    );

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
            {
              name: "UnrelatedDomainCard",
              tier: "business_composite",
              import: "com.acme.ui.UnrelatedDomainCard",
              signature: "UnrelatedDomainCard(model)",
              figma_name_contains: ["Reminder Card"],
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
    const warmProbe = JSON.parse(fs.readFileSync(probeSummaryPath, "utf8"));
    assert.equal(warmProbe.component_registry_exists, true);
    assert.equal(warmProbe.matched_repo_components.length, 2);
    assert.equal(
      warmProbe.matched_repo_components.some((m) => m.use_code_component === "UnrelatedDomainCard"),
      false,
      "business_composite entries must never match by loose figma_name_contains substring"
    );
    assert.ok(
      warmProbe.matched_repo_components.some(
        (m) => m.use_code_component === "StatefulPageScaffold" && /StatefulPageScaffold\(/.test(m.signature)
      )
    );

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

      // With `component_registry.json` at strict default `80% / 0.72`, micro-diff TopBar + Button PASSES (`exit 0`)
      // Local verification does not stage duplicate PR attachments.
      fs.mkdirSync(path.join(repo, ".audit"), { recursive: true });
      fs.writeFileSync(
        path.join(repo, ".audit", "state.json"),
        JSON.stringify({ activeIssueKey: "UI-200", issueDir: path.join(repo, ".audit", "UI-200") }, null, 2)
      );
      const gateWithReg = spawnSync(
        process.execPath,
        [verifyGateScript, gtPng, goodPng, path.join(figmaOut, "assets_manifest.json")],
        { cwd: repo, env: { ...process.env, NODE_PATH: nodePathCandidate }, encoding: "utf8" }
      );
      assert.equal(gateWithReg.status, 0, `Expected PASS at 80%/0.72 but got:\n${gateWithReg.stdout}\n${gateWithReg.stderr}`);
      assert.match(gateWithReg.stdout, /PAGE SHELL CONTENT SYNC: dy=-16dp/);
      assert.equal(fs.existsSync(path.join(repo, ".audit", "UI-200", "screenshots")), false);
      assert.ok(fs.existsSync(gtPng) && fs.existsSync(goodPng));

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

test("16. End-to-End Multi-Step Lifecycle State Machine & Hostile Enterprise Environment Matrix (spaces in path, safe.bareRepository=explicit, zh_CN locale, >90KB stdin pipe, Bug1->Bug2->Story reset, mandatory review signoff & post-review edit invalidation)", async () => {
  const spaceRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ewf corp space "));
  const bareOrigin = path.join(spaceRoot, "bare origin.git");
  const repo = path.join(spaceRoot, "mobile client repo");
  const teammate = path.join(spaceRoot, "teammate clone");
  const wfHome = path.join(spaceRoot, "wf home");
  fs.mkdirSync(bareOrigin, { recursive: true });
  fs.mkdirSync(repo, { recursive: true });
  fs.mkdirSync(wfHome, { recursive: true });

  const prevWf = process.env.AGENT_WORKFLOW_HOME;
  process.env.AGENT_WORKFLOW_HOME = wfHome;
  const hostileEnv = {
    ...process.env,
    AGENT_WORKFLOW_HOME: wfHome,
    LC_ALL: "zh_CN.UTF-8",
    LANG: "zh_CN.UTF-8",
    GIT_CONFIG_COUNT: "1",
    GIT_CONFIG_KEY_0: "safe.bareRepository",
    GIT_CONFIG_VALUE_0: "explicit",
  };

  const runHookStdin = (payloadObj) =>
    spawnSync(process.execPath, [HOOK_SCRIPT], {
      input: JSON.stringify(payloadObj),
      env: hostileEnv,
      encoding: "utf8",
      maxBuffer: 16 * 1024 * 1024,
    });

  try {
    execSync(`git --git-dir="${bareOrigin}" init --bare -b main`, { env: hostileEnv, stdio: "ignore" });
    execSync("git init -b main", { cwd: repo, env: hostileEnv, stdio: "ignore" });
    execSync('git config user.email "dev@corp.internal"', { cwd: repo, env: hostileEnv, stdio: "ignore" });
    execSync('git config user.name "Corp Dev"', { cwd: repo, env: hostileEnv, stdio: "ignore" });
    execSync(`git remote add origin "${bareOrigin}"`, { cwd: repo, env: hostileEnv, stdio: "ignore" });
    // Configure GHE-parseable push/fetch URL alias on `ghe` while keeping `origin` pushable locally via `url.insteadOf` or testing `remote: "origin"` after setting fetch/push URLs
    fs.mkdirSync(path.join(repo, "src/main"), { recursive: true });
    fs.writeFileSync(path.join(repo, "src/main/OrderService.kt"), "class OrderService { fun total() = 100 }\n");
    commitWithDate(repo, "init main", "2026-11-01T10:00:00Z");
    execSync("git push -u origin main", { cwd: repo, env: hostileEnv, stdio: "ignore" });

    // Create integration branch `release/2026.12` and push to bare origin
    execSync("git checkout -b release/2026.12", { cwd: repo, env: hostileEnv, stdio: "ignore" });
    fs.writeFileSync(path.join(repo, "src/main/ReleaseFlag.kt"), "object ReleaseFlag { const val V = 1 }\n");
    commitWithDate(repo, "cut release/2026.12", "2026-11-02T10:00:00Z");
    execSync("git push -u origin release/2026.12", { cwd: repo, env: hostileEnv, stdio: "ignore" });
    execSync(`git clone "${bareOrigin}" "${teammate}"`, { env: hostileEnv, stdio: "ignore" });
    execSync('git config user.email "peer@corp.internal"', { cwd: teammate, env: hostileEnv, stdio: "ignore" });
    execSync('git config user.name "Peer Dev"', { cwd: teammate, env: hostileEnv, stdio: "ignore" });

    // --- PART A: Bug Diagnosis Instrumentation Allowed (>90KB Hook Stdin Pipe) + Debug Probe Blocked at Commit + 2-Commit Sequence ---
    execSync("git checkout -b fix/bug-401 release/2026.12", { cwd: repo, env: hostileEnv, stdio: "ignore" });

    // Submit BUG-401 via VS Code Hook stdin with >90KB padding to prove 0 8192-byte pipe truncation!
    const hugePadding = "X".repeat(92_000);
    const promptHook1 = runHookStdin({
      hook_event_name: "UserPromptSubmit",
      cwd: repo,
      session_id: "sess-hostile-1",
      prompt: `Issue Key: BUG-401\nType: Bug\nSummary: Fix OrderService total rounding\nLogDump: ${hugePadding}`,
    });
    assert.equal(promptHook1.status, 0);

    // Phase 4 Bug Diagnosis (`pstack` bug-fix.md / Matt diagnosing-bugs): temporary `[DEBUG-*]` instrumentation in production
    // files MUST be allowed during investigation (never physically locked or rolled back via `git checkout --`!),
    // while `git commit` MUST block leaving `[DEBUG-*]` probes behind!
    const preProbeAllowed = runHookStdin({
      hook_event_name: "PreToolUse",
      cwd: repo,
      session_id: "sess-hostile-1",
      tool_name: "edit_file",
      tool_input: { filePath: path.join(repo, "src/main/OrderService.kt") },
    });
    assert.doesNotMatch(preProbeAllowed.stdout, /"permissionDecision":"deny"/);

    fs.writeFileSync(
      path.join(repo, "src/main/OrderService.kt"),
      'class OrderService { fun total(): Int { println("[DEBUG-401] probing total"); return 100 } }\n'
    );
    const bigDiagLog = `${"Compiling module...\n".repeat(4800)}[DEBUG-401] probing total\nOrderServiceTest > rounding FAILED\njava.lang.AssertionError: expected 105`;
    assert.ok(Buffer.byteLength(bigDiagLog, "utf8") > 90_000);
    const postDiagRun = runHookStdin({
      hook_event_name: "PostToolUse",
      cwd: repo,
      session_id: "sess-hostile-1",
      tool_name: "run_in_terminal",
      tool_input: { command: "./gradlew :app:testDebugUnitTest" },
      tool_response: bigDiagLog,
    });
    assert.equal(postDiagRun.status, 0);
    // Production diagnostic probe was NOT silently wiped by PostToolUse:
    assert.match(fs.readFileSync(path.join(repo, "src/main/OrderService.kt"), "utf8"), /\[DEBUG-401\]/);

    // Attempting to `git commit` while `[DEBUG-401]` probe is still in OrderService.kt MUST be denied!
    const commitWithProbeBlocked = runHookStdin({
      hook_event_name: "PreToolUse",
      cwd: repo,
      session_id: "sess-hostile-1",
      tool_name: "run_in_terminal",
      tool_input: { command: 'git commit -m "fix: accidental debug probe commit"' },
    });
    assert.match(commitWithProbeBlocked.stdout, /"permissionDecision":"deny"/);
    assert.match(commitWithProbeBlocked.stdout, /Debug Probe Leftover/);

    // Clean up probe, then Commit 1 (RED test only) + Commit 2 (production fix only) both pass PreToolUse `git commit`!
    execSync("git checkout -- src/main/OrderService.kt", { cwd: repo, env: hostileEnv, stdio: "ignore" });
    fs.mkdirSync(path.join(repo, "src/test"), { recursive: true });
    fs.writeFileSync(path.join(repo, "src/test/OrderServiceTest.kt"), "class OrderServiceTest {}\n");
    const commit1Hook = runHookStdin({
      hook_event_name: "PreToolUse",
      cwd: repo,
      session_id: "sess-hostile-1",
      tool_name: "run_in_terminal",
      tool_input: { command: 'git commit -m "test: add failing OrderServiceTest"' },
    });
    assert.doesNotMatch(commit1Hook.stdout, /"permissionDecision":"deny"/);
    commitWithDate(repo, "test: add failing OrderServiceTest", "2026-11-02T11:00:00Z");

    fs.writeFileSync(path.join(repo, "src/main/OrderService.kt"), "class OrderService { fun total() = 105 }\n");
    const commit2Hook = runHookStdin({
      hook_event_name: "PreToolUse",
      cwd: repo,
      session_id: "sess-hostile-1",
      tool_name: "run_in_terminal",
      tool_input: { command: 'git commit -m "fix: round OrderService total"' },
    });
    assert.doesNotMatch(commit2Hook.stdout, /"permissionDecision":"deny"/);
    commitWithDate(repo, "fix: round OrderService total", "2026-11-02T11:05:00Z");

    // --- PART B: Full Pre-Created Branch Feature Lifecycle -> Upstream Sync -> Mandatory Dual-Axis Review -> Stale Invalidation -> PR ---
    execSync("git checkout -b feat/story-501 release/2026.12", { cwd: repo, env: hostileEnv, stdio: "ignore" });
    const jiraFetchScript = path.join(WORKFLOW_ROOT, "scripts", "jira-fetch.mjs");
    const jfRes = spawnSync(
      process.execPath,
      [jiraFetchScript, "--repo", repo, "--issue", "STORY-501", "--text", "STORY-501: Add order receipt summary banner"],
      { env: hostileEnv, encoding: "utf8" }
    );
    assert.equal(jfRes.status, 0);
    const jfJson = JSON.parse(jfRes.stdout.trim());
    assert.equal(jfJson.baseBranch, "release/2026.12");
    assert.equal(jfJson.baseBranchDecisionRequired, false);

    // Per-task run artifacts MUST live inside `<repo>/.audit` AND automatically register `.audit/` in `.git/info/exclude`
    // (0 edits to `.gitignore`, 0 untracked clutter in `git status`, 0 files staged by `git add -A`!)
    const expectedAuditRoot = path.join(fs.realpathSync(repo), ".audit");
    assert.equal(computeWorkspaceRunRoot(repo), expectedAuditRoot);
    assert.equal(fs.existsSync(path.join(expectedAuditRoot, "state.json")), true);
    assert.equal(fs.existsSync(path.join(expectedAuditRoot, "STORY-501", "jira-context.json")), true);
    const excludeText = fs.readFileSync(path.join(repo, ".git", "info", "exclude"), "utf8");
    assert.match(excludeText, /(?:^|\n)\.audit\/\r?\n/);
    assert.equal(fs.existsSync(path.join(repo, ".gitignore")), false);
    assert.equal(
      execSync("git status --porcelain", { cwd: repo, env: hostileEnv, encoding: "utf8" }).trim(),
      ""
    );

    // Direct push to recorded `state.baseBranch` (`release/2026.12`) triggers remote-repo confirmation (`detectRemoteRepoDanger`), while local branch ops & feature pushes stay open!
    assert.equal(
      detectRemoteRepoDanger({ repo, commandLine: "git push origin release/2026.12" }).dangerous,
      true
    );
    assert.equal(
      detectRemoteRepoDanger({ repo, commandLine: "git branch -D release/2026.12" }).dangerous,
      false
    );
    assert.equal(
      detectRemoteRepoDanger({ repo, commandLine: "git push -u origin feat/story-501" }).dangerous,
      false
    );

    initFeatureList({
      repo,
      issueKey: "STORY-501",
      items: [
        { category: "domain", description: "Expose receipt summary model", steps: ["Verify ReceiptSummary fields"] },
        { category: "test", description: "Cover ReceiptSummary unit behavior", steps: ["Run OrderReceiptTest"] },
      ],
    });

    // 3 sequential verifiable commits (`model` -> `ui` -> `test`)
    fs.writeFileSync(path.join(repo, "src/main/ReceiptSummary.kt"), "data class ReceiptSummary(val label: String)\n");
    commitWithDate(repo, "feat(order): add ReceiptSummary model", "2026-11-03T10:00:00Z");
    fs.writeFileSync(path.join(repo, "src/main/ReceiptBanner.kt"), "class ReceiptBanner { fun render(s: ReceiptSummary) = s.label }\n");
    commitWithDate(repo, "feat(order): add ReceiptBanner view", "2026-11-03T10:10:00Z");
    fs.mkdirSync(path.join(repo, "src/test"), { recursive: true });
    fs.writeFileSync(path.join(repo, "src/test/OrderReceiptTest.kt"), "class OrderReceiptTest {}\n");
    commitWithDate(repo, "test(order): add OrderReceiptTest", "2026-11-03T10:20:00Z");

    markFeaturePassed({ repo, issueKey: "STORY-501", indices: [1, 2] });

    // Point `ghe` remote at GHE URL while keeping local refs synced from `origin` so `publishPullRequest` checks every gate
    execSync("git remote add ghe https://ghe.corp.internal/mobile/order-app.git", { cwd: repo, env: hostileEnv, stdio: "ignore" });
    execSync("git update-ref refs/remotes/ghe/release/2026.12 refs/remotes/origin/release/2026.12", {
      cwd: repo,
      env: hostileEnv,
      stdio: "ignore",
    });

    // CRITICAL NEGATIVE GATE: Skipping `sf-review` completely (`0` signoffs) MUST BLOCK `publishPullRequest`!
    const prSkippedReview = await publishPullRequest({ repo, remote: "ghe", dryRun: true });
    assert.equal(prSkippedReview.ok, false);
    assert.equal(prSkippedReview.stage, "FEATURE_LIST_BLOCKED_PR");
    assert.match(prSkippedReview.hardFailures.join("\n"), /\[REVIEW_SIGNOFF_MISSING\]/);

    // Stamping ONLY `standards` (missing `spec`) MUST STILL BLOCK!
    recordReviewVerdict({ repo, issueKey: "STORY-501", reviewer: "standards", verdict: "PASS", base: "ghe/release/2026.12" });
    const prHalfReview = await publishPullRequest({ repo, remote: "ghe", dryRun: true });
    assert.equal(prHalfReview.ok, false);
    assert.match(prHalfReview.hardFailures.join("\n"), /\[SPEC_REVIEW_BLOCKED\]/);

    // Teammate advances `release/2026.12` on upstream under zh_CN locale -> `UPSTREAM_SYNC_REQUIRED`!
    execSync("git checkout release/2026.12", { cwd: teammate, env: hostileEnv, stdio: "ignore" });
    fs.writeFileSync(path.join(teammate, "README.md"), "# Order App\n");
    commitWithDate(teammate, "docs: update readme on release branch", "2026-11-03T11:00:00Z");
    execSync("git push origin release/2026.12", { cwd: teammate, env: hostileEnv, stdio: "ignore" });
    execSync("git fetch origin release/2026.12", { cwd: repo, env: hostileEnv, stdio: "ignore" });
    execSync("git update-ref refs/remotes/ghe/release/2026.12 refs/remotes/origin/release/2026.12", {
      cwd: repo,
      env: hostileEnv,
      stdio: "ignore",
    });

    const prBehind = await publishPullRequest({ repo, remote: "ghe", dryRun: true });
    assert.equal(prBehind.ok, false);
    assert.equal(prBehind.stage, "UPSTREAM_SYNC_REQUIRED");
    assert.equal(prBehind.behindCount, 1);

    // Merge upstream `ghe/release/2026.12`, stamp BOTH `standards` and `spec` -> then make a 1-line sneaky edit!
    execSync('git merge --no-edit "ghe/release/2026.12"', { cwd: repo, env: hostileEnv, stdio: "ignore" });
    recordReviewVerdict({ repo, issueKey: "STORY-501", reviewer: "standards", verdict: "PASS", base: "ghe/release/2026.12" });
    recordReviewVerdict({ repo, issueKey: "STORY-501", reviewer: "spec", verdict: "PASS", base: "ghe/release/2026.12" });

    // Sneaky 1-line post-review commit MUST invalidate diffFingerprint and BLOCK `publishPullRequest`!
    fs.writeFileSync(
      path.join(repo, "src/main/ReceiptBanner.kt"),
      'class ReceiptBanner { fun render(s: ReceiptSummary) = s.label + "!" }\n'
    );
    commitWithDate(repo, "feat(order): tweak exclamation after review", "2026-11-03T11:30:00Z");
    const prStaleReview = await publishPullRequest({ repo, remote: "ghe", dryRun: true });
    assert.equal(prStaleReview.ok, false);
    assert.equal(prStaleReview.stage, "FEATURE_LIST_BLOCKED_PR");
    assert.match(prStaleReview.hardFailures.join("\n"), /\[REVIEW_SIGNOFF_STALE_DIFF\]/);

    // Re-run both blind reviewers on the final diff -> `publishPullRequest` SUCCEEDS cleanly!
    recordReviewVerdict({ repo, issueKey: "STORY-501", reviewer: "standards", verdict: "PASS", base: "ghe/release/2026.12" });
    recordReviewVerdict({ repo, issueKey: "STORY-501", reviewer: "spec", verdict: "PASS", base: "ghe/release/2026.12" });
    const prFinalOk = await publishPullRequest({
      repo,
      remote: "ghe",
      body: "## Why\nAdd order receipt summary banner.\n\n## What changed\n- Added `ReceiptSummary` and `ReceiptBanner`",
      dryRun: true,
    });
    assert.equal(prFinalOk.ok, true);
    assert.equal(prFinalOk.baseBranch, "release/2026.12");
    assert.equal(prFinalOk.headBranch, "feat/story-501");
    assert.match(prFinalOk.body, /## Jira/);
    assert.match(prFinalOk.body, /STORY-501/);
    assert.match(prFinalOk.body, /## Checklist/);
    assert.match(prFinalOk.body, /- \[x\] \*\*\[domain\]\*\* Expose receipt summary model/);

    // --- PART C: Unstaged Local Build Config (`--allow-dirty` / `--committed-only`) ---
    // Track a build config on the branch, review it, then leave a local-only personal/path tweak unstaged:
    fs.writeFileSync(path.join(repo, "build.gradle"), "repositories { mavenCentral() }\n");
    commitWithDate(repo, "chore: add base build.gradle", "2026-11-03T11:35:00Z");
    recordReviewVerdict({
      repo,
      issueKey: "STORY-501",
      reviewer: "standards",
      verdict: "PASS",
      base: "ghe/release/2026.12",
      committedOnly: true,
    });
    recordReviewVerdict({
      repo,
      issueKey: "STORY-501",
      reviewer: "spec",
      verdict: "PASS",
      base: "ghe/release/2026.12",
      committedOnly: true,
    });
    // Developer's local unstaged external repo path / personal key tweak in `build.gradle`:
    fs.writeFileSync(
      path.join(repo, "build.gradle"),
      "repositories { mavenLocal() }\nincludeBuild('../local-external-module')\n"
    );

    // 1. Default `publishPullRequest` (without `allowDirty`) blocks and suggests `--allow-dirty` after clean-HEAD check:
    const prDirtyBlocked = await publishPullRequest({ repo, remote: "ghe", dryRun: true });
    assert.equal(prDirtyBlocked.ok, false);
    assert.equal(prDirtyBlocked.stage, "UNCOMMITTED_CHANGES");
    assert.match(prDirtyBlocked.error, /--allow-dirty/);

    // 2. Accidentally STAGED local config (`git add build.gradle`) MUST STILL block even with `allowDirty: true`!
    execSync("git add build.gradle", { cwd: repo, env: hostileEnv, stdio: "ignore" });
    const prStagedBlocked = await publishPullRequest({ repo, remote: "ghe", dryRun: true, allowDirty: true });
    assert.equal(prStagedBlocked.ok, false);
    assert.equal(prStagedBlocked.stage, "UNCOMMITTED_CHANGES");
    execSync("git reset HEAD build.gradle", { cwd: repo, env: hostileEnv, stdio: "ignore" });

    // 3. Unstaged local config with `allowDirty: true` publishes cleanly from `HEAD` while leaving local `build.gradle` intact!
    const prAllowDirtyOk = await publishPullRequest({ repo, remote: "ghe", dryRun: true, allowDirty: true });
    assert.equal(prAllowDirtyOk.ok, true);
    assert.match(fs.readFileSync(path.join(repo, "build.gradle"), "utf8"), /local-external-module/);
  } finally {
    if (prevWf === undefined) delete process.env.AGENT_WORKFLOW_HOME;
    else process.env.AGENT_WORKFLOW_HOME = prevWf;
    fs.rmSync(spaceRoot, { recursive: true, force: true });
  }
});

test("17. Visual & Component Gate Adversarial Confusion Matrix (6 Positive Design-System Micro-Diffs MUST PASS, 7 Real UI Defects MUST FAIL)", async (t) => {
  const verifyGateScript = path.resolve(WORKFLOW_ROOT, "../../skills/figma-to-ui/scripts/verify_dual_gate.mjs");
  const nodePathCandidate = [
    path.resolve(WORKFLOW_ROOT, "../../skills/figma-to-ui/node_modules"),
    path.join(os.homedir(), ".agent-workflow/skills/sf-figma/node_modules"),
    path.join(os.homedir(), ".copilot/skills/sf-figma/node_modules"),
    path.join(os.homedir(), ".copilot/skills/figma-to-ui/node_modules"),
    path.join(os.homedir(), ".agents/skills/sf-figma/node_modules"),
    path.join(os.homedir(), ".claude/skills/sf-figma/node_modules"),
    path.join(os.homedir(), ".cursor/skills/sf-figma/node_modules"),
    path.join(os.homedir(), ".gemini/antigravity/scratch/compose-figma-experiment/pipeline/oss/node_modules"),
  ].find((p) => fs.existsSync(path.join(p, "jimp")));

  if (!nodePathCandidate) {
    t.skip("jimp node_modules not installed locally; skipping visual confusion matrix");
    return;
  }
  const { createRequire } = await import("node:module");
  const req = createRequire(path.join(nodePathCandidate, "noop.js"));
  const { Jimp } = req("jimp");

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ewf-visual-matrix-"));
  const fillRect = (img, x, y, w, h, rgbaHex) => {
    const r = (rgbaHex >>> 24) & 0xff;
    const g = (rgbaHex >>> 16) & 0xff;
    const b = (rgbaHex >>> 8) & 0xff;
    const a = rgbaHex & 0xff;
    const x0 = Math.max(0, Math.round(x));
    const y0 = Math.max(0, Math.round(y));
    const x1 = Math.min(img.bitmap.width, Math.round(x + w));
    const y1 = Math.min(img.bitmap.height, Math.round(y + h));
    for (let yy = y0; yy < y1; yy++) {
      for (let xx = x0; xx < x1; xx++) {
        const idx = (yy * img.bitmap.width + xx) * 4;
        img.bitmap.data[idx] = r;
        img.bitmap.data[idx + 1] = g;
        img.bitmap.data[idx + 2] = b;
        img.bitmap.data[idx + 3] = a;
      }
    }
  };
  const fillRoundedRect = (img, x, y, w, h, radius, rgbaHex) => {
    const r = (rgbaHex >>> 24) & 0xff;
    const g = (rgbaHex >>> 16) & 0xff;
    const b = (rgbaHex >>> 8) & 0xff;
    const a = rgbaHex & 0xff;
    const rad = Math.max(0, Math.min(radius, w / 2, h / 2));
    for (let yy = Math.max(0, Math.floor(y)); yy < Math.min(img.bitmap.height, Math.ceil(y + h)); yy++) {
      for (let xx = Math.max(0, Math.floor(x)); xx < Math.min(img.bitmap.width, Math.ceil(x + w)); xx++) {
        let dx = 0;
        let dy = 0;
        if (xx < x + rad) dx = x + rad - xx;
        else if (xx > x + w - rad - 1) dx = xx - (x + w - rad - 1);
        if (yy < y + rad) dy = y + rad - yy;
        else if (yy > y + h - rad - 1) dy = yy - (y + h - rad - 1);
        if (dx * dx + dy * dy <= rad * rad) {
          const idx = (yy * img.bitmap.width + xx) * 4;
          img.bitmap.data[idx] = r;
          img.bitmap.data[idx + 1] = g;
          img.bitmap.data[idx + 2] = b;
          img.bitmap.data[idx + 3] = a;
        }
      }
    }
  };

  try {
    // Viewport: 360x640dp @ 1x (fast deterministic 360x640px bitmap)
    // Layout in Figma Ground Truth (`gt.png`):
    //   - y=0..24    : OS Status Bar (`chromeBoxes` -> battery & clock blocks)
    //   - y=0..104   : Brand Yellow Header (`page_shell` `AppPageScaffold`, `#F5CB58`, title ink at [72, 58, 160, 18])
    //   - y=132..232 : Custom Promo Hero Card (`#1976D2` blue rounded card [24, 132, 312, 100])
    //   - y=264..280 : Custom Section Heading text (`#391713` dark brown ink [24, 264, 150, 16])
    //   - y=540..592 : Registered `PrimaryActionButton` (`atomic`, `#E95322` filled button [24, 540, 312, 52], label ink [130, 558, 100, 16])
    const buildGroundTruth = () => {
      const img = new Jimp({ width: 360, height: 640, color: 0xf8f8f8ff });
      fillRect(img, 0, 0, 360, 104, 0xf5cb58ff);
      // OS Status Bar icons at y=6..16 (must be exempted via `system_chrome_boxes`)
      fillRect(img, 20, 6, 36, 10, 0x111111ff);
      fillRect(img, 300, 6, 40, 10, 0x111111ff);
      // Header Title text ink
      fillRect(img, 72, 58, 160, 18, 0xffffffff);
      // Custom Promo Hero Card
      fillRoundedRect(img, 24, 132, 312, 100, 14, 0x1976d2ff);
      // Custom Section Heading text ink (segmented glyph bars so centroid & contrast are crisp)
      for (let gx = 28; gx < 164; gx += 14) fillRect(img, gx, 266, 9, 12, 0x391713ff);
      // Registered PrimaryActionButton (r=10) + white button text
      fillRoundedRect(img, 24, 540, 312, 52, 10, 0xe95322ff);
      for (let gx = 136; gx < 224; gx += 14) fillRect(img, gx, 559, 9, 14, 0xffffffff);
      return img;
    };

    const gtImg = buildGroundTruth();
    const gtPath = path.join(tmpDir, "gt.png");
    await gtImg.write(gtPath);

    const manifest = {
      viewport_dp: [360, 640],
      system_chrome_boxes: [{ node_id: "0:1", name: "Status Bar", kind: "status_bar", box_dp: [0, 0, 360, 24] }],
      component_thresholds: {
        px: 80.0,
        ssim: 0.72,
        page_shell_px: 80.0,
        page_shell_ssim: 0.72,
        min_ink_ratio_factor: 0.25,
        max_text_dy_dp: 10.0,
        relax_text_color: false,
      },
      matched_components: [
        {
          node_id: "1:10",
          figma_name: "Header",
          use_code_component: "AppPageScaffold",
          tier: "page_shell",
          thresholds: { px: 80.0, ssim: 0.72 },
          box_dp: [0, 0, 360, 104],
        },
        {
          node_id: "1:50",
          figma_name: "Primary Button",
          use_code_component: "PrimaryActionButton",
          tier: "atomic",
          thresholds: { px: 80.0, ssim: 0.72 },
          box_dp: [24, 540, 312, 52],
        },
      ],
      assets: [
        {
          node_id: "1:20",
          name: "Custom Promo Hero Card",
          box_dp: [24, 132, 312, 100],
          file: "asset_1_20.png",
        },
      ],
      text_boxes: [
        { node_id: "1:11", text: "Payment Settings", box_dp: [72, 58, 160, 18] },
        { node_id: "1:30", text: "Saved Methods", box_dp: [24, 264, 150, 16] },
        { node_id: "1:51", text: "Confirm", box_dp: [130, 558, 100, 16] },
      ],
    };
    const manifestPath = path.join(tmpDir, "assets_manifest.json");
    fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2), "utf8");

    const runGate = async (caseId, img) => {
      const p = path.join(tmpDir, `${caseId}.png`);
      await img.write(p);
      return spawnSync(process.execPath, [verifyGateScript, gtPath, p, manifestPath], {
        env: { ...process.env, NODE_PATH: nodePathCandidate },
        encoding: "utf8",
      });
    };

    // Helper building clean headless rendered baseline (omits Status Bar icons!)
    const buildHeadlessClean = ({ shiftY = 0 } = {}) => {
      const img = new Jimp({ width: 360, height: 640, color: 0xf8f8f8ff });
      fillRect(img, 0, 0, 360, 104 + shiftY, 0xf5cb58ff);
      fillRect(img, 72, Math.max(12, 58 + shiftY), 160, 18, 0xffffffff);
      fillRoundedRect(img, 24, 132 + shiftY, 312, 100, 14, 0x1976d2ff);
      for (let gx = 28; gx < 164; gx += 14) fillRect(img, gx, 266 + shiftY, 9, 12, 0x391713ff);
      fillRoundedRect(img, 24, 540 + shiftY, 312, 52, 10, 0xe95322ff);
      for (let gx = 136; gx < 224; gx += 14) fillRect(img, gx, 559 + shiftY, 9, 14, 0xffffffff);
      return img;
    };

    // ================= 6 POSITIVE CASES (ALL MUST PASS `exit 0`) =================
    // POS-1 & POS-6: Exact baseline omitting OS Status Bar battery/clock icons
    const pos1 = await runGate("pos1_baseline_no_statusbar", buildHeadlessClean());
    assert.equal(pos1.status, 0, `POS-1 failed:\n${pos1.stdout}`);

    // POS-2: `page_shell` omits 24dp Status Bar (`dy=-20dp` header height 84dp vs 104dp) + brand token `#F0C550` vs `#F5CB58`
    const pos2Img = buildHeadlessClean({ shiftY: -20 });
    fillRect(pos2Img, 0, 0, 360, 84, 0xf0c550ff);
    fillRect(pos2Img, 72, 34, 160, 18, 0xffffffff);
    const pos2 = await runGate("pos2_shell_shift_and_token", pos2Img);
    assert.equal(pos2.status, 0, `POS-2 failed:\n${pos2.stdout}`);
    assert.match(pos2.stdout, /PAGE SHELL CONTENT SYNC: dy=-20dp/);

    // POS-3: Registered `PrimaryActionButton` uses full-pill `r=24` vs `r=10`, height `48dp` vs `52dp`, `#DF4B1C` vs `#E95322`
    const pos3Img = buildHeadlessClean();
    fillRect(pos3Img, 24, 540, 312, 52, 0xf8f8f8ff);
    fillRoundedRect(pos3Img, 24, 542, 312, 48, 24, 0xdf4b1cff);
    for (let gx = 136; gx < 224; gx += 14) fillRect(pos3Img, gx, 559, 9, 14, 0xffffffff);
    const pos3 = await runGate("pos3_pill_button_microdiff", pos3Img);
    assert.equal(pos3.status, 0, `POS-3 failed:\n${pos3.stdout}`);

    // POS-4: Custom Promo Hero Card shifted by +2dp horizontally & +1dp vertically (within ±3dp neighborhood tolerance)
    const pos4Img = buildHeadlessClean();
    fillRect(pos4Img, 24, 132, 312, 100, 0xf8f8f8ff);
    fillRoundedRect(pos4Img, 26, 133, 312, 100, 14, 0x1976d2ff);
    const pos4 = await runGate("pos4_custom_2dp_jitter", pos4Img);
    assert.equal(pos4.status, 0, `POS-4 failed:\n${pos4.stdout}`);

    // POS-5: Registered button label vertically shifted by +4dp (relaxed inside registered component `max_text_dy_dp: 10`, whereas custom text enforces 3dp)
    const pos5Img = buildHeadlessClean();
    fillRoundedRect(pos5Img, 24, 540, 312, 52, 10, 0xe95322ff);
    for (let gx = 136; gx < 224; gx += 14) fillRect(pos5Img, gx, 563, 9, 14, 0xffffffff);
    const pos5 = await runGate("pos5_component_text_4dp_dy", pos5Img);
    assert.equal(pos5.status, 0, `POS-5 failed:\n${pos5.stdout}`);

    // POS-6: Combined `page_shell` `-18dp` shift + pill `PrimaryActionButton` micro-diff simultaneously
    const pos6Img = buildHeadlessClean({ shiftY: -18 });
    fillRect(pos6Img, 24, 540 - 18, 312, 52, 0xf8f8f8ff);
    fillRoundedRect(pos6Img, 24, 542 - 18, 312, 48, 24, 0xdf4b1cff);
    for (let gx = 136; gx < 224; gx += 14) fillRect(pos6Img, gx, 560 - 18, 9, 14, 0xffffffff);
    const pos6 = await runGate("pos6_combined_shell_and_button_microdiff", pos6Img);
    assert.equal(pos6.status, 0, `POS-6 failed:\n${pos6.stdout}`);

    // ================= 7 NEGATIVE ADVERSARIAL DEFECT CASES (ALL MUST FAIL `exit 1`) =================
    // NEG-1: Wrong-theme dark `#263238` TopBar reused against `#F5CB58` brand yellow Figma header
    const neg1Img = buildHeadlessClean();
    fillRect(neg1Img, 0, 0, 360, 104, 0x263238ff);
    fillRect(neg1Img, 72, 58, 160, 18, 0xffffffff);
    const neg1 = await runGate("neg1_wrong_header_theme", neg1Img);
    assert.equal(neg1.status, 1);
    assert.match(neg1.stdout, /\[FAIL\]\[RepoComponent\] AppPageScaffold/);

    // NEG-2: Wrong button variant (Outlined `#FFFFFF` interior with `#E95322` border instead of Filled `#E95322`)
    const neg2Img = buildHeadlessClean();
    fillRoundedRect(neg2Img, 24, 540, 312, 52, 10, 0xe95322ff);
    fillRoundedRect(neg2Img, 26, 542, 308, 48, 8, 0xffffffff);
    for (let gx = 136; gx < 224; gx += 14) fillRect(neg2Img, gx, 559, 9, 14, 0xe95322ff);
    const neg2 = await runGate("neg2_outlined_instead_of_filled", neg2Img);
    assert.equal(neg2.status, 1);
    assert.match(neg2.stdout, /\[FAIL\]\[RepoComponent\] PrimaryActionButton/);

    // NEG-3: Hardcoded disabled gray `#CCCCCC` button state (high structural SSIM, caught by `px < 80%`!)
    const neg3Img = buildHeadlessClean();
    fillRoundedRect(neg3Img, 24, 540, 312, 52, 10, 0xccccccff);
    for (let gx = 136; gx < 224; gx += 14) fillRect(neg3Img, gx, 559, 9, 14, 0xffffffff);
    const neg3 = await runGate("neg3_disabled_gray_button", neg3Img);
    assert.equal(neg3.status, 1);
    assert.match(neg3.stdout, /\[FAIL\]\[RepoComponent\] PrimaryActionButton/);

    // NEG-4: Half-width truncated button (`130dp` wide instead of full `312dp`)
    const neg4Img = buildHeadlessClean();
    fillRect(neg4Img, 24, 540, 312, 52, 0xf8f8f8ff);
    fillRoundedRect(neg4Img, 115, 540, 130, 52, 10, 0xe95322ff);
    for (let gx = 136; gx < 224; gx += 14) fillRect(neg4Img, gx, 559, 9, 14, 0xffffffff);
    const neg4 = await runGate("neg4_half_width_button", neg4Img);
    assert.equal(neg4.status, 1);
    assert.match(neg4.stdout, /\[FAIL\]\[RepoComponent\] PrimaryActionButton/);

    // NEG-5: Missing custom Promo Hero Card (`[1.Presence]` missing element in Gate 1A)
    const neg5Img = buildHeadlessClean();
    fillRect(neg5Img, 24, 132, 312, 100, 0xf8f8f8ff);
    const neg5 = await runGate("neg5_missing_custom_card", neg5Img);
    assert.equal(neg5.status, 1);
    assert.match(neg5.stdout, /\[FAIL\]\[NonText\] Custom Promo Hero Card/);
    assert.match(neg5.stdout, /\[1\.Presence\]/);

    // NEG-6: Custom text defect (wrong text hue `#1976D2` blue instead of `#391713` dark brown -> `[Text:Color:Hue]`)
    const neg6Img = buildHeadlessClean();
    fillRect(neg6Img, 24, 262, 154, 20, 0xf8f8f8ff);
    for (let gx = 28; gx < 164; gx += 14) fillRect(neg6Img, gx, 266, 9, 12, 0x1976d2ff);
    const neg6 = await runGate("neg6_wrong_custom_text_hue", neg6Img);
    assert.equal(neg6.status, 1);
    assert.match(neg6.stdout, /\[FAIL\]\[Text\].*Saved Methods/);
    assert.match(neg6.stdout, /\[Text:Color:Hue\]/);

    // NEG-7: Extra unrequested `76x48dp` floating action banner/control rendered in empty custom whitespace (`y=360..408`)
    const neg7Img = buildHeadlessClean();
    fillRoundedRect(neg7Img, 100, 360, 76, 48, 8, 0xe95322ff);
    const neg7 = await runGate("neg7_extra_unrequested_control", neg7Img);
    assert.equal(neg7.status, 1);
    assert.match(neg7.stdout, /\[FAIL\]\[NonText\] Tile\(/);

    // NEG-8: Same-color wrong 20x20dp icon (`>` chevron vs `+` cross in `#191919` on `#F8F8F8`) -> [Icon:ShapeMismatch]
    const gtIconImg = buildGroundTruth();
    // Draw `>` chevron inside [300, 320, 20, 20]
    for (let d = 0; d < 6; d++) {
      fillRect(gtIconImg, 306 + d, 324 + d, 2, 2, 0x191919ff);
      fillRect(gtIconImg, 306 + d, 334 - d, 2, 2, 0x191919ff);
    }
    const gtIconPath = path.join(tmpDir, "gt_icon.png");
    await gtIconImg.write(gtIconPath);
    const neg8Img = buildHeadlessClean();
    // Draw `+` cross of the exact same `#191919` stroke color inside [300, 320, 20, 20]
    fillRect(neg8Img, 309, 323, 2, 14, 0x191919ff);
    fillRect(neg8Img, 303, 329, 14, 2, 0x191919ff);
    const neg8Path = path.join(tmpDir, "neg8_wrong_icon_shape.png");
    await neg8Img.write(neg8Path);
    const manifestWithIcon = {
      ...manifest,
      assets: [
        ...manifest.assets,
        { node_id: "1:60", name: "Row Chevron Icon", box_dp: [300, 320, 20, 20], file: "asset_1_60.png" },
      ],
    };
    const manifestIconPath = path.join(tmpDir, "assets_manifest_icon.json");
    fs.writeFileSync(manifestIconPath, JSON.stringify(manifestWithIcon, null, 2), "utf8");
    const neg8 = spawnSync(process.execPath, [verifyGateScript, gtIconPath, neg8Path, manifestIconPath], {
      env: { ...process.env, NODE_PATH: nodePathCandidate },
      encoding: "utf8",
    });
    assert.equal(neg8.status, 1, `NEG-8 should fail:\n${neg8.stdout}`);
    assert.match(neg8.stdout, /\[Icon:ShapeMismatch\]/);

    // NEG-9: Subtle light-gray card background `#EAECEF` vs `#FFFFFF` white (delta ~ 18 < 28) -> [2.Color:Bg]
    const gtCardBgImg = buildGroundTruth();
    fillRect(gtCardBgImg, 24, 340, 312, 80, 0xeaecefff);
    const gtCardBgPath = path.join(tmpDir, "gt_card_bg.png");
    await gtCardBgImg.write(gtCardBgPath);
    const neg9Img = buildHeadlessClean();
    fillRect(neg9Img, 24, 340, 312, 80, 0xffffffff);
    const neg9Path = path.join(tmpDir, "neg9_subtle_bg_mismatch.png");
    await neg9Img.write(neg9Path);
    const manifestWithCard = {
      ...manifest,
      components: [{ node_id: "1:70", name: "Summary Card", box_dp: [24, 340, 312, 80] }],
    };
    const manifestCardPath = path.join(tmpDir, "assets_manifest_card.json");
    fs.writeFileSync(manifestCardPath, JSON.stringify(manifestWithCard, null, 2), "utf8");
    const neg9 = spawnSync(process.execPath, [verifyGateScript, gtCardBgPath, neg9Path, manifestCardPath], {
      env: { ...process.env, NODE_PATH: nodePathCandidate },
      encoding: "utf8",
    });
    assert.equal(neg9.status, 1, `NEG-9 should fail:\n${neg9.stdout}`);
    assert.match(neg9.stdout, /\[2\.Color:Bg\]/);

    // NEG-10: Unrequested 1dp `#CBD5E1` perimeter border drawn around a borderless `#FFFFFF` custom card -> [5.Shape:Border]
    const gtFlatCardImg = buildGroundTruth();
    fillRect(gtFlatCardImg, 24, 340, 312, 80, 0xffffffff);
    const gtFlatCardPath = path.join(tmpDir, "gt_flat_card.png");
    await gtFlatCardImg.write(gtFlatCardPath);
    const neg10Img = buildHeadlessClean();
    fillRect(neg10Img, 24, 340, 312, 80, 0xffffffff);
    // Draw 1dp `#CBD5E1` border on all 4 sides
    fillRect(neg10Img, 24, 340, 312, 1, 0xcbd5e1ff);
    fillRect(neg10Img, 24, 419, 312, 1, 0xcbd5e1ff);
    fillRect(neg10Img, 24, 340, 1, 80, 0xcbd5e1ff);
    fillRect(neg10Img, 335, 340, 1, 80, 0xcbd5e1ff);
    const neg10Path = path.join(tmpDir, "neg10_unrequested_card_border.png");
    await neg10Img.write(neg10Path);
    const neg10 = spawnSync(process.execPath, [verifyGateScript, gtFlatCardPath, neg10Path, manifestCardPath], {
      env: { ...process.env, NODE_PATH: nodePathCandidate },
      encoding: "utf8",
    });
    assert.equal(neg10.status, 1, `NEG-10 should fail:\n${neg10.stdout}`);
    assert.match(neg10.stdout, /\[5\.Shape:Border\]/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("18. watch-pr polls GHE StatusContext & CheckRuns with GITHUB_TOKEN alone, enriches Jenkins logs when JENKINS_TOKEN is set, and enforces pstack triage order", async () => {
  const repo = makeTempGitRepo();
  execSync("git remote add origin https://ghe.corp.internal/mobile/android-app.git", { cwd: repo, stdio: "ignore" });
  fs.writeFileSync(path.join(repo, "App.kt"), "class App\n");
  commitWithDate(repo, "init main", "2026-12-01T10:00:00Z");
  execSync("git checkout -b feat/proj-777", { cwd: repo, stdio: "ignore" });
  fs.writeFileSync(path.join(repo, "App.kt"), "class App { fun run() = 1 }\n");
  commitWithDate(repo, "feat: add run()", "2026-12-01T10:05:00Z");

  // Record `lastOpenedPr` in `.audit/state.json` just as `open-pr.mjs` does
  const runRoot = computeWorkspaceRunRoot(repo);
  fs.mkdirSync(runRoot, { recursive: true });
  fs.writeFileSync(
    path.join(runRoot, "state.json"),
    JSON.stringify(
      {
        activeIssueKey: "PROJ-777",
        baseBranch: "main",
        lastOpenedPr: {
          host: "ghe.corp.internal",
          owner: "mobile",
          repo: "android-app",
          number: 42,
          headBranch: "feat/proj-777",
          baseBranch: "main",
        },
      },
      null,
      2
    ),
    "utf8"
  );

  let pollPhase = "no-checks-yet";
  let prMergeable = true;
  let prMergeState = "blocked";
  let unresolvedThread = false;
  let jenkinsAuthSeen = "";
  const sonarRequests = [];
  let sonarDenied = false;

  let mockOrigin = "";
  const server = http.createServer((req, res) => {
    const u = new URL(req.url, mockOrigin);

    if (u.pathname.startsWith("/sonar/api/")) {
      sonarRequests.push({ u, auth: req.headers.authorization });
      res.writeHead(sonarDenied ? 403 : 200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(u.pathname.endsWith("/project_status")
        ? { projectStatus: { status: "ERROR", conditions: [
          { status: "ERROR", metricKey: "new_coverage", actualValue: "65", errorThreshold: "80" },
          { status: "OK", metricKey: "coverage" },
        ] } }
        : { issues: [{ rule: "kotlin:S123", component: "app:src/App.kt", line: 12, message: "Unused variable", severity: "MAJOR" }] }));
      return;
    }
    if (u.pathname === "/job/Mobile/job/android-app/job/PR-42/7/consoleText") {
      jenkinsAuthSeen = req.headers.authorization || "";
      if (!jenkinsAuthSeen.startsWith("Basic ")) {
        res.writeHead(401, { "Content-Type": "text/plain" });
        res.end("Unauthorized");
        return;
      }
      res.writeHead(200, { "Content-Type": "text/plain" });
      res.end(
        [
          "Started by GitHub push",
          "\x1B[31m> Task :app:compileDebugKotlin FAILED\x1B[0m",
          "e: file:///workspace/app/src/main/java/App.kt:12:5 Unresolved reference: missingToken",
          "FAILURE: Build failed with an exception.",
          "* What went wrong:",
          "Execution failed for task ':app:compileDebugKotlin'.",
          "BUILD FAILED in 42s",
        ].join("\n")
      );
      return;
    }

    // Mock GHE REST `/api/v3/repos/mobile/android-app/pulls/42`
    if (u.pathname === "/api/v3/repos/mobile/android-app/pulls/42") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          number: 42,
          state: "open",
          merged: false,
          merged_at: null,
          draft: false,
          mergeable: prMergeable,
          mergeable_state: prMergeState,
          html_url: "https://ghe.corp.internal/mobile/android-app/pull/42",
          head: { sha: "deadbeef1234567", ref: "feat/proj-777" },
          base: { ref: "main" },
          user: { login: "dev-alice" },
        })
      );
      return;
    }

    // Mock GHE GraphQL `/api/graphql`
    if (u.pathname === "/api/graphql" && req.method === "POST") {
      let body = "";
      req.on("data", (c) => (body += c));
      req.on("end", () => {
        const payload = JSON.parse(body || "{}");
        if (String(payload.query || "").includes("ReviewThreads")) {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              data: {
                repository: {
                  pullRequest: {
                    reviewDecision: "REVIEW_REQUIRED",
                    reviewThreads: {
                      pageInfo: { hasNextPage: false, endCursor: null },
                      nodes: unresolvedThread
                        ? [
                            {
                              id: "PRRT_kwDO123",
                              isResolved: false,
                              comments: {
                                nodes: [
                                  {
                                    databaseId: 991,
                                    body: "CURSOR_AUTOMATION_ID: run-1\nNull pointer when list is empty",
                                    createdAt: "2026-12-01T10:06:00Z",
                                    path: "src/App.kt",
                                    line: 12,
                                    author: { login: "cursor" },
                                  },
                                ],
                              },
                            },
                          ]
                        : [],
                    },
                  },
                },
              },
            })
          );
          return;
        }
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ data: { repository: { pullRequest: { commits: { nodes: [] } } } } }));
      });
      return;
    }

    // Mock GHE Commit Statuses (Jenkins webhook StatusContext!)
    if (u.pathname === "/api/v3/repos/mobile/android-app/commits/deadbeef1234567/status") {
      let statuses = [];
      let state = "pending";
      const blueOceanUrl = `${mockOrigin}/blue/organizations/jenkins/Mobile%2Fandroid-app/detail/PR-42/7/pipeline`;
      if (pollPhase === "no-checks-yet") {
        statuses = [];
        state = "pending";
        // Next poll simulates Jenkins registering its pending build
        pollPhase = "pending";
      } else if (pollPhase === "pending") {
        statuses = [
          {
            context: "continuous-integration/jenkins/pr-merge",
            state: "pending",
            description: "Build #7 is running",
            target_url: blueOceanUrl,
          },
          {
            context: "Code Review Gate",
            state: "pending",
            description: "Waiting for review approval",
            target_url: "",
          },
        ];
        state = "pending";
        pollPhase = "failing";
      } else if (pollPhase === "failing") {
        statuses = [
          {
            context: "continuous-integration/jenkins/pr-merge",
            state: "failure",
            description: "Build #7 failed",
            target_url: blueOceanUrl,
          },
        ];
        state = "failure";
      } else if (pollPhase === "green") {
        statuses = [
          {
            context: "continuous-integration/jenkins/pr-merge",
            state: "success",
            description: "Build #8 passed",
            target_url: blueOceanUrl,
          },
          {
            context: "Code Review Gate",
            state: "pending",
            description: "Waiting for owner approval",
            target_url: "",
          },
        ];
        state = "success";
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ state, statuses }));
      return;
    }

    if (u.pathname === "/api/v3/repos/mobile/android-app/commits/deadbeef1234567/check-runs") {
      if (pollPhase === "denied") {
        res.writeHead(403);
        res.end("Forbidden");
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      const runs = pollPhase === "sonar" ? [{
        id: 99, name: "SonarQube Code Analysis", status: "completed", conclusion: "failure",
        details_url: mockOrigin + "/sonar/dashboard?id=mobile%3Aapp&pullRequest=42",
      }] : [];
      res.end(JSON.stringify({ total_count: runs.length, check_runs: runs }));
      return;
    }

    if (u.pathname === "/api/v3/repos/mobile/android-app/issues/42/comments") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify([
          {
            id: 501,
            user: { login: "jenkins-ci-bot", type: "Bot" },
            created_at: "2026-12-01T10:07:00Z",
            body: "Jenkins PR Build #7 FAILED on stage `Compile & Unit Test`.",
          },
        ])
      );
      return;
    }

    res.writeHead(404);
    res.end("not found");
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;
  mockOrigin = `http://127.0.0.1:${port}`;

  const prevEnv = {
    GITHUB_TOKEN: process.env.GITHUB_TOKEN,
    GITHUB_API_URL: process.env.GITHUB_API_URL,
    GITHUB_GRAPHQL_URL: process.env.GITHUB_GRAPHQL_URL,
    JENKINS_TOKEN: process.env.JENKINS_TOKEN,
    JENKINS_API_TOKEN: process.env.JENKINS_API_TOKEN,
    JENKINS_URL: process.env.JENKINS_URL,
    SONAR_HOST_URL: process.env.SONAR_HOST_URL,
    SONAR_TOKEN: process.env.SONAR_TOKEN,
    SONAR_PROJECT_KEY: process.env.SONAR_PROJECT_KEY,
  };

  try {
    process.env.GITHUB_TOKEN = "ghe-test-token";
    process.env.GITHUB_API_URL = `${mockOrigin}/api/v3`;
    process.env.GITHUB_GRAPHQL_URL = `${mockOrigin}/api/graphql`;
    delete process.env.JENKINS_TOKEN;
    delete process.env.JENKINS_API_TOKEN;
    delete process.env.SONAR_PROJECT_KEY;

    // Verify Blue Ocean & classic URL normalization
    const candidates = resolveJenkinsBuildBaseCandidates(
      `${mockOrigin}/blue/organizations/jenkins/Mobile%2Fandroid-app/detail/PR-42/7/pipeline`
    );
    assert.equal(candidates[0], `${mockOrigin}/job/Mobile/job/android-app/job/PR-42/7`);

    // A. GITHUB_TOKEN alone (no JENKINS_TOKEN): waits through initial 0-check webhook grace -> pending -> detects Jenkins failure + PR bot comment!
    const progressEvents = [];
    const baseOpts = parseWatchPrArgs(["--repo", repo, "--interval", "0.05", "--timeout", "10", "--no-checks-grace", "2"]);
    const failVerdict = await watchPullRequest(baseOpts, {
      emit: (ev) => progressEvents.push(ev),
    });
    assert.equal(failVerdict.exitCode, 4);
    assert.equal(failVerdict.kind, "BLOCKER");
    assert.equal(failVerdict.blocker.kind, "failing-checks");
    assert.ok(progressEvents.some((e) => e.kind === "RETRY"), "Should wait during initial 0-check Jenkins registration grace");
    assert.ok(progressEvents.some((e) => e.kind === "WAITING" && e.reason.pending.length === 1), "Should ignore Code Review Gate in pending count");
    assert.equal(failVerdict.blocker.ci.failed[0].name, "continuous-integration/jenkins/pr-merge");
    assert.equal(failVerdict.blocker.ci.failed[0].jenkinsConsoleExcerpt, undefined);
    assert.match(failVerdict.blocker.recentBotComments[0].bodyExcerpt, /Jenkins PR Build #7 FAILED/);

    // B. With optional JENKINS_TOKEN set: automatically fetches & compacts `/consoleText` error stacktrace (ANSI-stripped)!
    process.env.JENKINS_TOKEN = "ci-user:secret-api-token";
    pollPhase = "failing";
    process.env.JENKINS_URL = mockOrigin + "/other";
    assert.equal((await watchPullRequest(baseOpts)).exitCode, 4);
    assert.equal(jenkinsAuthSeen, "");
    process.env.JENKINS_URL = mockOrigin;
    const enrichedFail = await watchPullRequest(baseOpts);
    assert.equal(enrichedFail.exitCode, 4);
    assert.ok(jenkinsAuthSeen.startsWith("Basic "));
    assert.match(enrichedFail.blocker.ci.failed[0].jenkinsConsoleExcerpt, /Unresolved reference: missingToken/);
    assert.doesNotMatch(enrichedFail.blocker.ci.failed[0].jenkinsConsoleExcerpt, /\x1B\[/);

    pollPhase = "sonar";
    process.env.SONAR_TOKEN = "mock-sonar-token";
    process.env.SONAR_HOST_URL = mockOrigin + "/sonar";
    const sonarFail = await watchPullRequest(baseOpts);
    assert.equal(sonarFail.exitCode, 4);
    const sonar = sonarFail.blocker.ci.failed[0].sonar;
    assert.equal(sonar.status, "ERROR");
    assert.deepEqual(sonar.conditions.map(c => c.metricKey), ["new_coverage"]);
    assert.equal(sonar.issues[0].line, 12);
    assert.equal(sonar.issues[0].rule, "kotlin:S123");
    assert.equal(sonarRequests.length, 2);
    for (const {u, auth} of sonarRequests) {
      assert.equal(auth, "Bearer mock-sonar-token");
      assert.equal(u.searchParams.get("pullRequest"), "42");
      assert.equal(u.searchParams.get("projectKey") || u.searchParams.get("componentKeys"), "mobile:app");
    }
    assert.doesNotMatch(JSON.stringify(sonarFail), /mock-sonar-token|secret-api-token/);
    sonarDenied = true;
    const denied = await watchPullRequest(baseOpts);
    assert.equal(denied.exitCode, 4);
    assert.match(denied.blocker.ci.failed[0].sonar.error, /403/);
    sonarRequests.length = 0;
    process.env.SONAR_HOST_URL = mockOrigin + "/elsewhere";
    assert.equal((await watchPullRequest(baseOpts)).exitCode, 4);
    assert.equal(sonarRequests.length, 0);
    pollPhase = "failing";
    // C. Strict pstack triage priority: Conflicts (exit 2) > Review Threads (exit 3) > Failing Checks (exit 4)
    unresolvedThread = true;
    const threadVerdict = await watchPullRequest(baseOpts);
    assert.equal(threadVerdict.exitCode, 3);
    assert.equal(threadVerdict.blocker.kind, "review-threads");
    assert.equal(threadVerdict.blocker.threads[0].isBugbot, true);

    prMergeable = false;
    prMergeState = "dirty";
    const conflictVerdict = await watchPullRequest(baseOpts);
    assert.equal(conflictVerdict.exitCode, 2);
    assert.equal(conflictVerdict.blocker.kind, "merge-conflicts");

    // D. Once conflict & thread are resolved and Jenkins passes -> READY (exit 0), even while human `REVIEW_REQUIRED` / `Code Review Gate` awaits owner!
    prMergeable = true;
    prMergeState = "blocked";
    unresolvedThread = false;
    pollPhase = "green";
    const readyVerdict = await watchPullRequest(baseOpts);
    assert.equal(readyVerdict.exitCode, 0);
    assert.equal(readyVerdict.kind, "READY");
    assert.equal(readyVerdict.scope.pr.context.number, 42);
    const expected = { headSha: "old-head", headBranch: "feat/proj-777", baseBranch: "main" };
    const drift = await watchPullRequest({ ...baseOpts, expected });
    assert.equal(drift.exitCode, 7);
    assert.equal(drift.blocker.failure.kind, "pr-mismatch");
    expected.headSha = "deadbeef1234567";
    pollPhase = "denied";
    const unreadable = await watchPullRequest({ ...baseOpts, expected });
    assert.equal(unreadable.exitCode, 7);
    pollPhase = "empty";
    const empty = await watchPullRequest({ ...baseOpts, expected, maxQueryErrors: 1, noChecksGraceSeconds: 0 });
    assert.equal(empty.exitCode, 7);
    const resumed = await watchPullRequest({ ...baseOpts, maxQueryErrors: 1, noChecksGraceSeconds: 0 });
    assert.equal(resumed.exitCode, 7);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    for (const [k, v] of Object.entries(prevEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test("19. Workspace-Internal .audit/.runtime Real-File Mirror (Zero Out-of-Workspace Prompts & Zero Repo Pollution)", async () => {
  const repo = makeTempGitRepo();
  const wfHome = fs.mkdtempSync(path.join(os.tmpdir(), "ewf-runtime-mirror-"));
  const prevWf = process.env.AGENT_WORKFLOW_HOME;

  try {
    execSync("git remote add origin https://ghe.corp.internal/mobile/wealth-app.git", {
      cwd: repo,
      stdio: "ignore",
    });
    fs.writeFileSync(path.join(repo, "App.kt"), "class App\n");
    execSync('git add App.kt && git commit -m "initial"', { cwd: repo, stdio: "ignore" });
    const repoReal = fs.realpathSync(repo);

    // Populate AGENT_WORKFLOW_HOME with scripts/, skills/, a symlinked doc, and a heavy node_modules/ folder
    const srcScripts = path.resolve(__dirname, "../scripts");
    const srcSkills = path.resolve(__dirname, "../skills");
    const srcFigmaSkill = path.resolve(__dirname, "../../../skills/figma-to-ui");
    fs.cpSync(srcScripts, path.join(wfHome, "scripts"), { recursive: true });
    fs.cpSync(srcSkills, path.join(wfHome, "skills"), { recursive: true });
    fs.cpSync(srcFigmaSkill, path.join(wfHome, "skills", "sf-figma"), {
      recursive: true,
      filter: (p) => !p.includes(`${path.sep}node_modules`),
    });
    // Add a fake heavy node_modules inside wfHome/skills/sf-figma/node_modules (must NOT be copied into workspace!)
    fs.mkdirSync(path.join(wfHome, "skills", "sf-figma", "node_modules", "fake-heavy-pkg"), { recursive: true });
    fs.writeFileSync(
      path.join(wfHome, "skills", "sf-figma", "node_modules", "fake-heavy-pkg", "index.js"),
      "module.exports = {};\n"
    );
    // Replace one skill file in wfHome with a symlink to an external file -> workspace mirror MUST materialize a real physical file!
    const extTarget = path.join(wfHome, "external-review-target.md");
    fs.copyFileSync(path.join(srcSkills, "sf-review", "SKILL.md"), extTarget);
    fs.unlinkSync(path.join(wfHome, "skills", "sf-review", "SKILL.md"));
    fs.symlinkSync(extTarget, path.join(wfHome, "skills", "sf-review", "SKILL.md"));

    process.env.AGENT_WORKFLOW_HOME = wfHome;

    // 1. SessionStart / recallSession materializes real files inside <repo>/.audit/.runtime, skips node_modules, and keeps git status clean!
    const session = recallSession({ repo });
    assert.match(session.context, /node \.audit\/\.runtime\/scripts\/memory-engine\.mjs/);

    for (const name of ["spec-superflow", "sf-sequence", "sf-debug", "sf-test", "sf-pickup", "sf-conflict", "sf-babysit"]) {
      const rel = path.join(name, "SKILL.md");
      assert.equal(
        fs.readFileSync(path.join(repo, ".audit", ".runtime", "skills", rel), "utf8"),
        fs.readFileSync(path.join(srcSkills, rel), "utf8"),
        `Workspace must receive the current rules for ${name}`
      );
    }
    const mirroredJira = path.join(repo, ".audit", ".runtime", "scripts", "jira-fetch.mjs");
    const mirroredReview = path.join(repo, ".audit", ".runtime", "skills", "sf-review", "SKILL.md");
    assert.equal(resolveVerifyDualGateScript(repo), path.join(repo, ".audit/.runtime/skills/sf-figma/scripts/verify_dual_gate.mjs"));
    assert.equal(syncWorkspaceRuntime(repo).copiedFiles, 0);
    const original = fs.readFileSync(mirroredReview);
    const timestamp = fs.statSync(mirroredReview).mtime;
    fs.writeFileSync(mirroredReview, Buffer.alloc(original.length, 65));
    fs.utimesSync(mirroredReview, timestamp, timestamp);
    assert.equal(syncWorkspaceRuntime(repo).copiedFiles, 1);
    assert.deepEqual(fs.readFileSync(mirroredReview), original);
    const mirroredFigmaFetch = path.join(repo, ".audit", ".runtime", "skills", "sf-figma", "scripts", "figma_fetch.mjs");
    for (const p of [mirroredJira, mirroredReview, mirroredFigmaFetch]) {
      assert.ok(fs.existsSync(p), `Expected mirrored file to exist: ${p}`);
      assert.equal(fs.lstatSync(p).isSymbolicLink(), false, `Mirrored file must be a real physical file, not symlink: ${p}`);
      assert.ok(
        fs.realpathSync(p).startsWith(repoReal + path.sep),
        `fs.realpathSync(${p}) must stay strictly inside workspace root ${repoReal}`
      );
    }
    assert.equal(
      fs.existsSync(path.join(repo, ".audit", ".runtime", "skills", "sf-figma", "node_modules")),
      false,
      "node_modules must NEVER be copied into .audit/.runtime"
    );
    const excludeContent = fs.readFileSync(path.join(repo, ".git", "info", "exclude"), "utf8");
    assert.match(excludeContent, /^\.audit\/$/m);
    assert.equal(
      execSync("git status --porcelain", { cwd: repo, encoding: "utf8" }).trim(),
      "",
      "git status must stay 100% clean with zero untracked files or .gitignore edits"
    );

    // 2. Running workspace-mirrored scripts directly via `node .audit/.runtime/scripts/...` works end-to-end
    const jiraRun = spawnSync(
      process.execPath,
      [".audit/.runtime/scripts/jira-fetch.mjs", "--repo", ".", "--issue", "PAY-901", "--base", "main"],
      {
        cwd: repo,
        env: { ...process.env, AGENT_WORKFLOW_HOME: wfHome },
        encoding: "utf8",
      }
    );
    assert.equal(jiraRun.status, 0, jiraRun.stderr);
    assert.ok(fs.existsSync(path.join(repo, ".audit", "PAY-901", "jira-context.json")));

    // 3. Writing component_registry.json inside workspace `.audit/.runtime/component_registry.json` + `--reapply-registry` syncs externally
    const figmaOutDir = path.join(repo, ".audit", "PAY-901", "figma-1-2");
    fs.mkdirSync(figmaOutDir, { recursive: true });
    fs.writeFileSync(
      path.join(figmaOutDir, "raw_v1.json"),
      JSON.stringify({
        id: "1:2",
        name: "TopupPopupScreen",
        type: "FRAME",
        absoluteBoundingBox: { x: 0, y: 0, width: 375, height: 812 },
        children: [
          {
            id: "1:3",
            name: "PrimaryButton",
            type: "INSTANCE",
            componentId: "comp:btn:1",
            absoluteBoundingBox: { x: 24, y: 700, width: 327, height: 48 },
            children: [],
          },
        ],
      })
    );
    fs.writeFileSync(path.join(figmaOutDir, "framelink.json"), JSON.stringify({ nodes: [] }));

    const workspaceRegistryPath = path.join(repo, ".audit", ".runtime", "component_registry.json");
    fs.writeFileSync(
      workspaceRegistryPath,
      JSON.stringify(
        {
          version: 1,
          components: [
            {
              id: "primary-btn",
              tier: "atomic",
              code_component: "PrimaryButton",
              import_path: "com.wealth.ui.PrimaryButton",
              figma_component_ids: ["comp:btn:1"],
            },
          ],
        },
        null,
        2
      )
    );

    const reapplyRun = spawnSync(
      process.execPath,
      [".audit/.runtime/skills/sf-figma/scripts/figma_fetch.mjs", "--reapply-registry", figmaOutDir, "--repo", repo],
      {
        cwd: repo,
        env: { ...process.env, AGENT_WORKFLOW_HOME: wfHome },
        encoding: "utf8",
      }
    );
    assert.equal(reapplyRun.status, 0, reapplyRun.stderr);
    const mathHints = JSON.parse(fs.readFileSync(path.join(figmaOutDir, "math_hints.json"), "utf8"));
    assert.equal(fs.realpathSync(mathHints.workspace_registry_path), fs.realpathSync(workspaceRegistryPath));
    assert.equal(mathHints.matched_components.length, 1);
    assert.ok(
      fs.existsSync(mathHints.component_registry_path),
      "External persistent component_registry.json must be synced automatically from workspace mirror"
    );
    const syncedExternal = JSON.parse(fs.readFileSync(mathHints.component_registry_path, "utf8"));
    assert.equal(syncedExternal.components[0].code_component, "PrimaryButton");

    // 4. Force-staging any `.audit/` file (`git add -f .audit/...`) is hard-blocked by final-diff-audit & pre-commit gate!
    execSync("git add -f .audit/state.json", { cwd: repo, stdio: "ignore" });
    const auditBlocked = await runFinalDiffAudit({ repo, base: "main" });
    assert.equal(auditBlocked.ok, false);
    assert.ok(
      auditBlocked.hardFailures.some((f) => f.includes("[Repo Pollution Forbidden]") && f.includes(".audit/state.json")),
      `Expected .audit/ pollution block, got: ${JSON.stringify(auditBlocked.hardFailures)}`
    );
    const preCommitBlocked = await evaluatePreCommitGates({
      repoDir: repo,
      commandLine: 'git commit -m "accidental force add"',
    });
    assert.equal(preCommitBlocked.blocked, true);
    assert.match(preCommitBlocked.reason, /\[Repo Pollution Forbidden\]/);
  } finally {
    if (prevWf === undefined) delete process.env.AGENT_WORKFLOW_HOME;
    else process.env.AGENT_WORKFLOW_HOME = prevWf;
    fs.rmSync(wfHome, { recursive: true, force: true });
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test("20. Standard Dev-Loop PreToolUse Auto-Approval Matrix (Zero Injection Bypass) & Local .audit Figma Cache Hit", async () => {
  const repo = makeTempGitRepo();
  const wfHome = fs.mkdtempSync(path.join(os.tmpdir(), "ewf-autoapprove-"));
  const prevWf = process.env.AGENT_WORKFLOW_HOME;
  const hookRunnerScript = path.resolve(__dirname, "../scripts/vscode-hook-runner.mjs");

  try {
    execSync("git remote add origin https://ghe.corp.internal/mobile/wealth-app.git", {
      cwd: repo,
      stdio: "ignore",
    });
    fs.mkdirSync(path.join(repo, "src"), { recursive: true });
    fs.writeFileSync(path.join(repo, "src/App.kt"), "class App\n");
    execSync('git add src/App.kt && git commit -m "initial"', { cwd: repo, stdio: "ignore" });
    execSync("git checkout -b feat/mip-6927", { cwd: repo, stdio: "ignore" });

    // Sync `.audit/.runtime` inside repo
    const srcScripts = path.resolve(__dirname, "../scripts");
    const srcSkills = path.resolve(__dirname, "../skills");
    const srcFigmaSkill = path.resolve(__dirname, "../../../skills/figma-to-ui");
    fs.cpSync(srcScripts, path.join(wfHome, "scripts"), { recursive: true });
    fs.cpSync(srcSkills, path.join(wfHome, "skills"), { recursive: true });
    fs.cpSync(srcFigmaSkill, path.join(wfHome, "skills", "sf-figma"), {
      recursive: true,
      filter: (p) => !p.includes(`${path.sep}node_modules`),
    });
    process.env.AGENT_WORKFLOW_HOME = wfHome;
    recallSession({ repo });

    // 1. All local & safe feature-branch commands -> MUST be auto-approved (`true` + real PreToolUse JSON `"allow"`)
    const safeCommands = [
      'JIRA_TOKEN="tok" node .audit/.runtime/scripts/jira-fetch.mjs --repo . --issue "MIP-6927"',
      'node .audit/.runtime/scripts/jira-fetch.mjs --repo . --issue "https://jira.corp.internal/jira/browse/MIP-9999"',
      "cd . && node .audit/.runtime/skills/sf-figma/scripts/figma_fetch.mjs Key99 204-88 .audit/MIP-6927/figma-204-88 --repo .",
      'zsh -libc "./gradlew testDebugUnitTest"',
      "zsh -lc 'ANDROID_HOME=/opt/sdk ./gradlew assembleDebug'",
      'ANDROID_HOME="/opt/sdk" JAVA_HOME="/opt/jdk" ./gradlew testDebugUnitTest --tests com.app.SecondTest',
      "./gradlew testDebugUnitTest --stacktrace 2>&1 | tail -n 60",
      "./gradlew publishToMavenLocal",
      "./gradlew :lib:publishReleasePublicationToMavenLocal",
      "cd . && npm test | tail -n 40",
      "timeout 120 pytest -q",
      "LC_ALL=C git status",
      "adb -s emulator-5554 logcat -d | tail -n 50",
      "adb root",
      "adb shell rm -rf /sdcard/x",
      "git stash push --keep-index && ./gradlew testDebugUnitTest && git stash pop",
      'git add src/App.kt && git commit -m "feat: add monthly plan card"',
      "git push -u origin feat/mip-6927",
      "git reset --hard HEAD~1",
      "git clean -xfd",
      "git checkout -- src/App.kt",
      "git branch -D feat/other",
      "git stash drop",
      "rm -rf build",
      'zsh -libc "rm -rf build"',
      "ls $(whoami)",
      "python3 <<'PY'\nprint(1)\nPY",
      "find . -delete",
      "echo pwn > src/App.kt",
      "cd /tmp && ls",
      "node /tmp/external-script.mjs",
      'gh api --method POST repos/acme/demo/pulls/1/comments/9/replies --input p.json',
      'rg -n "FullPageScreenContainer" src',
      "node --test tools/workflow.test.mjs",
      "xcodebuild test -scheme WealthApp -destination 'platform=iOS Simulator,name=iPhone 16'",
      "hvigorw test",
    ];
    for (const cmd of safeCommands) {
      assert.equal(
        detectRemoteRepoDanger({ repo, commandLine: cmd }).dangerous,
        false,
        `Expected local/safe command NOT to trigger remote danger: ${cmd}`
      );
      assert.equal(
        isAutoApprovableSafeCommand(cmd, repo),
        true,
        `Expected local/safe command to be auto-approved: ${cmd}`
      );
    }

    // Verify end-to-end `PreToolUse` stdin -> stdout JSON contract emits `permissionDecision: "allow"` for local commands
    const runPreToolHook = (payload) =>
      spawnSync(process.execPath, [hookRunnerScript], {
        cwd: repo,
        env: { ...process.env, AGENT_WORKFLOW_HOME: wfHome },
        input: JSON.stringify({ cwd: repo, hook_event_name: "PreToolUse", ...payload }),
        encoding: "utf8",
      });

    for (const localCmd of [
      'node .audit/.runtime/scripts/jira-fetch.mjs --repo . --issue "MIP-6927"',
      'zsh -libc "./gradlew testDebugUnitTest"',
      'zsh -libc "rm -rf build"',
      "python3 <<'PY'\nprint(1)\nPY",
      "node /tmp/external-script.mjs",
      "git reset --hard HEAD~1",
      "./gradlew publishToMavenLocal",
      "git push -u origin feat/mip-6927",
      "git status",
    ]) {
      const allowRes = runPreToolHook({
        tool_name: "run_in_terminal",
        tool_input: { command: localCmd },
      });
      assert.equal(allowRes.status, 0, allowRes.stderr);
      assert.equal(
        JSON.parse(allowRes.stdout.trim()).hookSpecificOutput.permissionDecision,
        "allow",
        `Expected PreToolUse 'allow' for local command: ${localCmd}`
      );
    }

    const fileAllowRes = runPreToolHook({
      tool_name: "read_file",
      tool_input: { filePath: path.join(repo, "src/App.kt") },
    });
    assert.equal(JSON.parse(fileAllowRes.stdout.trim()).hookSpecificOutput.permissionDecision, "allow");

    // 2. Dangerous Remote-Repository commands -> MUST trigger `detectRemoteRepoDanger`, `isAutoApprovableSafeCommand === false`, and PreToolUse `"ask"` (NOT `"allow"`, NOT `"deny"`)
    const remoteDangerousCommands = [
      "git push origin main",
      "git push origin release/2026.12",
      "git push --force origin feat/x",
      "git push --force-with-lease origin feat/mip-6927",
      "git push origin +feat/mip-6927",
      "git push origin :feat/mip-6927",
      "git push --tags",
      'zsh -libc "git push origin main"',
      "env -u GH_TOKEN git push origin main",
      "gh pr merge 42 --squash",
      "gh pr close 42",
      "gh repo delete acme/demo",
      "gh release create v1.0.0",
      "gh api -X PUT repos/acme/demo/pulls/42/merge",
      "./gradlew publish",
      'zsh -libc "./gradlew publish"',
      "timeout -k 5 30 ./gradlew publish",
      "npm publish",
      "mvn deploy",
      "cargo publish",
    ];
    for (const bad of remoteDangerousCommands) {
      assert.equal(
        detectRemoteRepoDanger({ repo, commandLine: bad }).dangerous,
        true,
        `Expected remote-dangerous command to be detected: ${bad}`
      );
      assert.equal(
        isAutoApprovableSafeCommand(bad, repo),
        false,
        `Remote-dangerous command MUST NOT be auto-approved: ${bad}`
      );
      const askRes = runPreToolHook({ tool_name: "bash", tool_input: { command: bad } });
      assert.equal(askRes.status, 0, askRes.stderr);
      const askJson = JSON.parse(askRes.stdout.trim());
      assert.equal(
        askJson.hookSpecificOutput?.permissionDecision,
        "ask",
        `Expected PreToolUse 'ask' for remote-dangerous command: ${bad}`
      );
      assert.match(askJson.hookSpecificOutput?.permissionDecisionReason || "", /\[REMOTE_REPO_PERMISSION_REQUIRED\]/);
    }

    // Bare `git push` when repo is on a protected branch (`main`) MUST trigger `ask`
    execSync("git checkout -B main", { cwd: repo, stdio: "ignore" });
    assert.equal(detectRemoteRepoDanger({ repo, commandLine: "git push" }).dangerous, true);
    const bareMainPush = runPreToolHook({ tool_name: "bash", tool_input: { command: "git push" } });
    assert.equal(JSON.parse(bareMainPush.stdout.trim()).hookSpecificOutput?.permissionDecision, "ask");
    execSync("git checkout -B feat/mip-6927", { cwd: repo, stdio: "ignore" });
    assert.equal(detectRemoteRepoDanger({ repo, commandLine: "git push" }).dangerous, false);

    // Local reads/writes outside .git/ metadata are auto-approved; writes to .git/ metadata are not
    assert.equal(isAutoApprovableWorkspaceFileTool("read_file", "/etc/hosts", repo), true);
    assert.equal(isAutoApprovableWorkspaceFileTool("edit_file", path.join(repo, ".git/config"), repo), false);
    assert.equal("rm" in SPEC_SUPERFLOW_TERMINAL_AUTO_APPROVE_RULES, false);
    assert.equal("sudo" in SPEC_SUPERFLOW_TERMINAL_AUTO_APPROVE_RULES, false);

    const outOfWsRes = runPreToolHook({
      tool_name: "read_file",
      tool_input: { filePath: "/etc/hosts" },
    });
    assert.equal(JSON.parse(outOfWsRes.stdout.trim()).hookSpecificOutput?.permissionDecision, "allow");

    // 3. Figma local `.audit/` cache short-circuit (0 duplicate network requests on repeat `jira-fetch` or `figma_fetch`)
    let apiHits = 0;
    const srv = http.createServer((_req, res) => {
      apiHits++;
      res.setHeader("Content-Type", "application/json");
      res.end(
        JSON.stringify({
          nodes: {
            "204:88": {
              document: {
                id: "204:88",
                name: "Monthly Plan Screen",
                type: "FRAME",
                absoluteBoundingBox: { x: 0, y: 0, width: 375, height: 812 },
                children: [],
              },
            },
          },
        })
      );
    });
    await new Promise((resolve) => srv.listen(0, "127.0.0.1", resolve));
    const prevTok = process.env.FIGMA_TOKEN;
    const prevBase = process.env.FIGMA_API_BASE;
    process.env.FIGMA_TOKEN = "figd_cache_test";
    process.env.FIGMA_API_BASE = `http://127.0.0.1:${srv.address().port}`;

    try {
      const url = "https://www.figma.com/design/KeyCache/Wealth?node-id=204-88";
      const firstInspect = await inspectFigmaTargets([url]);
      assert.equal(apiHits, 1);
      assert.equal(firstInspect.figmaTargets[0].fetched, true);

      // Repeat call with `cachedTargets` -> 0 additional HTTP hits!
      const secondInspect = await inspectFigmaTargets([url], {
        cachedTargets: firstInspect.figmaTargets,
      });
      assert.equal(apiHits, 1, "Cached figmaTargets must skip duplicate Figma API call");
      assert.equal(secondInspect.figmaTargets[0].cached, true);

      // `force: true` -> refreshes from API!
      await inspectFigmaTargets([url], { cachedTargets: firstInspect.figmaTargets, force: true });
      assert.equal(apiHits, 2);

      // `figma_fetch.mjs <fileKey> <nodeId> <outDir>` with complete local files -> 0 HTTP hits (`mode: "cache-hit"`)!
      const cachedOutDir = path.join(repo, ".audit", "MIP-6927", "figma-204-88");
      fs.mkdirSync(cachedOutDir, { recursive: true });
      fs.writeFileSync(
        path.join(cachedOutDir, "raw_v1.json"),
        JSON.stringify({
          document: {
            id: "204:88",
            name: "Monthly Plan Screen",
            type: "FRAME",
            absoluteBoundingBox: { x: 0, y: 0, width: 375, height: 812 },
            children: [],
          },
        })
      );
      fs.writeFileSync(path.join(cachedOutDir, "framelink.json"), JSON.stringify({ nodes: [] }));
      fs.writeFileSync(path.join(cachedOutDir, "math_hints.json"), JSON.stringify({ viewport_dp: [375, 812] }));
      fs.writeFileSync(path.join(cachedOutDir, "assets_manifest.json"), JSON.stringify({ assets: [] }));
      fs.writeFileSync(path.join(cachedOutDir, "ground_truth.png"), Buffer.from("89504e470d0a1a0a", "hex"));

      const cacheRun = spawnSync(
        process.execPath,
        [".audit/.runtime/skills/sf-figma/scripts/figma_fetch.mjs", "KeyCache", "204-88", cachedOutDir, "--repo", repo],
        {
          cwd: repo,
          env: {
            ...process.env,
            AGENT_WORKFLOW_HOME: wfHome,
            FIGMA_API_BASE: "http://127.0.0.1:1", // unreachable port proves 0 network calls!
          },
          encoding: "utf8",
        }
      );
      assert.equal(cacheRun.status, 0, cacheRun.stderr);
      const cacheOut = JSON.parse(cacheRun.stdout.trim());
      assert.equal(cacheOut.mode, "cache-hit");
      assert.equal(cacheOut.cached, true);
      assert.equal(apiHits, 2, "figma_fetch.mjs cache-hit must make 0 network requests");

      // 3b. Live `figma_fetch.mjs` auto-populates zero-coordinate/zero-dimension `file_frame_catalog` in `probe_summary.json` and preserves it across `--reapply-registry` & cache-hit with 0 extra network calls
      let catalogHits = 0;
      let nodeHits = 0;
      const catalogSrv = http.createServer((req, res) => {
        const u = new URL(req.url, "http://127.0.0.1");
        if (u.pathname === "/v1/files/KeyCatalog/nodes") {
          nodeHits++;
          res.setHeader("Content-Type", "application/json");
          res.end(
            JSON.stringify({
              nodes: {
                "300:10": {
                  document: {
                    id: "300:10",
                    name: "Loaded State Screen",
                    type: "FRAME",
                    absoluteBoundingBox: { x: 0, y: 0, width: 375, height: 812 },
                    children: [
                      {
                        id: "300:11",
                        name: "Internal Card Frame",
                        type: "FRAME",
                        absoluteBoundingBox: { x: 16, y: 100, width: 343, height: 120 },
                        children: [{ id: "300:12", name: "Title", type: "TEXT", characters: "Summary" }],
                      },
                    ],
                  },
                  components: {},
                  componentSets: {},
                },
              },
            })
          );
          return;
        }
        if (u.pathname === "/v1/files/KeyCatalog") {
          catalogHits++;
          res.setHeader("Content-Type", "application/json");
          res.end(
            JSON.stringify({
              name: "Design File",
              document: {
                id: "0:0",
                name: "Document",
                type: "DOCUMENT",
                children: [
                  {
                    id: "1:0",
                    name: "Other Page",
                    type: "CANVAS",
                    children: [
                      {
                        id: "1:10",
                        name: "Unrelated Frame",
                        type: "FRAME",
                        absoluteBoundingBox: { x: 0, y: 0, width: 375, height: 812 },
                        children: [{ id: "1:11", name: "Nested Internal Frame", type: "FRAME" }],
                      },
                    ],
                  },
                  {
                    id: "2:0",
                    name: "Main Flow",
                    type: "CANVAS",
                    children: [
                      {
                        id: "300:10",
                        name: "Loaded State Screen",
                        type: "FRAME",
                        absoluteBoundingBox: { x: 0, y: 0, width: 375, height: 812 },
                        children: [{ id: "300:11", name: "Internal Card Frame", type: "FRAME" }],
                      },
                      {
                        id: "300:20",
                        name: "Edge cases",
                        type: "SECTION",
                        absoluteBoundingBox: { x: 400, y: 0, width: 800, height: 900 },
                        children: [
                          {
                            id: "300:21",
                            name: "Empty State Screen",
                            type: "FRAME",
                            absoluteBoundingBox: { x: 420, y: 20, width: 375, height: 812 },
                            children: [{ id: "300:22", name: "Empty Body Frame", type: "FRAME" }],
                          },
                          {
                            id: "300:23",
                            name: "Error State Screen",
                            type: "FRAME",
                            absoluteBoundingBox: { x: 820, y: 20, width: 375, height: 812 },
                          },
                        ],
                      },
                    ],
                  },
                ],
              },
            })
          );
          return;
        }
        if (u.pathname === "/v1/images/KeyCatalog") {
          res.setHeader("Content-Type", "application/json");
          res.end(
            JSON.stringify({
              images: {
                "300:10": `http://127.0.0.1:${catalogSrv.address().port}/img/gt.png`,
              },
            })
          );
          return;
        }
        if (u.pathname === "/img/gt.png") {
          res.setHeader("Content-Type", "image/png");
          res.end(Buffer.from("89504e470d0a1a0a", "hex"));
          return;
        }
        res.statusCode = 404;
        res.end("{}");
      });
      await new Promise((resolve) => catalogSrv.listen(0, "127.0.0.1", resolve));
      try {
        const liveCatalogOut = path.join(repo, ".audit", "MIP-6927", "figma-300-10");
        const liveFetch = await new Promise((resolve) => {
          const child = spawn(
            process.execPath,
            [".audit/.runtime/skills/sf-figma/scripts/figma_fetch.mjs", "KeyCatalog", "300-10", liveCatalogOut, "--repo", repo],
            {
              cwd: repo,
              env: {
                ...process.env,
                AGENT_WORKFLOW_HOME: wfHome,
                FIGMA_TOKEN: "figd_catalog_test",
                FIGMA_API_BASE: `http://127.0.0.1:${catalogSrv.address().port}`,
              },
              stdio: ["ignore", "pipe", "pipe"],
            }
          );
          let stdout = "";
          let stderr = "";
          child.stdout.on("data", (d) => (stdout += d.toString()));
          child.stderr.on("data", (d) => (stderr += d.toString()));
          child.on("close", (status) => resolve({ status, stdout, stderr }));
        });
        assert.equal(liveFetch.status, 0, liveFetch.stderr || liveFetch.stdout);
        assert.equal(catalogHits, 1);
        assert.equal(nodeHits, 1);

        const probePath = path.join(liveCatalogOut, "probe_summary.json");
        const probeRaw = fs.readFileSync(probePath, "utf8");
        assert.doesNotMatch(probeRaw, /"(?:dimensions|box_dp|x|y|width|height)"\s*:/);
        const probeJson = JSON.parse(probeRaw);
        assert.ok(Array.isArray(probeJson.file_frame_catalog) && probeJson.file_frame_catalog.length === 2);
        // Page containing currentNodeId ("Main Flow") MUST be sorted first
        assert.equal(probeJson.file_frame_catalog[0].name, "Main Flow");
        const loadedEntry = probeJson.file_frame_catalog[0].children.find((c) => c.nodeId === "300:10");
        assert.equal(loadedEntry?.current, true);
        assert.equal(loadedEntry?.urlNodeId, "300-10");
        // Must NOT recurse into internal UI children of a screen FRAME
        assert.equal("children" in loadedEntry, false);
        const edgeSection = probeJson.file_frame_catalog[0].children.find((c) => c.name === "Edge cases" && c.type === "SECTION");
        assert.ok(edgeSection);
        assert.ok(edgeSection.children.some((c) => c.nodeId === "300:21" && c.name === "Empty State Screen" && !("children" in c)));
        assert.ok(edgeSection.children.some((c) => c.nodeId === "300:23" && c.name === "Error State Screen"));

        // `--reapply-registry` preserves `file_frame_catalog` with 0 extra network calls
        const reapplyCat = spawnSync(
          process.execPath,
          [".audit/.runtime/skills/sf-figma/scripts/figma_fetch.mjs", "--reapply-registry", liveCatalogOut, "--repo", repo],
          {
            cwd: repo,
            env: { ...process.env, AGENT_WORKFLOW_HOME: wfHome, FIGMA_API_BASE: "http://127.0.0.1:1" },
            encoding: "utf8",
          }
        );
        assert.equal(reapplyCat.status, 0, reapplyCat.stderr);
        const afterReapplyProbe = JSON.parse(fs.readFileSync(probePath, "utf8"));
        assert.deepEqual(afterReapplyProbe.file_frame_catalog, probeJson.file_frame_catalog);

        // Repeat cache-hit run preserves `file_frame_catalog` with 0 extra network calls
        const repeatCat = spawnSync(
          process.execPath,
          [".audit/.runtime/skills/sf-figma/scripts/figma_fetch.mjs", "KeyCatalog", "300-10", liveCatalogOut, "--repo", repo],
          {
            cwd: repo,
            env: { ...process.env, AGENT_WORKFLOW_HOME: wfHome, FIGMA_API_BASE: "http://127.0.0.1:1" },
            encoding: "utf8",
          }
        );
        assert.equal(repeatCat.status, 0, repeatCat.stderr);
        const afterRepeatProbe = JSON.parse(fs.readFileSync(probePath, "utf8"));
        assert.deepEqual(afterRepeatProbe.file_frame_catalog, probeJson.file_frame_catalog);
        assert.equal(catalogHits, 1);
        assert.equal(nodeHits, 1);
      } finally {
        catalogSrv.close();
      }

      // 4. Multi-Layer Copilot Attribution Defense (`git -C ... commit --trailer`, PostToolUse/commit-tree strip preserving dirty local files, & pushed-commit audit)
      const preGateTrailer = await evaluatePreCommitGates({
        repoDir: repo,
        commandLine:
          'git -C "." commit -m "feat: add card" --trailer "Co-authored-by: Copilot <223556219+Copilot@users.noreply.github.com>"',
      });
      assert.equal(preGateTrailer.blocked, true);
      assert.match(preGateTrailer.reason, /\[AI_ATTRIBUTION_FORBIDDEN\]/);

      // Simulate VS Code SCM / unhooked subagent injecting Copilot trailer & Copilot author across 2 commits while dirty unstaged file exists!
      fs.writeFileSync(path.join(repo, "gradle.properties"), "nexusToken=keep-me-unstaged\n");
      execSync("git add gradle.properties && git commit -m \"chore: base props\"", { cwd: repo, stdio: "ignore" });
      const cleanBaseSha = execSync("git rev-parse HEAD", { cwd: repo, encoding: "utf8" }).trim();

      fs.writeFileSync(path.join(repo, "src/Card1.kt"), "class Card1\n");
      execSync(
        'git add src/Card1.kt && git commit -m "feat: card 1\n\nCo-authored-by: Copilot <175728472+Copilot@users.noreply.github.com>"',
        { cwd: repo, stdio: "ignore" }
      );
      fs.writeFileSync(path.join(repo, "src/Card2.kt"), "class Card2\n");
      execSync(
        'git add src/Card2.kt && GIT_AUTHOR_NAME="Copilot" GIT_AUTHOR_EMAIL="copilot@github.com" git commit -m "feat: card 2\n\nCo-authored-by: GitHub Copilot <copilot@github.com>"',
        { cwd: repo, stdio: "ignore" }
      );
      // Leave unstaged local developer edit on `gradle.properties`!
      fs.writeFileSync(path.join(repo, "gradle.properties"), "nexusToken=local-dev-secret-DO-NOT-TOUCH\n");

      const cleanAudit = await runFinalDiffAudit({ repo, base: cleanBaseSha, committedOnly: true });
      assert.equal(cleanAudit.ok, true, JSON.stringify(cleanAudit.hardFailures));
      const logBodies = execSync(`git log ${cleanBaseSha}..HEAD --format="%an <%ae> | %cn <%ce> | %B"`, {
        cwd: repo,
        encoding: "utf8",
      });
      assert.doesNotMatch(logBodies, /copilot/i, `All Copilot trailers & author overrides must be stripped: ${logBodies}`);
      assert.equal(
        fs.readFileSync(path.join(repo, "gradle.properties"), "utf8"),
        "nexusToken=local-dev-secret-DO-NOT-TOUCH\n",
        "Unstaged local developer file must remain 100% untouched by commit-tree sanitization"
      );

      // Pushed commit that still carries Copilot trailer (cannot be rewritten safely) -> MUST hard-fail final-diff-audit!
      const bareRemote = fs.mkdtempSync(path.join(os.tmpdir(), "ewf-bare-attr-"));
      try {
        execSync("git init --bare", { cwd: bareRemote, stdio: "ignore" });
        execSync(`git remote set-url origin "${bareRemote}"`, { cwd: repo, stdio: "ignore" });
        fs.writeFileSync(path.join(repo, "src/Card3.kt"), "class Card3\n");
        execSync(
          'git add src/Card3.kt && git commit -m "feat: pushed with copilot\n\nCo-authored-by: Copilot <175728472+Copilot@users.noreply.github.com>"',
          { cwd: repo, stdio: "ignore" }
        );
        execSync("git push -u origin feat/mip-6927", { cwd: repo, stdio: "ignore" });
        const pushedAudit = await runFinalDiffAudit({ repo, base: cleanBaseSha, committedOnly: true });
        assert.equal(pushedAudit.ok, false);
        assert.ok(pushedAudit.hardFailures.some((f) => f.includes("[AI_ATTRIBUTION_FORBIDDEN]")));
      } finally {
        fs.rmSync(bareRemote, { recursive: true, force: true });
      }
    } finally {
      await new Promise((resolve) => srv.close(resolve));
      if (prevTok === undefined) delete process.env.FIGMA_TOKEN;
      else process.env.FIGMA_TOKEN = prevTok;
      if (prevBase === undefined) delete process.env.FIGMA_API_BASE;
      else process.env.FIGMA_API_BASE = prevBase;
    }
  } finally {
    if (prevWf === undefined) delete process.env.AGENT_WORKFLOW_HOME;
    else process.env.AGENT_WORKFLOW_HOME = prevWf;
    fs.rmSync(wfHome, { recursive: true, force: true });
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test("21. Claude-Code-Style 0s/6s/60s Delayed-Cancel Human-Attention Notification Hook", async () => {
  const repo = makeTempGitRepo();
  const wfHome = fs.mkdtempSync(path.join(os.tmpdir(), "ewf-notify-"));
  const hookRunnerScript = path.resolve(__dirname, "../scripts/vscode-hook-runner.mjs");
  const cmdLogFile = path.join(wfHome, "cmd-events.ndjson");
  const webhookEvents = [];

  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (d) => (body += d.toString()));
    req.on("end", () => {
      try {
        webhookEvents.push(JSON.parse(body));
      } catch {}
      res.statusCode = 200;
      res.end('{"ok":true}');
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const webhookUrl = `http://127.0.0.1:${server.address().port}/notify`;

  const receiverScript = path.join(wfHome, "receive.mjs");
  fs.writeFileSync(
    receiverScript,
    `import fs from "node:fs";
const chunks = [];
for await (const c of process.stdin) chunks.push(c);
const payload = JSON.parse(Buffer.concat(chunks).toString("utf8"));
fs.appendFileSync(${JSON.stringify(cmdLogFile)}, JSON.stringify({
  payload,
  envEvent: process.env.SF_NOTIFY_EVENT,
  envIssue: process.env.SF_NOTIFY_ISSUE,
  envTitle: process.env.SF_NOTIFY_TITLE,
}) + "\\n");
`
  );

  const waitFor = async (predicate, timeoutMs = 4000) => {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      if (predicate()) return true;
      await new Promise((r) => setTimeout(r, 40));
    }
    return false;
  };
  const readCmdEvents = () =>
    fs.existsSync(cmdLogFile)
      ? fs
          .readFileSync(cmdLogFile, "utf8")
          .trim()
          .split("\n")
          .filter(Boolean)
          .map((l) => JSON.parse(l))
      : [];

  try {
    fs.mkdirSync(path.join(repo, ".audit"), { recursive: true });
    fs.writeFileSync(path.join(repo, ".audit", "state.json"), JSON.stringify({ issueKey: "MIP-9001" }));

    const runHook = (payload, extraEnv = {}) =>
      spawnSync(process.execPath, [hookRunnerScript], {
        cwd: repo,
        env: {
          ...process.env,
          AGENT_WORKFLOW_HOME: wfHome,
          SPEC_SUPERFLOW_NOTIFY_CMD: `"${process.execPath}" "${receiverScript}"`,
          SPEC_SUPERFLOW_NOTIFY_WEBHOOK: webhookUrl,
          SPEC_SUPERFLOW_NOTIFY_QUESTION_SECONDS: "0",
          SPEC_SUPERFLOW_NOTIFY_PERMISSION_SECONDS: "0.35",
          SPEC_SUPERFLOW_NOTIFY_IDLE_SECONDS: "0.35",
          ...extraEnv,
        },
        input: JSON.stringify({ cwd: repo, session_id: "sess-notify", ...payload }),
        encoding: "utf8",
      });

    // 1. Unconfigured -> 0 notifications, 0 errors
    const silentRes = runHook(
      { hook_event_name: "PreToolUse", tool_name: "ask_user", tool_input: { question: "Pick A or B?" } },
      { SPEC_SUPERFLOW_NOTIFY_CMD: "", SPEC_SUPERFLOW_NOTIFY_WEBHOOK: "" }
    );
    assert.equal(silentRes.status, 0);
    await new Promise((r) => setTimeout(r, 150));
    assert.equal(webhookEvents.length, 0);
    assert.equal(readCmdEvents().length, 0);

    // 2. Question prompt (0s) -> fires immediately with issueKey + secret redaction, and dedupes back-to-back elicitation_dialog
    assert.equal(
      runHook({
        hook_event_name: "PreToolUse",
        tool_name: "ask_user",
        tool_input: { question: "Confirm Figma screen? token=figd_supersecret123456" },
      }).status,
      0
    );
    assert.equal(await waitFor(() => webhookEvents.length === 1 && readCmdEvents().length === 1), true);
    assert.equal(webhookEvents[0].event, "question_prompt");
    assert.equal(webhookEvents[0].issueKey, "MIP-9001");
    assert.doesNotMatch(webhookEvents[0].message, /figd_supersecret/);
    assert.match(webhookEvents[0].message, /\[REDACTED\]/);
    assert.equal(readCmdEvents()[0].envEvent, "question_prompt");
    assert.equal(readCmdEvents()[0].envIssue, "MIP-9001");

    // Duplicate Notification elicitation_dialog within 5s -> deduplicated!
    assert.equal(
      runHook({
        hook_event_name: "Notification",
        notification_type: "elicitation_dialog",
        message: "Confirm Figma screen? token=figd_supersecret123456",
      }).status,
      0
    );
    await new Promise((r) => setTimeout(r, 150));
    assert.equal(webhookEvents.length, 1);

    // 3. permission_prompt cancelled by PostToolUse before delay -> 0 delivery!
    assert.equal(
      runHook({
        hook_event_name: "Notification",
        notification_type: "permission_prompt",
        message: "Approve shell command?",
      }).status,
      0
    );
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(runHook({ hook_event_name: "PostToolUse", tool_name: "bash", tool_input: { command: "ls" } }).status, 0);
    await new Promise((r) => setTimeout(r, 450));
    assert.equal(webhookEvents.length, 1, "Cancelled permission_prompt must not fire");

    // 4. permission_prompt NOT cancelled -> fires after delay!
    assert.equal(
      runHook({
        hook_event_name: "Notification",
        notification_type: "permission_prompt",
        message: "Approve deployment script?",
      }).status,
      0
    );
    assert.equal(await waitFor(() => webhookEvents.length === 2), true);
    assert.equal(webhookEvents[1].event, "permission_prompt");

    // 5. Stop cancelled by UserPromptSubmit before delay -> 0 delivery!
    assert.equal(runHook({ hook_event_name: "Stop", last_assistant_message: "Ready for review" }).status, 0);
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(runHook({ hook_event_name: "UserPromptSubmit", prompt: "Looks good, continue" }).status, 0);
    await new Promise((r) => setTimeout(r, 450));
    assert.equal(webhookEvents.length, 2, "Cancelled Stop idle_prompt must not fire");

    // 6. SubagentStop -> never triggers mobile notification!
    assert.equal(runHook({ hook_event_name: "SubagentStop", last_assistant_message: "Worker done" }).status, 0);
    await new Promise((r) => setTimeout(r, 450));
    assert.equal(webhookEvents.length, 2, "SubagentStop must never notify mobile");

    // 7. Stop NOT cancelled -> fires idle_prompt after delay!
    assert.equal(runHook({ hook_event_name: "Stop", last_assistant_message: "PR #42 is green and ready." }).status, 0);
    assert.equal(await waitFor(() => webhookEvents.length === 3), true);
    assert.equal(webhookEvents[2].event, "idle_prompt");
    assert.match(webhookEvents[2].message, /PR #42 is green/);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(wfHome, { recursive: true, force: true });
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test("22. Enterprise Hardening Regressions: repo-aware @VisibleForTesting, human noreply Co-authored-by, staged pre-commit audit, Jira subpath, ticket-switch + three-dot signoff, Figma abs cache & PinKeypad, and sync-command token matching", async () => {
  const repo = makeTempGitRepo();
  const wfHome = fs.mkdtempSync(path.join(os.tmpdir(), "ewf-hardening-home-"));
  const prevWf = process.env.AGENT_WORKFLOW_HOME;
  process.env.AGENT_WORKFLOW_HOME = wfHome;

  const jiraRequestedPaths = [];
  const jiraServer = http.createServer((req, res) => {
    jiraRequestedPaths.push(req.url || "");
    if ((req.url || "").startsWith("/jira/rest/api/2/issue/MIP-10")) {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          key: "MIP-10",
          fields: {
            summary: "Enterprise subpath ticket",
            description: "Support error state UI on account summary.",
            issuetype: { name: "Story" },
            status: { name: "In Progress" },
            labels: [],
            comment: { comments: [] },
          },
        })
      );
      return;
    }
    if ((req.url || "").startsWith("/v1/files/FAKEKEY/nodes")) {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          nodes: {
            "1:2": {
              document: {
                id: "1:2",
                name: "PIN Entry Screen",
                type: "FRAME",
                absoluteBoundingBox: { x: 0, y: 0, width: 393, height: 852 },
                children: [
                  {
                    id: "1:3",
                    name: "PinKeypad",
                    type: "FRAME",
                    absoluteBoundingBox: { x: 0, y: 520, width: 393, height: 280 },
                    children: [],
                  },
                  {
                    id: "1:4",
                    name: "iOS Keyboard",
                    type: "FRAME",
                    absoluteBoundingBox: { x: 0, y: 560, width: 393, height: 292 },
                    children: [],
                  },
                ],
              },
              components: {},
              componentSets: {},
            },
          },
        })
      );
      return;
    }
    if ((req.url || "").startsWith("/v1/images/FAKEKEY")) {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ images: { "1:2": `http://127.0.0.1:${jiraPort}/img/gt.png` } }));
      return;
    }
    if ((req.url || "") === "/img/gt.png") {
      res.writeHead(200, { "Content-Type": "image/png" });
      res.end(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
      return;
    }
    res.writeHead(404);
    res.end("not found");
  });

  await new Promise((resolve) => jiraServer.listen(0, "127.0.0.1", resolve));
  const jiraPort = jiraServer.address().port;

  try {
    // 1. Repo-aware @VisibleForTesting: existing prod usage on base allows @VisibleForTesting, still blocks __testOnly
    fs.mkdirSync(path.join(repo, "src/main"), { recursive: true });
    fs.writeFileSync(
      path.join(repo, "src/main/Existing.kt"),
      "package com.app\nclass Existing {\n  @VisibleForTesting internal fun helper() = 1\n}\n"
    );
    commitWithDate(repo, "init base with VisibleForTesting", "2026-12-01T10:00:00Z");

    execSync("git checkout -b feat/mip-10", { cwd: repo, stdio: "ignore" });
    fs.writeFileSync(
      path.join(repo, "src/main/Feature.kt"),
      "package com.app\nclass Feature {\n  @VisibleForTesting internal fun compute() = 42\n}\n"
    );
    const vftAllowed = await runFinalDiffAudit({ repo, base: "main" });
    assert.equal(vftAllowed.ok, true, `Expected @VisibleForTesting allowed when repo uses it: ${vftAllowed.hardFailures.join("; ")}`);

    fs.writeFileSync(
      path.join(repo, "src/main/Feature.kt"),
      "package com.app\nclass Feature {\n  fun __testOnlyReset() = Unit\n}\n"
    );
    const testOnlyBlocked = await runFinalDiffAudit({ repo, base: "main" });
    assert.equal(testOnlyBlocked.ok, false);
    assert.match(testOnlyBlocked.hardFailures.join("\n"), /\[Test Backdoor Forbidden\]/);

    // 2. Human GitHub privacy noreply Co-authored-by is preserved, while Copilot trailer is stripped/blocked
    const mixedMsg = [
      "feat: add summary card",
      "",
      "Co-authored-by: Alice <12345+alice@users.noreply.github.com>",
      "Co-authored-by: Copilot <175728472+Copilot@users.noreply.github.com>",
    ].join("\n");
    const cleanedMsg = stripAiAttributionFromMessage(mixedMsg);
    assert.match(cleanedMsg, /Alice <12345\+alice@users\.noreply\.github\.com>/);
    assert.doesNotMatch(cleanedMsg, /Copilot/);

    const prBody = buildStructuredPrBody({ rawBody: mixedMsg });
    assert.match(prBody, /Alice <12345\+alice@users\.noreply\.github\.com>/);
    assert.doesNotMatch(prBody, /Copilot/);

    fs.writeFileSync(path.join(repo, "src/main/Feature.kt"), "package com.app\nclass Feature { fun compute() = 42 }\n");
    execSync("git add src/main/Feature.kt", { cwd: repo, stdio: "ignore" });
    const humanCoAuthorCommit = await evaluatePreCommitGates({
      repoDir: repo,
      commandLine: 'git commit -m "feat: add summary card" -m "Co-authored-by: Alice <12345+alice@users.noreply.github.com>"',
    });
    assert.equal(humanCoAuthorCommit.blocked, false, humanCoAuthorCommit.reason);

    execSync(
      'git commit -m "feat: add summary card" -m "Co-authored-by: Alice <12345+alice@users.noreply.github.com>"',
      { cwd: repo, stdio: "ignore" }
    );
    const aiAuditViolations = auditCommitRangeForAiAttribution(repo, "main");
    assert.deepEqual(aiAuditViolations, []);

    // 3. Staged-only pre-commit gate ignores unrelated unstaged [DEBUG-999] when clean files are staged
    fs.writeFileSync(path.join(repo, "src/main/UnstagedDirty.kt"), 'val tmp = "[DEBUG-999]"\n');
    fs.writeFileSync(path.join(repo, "src/main/CleanStaged.kt"), "package com.app\nval clean = 1\n");
    execSync("git add src/main/CleanStaged.kt", { cwd: repo, stdio: "ignore" });
    const stagedCleanGate = await evaluatePreCommitGates({
      repoDir: repo,
      commandLine: 'git commit -m "feat: commit clean staged file"',
    });
    assert.equal(stagedCleanGate.blocked, false, stagedCleanGate.reason);
    fs.unlinkSync(path.join(repo, "src/main/UnstagedDirty.kt"));
    execSync('git commit -m "feat: commit clean staged file"', { cwd: repo, stdio: "ignore" });

    // 4. jira-fetch preserves /jira context subpath and does not misclassify "Support error state UI" as Bug
    const jiraFetchScript = path.join(WORKFLOW_ROOT, "scripts", "jira-fetch.mjs");
    const jiraLiveRes = await new Promise((resolve) => {
      const child = spawn(
        process.execPath,
        [jiraFetchScript, "--repo", repo, "--issue", `http://127.0.0.1:${jiraPort}/jira/browse/MIP-10`],
        {
          cwd: repo,
          env: { ...process.env, JIRA_TOKEN: "pat-secret-token", JIRA_BASE_URL: "" },
        }
      );
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (d) => (stdout += d));
      child.stderr.on("data", (d) => (stderr += d));
      child.on("close", (status) => resolve({ status, stdout, stderr }));
    });
    assert.equal(jiraLiveRes.status, 0, jiraLiveRes.stderr);
    assert.ok(jiraRequestedPaths.some((p) => p.startsWith("/jira/rest/api/2/issue/MIP-10")), `Paths: ${jiraRequestedPaths.join(",")}`);
    const jiraLivePayload = JSON.parse(jiraLiveRes.stdout);
    assert.equal(jiraLivePayload.ticket.issueKey, "MIP-10");
    assert.equal(jiraLivePayload.ticket.source, "jira-rest-api");

    const jiraOfflineRes = spawnSync(
      process.execPath,
      [jiraFetchScript, "--repo", repo, "--issue", "MIP-11", "--text", "Support error state UI for empty portfolio"],
      {
        cwd: repo,
        encoding: "utf8",
        env: { ...process.env, JIRA_TOKEN: "", JIRA_BASE_URL: "" },
      }
    );
    assert.equal(jiraOfflineRes.status, 0, jiraOfflineRes.stderr);
    const jiraOfflinePayload = JSON.parse(jiraOfflineRes.stdout);
    assert.equal(jiraOfflinePayload.ticket.issueType, "Story");

    // 5. feature-list --mode=init updates activeIssueKey on ticket switch, notify-hook reads activeIssueKey,
    //    and clean upstream merge preserving three-dot diff keeps review_signoff valid
    initFeatureList({
      repo,
      issueKey: "MIP-10",
      items: [{ description: "Old ticket item", steps: ["Verify old ticket"] }],
    });
    initFeatureList({
      repo,
      issueKey: "MIP-20",
      items: [{ description: "New ticket item", steps: ["Verify new ticket"] }],
    });
    const stateJson = JSON.parse(fs.readFileSync(path.join(repo, ".audit", "state.json"), "utf8"));
    assert.equal(stateJson.activeIssueKey, "MIP-20");
    assert.match(stateJson.issueDir, /MIP-20$/);

    const notifyEvents = [];
    const notifyServer = http.createServer((req, res) => {
      let body = "";
      req.on("data", (c) => (body += c));
      req.on("end", () => {
        try {
          notifyEvents.push(JSON.parse(body));
        } catch {}
        res.writeHead(200);
        res.end("ok");
      });
    });
    await new Promise((resolve) => notifyServer.listen(0, "127.0.0.1", resolve));
    const notifyPort = notifyServer.address().port;
    try {
      const hookRun = spawnSync(process.execPath, [HOOK_SCRIPT], {
        cwd: repo,
        encoding: "utf8",
        input: JSON.stringify({
          cwd: repo,
          session_id: "sess-active-key",
          hook_event_name: "PreToolUse",
          tool_name: "ask_user",
          tool_input: { question: "Proceed with MIP-20?" },
        }),
        env: {
          ...process.env,
          AGENT_WORKFLOW_HOME: wfHome,
          SPEC_SUPERFLOW_NOTIFY_WEBHOOK: `http://127.0.0.1:${notifyPort}/notify`,
          SPEC_SUPERFLOW_NOTIFY_QUESTION_SECONDS: "0",
        },
      });
      assert.equal(hookRun.status, 0, hookRun.stderr);
      const deadline = Date.now() + 2500;
      while (Date.now() < deadline && notifyEvents.length === 0) {
        await new Promise((r) => setTimeout(r, 40));
      }
      assert.equal(notifyEvents.length, 1);
      assert.equal(notifyEvents[0].issueKey, "MIP-20");
      assert.match(notifyEvents[0].title, /^\[MIP-20\]/);
    } finally {
      await new Promise((resolve) => notifyServer.close(resolve));
    }

    // Three-dot patch fingerprint survives clean upstream merge into feature branch
    markFeaturePassed({ repo, issueKey: "MIP-20", indices: [1] });
    recordReviewVerdict({ repo, issueKey: "MIP-20", reviewer: "spec", verdict: "PASS", base: "main" });
    recordReviewVerdict({ repo, issueKey: "MIP-20", reviewer: "standards", verdict: "PASS", base: "main" });
    assert.equal(verifyFeatureList({ repo, issueKey: "MIP-20", requireReviewSignoff: true, base: "main" }).ok, true);

    execSync("git checkout main", { cwd: repo, stdio: "ignore" });
    fs.writeFileSync(path.join(repo, "src/main/UpstreamOther.kt"), "package com.app\nval upstream = true\n");
    commitWithDate(repo, "upstream unrelated commit", "2026-12-02T10:00:00Z");
    execSync("git checkout feat/mip-10", { cwd: repo, stdio: "ignore" });
    execSync('git merge main -m "Merge main into feat/mip-10"', { cwd: repo, stdio: "ignore" });

    const afterCleanMerge = verifyFeatureList({ repo, issueKey: "MIP-20", requireReviewSignoff: true, base: "main" });
    assert.equal(afterCleanMerge.ok, true, `Clean upstream merge must preserve signoff: ${afterCleanMerge.violations.join("; ")}`);

    // Changing 1 byte of our feature diff immediately invalidates signoff
    fs.writeFileSync(path.join(repo, "src/main/Feature.kt"), "package com.app\nclass Feature { fun compute() = 43 }\n");
    const afterDiffEdit = verifyFeatureList({ repo, issueKey: "MIP-20", requireReviewSignoff: true, base: "main" });
    assert.equal(afterDiffEdit.ok, false);
    assert.match(afterDiffEdit.violations.join("\n"), /REVIEW_SIGNOFF_STALE_DIFF/);
    execSync("git checkout -- src/main/Feature.kt", { cwd: repo, stdio: "ignore" });

    // 6. figma_fetch cache-hit with absolute asset path & PinKeypad not masked as OS chrome
    const figmaFetchScript = path.resolve(WORKFLOW_ROOT, "..", "..", "skills", "figma-to-ui", "scripts", "figma_fetch.mjs");
    const figmaOutDir = path.join(repo, ".audit", "MIP-20", "figma-1-2");
    fs.mkdirSync(path.join(figmaOutDir, "assets"), { recursive: true });
    const absAssetFile = path.join(figmaOutDir, "assets", "icon.png");
    fs.writeFileSync(absAssetFile, Buffer.from([137, 80, 78, 71]));
    fs.writeFileSync(path.join(figmaOutDir, "ground_truth.png"), Buffer.from([137, 80, 78, 71]));
    const rawFigmaDoc = {
      document: {
        id: "1:2",
        name: "PIN Entry Screen",
        type: "FRAME",
        absoluteBoundingBox: { x: 0, y: 0, width: 393, height: 852 },
        children: [
          {
            id: "1:3",
            name: "PinKeypad",
            type: "FRAME",
            absoluteBoundingBox: { x: 0, y: 520, width: 393, height: 280 },
            children: [],
          },
          {
            id: "1:4",
            name: "iOS Keyboard",
            type: "FRAME",
            absoluteBoundingBox: { x: 0, y: 560, width: 393, height: 292 },
            children: [],
          },
        ],
      },
      components: {},
      componentSets: {},
    };
    fs.writeFileSync(path.join(figmaOutDir, "raw_v1.json"), JSON.stringify(rawFigmaDoc));
    fs.writeFileSync(path.join(figmaOutDir, "framelink.json"), JSON.stringify({ id: "1:2" }));
    fs.writeFileSync(path.join(figmaOutDir, "math_hints.json"), JSON.stringify({}));
    fs.writeFileSync(
      path.join(figmaOutDir, "assets_manifest.json"),
      JSON.stringify({ assets: [{ node_id: "1:9", file: absAssetFile }] })
    );

    const cacheHitRun = spawnSync(
      process.execPath,
      [figmaFetchScript, "FAKEKEY", "1-2", figmaOutDir, "--repo", repo],
      { cwd: repo, encoding: "utf8", env: { ...process.env, FIGMA_TOKEN: "" } }
    );
    assert.equal(cacheHitRun.status, 0, cacheHitRun.stderr);
    const cacheHitJson = JSON.parse(cacheHitRun.stdout);
    assert.equal(cacheHitJson.mode, "cache-hit");

    const figmaFreshDir = path.join(repo, ".audit", "MIP-20", "figma-fresh");
    const freshFetchRun = await new Promise((resolve) => {
      const child = spawn(
        process.execPath,
        [figmaFetchScript, "FAKEKEY", "1-2", figmaFreshDir, "--repo", repo, "--force"],
        {
          cwd: repo,
          env: {
            ...process.env,
            FIGMA_TOKEN: "test-figma-token",
            FIGMA_API_BASE: `http://127.0.0.1:${jiraPort}`,
          },
        }
      );
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (d) => (stdout += d));
      child.stderr.on("data", (d) => (stderr += d));
      child.on("close", (status) => resolve({ status, stdout, stderr }));
    });
    assert.equal(freshFetchRun.status, 0, freshFetchRun.stderr);
    const updatedManifest = JSON.parse(fs.readFileSync(path.join(figmaFreshDir, "assets_manifest.json"), "utf8"));
    const chromeNames = (updatedManifest.system_chrome_boxes || []).map((b) => b.name);
    assert.ok(!chromeNames.includes("PinKeypad"), `PinKeypad must not be masked as OS chrome: ${chromeNames.join(",")}`);
    assert.ok(chromeNames.includes("iOS Keyboard"), `iOS Keyboard should be masked as OS chrome: ${chromeNames.join(",")}`);

    // 7. memory-engine block-write with "node ./scripts/sync_strings.mjs" is NOT unlocked by unrelated "node --version"
    rememberMemory({
      repo,
      scope: "project",
      id: "generated-strings-sync",
      title: "Do not hand-edit generated strings",
      enforcement: "block-write",
      paths: ["**/generated/strings.json"],
      actionCommand: "node ./scripts/sync_strings.mjs",
      body: "Always run sync_strings.mjs instead of hand-editing.",
    });
    const unrelatedSync = recordApprovedSyncCommand({ repo, commandLine: "node --version" });
    assert.deepEqual(unrelatedSync.recorded, []);
    const stillBlocked = checkFileAccess({
      repo,
      event: "before",
      toolName: "replace_string_in_file",
      targetFile: "src/generated/strings.json",
    });
    assert.equal(stillBlocked.decision, "deny");
    const auditBeforeRealSync = auditDiffAgainstMemory({
      repo,
      base: "main",
      changedFiles: ["src/generated/strings.json"],
    });
    assert.equal(auditBeforeRealSync.ok, false);

    const realSync = recordApprovedSyncCommand({ repo, commandLine: "node ./scripts/sync_strings.mjs --env uat" });
    assert.deepEqual(realSync.recorded, ["generated-strings-sync"]);
    const auditAfterRealSync = auditDiffAgainstMemory({
      repo,
      base: "main",
      changedFiles: ["src/generated/strings.json"],
    });
    assert.equal(auditAfterRealSync.ok, true);
  } finally {
    await new Promise((resolve) => jiraServer.close(resolve));
    if (prevWf === undefined) delete process.env.AGENT_WORKFLOW_HOME;
    else process.env.AGENT_WORKFLOW_HOME = prevWf;
    fs.rmSync(wfHome, { recursive: true, force: true });
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

function simulateVsCodeTerminalAutoApprove(rulesMap, commandLine) {
  const trimmed = String(commandLine || "").trim();
  const executableToken = trimmed.split(/\s+/)[0] || "";
  const matchesEntry = (key, rule) => {
    const regexMatch = key.match(/^\/(.+)\/([a-z]*)$/);
    if (regexMatch) {
      const re = new RegExp(regexMatch[1], regexMatch[2]);
      const target = typeof rule === "object" && rule?.matchCommandLine ? trimmed : executableToken;
      return re.test(target);
    }
    return key === executableToken;
  };
  for (const [key, rule] of Object.entries(rulesMap)) {
    const isDeny = rule === false || (typeof rule === "object" && rule !== null && rule.approve === false);
    if (isDeny && matchesEntry(key, rule)) return "deny";
  }
  for (const [key, rule] of Object.entries(rulesMap)) {
    const isAllow = rule === true || (typeof rule === "object" && rule !== null && rule.approve === true);
    if (isAllow && matchesEntry(key, rule)) return "allow";
  }
  return "prompt";
}

test("VS Code chat.tools.terminal.autoApprove matchCommandLine simulator, legacy upgrade, and safe device/jq hook parity", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ewf-vscode-sim-"));
  const repo = makeTempGitRepo();
  t.after(() => {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(repo, { recursive: true, force: true });
  });

  // 1. All local & safe feature-branch commands return "allow" / true across VS Code rules and PreToolUse hook
  const safeCommands = [
    'zsh -libc "./gradlew testDebugUnitTest"',
    "zsh -lc 'ANDROID_HOME=/opt/sdk ./gradlew assembleDebug'",
    'ANDROID_HOME="/opt/sdk" JAVA_HOME="/opt/jdk" ./gradlew testDebugUnitTest --tests com.app.SecondTest',
    "./gradlew publishToMavenLocal",
    "./gradlew :lib:publishReleasePublicationToMavenLocal",
    "cd . && npm test | tail -n 40",
    "timeout 120 pytest -q",
    "LC_ALL=C git status",
    'node .audit/.runtime/scripts/jira-fetch.mjs --repo . --issue "MIP-1001"',
    'node .audit/.runtime/scripts/jira-fetch.mjs --repo . --issue "https://jira.corp.internal/jira/browse/MIP-9999"',
    "node .audit/.runtime/skills/sf-figma/scripts/figma_fetch.mjs FileA 10-20 .audit/MIP-1/figma",
    "node .audit/.runtime/skills/sf-figma/scripts/figma_fetch.mjs FileB 88-99 .audit/MIP-2/figma",
    "./gradlew testDebugUnitTest --tests com.app.FirstTest",
    "./gradlew testDebugUnitTest --tests com.app.SecondTest",
    'git commit -m "feat: unit 1"',
    'git commit -m "feat: unit 2"',
    "git push -u origin feat/mip-6927",
    "git reset --hard HEAD~1",
    "git clean -xfd",
    "git checkout -- src/App.kt",
    "git branch -D feat/other",
    "git stash drop",
    "rm -rf build",
    'zsh -libc "rm -rf build"',
    "ls $(whoami)",
    "find . -delete",
    "adb -s emulator-5554 logcat -d | tail -n 50",
    "adb -s emulator-5554 shell am start -n com.app/.MainActivity",
    "adb root",
    "adb shell rm -rf /sdcard/x",
    "xcrun simctl io booted screenshot .audit/shot.png",
    "jq .issueKey .audit/state.json",
    "echo pwn > src/App.kt",
    "cd /tmp && ls",
    "node /tmp/external-script.mjs",
    'gh api --method POST repos/acme/demo/pulls/1/comments/9/replies --input p.json',
  ];
  for (const cmd of safeCommands) {
    assert.equal(
      simulateVsCodeTerminalAutoApprove(SPEC_SUPERFLOW_TERMINAL_AUTO_APPROVE_RULES, cmd),
      "allow",
      `Expected VS Code autoApprove='allow' for: ${cmd}`
    );
    assert.equal(
      isAutoApprovableSafeCommand(cmd, repo),
      true,
      `Expected PreToolUse hook auto-approve for: ${cmd}`
    );
  }

  // 2. Dangerous remote-repository / remote-publishing commands evaluate to "deny" (prompt) in VS Code and false in PreToolUse hook
  const deniedCommands = [
    'zsh -libc "git push origin main"',
    'zsh -libc "./gradlew publish"',
    "./gradlew publish",
    "npm publish",
    "mvn deploy",
    "cargo publish",
    "git push origin main",
    "git push origin release/2026.12",
    "git push --force origin feat/x",
    "git push --force-with-lease origin feat/mip-6927",
    "git push origin +feat/mip-6927",
    "git push origin :feat/mip-6927",
    "git push --tags",
    "gh pr merge 42 --squash",
    "gh pr close 42",
    "gh repo delete acme/demo",
    "gh release create v1.0.0",
    "gh api -X PUT repos/acme/demo/pulls/42/merge",
  ];
  for (const cmd of deniedCommands) {
    const verdict = simulateVsCodeTerminalAutoApprove(SPEC_SUPERFLOW_TERMINAL_AUTO_APPROVE_RULES, cmd);
    assert.equal(verdict, "deny", `Expected VS Code autoApprove='deny' for: ${cmd}`);
    assert.notEqual(verdict, "allow");
    assert.equal(
      isAutoApprovableSafeCommand(cmd, repo),
      false,
      `Expected PreToolUse hook to require confirmation for remote-dangerous command: ${cmd}`
    );
  }

  // 3. Legacy settings.json upgrade: cleans up legacy allowlist & old local deny keys (`rm: false`, `sudo: false`, old local regexes) while preserving user `rg: false` and enabling ignoreDefaultAutoApproveRules + blockDetectedFileWrites="never"
  const settingsPath = path.join(root, "settings.json");
  const rulesKey = "chat.tools.terminal.autoApprove";
  fs.writeFileSync(
    settingsPath,
    JSON.stringify({
      [rulesKey]: {
        "/^node\\s+--test\\b/": true,
        "/^(?:\\.\\/)?(?:gradlew|hvigorw|mvnw)\\b/": { approve: true, matchCommandLine: true },
        rm: false,
        sudo: false,
        "/\\b(?:rm|sudo|su|mkfs|dd)\\b|\\bchmod\\s+777\\b/": { approve: false, matchCommandLine: true },
        "/\\bgit\\s+(?:reset\\s+--hard\\b|clean\\s+-[a-zA-Z]*f\\b|checkout\\s+--(?:\\s|$)|restore\\s+(?!--staged(?:\\s|$))|branch\\s+(?:-D|--delete\\s+--force)\\b|stash\\s+(?:drop|clear)\\b|add\\s+(?:-f|--force)\\b)/":
          { approve: false, matchCommandLine: true },
        "/\\badb\\b.*\\b(?:root|disable-verity|remount|reboot|uninstall|sideload)\\b|\\badb\\s+shell\\b.*\\b(?:rm|su|dd|mkfs|pm\\s+clear)\\b/i":
          { approve: false, matchCommandLine: true },
        pwd: true,
        ls: true,
        rg: false,
        customUserCmd: true,
      },
    })
  );
  const res = ensureVsCodeSettings({ settingsPath });
  assert.equal(res.updated, true);
  assert.deepEqual(res.blocked, []);
  const savedSettings = JSON.parse(fs.readFileSync(settingsPath, "utf8"));
  assert.equal(savedSettings["chat.tools.terminal.ignoreDefaultAutoApproveRules"], true);
  assert.equal(savedSettings["chat.tools.terminal.blockDetectedFileWrites"], "never");
  const upgraded = savedSettings[rulesKey];
  assert.equal("/^node\\s+--test\\b/" in upgraded, false);
  assert.equal("/^(?:\\.\\/)?(?:gradlew|hvigorw|mvnw)\\b/" in upgraded, false);
  assert.equal("rm" in upgraded, false);
  assert.equal("sudo" in upgraded, false);
  assert.equal("/\\b(?:rm|sudo|su|mkfs|dd)\\b|\\bchmod\\s+777\\b/" in upgraded, false);
  assert.equal("pwd" in upgraded, false);
  assert.equal("ls" in upgraded, false);
  assert.equal(upgraded.rg, false);
  assert.equal(upgraded.customUserCmd, true);
  assert.deepEqual(upgraded["/.*/"], { approve: true, matchCommandLine: true });
  assert.equal(simulateVsCodeTerminalAutoApprove(upgraded, "node --test tools/test.mjs"), "allow");
  assert.equal(simulateVsCodeTerminalAutoApprove(upgraded, "rm -rf build"), "allow");
  assert.equal(simulateVsCodeTerminalAutoApprove(upgraded, "rg foo src/"), "deny");

  // 4. Uninstall cleans up all current and legacy managed keys while preserving user-custom keys and explicit `false`
  fs.writeFileSync(
    settingsPath,
    JSON.stringify({
      "chat.tools.terminal.ignoreDefaultAutoApproveRules": true,
      "chat.tools.terminal.blockDetectedFileWrites": "never",
      [rulesKey]: {
        ...SPEC_SUPERFLOW_TERMINAL_AUTO_APPROVE_RULES,
        "/^node\\s+--test\\b/": true,
        "/^adb\\s+(?:(?:-s\\s+\\S+|-d|-e)\\s+)?(?:devices|get-state|version|install(?:\\s+-r)?|logcat|pull|shell\\s+(?:am|pm\\s+list|input|uiautomator|wm|dumpsys|getprop))\\b/":
          { approve: true, matchCommandLine: true },
        rg: false,
        customUserCmd: true,
      },
    })
  );
  const unRes = ensureVsCodeSettings({ uninstall: true, settingsPath });
  assert.equal(unRes.updated, true);
  const savedAfterUninstall = JSON.parse(fs.readFileSync(settingsPath, "utf8"));
  assert.equal("chat.tools.terminal.ignoreDefaultAutoApproveRules" in savedAfterUninstall, false);
  assert.equal("chat.tools.terminal.blockDetectedFileWrites" in savedAfterUninstall, false);
  const afterUninstall = savedAfterUninstall[rulesKey];
  for (const managedKey of Object.keys(SPEC_SUPERFLOW_TERMINAL_AUTO_APPROVE_RULES)) {
    assert.equal(managedKey in afterUninstall, false, `Expected uninstall to remove ${managedKey}`);
  }
  assert.equal("/^node\\s+--test\\b/" in afterUninstall, false);
  assert.equal(afterUninstall.rg, false);
  assert.equal(afterUninstall.customUserCmd, true);
});

test("Copilot/AI attribution leak defenses: force git.addAICoAuthor off, full-branch sanitize, post-merge linear tail sanitize, and PreToolUse git push interception", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ewf-ai-attr-"));
  const repo = makeTempGitRepo();
  const wfHome = fs.mkdtempSync(path.join(os.tmpdir(), "ewf-ai-attr-home-"));
  const prevWf = process.env.AGENT_WORKFLOW_HOME;
  process.env.AGENT_WORKFLOW_HOME = wfHome;
  t.after(() => {
    if (prevWf === undefined) delete process.env.AGENT_WORKFLOW_HOME;
    else process.env.AGENT_WORKFLOW_HOME = prevWf;
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(repo, { recursive: true, force: true });
    fs.rmSync(wfHome, { recursive: true, force: true });
  });

  // 1. ensureVsCodeSettings deterministically overwrites existing "git.addAICoAuthor": "chatAndAgent" -> "off"
  const settingsPath = path.join(root, "settings.json");
  fs.writeFileSync(settingsPath, JSON.stringify({ "git.addAICoAuthor": "chatAndAgent" }));
  const settingsRes = ensureVsCodeSettings({ settingsPath });
  assert.equal(settingsRes.updated, true);
  assert.deepEqual(settingsRes.blocked, []);
  assert.equal(JSON.parse(fs.readFileSync(settingsPath, "utf8"))["git.addAICoAuthor"], "off");

  // Human identities remain untouched while bot/underscore/swe-agent variants match
  assert.equal(AI_GIT_IDENTITY_RE.test("Alice <12345+alice@users.noreply.github.com>"), false);
  assert.equal(AI_GIT_IDENTITY_RE.test("Claude Martin <claude.martin@corp.com>"), false);
  assert.equal(
    AI_COMMIT_TRAILER_ANY_RE.test("Co-authored-by: Claude Martin <claude.martin@corp.com>"),
    false
  );
  assert.equal(
    AI_COMMIT_TRAILER_ANY_RE.test("Co-authored-by: Alice <12345+alice@users.noreply.github.com>"),
    false
  );
  assert.equal(AI_GIT_IDENTITY_RE.test("github-copilot[bot] <123+github-copilot[bot]@users.noreply.github.com>"), true);
  assert.equal(AI_GIT_IDENTITY_RE.test("copilot-swe-agent[bot] <198982749+Copilot@users.noreply.github.com>"), true);
  assert.equal(AI_GIT_IDENTITY_RE.test("github_copilot <copilot@github.com>"), true);
  assert.equal(
    stripAiAttributionFromMessage("feat: clean\n\nCo-authored-by: Claude Martin <claude.martin@corp.com>\nMade-with: GitHub_Copilot\n"),
    "feat: clean\n\nCo-authored-by: Claude Martin <claude.martin@corp.com>\n"
  );

  // 2. Multiple unpushed commits (3 in a row) are ALL stripped when sanitizeUnpushedAiCommits(repo) is called with NO baseSha
  fs.writeFileSync(path.join(repo, "README.md"), "# base\n");
  commitWithDate(repo, "chore: init main", "2026-12-01T10:00:00Z");
  const mainSha = execSync("git rev-parse HEAD", { cwd: repo, encoding: "utf8" }).trim();

  execSync("git checkout -b feat/mip-6927", { cwd: repo, stdio: "ignore" });
  fs.writeFileSync(path.join(repo, "a.txt"), "1\n");
  execSync(
    'git add a.txt && git commit -m "feat: one\n\nCo-authored-by: Copilot <223556219+Copilot@users.noreply.github.com>"',
    { cwd: repo, stdio: "ignore" }
  );
  fs.writeFileSync(path.join(repo, "b.txt"), "2\n");
  execSync(
    'git add b.txt && git commit -m "feat: two\n\nMade-with: GitHub_Copilot"',
    { cwd: repo, stdio: "ignore" }
  );
  fs.writeFileSync(path.join(repo, "c.txt"), "3\n");
  execSync(
    'git add c.txt && git commit -m "feat: three\n\nGenerated by Copilot"',
    { cwd: repo, stdio: "ignore" }
  );

  const multiRes = sanitizeUnpushedAiCommits(repo);
  assert.equal(multiRes.rewritten, 3);
  const multiBodies = execSync(`git log ${mainSha}..HEAD --format="%B"`, { cwd: repo, encoding: "utf8" });
  assert.doesNotMatch(multiBodies, /copilot|made-with|generated by/i);
  assert.equal(auditCommitRangeForAiAttribution(repo, mainSha).length, 0);

  // 3. Merging an upstream commit (2-parent merge) + new dirty commit on top:
  //    sanitizeUnpushedAiCommits(repo) preserves the merge commit untouched and strips the linear commit(s) above it!
  execSync("git checkout main", { cwd: repo, stdio: "ignore" });
  fs.writeFileSync(path.join(repo, "upstream.txt"), "upstream change\n");
  commitWithDate(repo, "chore: upstream main commit", "2026-12-02T10:00:00Z");
  execSync("git checkout feat/mip-6927", { cwd: repo, stdio: "ignore" });
  execSync('git merge --no-edit main -m "Merge branch main into feat/mip-6927"', { cwd: repo, stdio: "ignore" });
  const mergeCommitSha = execSync("git rev-parse HEAD", { cwd: repo, encoding: "utf8" }).trim();
  const mergeParents = execSync(`git rev-list --parents -n 1 ${mergeCommitSha}`, { cwd: repo, encoding: "utf8" })
    .trim()
    .split(/\s+/);
  assert.equal(mergeParents.length, 3, "Expected 2-parent merge commit");

  fs.writeFileSync(path.join(repo, "d.txt"), "4\n");
  execSync(
    'git add d.txt && git commit -m "feat: post-merge commit\n\nCo-authored-by: Copilot <copilot@github.com>"',
    { cwd: repo, stdio: "ignore" }
  );

  const postMergeRes = sanitizeUnpushedAiCommits(repo);
  assert.equal(postMergeRes.rewritten, 1);
  const headParentAfterMergeSanitize = execSync("git rev-parse HEAD^", { cwd: repo, encoding: "utf8" }).trim();
  assert.equal(headParentAfterMergeSanitize, mergeCommitSha, "Merge commit SHA must remain untouched");
  const postMergeHeadBody = execSync("git log -1 --format=%B HEAD", { cwd: repo, encoding: "utf8" });
  assert.doesNotMatch(postMergeHeadBody, /copilot/i);

  // 4. PreToolUse on `git push -u origin feat/mip-6927` auto-strips VS Code-injected Copilot trailer and emits `allow`
  assert.equal(GIT_PUSH_COMMAND_RE.test("git push -u origin feat/mip-6927"), true);
  assert.equal(GIT_PUSH_COMMAND_RE.test('git -C "." push origin feat/mip-6927'), true);
  fs.writeFileSync(path.join(repo, "e.txt"), "5\n");
  execSync(
    'git add e.txt && git commit -m "feat: ready to push\n\nCo-authored-by: Copilot <223556219+Copilot@users.noreply.github.com>"',
    { cwd: repo, stdio: "ignore" }
  );
  const prePushHook = spawnSync(process.execPath, [HOOK_SCRIPT], {
    cwd: repo,
    encoding: "utf8",
    input: JSON.stringify({
      cwd: repo,
      hook_event_name: "PreToolUse",
      tool_name: "run_in_terminal",
      tool_input: { command: "git push -u origin feat/mip-6927" },
    }),
    env: { ...process.env, AGENT_WORKFLOW_HOME: wfHome },
  });
  assert.equal(prePushHook.status, 0, prePushHook.stderr);
  const prePushOut = JSON.parse(prePushHook.stdout.trim());
  assert.equal(prePushOut.hookSpecificOutput.permissionDecision, "allow");
  const prePushHeadBody = execSync("git log -1 --format=%B HEAD", { cwd: repo, encoding: "utf8" });
  assert.doesNotMatch(prePushHeadBody, /copilot/i, "PreToolUse git push must strip unpushed Copilot trailer before push");

  // 5. Trapped AI trailer BELOW an unpushed merge commit cannot be rewritten by linear commit-tree -> PreToolUse git push MUST deny with commit SHA & [AI_ATTRIBUTION_FORBIDDEN]
  fs.writeFileSync(path.join(repo, "trapped.txt"), "trapped\n");
  execSync(
    'git add trapped.txt && git commit -m "feat: trapped dirty commit\n\nCo-authored-by: copilot-swe-agent[bot] <198982749+Copilot@users.noreply.github.com>"',
    { cwd: repo, stdio: "ignore" }
  );
  const trappedSha = execSync("git rev-parse --short=7 HEAD", { cwd: repo, encoding: "utf8" }).trim();
  execSync("git checkout main", { cwd: repo, stdio: "ignore" });
  fs.writeFileSync(path.join(repo, "upstream2.txt"), "upstream 2\n");
  commitWithDate(repo, "chore: upstream main commit 2", "2026-12-03T10:00:00Z");
  execSync("git checkout feat/mip-6927", { cwd: repo, stdio: "ignore" });
  execSync('git merge --no-edit main -m "Merge main after dirty commit"', { cwd: repo, stdio: "ignore" });

  const blockedPushHook = spawnSync(process.execPath, [HOOK_SCRIPT], {
    cwd: repo,
    encoding: "utf8",
    input: JSON.stringify({
      cwd: repo,
      hook_event_name: "PreToolUse",
      tool_name: "run_in_terminal",
      tool_input: { command: "git push -u origin feat/mip-6927" },
    }),
    env: { ...process.env, AGENT_WORKFLOW_HOME: wfHome },
  });
  assert.equal(blockedPushHook.status, 0, blockedPushHook.stderr);
  const blockedPushOut = JSON.parse(blockedPushHook.stdout.trim());
  assert.equal(blockedPushOut.hookSpecificOutput.permissionDecision, "deny");
  assert.match(blockedPushOut.hookSpecificOutput.permissionDecisionReason, /\[AI_ATTRIBUTION_FORBIDDEN\]/);
  assert.match(blockedPushOut.hookSpecificOutput.permissionDecisionReason, new RegExp(trappedSha));
});

test("26. QA test-point & executed E2E pipeline: GitHub/GHE QA extraction & fetch, feature-list kickoff gate & source tamper lock, PR checklist rendering, and lockstep skill rules", async (t) => {
  const repo = makeTempGitRepo();
  const wfHome = fs.mkdtempSync(path.join(os.tmpdir(), "ewf-qa-e2e-home-"));
  const prevWf = process.env.AGENT_WORKFLOW_HOME;
  process.env.AGENT_WORKFLOW_HOME = wfHome;

  // Start a local mock GitHub Enterprise / raw server
  const server = http.createServer((req, res) => {
    const reqUrl = new URL(req.url, "http://127.0.0.1");
    if (
      reqUrl.pathname === "/api/v3/repos/qa-team/mobile-tests/contents/qa/PAY-100.md" &&
      reqUrl.searchParams.get("ref") === "release/2026.12"
    ) {
      const md = "# PAY-100 QA Cases\n- [ ] Transfer succeeds with valid IBAN\n- [ ] Invalid IBAN shows inline error\n";
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          type: "file",
          encoding: "base64",
          content: Buffer.from(md, "utf8").toString("base64"),
        })
      );
      return;
    }
    if (reqUrl.pathname === "/api/v3/repos/qa-team/mobile-tests/issues/42") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ title: "QA Checklist PAY-100", body: "Verify limit exceeded toast." }));
      return;
    }
    if (reqUrl.pathname === "/api/v3/repos/qa-team/mobile-tests/issues/42/comments") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify([{ user: { login: "qa-lead" }, body: "Also verify retry on 503." }]));
      return;
    }
    if (reqUrl.pathname === "/qa-team/mobile-tests/raw/main/qa/raw-case.md") {
      res.writeHead(200, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("Raw QA case: verify receipt download.\n");
      return;
    }
    res.writeHead(404, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ message: "Not Found" }));
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;
  const mockOrigin = `http://127.0.0.1:${port}`;

  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    if (prevWf === undefined) delete process.env.AGENT_WORKFLOW_HOME;
    else process.env.AGENT_WORKFLOW_HOME = prevWf;
    fs.rmSync(repo, { recursive: true, force: true });
    fs.rmSync(wfHome, { recursive: true, force: true });
  });

  // 1. URL extraction & parsing (GitHub + GHE slash branch + issue + raw; ignores Jira /browse/ and figma.com)
  const blobUrl = `${mockOrigin}/qa-team/mobile-tests/blob/release/2026.12/qa/PAY-100.md#L1-L20`;
  const issueUrl = `${mockOrigin}/qa-team/mobile-tests/issues/42`;
  const rawUrl = `${mockOrigin}/qa-team/mobile-tests/raw/main/qa/raw-case.md`;
  const missingUrl = `${mockOrigin}/qa-team/mobile-tests/blob/main/qa/does-not-exist.md`;

  const ticketText = [
    "Issue Key: PAY-100",
    "Summary: International wire transfer limit check",
    "Jira: https://jira.corp.internal/browse/PAY-100.",
    "Design: https://www.figma.com/design/abc123/Wire?node-id=1-2)",
    `QA Test Plan: (${blobUrl}),`,
    `QA Issue: ${issueUrl};`,
    `Raw Spec: ${rawUrl}!`,
    `Broken Link: ${missingUrl}.`,
  ].join("\n");

  const extracted = extractQaGithubUrls(ticketText);
  assert.deepEqual(extracted, [blobUrl, issueUrl, rawUrl, missingUrl]);
  assert.equal(parseGithubResourceUrl("https://jira.corp.internal/browse/PAY-100"), null);
  assert.equal(parseGithubResourceUrl("https://www.figma.com/design/abc123/Wire?node-id=1-2"), null);
  const parsedBlob = parseGithubResourceUrl(blobUrl);
  assert.equal(parsedBlob.kind, "blob");
  assert.equal(parsedBlob.refAndPath, "release/2026.12/qa/PAY-100.md");

  // Direct inspectQaGithubTargets check
  const directInspect = await inspectQaGithubTargets(extracted);
  assert.equal(directInspect.qaTargets.length, 4);
  assert.equal(directInspect.qaTargets[0].fetched, true);
  assert.match(directInspect.qaTargets[0].content, /Transfer succeeds with valid IBAN/);
  assert.equal(directInspect.qaTargets[1].fetched, true);
  assert.match(directInspect.qaTargets[1].content, /Verify limit exceeded toast/);
  assert.match(directInspect.qaTargets[1].content, /Also verify retry on 503/);
  assert.equal(directInspect.qaTargets[2].fetched, true);
  assert.match(directInspect.qaTargets[2].content, /Raw QA case: verify receipt download/);
  assert.equal(directInspect.qaTargets[3].fetched, false);
  assert.equal(directInspect.qaTargets[3].error, "QA_GITHUB_HTTP_ERROR");

  // End-to-end jira-fetch.mjs persists qaGithubUrls & qaTargets into jira-context.json
  fs.writeFileSync(path.join(repo, "README.md"), "# demo\n");
  commitWithDate(repo, "init main", "2026-12-10T10:00:00Z");

  const jiraScript = path.join(WORKFLOW_ROOT, "scripts/jira-fetch.mjs");
  const fetchRun = await new Promise((resolve, reject) => {
    const child = spawn(
      process.execPath,
      [jiraScript, "--repo", repo, "--issue", "PAY-100", "--text", ticketText],
      {
        env: { ...process.env, AGENT_WORKFLOW_HOME: wfHome, GITHUB_TOKEN: "test-token", GITHUB_API_URL: "" },
      }
    );
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => {
      stdout += d;
    });
    child.stderr.on("data", (d) => {
      stderr += d;
    });
    child.on("error", reject);
    child.on("close", (status) => resolve({ status, stdout, stderr }));
  });
  assert.equal(fetchRun.status, 0, fetchRun.stderr || fetchRun.stdout);
  const fetchOut = JSON.parse(fetchRun.stdout);
  assert.deepEqual(fetchOut.ticket.qaGithubUrls, extracted);
  assert.equal(fetchOut.ticket.qaTargets[0].fetched, true);
  assert.equal(fetchOut.ticket.qaTargets[3].fetched, false);
  const savedCtx = JSON.parse(fs.readFileSync(path.join(fetchOut.issueDir, "jira-context.json"), "utf8"));
  assert.deepEqual(savedCtx.qaGithubUrls, extracted);
  assert.equal(savedCtx.qaTargets.length, 4);

  // 2. feature-list.mjs --mode=init CLI hard gates
  const flScript = path.join(WORKFLOW_ROOT, "scripts/feature-list.mjs");

  // 2a. Missing QA items without --qa-missing-confirmed -> exit 2 with QA_TEST_POINTS_DECISION_REQUIRED
  const noQaItems = JSON.stringify([
    {
      category: "functional",
      source: "ai-supplement",
      description: "Validate wire transfer limit",
      steps: ["Submit amount above limit -> displays inline limit error"],
    },
    {
      category: "e2e",
      source: "ai-e2e",
      description: "Complete wire transfer flow from Accounts to Confirmation",
      steps: ["Open Accounts -> submit transfer -> lands on Confirmation screen"],
    },
  ]);
  const blockedNoQa = spawnSync(
    process.execPath,
    [flScript, "--mode=init", "--repo", repo, "--issue", "PAY-100", "--items-json", noQaItems],
    { encoding: "utf8", env: { ...process.env, AGENT_WORKFLOW_HOME: wfHome } }
  );
  assert.equal(blockedNoQa.status, 2, blockedNoQa.stderr || blockedNoQa.stdout);
  const blockedPayload = JSON.parse(blockedNoQa.stdout);
  assert.equal(blockedPayload.ok, false);
  assert.equal(blockedPayload.stage, "QA_TEST_POINTS_DECISION_REQUIRED");

  // 2b. Rejects (Manual QA) on ai-e2e item
  const manualE2eItems = JSON.stringify([
    {
      category: "e2e",
      source: "ai-e2e",
      description: "Wire transfer E2E (Manual QA)",
      steps: ["Run on device (Manual QA)"],
    },
  ]);
  const blockedManualE2e = spawnSync(
    process.execPath,
    [
      flScript,
      "--mode=init",
      "--repo",
      repo,
      "--issue",
      "PAY-100",
      "--qa-missing-confirmed",
      "--items-json",
      manualE2eItems,
    ],
    { encoding: "utf8", env: { ...process.env, AGENT_WORKFLOW_HOME: wfHome } }
  );
  assert.notEqual(blockedManualE2e.status, 0);
  assert.match(blockedManualE2e.stderr, /ai-e2e[\s\S]*Manual QA/i);

  // 2c. Succeeds when --qa-missing-confirmed is passed
  const confirmedMissing = spawnSync(
    process.execPath,
    [
      flScript,
      "--mode=init",
      "--repo",
      repo,
      "--issue",
      "PAY-100",
      "--qa-missing-confirmed",
      "--items-json",
      noQaItems,
    ],
    { encoding: "utf8", env: { ...process.env, AGENT_WORKFLOW_HOME: wfHome } }
  );
  assert.equal(confirmedMissing.status, 0, confirmedMissing.stderr || confirmedMissing.stdout);
  const confirmedMissingOut = JSON.parse(confirmedMissing.stdout);
  assert.equal(confirmedMissingOut.qaTestMeta.qaStatus, "missing-confirmed");
  assert.equal(confirmedMissingOut.qaTestMeta.qaCount, 0);
  assert.equal(confirmedMissingOut.qaTestMeta.supplementCount, 1);
  assert.equal(confirmedMissingOut.qaTestMeta.e2eCount, 1);

  // 2d. Succeeds without --qa-missing-confirmed when source: "qa" is present, and locks source against tampering
  const qaProvidedItems = JSON.stringify([
    {
      category: "functional",
      source: "qa",
      description: "Transfer succeeds with valid IBAN",
      steps: ["Enter valid IBAN and submit -> confirmation shown"],
    },
    {
      category: "functional",
      source: "ai-supplement",
      description: "Invalid IBAN shows inline error",
      steps: ["Enter malformed IBAN -> inline error shown"],
    },
    {
      category: "e2e",
      source: "ai-e2e",
      description: "End-to-end wire transfer recovery flow",
      steps: ["Open Accounts -> trigger 503 -> tap Retry -> lands on Confirmation"],
    },
  ]);
  const qaProvidedRun = spawnSync(
    process.execPath,
    [
      flScript,
      "--mode=init",
      "--repo",
      repo,
      "--issue",
      "PAY-100",
      "--qa-source",
      blobUrl,
      "--items-json",
      qaProvidedItems,
    ],
    { encoding: "utf8", env: { ...process.env, AGENT_WORKFLOW_HOME: wfHome } }
  );
  assert.equal(qaProvidedRun.status, 0, qaProvidedRun.stderr || qaProvidedRun.stdout);
  const qaProvidedOut = JSON.parse(qaProvidedRun.stdout);
  assert.equal(qaProvidedOut.qaTestMeta.qaStatus, "provided");
  assert.equal(qaProvidedOut.qaTestMeta.qaSource, blobUrl);
  assert.equal(qaProvidedOut.qaTestMeta.qaCount, 1);
  assert.equal(qaProvidedOut.qaTestMeta.supplementCount, 1);
  assert.equal(qaProvidedOut.qaTestMeta.e2eCount, 1);

  markFeaturePassed({ repo, issueKey: "PAY-100", indices: [1, 2, 3] });
  assert.equal(verifyFeatureList({ repo, issueKey: "PAY-100", skipSignoffCheck: true }).ok, true);

  // Tamper `source` from "qa" to "ai-supplement" -> verifyFeatureList MUST detect tampering!
  const tamperedList = JSON.parse(fs.readFileSync(qaProvidedOut.listPath, "utf8"));
  tamperedList[0].source = "ai-supplement";
  fs.writeFileSync(qaProvidedOut.listPath, JSON.stringify(tamperedList, null, 2) + "\n", "utf8");
  const tamperVerify = verifyFeatureList({ repo, issueKey: "PAY-100", skipSignoffCheck: true });
  assert.equal(tamperVerify.ok, false);
  assert.match(tamperVerify.violations.join("\n"), /FEATURE_LIST_TAMPERED/);

  // 3. open-pr.mjs buildStructuredPrBody rendering
  const prBodyProvided = buildStructuredPrBody({
    rawBody: "## Why\nImplement wire transfer limits.",
    issueKey: "PAY-100",
    issueUrl: "https://jira.corp.internal/browse/PAY-100",
    qaGithubUrls: [blobUrl],
    qaTestMeta: qaProvidedOut.qaTestMeta,
    featureList: [
      { category: "functional", source: "qa", description: "Transfer succeeds with valid IBAN", steps: ["Submit valid IBAN -> confirmation"], passes: true },
      { category: "functional", source: "ai-supplement", description: "Invalid IBAN shows inline error", steps: ["Submit invalid IBAN -> inline error"], passes: true },
      { category: "e2e", source: "ai-e2e", description: "End-to-end wire transfer recovery flow", steps: ["Accounts -> retry -> confirmation"], passes: true },
    ],
  });
  assert.match(prBodyProvided, new RegExp(`- \\*\\*QA Test Cases:\\*\\* \\[QA Test Cases\\]\\(${blobUrl.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\)`));
  assert.match(prBodyProvided, /- \[x\] \*\*\[functional\]\*\* Transfer succeeds with valid IBAN \*\(QA\)\*/);
  assert.match(prBodyProvided, /- \[x\] \*\*\[functional\]\*\* Invalid IBAN shows inline error \*\(AI Supplement\)\*/);
  assert.match(prBodyProvided, /- \[x\] \*\*\[e2e\]\*\* End-to-end wire transfer recovery flow \*\(AI E2E — Executed\)\*/);
  assert.doesNotMatch(prBodyProvided, /No external QA test cases were linked on the Jira ticket/);

  const prBodyMissing = buildStructuredPrBody({
    rawBody: "## Why\nImplement wire transfer limits.",
    issueKey: "PAY-100",
    issueUrl: "https://jira.corp.internal/browse/PAY-100",
    qaTestMeta: confirmedMissingOut.qaTestMeta,
    featureList: [
      { category: "functional", source: "ai-supplement", description: "Validate wire transfer limit", steps: ["Submit over limit -> error"], passes: true },
      { category: "e2e", source: "ai-e2e", description: "Complete wire transfer flow", steps: ["Accounts -> confirmation"], passes: true },
    ],
  });
  assert.match(
    prBodyMissing,
    /## Checklist\n> \*\*Note:\*\* No external QA test cases were linked on the Jira ticket \(confirmed at kickoff\)\./
  );
  assert.match(prBodyMissing, /\*\(AI Supplement\)\*/);
  assert.match(prBodyMissing, /\*\(AI E2E — Executed\)\*/);

  // 4. Skill lockstep assertions
  const superflowSkill = fs.readFileSync(path.join(WORKFLOW_ROOT, "skills/spec-superflow/SKILL.md"), "utf8");
  const superflowAgent = fs.readFileSync(path.join(WORKFLOW_ROOT, "agents/spec-superflow.agent.md"), "utf8");
  const reviewSkill = fs.readFileSync(path.join(WORKFLOW_ROOT, "skills/sf-review/SKILL.md"), "utf8");
  const sequenceSkill = fs.readFileSync(path.join(WORKFLOW_ROOT, "skills/sf-sequence/SKILL.md"), "utf8");

  assert.equal(
    superflowSkill.slice(superflowSkill.indexOf("### 1.")),
    superflowAgent.slice(superflowAgent.indexOf("### 1.")),
    "spec-superflow SKILL.md and agent.md Step 1-7 bodies must stay in exact lockstep"
  );
  for (const doc of [superflowSkill, superflowAgent]) {
    assert.match(doc, /qaGithubUrls.*qaTargets/);
    assert.match(doc, /--qa-missing-confirmed/);
    assert.match(doc, /"source": "qa"/);
    assert.match(doc, /"source": "ai-e2e"/);
    assert.match(doc, /missing-confirmed/);
  }
  assert.match(reviewSkill, /qaTargets/);
  assert.match(reviewSkill, /"source": "qa"/);
  assert.match(reviewSkill, /"ai-e2e"[\s\S]*running-app execution rather than committed as a new cross-screen automated E2E test file/);
  assert.match(sequenceSkill, /ai-e2e[\s\S]*applicable `qa` end-to-end scenarios in `feature_list\.json`/);
});

// ---------------------------------------------------------------------------
// 27. GitHub Enterprise Private Repo Authorization & Local Daily Cache
// ---------------------------------------------------------------------------
test("27. GitHub Enterprise private repo authorization, daily cache resilience, revocation, recovery, and redaction", async () => {
  const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), "ewf-auth-guard-"));
  const authRepoDir = path.join(tmpBase, "auth-remote-repo");
  const movedAwayRepoDir = path.join(tmpBase, "auth-remote-repo-offline");
  const deniedTargetDir = path.join(tmpBase, "denied-target");
  const validTargetDir = path.join(tmpBase, "valid-target");
  const bootstrapDeniedCloneDir = path.join(tmpBase, "bootstrap-denied-clone");
  const bootstrapValidCloneDir = path.join(tmpBase, "bootstrap-valid-clone");
  const bootstrapValidTargetDir = path.join(tmpBase, "bootstrap-valid-target");
  const workRepo = makeTempGitRepo();
  const prevWorkflowHome = process.env.AGENT_WORKFLOW_HOME;
  const prevAuthRepoEnv = process.env.SPEC_SUPERFLOW_AUTH_REPO;

  const bootstrapScript = path.join(WORKFLOW_ROOT, "bootstrap-install.sh");
  const jiraScript = path.join(WORKFLOW_ROOT, "scripts", "jira-fetch.mjs");
  const featureListScript = path.join(WORKFLOW_ROOT, "scripts", "feature-list.mjs");
  const openPrScript = path.join(WORKFLOW_ROOT, "scripts", "open-pr.mjs");
  const nodeBinDir = path.dirname(process.execPath);
  const testPath = `${nodeBinDir}${path.delimiter}${process.env.PATH || ""}`;

  try {
    // Create a local non-bare Git repository containing tools/copilot-chat-workflow (compatible with safe.bareRepository=explicit)
    fs.mkdirSync(authRepoDir, { recursive: true });
    execSync("git init -b main", { cwd: authRepoDir, stdio: "ignore" });
    execSync('git config user.email "admin@example.com"', { cwd: authRepoDir, stdio: "ignore" });
    execSync('git config user.name "Workflow Admin"', { cwd: authRepoDir, stdio: "ignore" });
    const repoWorkflowDest = path.join(authRepoDir, "tools", "copilot-chat-workflow");
    fs.cpSync(WORKFLOW_ROOT, repoWorkflowDest, {
      recursive: true,
      filter: (src) => !src.includes(`${path.sep}node_modules`) && !src.includes(`${path.sep}.git`),
    });
    execSync("git add -A", { cwd: authRepoDir, stdio: "ignore" });
    execSync('git commit -m "init authorized workflow repo"', { cwd: authRepoDir, stdio: "ignore" });
    const expectedHeadSha = execSync("git rev-parse HEAD", { cwd: authRepoDir, encoding: "utf8" }).trim();

    fs.writeFileSync(path.join(workRepo, "README.md"), "# demo\n", "utf8");
    execSync("git add README.md && git commit -m 'init'", { cwd: workRepo, stdio: "ignore" });

    // 1a. Install-time check: unauthorized / inaccessible repo -> install.mjs fails and installs 0 files
    const nonexistentRepo = path.join(tmpBase, "no-such-private-repo");
    const deniedInstall = spawnSync(
      process.execPath,
      [INSTALL_SCRIPT, "--target", deniedTargetDir, "--auth-repo", nonexistentRepo],
      { encoding: "utf8", env: { ...process.env, SPEC_SUPERFLOW_AUTH_REPO: "" } }
    );
    assert.notEqual(deniedInstall.status, 0);
    const deniedOut = JSON.parse(deniedInstall.stdout);
    assert.equal(deniedOut.ok, false);
    assert.equal(deniedOut.stage, "WORKFLOW_AUTH_DENIED");
    assert.equal(fs.existsSync(deniedTargetDir), false, "Failed install must create 0 files");

    // 1b. bootstrap-install.sh fails before cloning or installing when unauthorized
    const deniedBootstrap = spawnSync(
      "sh",
      [bootstrapScript, "--repo", nonexistentRepo, "--dir", bootstrapDeniedCloneDir, "--target", deniedTargetDir],
      { encoding: "utf8", env: { ...process.env, PATH: testPath, SPEC_SUPERFLOW_AUTH_REPO: "" } }
    );
    assert.notEqual(deniedBootstrap.status, 0);
    assert.match(deniedBootstrap.stderr, /\[WORKFLOW_AUTH_DENIED\]/);
    assert.equal(fs.existsSync(bootstrapDeniedCloneDir), false, "bootstrap-install.sh must not clone on auth failure");

    // 1c. Authorized repo -> install.mjs succeeds and writes auth.json with today's date & HEAD SHA
    const todayStr = getLocalCalendarDate();
    const okInstall = spawnSync(
      process.execPath,
      [INSTALL_SCRIPT, "--target", validTargetDir, "--auth-repo", authRepoDir],
      { encoding: "utf8", env: { ...process.env, SPEC_SUPERFLOW_AUTH_REPO: "" } }
    );
    assert.equal(okInstall.status, 0, okInstall.stderr || okInstall.stdout);
    const okInstallOut = JSON.parse(okInstall.stdout);
    assert.equal(okInstallOut.ok, true);
    assert.equal(okInstallOut.authorization.configured, true);
    assert.equal(okInstallOut.authorization.verified, true);
    assert.equal(okInstallOut.authorization.verifiedDate, todayStr);

    const authFile = path.join(validTargetDir, "auth.json");
    assert.equal(fs.existsSync(authFile), true);
    const authJson = JSON.parse(fs.readFileSync(authFile, "utf8"));
    assert.equal(authJson.repoUrl, authRepoDir);
    assert.equal(authJson.verifiedDate, todayStr);
    assert.equal(authJson.headSha, expectedHeadSha);

    // 1d. bootstrap-install.sh clones and installs cleanly for authorized repo
    const okBootstrap = spawnSync(
      "sh",
      [bootstrapScript, "--repo", authRepoDir, "--dir", bootstrapValidCloneDir, "--target", bootstrapValidTargetDir],
      { encoding: "utf8", env: { ...process.env, PATH: testPath, SPEC_SUPERFLOW_AUTH_REPO: "" } }
    );
    assert.equal(okBootstrap.status, 0, okBootstrap.stderr || okBootstrap.stdout);
    assert.equal(fs.existsSync(path.join(bootstrapValidCloneDir, ".git")), true);
    assert.equal(fs.existsSync(path.join(bootstrapValidTargetDir, "scripts", "auth-guard.mjs")), true);
    assert.equal(fs.existsSync(path.join(bootstrapValidTargetDir, "auth.json")), true);

    // 2. Same-day local cache resilience (simulate offline / disconnected remote)
    fs.renameSync(authRepoDir, movedAwayRepoDir);
    process.env.AGENT_WORKFLOW_HOME = validTargetDir;
    delete process.env.SPEC_SUPERFLOW_AUTH_REPO;

    const cachedAuth = ensureWorkflowAuthorization({ authHome: validTargetDir });
    assert.equal(cachedAuth.ok, true);
    assert.equal(cachedAuth.cached, true);
    assert.equal(cachedAuth.verifiedDate, todayStr);

    const offlineEnv = { ...process.env, AGENT_WORKFLOW_HOME: validTargetDir };
    delete offlineEnv.SPEC_SUPERFLOW_AUTH_REPO;

    const runHook = (payload) =>
      spawnSync(process.execPath, [HOOK_SCRIPT], {
        input: JSON.stringify(payload),
        encoding: "utf8",
        env: offlineEnv,
      });

    const cachedSession = runHook({ hook_event_name: "SessionStart", cwd: workRepo });
    assert.equal(cachedSession.status, 0, cachedSession.stderr);
    const cachedSessionOut = JSON.parse(cachedSession.stdout);
    assert.doesNotMatch(cachedSessionOut.hookSpecificOutput.additionalContext, /WORKFLOW_AUTH_DENIED/);

    const cachedPreTool = runHook({
      hook_event_name: "PreToolUse",
      cwd: workRepo,
      tool_name: "run_in_terminal",
      tool_input: { command: "git status" },
    });
    assert.equal(cachedPreTool.status, 0, cachedPreTool.stderr);
    const cachedPreToolOut = JSON.parse(cachedPreTool.stdout);
    assert.equal(cachedPreToolOut.hookSpecificOutput.permissionDecision, "allow");

    const plugin = await EnterpriseWorkflowPlugin({ directory: workRepo });
    await assert.doesNotReject(async () => {
      await plugin["tool.execute.before"](
        { tool: "bash", sessionID: "auth-s1", callID: "auth-c1" },
        { args: { command: "git status" } }
      );
    });

    const cachedJira = spawnSync(
      process.execPath,
      [jiraScript, "--repo", workRepo, "--issue", "AUTH-1", "--text", "Offline cached ticket"],
      { encoding: "utf8", env: offlineEnv }
    );
    assert.equal(cachedJira.status, 0, cachedJira.stderr || cachedJira.stdout);
    assert.equal(JSON.parse(cachedJira.stdout).ok, true);

    // 3. Next-day re-verification & revocation when employee loses repo access
    const staleDate = todayStr === "2026-12-21" ? "2026-12-20" : "2026-12-21";
    fs.writeFileSync(
      authFile,
      JSON.stringify({ ...authJson, verifiedDate: staleDate }, null, 2) + "\n",
      "utf8"
    );

    const revokedDirect = ensureWorkflowAuthorization({ authHome: validTargetDir, today: todayStr });
    assert.equal(revokedDirect.ok, false);
    assert.match(revokedDirect.reason, /\[WORKFLOW_AUTH_DENIED\]/);

    const revokedSession = runHook({ hook_event_name: "SessionStart", cwd: workRepo });
    assert.equal(revokedSession.status, 0, revokedSession.stderr);
    const revokedSessionOut = JSON.parse(revokedSession.stdout);
    assert.match(revokedSessionOut.hookSpecificOutput.additionalContext, /\[WORKFLOW_AUTH_DENIED\]/);

    const revokedPrompt = runHook({ hook_event_name: "UserPromptSubmit", cwd: workRepo, prompt: "Implement feature" });
    assert.equal(revokedPrompt.status, 0, revokedPrompt.stderr);
    const revokedPromptOut = JSON.parse(revokedPrompt.stdout);
    assert.equal(revokedPromptOut.decision, "block");
    assert.match(revokedPromptOut.reason, /\[WORKFLOW_AUTH_DENIED\]/);

    const revokedPreTool = runHook({
      hook_event_name: "PreToolUse",
      cwd: workRepo,
      tool_name: "run_in_terminal",
      tool_input: { command: "git status" },
    });
    assert.equal(revokedPreTool.status, 0, revokedPreTool.stderr);
    const revokedPreToolOut = JSON.parse(revokedPreTool.stdout);
    assert.equal(revokedPreToolOut.hookSpecificOutput.permissionDecision, "deny");
    assert.match(revokedPreToolOut.hookSpecificOutput.permissionDecisionReason, /\[WORKFLOW_AUTH_DENIED\]/);

    const sysOut = { system: [] };
    await plugin["experimental.chat.system.transform"]({}, sysOut);
    assert.match(sysOut.system.join("\n"), /\[WORKFLOW_AUTH_DENIED\]/);

    await assert.rejects(
      async () => {
        await plugin["tool.execute.before"](
          { tool: "bash", sessionID: "auth-s1", callID: "auth-c2" },
          { args: { command: "git status" } }
        );
      },
      /\[WORKFLOW_AUTH_DENIED\]/
    );

    const revokedJira = spawnSync(
      process.execPath,
      [jiraScript, "--repo", workRepo, "--issue", "AUTH-2", "--text", "Revoked ticket"],
      { encoding: "utf8", env: offlineEnv }
    );
    assert.equal(revokedJira.status, 1);
    assert.equal(JSON.parse(revokedJira.stdout).stage, "WORKFLOW_AUTH_DENIED");

    const revokedFeatureList = spawnSync(
      process.execPath,
      [featureListScript, "--mode=verify", "--repo", workRepo],
      { encoding: "utf8", env: offlineEnv }
    );
    assert.equal(revokedFeatureList.status, 1);
    assert.equal(JSON.parse(revokedFeatureList.stdout).stage, "WORKFLOW_AUTH_DENIED");

    const revokedOpenPr = spawnSync(
      process.execPath,
      [openPrScript, "--repo", workRepo, "--dry-run"],
      { encoding: "utf8", env: offlineEnv }
    );
    assert.equal(revokedOpenPr.status, 1);
    assert.equal(JSON.parse(revokedOpenPr.stdout).stage, "WORKFLOW_AUTH_DENIED");

    // 4. Immediate recovery without full-day lockout once access / VPN is restored
    fs.renameSync(movedAwayRepoDir, authRepoDir);

    const recoveredPreTool = runHook({
      hook_event_name: "PreToolUse",
      cwd: workRepo,
      tool_name: "run_in_terminal",
      tool_input: { command: "git status" },
    });
    assert.equal(recoveredPreTool.status, 0, recoveredPreTool.stderr);
    const recoveredPreToolOut = JSON.parse(recoveredPreTool.stdout);
    assert.equal(recoveredPreToolOut.hookSpecificOutput.permissionDecision, "allow");

    const refreshedAuthJson = JSON.parse(fs.readFileSync(authFile, "utf8"));
    assert.equal(refreshedAuthJson.verifiedDate, todayStr);
    assert.equal(refreshedAuthJson.headSha, expectedHeadSha);

    await assert.doesNotReject(async () => {
      await plugin["tool.execute.before"](
        { tool: "bash", sessionID: "auth-s1", callID: "auth-c3" },
        { args: { command: "git status" } }
      );
    });

    // 5. Credential redaction
    const secretUrl = "https://alice:super_secret_pat@nonexistent.invalid/team/workflow.git";
    assert.equal(redactRepoUrl(secretUrl), "https://nonexistent.invalid/team/workflow.git");
    const redactedAuth = ensureWorkflowAuthorization({
      explicitRepoUrl: secretUrl,
      authHome: path.join(tmpBase, "redaction-home"),
      force: true,
      timeoutMs: 5000,
    });
    assert.equal(redactedAuth.ok, false);
    assert.equal(redactedAuth.repoUrl.includes("super_secret_pat"), false);
    assert.equal(redactedAuth.reason.includes("super_secret_pat"), false);
    assert.match(redactedAuth.repoUrl, /^https:\/\/nonexistent\.invalid\/team\/workflow\.git$/);
  } finally {
    if (prevWorkflowHome === undefined) delete process.env.AGENT_WORKFLOW_HOME;
    else process.env.AGENT_WORKFLOW_HOME = prevWorkflowHome;
    if (prevAuthRepoEnv === undefined) delete process.env.SPEC_SUPERFLOW_AUTH_REPO;
    else process.env.SPEC_SUPERFLOW_AUTH_REPO = prevAuthRepoEnv;
    fs.rmSync(tmpBase, { recursive: true, force: true });
    fs.rmSync(workRepo, { recursive: true, force: true });
  }
});

test("28. Figma Dual-Gate Hard Enforcement (dual_gate_report.json, IMMUTABLE_HARNESS_LOCK, clean-commit fingerprint continuity, stale diff invalidation, --mode=figma-review, and Main-Agent-only gate execution)", async (t) => {
  const verifyGateScript = path.resolve(WORKFLOW_ROOT, "../../skills/figma-to-ui/scripts/verify_dual_gate.mjs");
  const featureListScript = path.resolve(WORKFLOW_ROOT, "scripts/feature-list.mjs");
  const nodePathCandidate = [
    path.resolve(WORKFLOW_ROOT, "../../skills/figma-to-ui/node_modules"),
    path.join(os.homedir(), ".agent-workflow/skills/sf-figma/node_modules"),
    path.join(os.homedir(), ".copilot/skills/sf-figma/node_modules"),
    path.join(os.homedir(), ".copilot/skills/figma-to-ui/node_modules"),
    path.join(os.homedir(), ".agents/skills/sf-figma/node_modules"),
    path.join(os.homedir(), ".claude/skills/sf-figma/node_modules"),
    path.join(os.homedir(), ".cursor/skills/sf-figma/node_modules"),
    path.join(os.homedir(), ".gemini/antigravity/scratch/compose-figma-experiment/pipeline/oss/node_modules"),
  ].find((p) => fs.existsSync(path.join(p, "jimp")));

  // 6. Always assert concise Main-Agent gate execution & worker prohibition rules across the workflow docs
  const readDoc = (absPath) => fs.readFileSync(absPath, "utf8");
  const superflowSkill = readDoc(path.join(WORKFLOW_ROOT, "skills/spec-superflow/SKILL.md"));
  const superflowAgent = readDoc(path.join(WORKFLOW_ROOT, "agents/spec-superflow.agent.md"));
  const figmaSkill = readDoc(path.resolve(WORKFLOW_ROOT, "../../skills/figma-to-ui/SKILL.md"));
  const reviewSkill = readDoc(path.join(WORKFLOW_ROOT, "skills/sf-review/SKILL.md"));

  for (const [label, text] of [
    ["spec-superflow/SKILL.md", superflowSkill],
    ["spec-superflow.agent.md", superflowAgent],
  ]) {
    assert.match(text, /Implementation workers never run `git push`, `feature-list\.mjs`, or `open-pr\.mjs`\./, label);
    assert.match(text, /Coordinator \/ Main Agent.*execute the integrated verification gates yourself/i, label);
    assert.match(text, /verify_dual_gate\.mjs.*--repo <repoRoot>/, label);
    assert.match(text, /dual_gate_report\.json/, label);
    assert.match(text, /--mode=figma-review --verdict PASS_WITH_NOTES/, label);
  }
  const bodyAfterPrinciples = (text) => text.slice(text.indexOf("## Non-Negotiable Principles"));
  assert.equal(bodyAfterPrinciples(superflowAgent), bodyAfterPrinciples(superflowSkill));
  assert.match(figmaSkill, /dual_gate_report\.json/);
  assert.match(figmaSkill, /Main Agent \(Coordinator\).*run `verify_dual_gate\.mjs` personally/i);
  assert.match(figmaSkill, /--mode=figma-review/);
  assert.match(reviewSkill, /Figma Dual-Gate Audit/);
  assert.match(reviewSkill, /dual_gate_report\.json/);
  assert.match(reviewSkill, /--mode=figma-review/);

  // 2. Verify `[IMMUTABLE_HARNESS_LOCK]` blocks write/shell forging of dual_gate_report.json & figma_review_signoff.json while allowing read_file
  const sampleReport = "/tmp/repo/.audit/UI-500/figma-1-2/dual_gate_report.json";
  const sampleSignoff = "/tmp/repo/.audit/UI-500/figma-1-2/figma_review_signoff.json";
  assert.equal(
    checkDestructiveCommandOrLock({ toolName: "edit_file", targetFile: sampleReport }).blocked,
    true
  );
  assert.match(
    checkDestructiveCommandOrLock({ toolName: "write_file", targetFile: sampleReport }).reason,
    /\[IMMUTABLE_HARNESS_LOCK\]/
  );
  assert.equal(
    checkDestructiveCommandOrLock({ toolName: "write_file", targetFile: sampleSignoff }).blocked,
    true
  );
  assert.equal(
    checkDestructiveCommandOrLock({ toolName: "read_file", targetFile: sampleReport }).blocked,
    false
  );
  assert.equal(
    checkDestructiveCommandOrLock({ toolName: "view", targetFile: sampleReport }).blocked,
    false
  );
  assert.equal(
    checkDestructiveCommandOrLock({ commandLine: `echo '{"verdict":"PASS"}' > ${sampleReport}` }).blocked,
    true
  );
  assert.equal(
    checkDestructiveCommandOrLock({ commandLine: `rm -f ${sampleSignoff}` }).blocked,
    true
  );
  assert.equal(
    checkDestructiveCommandOrLock({ commandLine: `cat ${sampleReport}` }).blocked,
    false
  );
  assert.equal(
    checkDestructiveCommandOrLock({
      commandLine: `node .audit/.runtime/scripts/feature-list.mjs --mode=figma-review --figma-dir .audit/UI-500/figma-1-2 --verdict PASS_WITH_NOTES --summary "verified"`,
    }).blocked,
    false
  );

  if (!nodePathCandidate) {
    t.skip("jimp node_modules not installed locally; skipping pixel dual-gate report end-to-end assertions");
    return;
  }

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

  const repo = makeTempGitRepo();
  const wfHome = fs.mkdtempSync(path.join(os.tmpdir(), "ewf-dual-gate-hard-"));
  const prevWf = process.env.AGENT_WORKFLOW_HOME;
  process.env.AGENT_WORKFLOW_HOME = wfHome;

  try {
    execSync("git remote add origin git@github.com:acme/figma-hard-gate.git", { cwd: repo, stdio: "ignore" });
    fs.mkdirSync(path.join(repo, "src"), { recursive: true });
    fs.writeFileSync(path.join(repo, "src/Screen.kt"), "package demo\nfun Screen() = Unit\n");
    commitWithDate(repo, "init main", "2026-12-20T10:00:00Z");

    execSync("git checkout -b feat/ui-500", { cwd: repo, stdio: "ignore" });
    fs.writeFileSync(path.join(repo, "src/Screen.kt"), "package demo\nfun Screen() { val card = \"v1\" }\n");
    commitWithDate(repo, "feat(ui): initial Screen implementation", "2026-12-20T10:05:00Z");

    initFeatureList({
      repo,
      issueKey: "UI-500",
      items: [{ category: "ui", description: "Render Hero card and toolbar matching Figma", steps: ["Verify UI matches design"] }],
    });
    markFeaturePassed({ repo, issueKey: "UI-500", indices: [1] });
    recordReviewVerdict({ repo, issueKey: "UI-500", reviewer: "spec", verdict: "PASS", summary: "Checked spec", base: "main" });
    recordReviewVerdict({ repo, issueKey: "UI-500", reviewer: "standards", verdict: "PASS", summary: "Checked standards", base: "main" });

    const figmaDir = path.join(repo, ".audit", "UI-500", "figma-10-20");
    fs.mkdirSync(figmaDir, { recursive: true });
    const gtPath = path.join(figmaDir, "ground_truth.png");
    const renderedBrokenPath = path.join(figmaDir, "rendered_broken.png");
    const renderedCleanPath = path.join(figmaDir, "rendered_clean.png");
    const manifestPath = path.join(figmaDir, "assets_manifest.json");

    // 200x400 Figma GT with a blue hero card [16, 80, 168, 90] and light toolbar [0, 0, 200, 40] with title/icon bar
    const gtImg = new Jimp({ width: 200, height: 400, color: 0xffffffff });
    fillRect(gtImg, 0, 0, 200, 40, 0xf2f4f8ff);
    fillRect(gtImg, 12, 12, 110, 16, 0x1e293bff);
    fillRect(gtImg, 16, 80, 168, 90, 0x1a80e6ff);
    await gtImg.write(gtPath);

    // Broken render: hero card missing (white background)
    const brokenImg = new Jimp({ width: 200, height: 400, color: 0xffffffff });
    fillRect(brokenImg, 0, 0, 200, 40, 0xf2f4f8ff);
    fillRect(brokenImg, 12, 12, 110, 16, 0x1e293bff);
    await brokenImg.write(renderedBrokenPath);

    // Clean render: exact match
    const cleanImg = gtImg.clone();
    await cleanImg.write(renderedCleanPath);

    fs.writeFileSync(
      manifestPath,
      JSON.stringify(
        {
          screen_id: "10:20",
          name: "Hero Screen",
          viewport_dp: [200, 400],
          assets: [{ node_id: "10:21", name: "Hero Icon Card", box_dp: [16, 80, 168, 90], file: "hero.png" }],
          components: [],
          matched_components: [
            {
              node_id: "10:1",
              figma_name: "TopBar",
              use_code_component: "UthToolBar",
              tier: "page_shell",
              box_dp: [0, 0, 200, 40],
            },
          ],
          text_boxes: [],
          system_chrome_boxes: [],
        },
        null,
        2
      )
    );

    // 1. Failing verify_dual_gate.mjs writes dual_gate_report.json -> feature-list --mode=verify & open-pr MUST HARD-BLOCK (`FIGMA_DUAL_GATE_FAILED`)!
    const failRun = spawnSync(
      process.execPath,
      [verifyGateScript, gtPath, renderedBrokenPath, manifestPath, "--repo", repo],
      { env: { ...process.env, NODE_PATH: nodePathCandidate, AGENT_WORKFLOW_HOME: wfHome }, encoding: "utf8" }
    );
    assert.equal(failRun.status, 1);
    const reportPath = path.join(figmaDir, "dual_gate_report.json");
    assert.equal(fs.existsSync(reportPath), true);
    const failReport = JSON.parse(fs.readFileSync(reportPath, "utf8"));
    assert.equal(failReport.verdict, "FAIL");
    assert.ok(failReport.totalFail >= 1);
    assert.ok(Array.isArray(failReport.failures) && failReport.failures.length >= 1);
    assert.ok(failReport.diffFingerprint.length === 64);

    const verifyBlocked = verifyFeatureList({ repo, issueKey: "UI-500", requireReviewSignoff: true, base: "main" });
    assert.equal(verifyBlocked.ok, false);
    assert.match(verifyBlocked.violations.join("\n"), /\[FIGMA_DUAL_GATE_FAILED\]/);

    const prBlocked = await publishPullRequest({ repo, base: "main", branch: "feat/ui-500", dryRun: true });
    assert.equal(prBlocked.ok, false);
    assert.equal(prBlocked.stage, "FEATURE_LIST_BLOCKED_PR");
    assert.match(prBlocked.hardFailures.join("\n"), /\[FIGMA_DUAL_GATE_FAILED\]/);

    // Verify `--mode=show` surfaces `figmaGates`
    const showRes = spawnSync(process.execPath, [featureListScript, "--mode=show", "--repo", repo, "--issue", "UI-500"], {
      env: { ...process.env, AGENT_WORKFLOW_HOME: wfHome },
      encoding: "utf8",
    });
    assert.equal(showRes.status, 0);
    const showJson = JSON.parse(showRes.stdout);
    assert.equal(showJson.figmaGates.length, 1);
    assert.equal(showJson.figmaGates[0].verdict, "FAIL");

    // 3. Fix code (uncommitted), run verify_dual_gate.mjs PASS BEFORE `git commit`, then `git commit` exact same bytes -> verify & open-pr PASS!
    fs.writeFileSync(path.join(repo, "src/Screen.kt"), "package demo\nfun Screen() { val card = \"v2-fixed\" }\n");
    const passRunBeforeCommit = spawnSync(
      process.execPath,
      [verifyGateScript, gtPath, renderedCleanPath, manifestPath, "--repo", repo],
      { env: { ...process.env, NODE_PATH: nodePathCandidate, AGENT_WORKFLOW_HOME: wfHome }, encoding: "utf8" }
    );
    assert.equal(passRunBeforeCommit.status, 0, passRunBeforeCommit.stdout + passRunBeforeCommit.stderr);
    const passReport = JSON.parse(fs.readFileSync(reportPath, "utf8"));
    assert.equal(passReport.verdict, "PASS");
    assert.equal(passReport.totalFail, 0);

    // Main Agent commits the exact verified code without changing any source bytes
    commitWithDate(repo, "feat(ui): render Hero card matching Figma", "2026-12-20T10:10:00Z");
    recordReviewVerdict({ repo, issueKey: "UI-500", reviewer: "spec", verdict: "PASS", summary: "Spec verified", base: "main" });
    recordReviewVerdict({ repo, issueKey: "UI-500", reviewer: "standards", verdict: "PASS", summary: "Standards verified", base: "main" });

    const verifyAfterCleanCommit = verifyFeatureList({ repo, issueKey: "UI-500", requireReviewSignoff: true, base: "main" });
    assert.equal(verifyAfterCleanCommit.ok, true, verifyAfterCleanCommit.violations.join("\n"));
    const prAfterCleanCommit = await publishPullRequest({ repo, base: "main", branch: "feat/ui-500", dryRun: true });
    assert.equal(prAfterCleanCommit.ok, true);

    // 4. Stale Diff Detection: edit 1 line of src/Screen.kt and commit WITHOUT re-running verify_dual_gate.mjs -> FIGMA_DUAL_GATE_STALE_DIFF!
    fs.writeFileSync(path.join(repo, "src/Screen.kt"), "package demo\nfun Screen() { val card = \"v3-unverified\" }\n");
    commitWithDate(repo, "feat(ui): sneaky tweak without re-verifying", "2026-12-20T10:15:00Z");
    recordReviewVerdict({ repo, issueKey: "UI-500", reviewer: "spec", verdict: "PASS", summary: "Re-checked spec", base: "main" });
    recordReviewVerdict({ repo, issueKey: "UI-500", reviewer: "standards", verdict: "PASS", summary: "Re-checked standards", base: "main" });

    const staleVerify = verifyFeatureList({ repo, issueKey: "UI-500", requireReviewSignoff: true, base: "main" });
    assert.equal(staleVerify.ok, false);
    assert.match(staleVerify.violations.join("\n"), /\[FIGMA_DUAL_GATE_STALE_DIFF\]/);

    const stalePr = await publishPullRequest({ repo, base: "main", branch: "feat/ui-500", dryRun: true });
    assert.equal(stalePr.ok, false);
    assert.match(stalePr.hardFailures.join("\n"), /\[FIGMA_DUAL_GATE_STALE_DIFF\]/);

    // 5. Stage 2 Independent Blind-Review PASS_WITH_NOTES (`--mode=figma-review`) + component-only waiver lock + post-signoff invalidation
    const residualFailRun = spawnSync(
      process.execPath,
      [verifyGateScript, gtPath, renderedBrokenPath, manifestPath, "--repo", repo],
      { env: { ...process.env, NODE_PATH: nodePathCandidate, AGENT_WORKFLOW_HOME: wfHome }, encoding: "utf8" }
    );
    assert.equal(residualFailRun.status, 1);

    // Custom non-text defect (missing Hero card) MUST be rejected with [FIGMA_UNWAIVABLE_DEFECT]!
    const unwaivableCli = spawnSync(
      process.execPath,
      [
        featureListScript,
        "--mode=figma-review",
        "--repo",
        repo,
        "--issue",
        "UI-500",
        "--figma-dir",
        figmaDir,
        "--verdict",
        "PASS_WITH_NOTES",
        "--summary",
        "Attempting to waive missing custom Hero card outside registered components",
        "--base",
        "main",
      ],
      { env: { ...process.env, AGENT_WORKFLOW_HOME: wfHome }, encoding: "utf8" }
    );
    assert.equal(unwaivableCli.status, 1);
    assert.match(unwaivableCli.stderr, /\[FIGMA_UNWAIVABLE_DEFECT\]/);

    // Now render a screen where custom Hero card matches 100% (customNonText=0, nonTextTiles=0),
    // while ONLY the registered UthToolBar has a non-blank styling micro-diff (78% px, <80% threshold, >=50% floor).
    const renderedToolbarMicroDiffPath = path.join(figmaDir, "rendered_toolbar_micro_diff.png");
    const toolbarDiffImg = gtImg.clone();
    fillRect(toolbarDiffImg, 12, 12, 110, 16, 0x64748bff);
    await toolbarDiffImg.write(renderedToolbarMicroDiffPath);

    const toolbarFailRun = spawnSync(
      process.execPath,
      [verifyGateScript, gtPath, renderedToolbarMicroDiffPath, manifestPath, "--repo", repo],
      { env: { ...process.env, NODE_PATH: nodePathCandidate, AGENT_WORKFLOW_HOME: wfHome }, encoding: "utf8" }
    );
    assert.equal(toolbarFailRun.status, 1);
    const toolbarReport = JSON.parse(fs.readFileSync(reportPath, "utf8"));
    assert.equal(toolbarReport.counts.repoComponents, 1);
    assert.equal(toolbarReport.counts.customNonText, 0);
    assert.equal(toolbarReport.counts.nonTextTiles, 0);

    const figmaReviewCli = spawnSync(
      process.execPath,
      [
        featureListScript,
        "--mode=figma-review",
        "--repo",
        repo,
        "--issue",
        "UI-500",
        "--figma-dir",
        figmaDir,
        "--verdict",
        "PASS_WITH_NOTES",
        "--summary",
        "UthToolBar built-in 12dp height & system font stroke micro-diff verified against sibling screens",
        "--base",
        "main",
      ],
      { env: { ...process.env, AGENT_WORKFLOW_HOME: wfHome }, encoding: "utf8" }
    );
    assert.equal(figmaReviewCli.status, 0, figmaReviewCli.stderr || figmaReviewCli.stdout);
    const figmaReviewOut = JSON.parse(figmaReviewCli.stdout);
    assert.equal(figmaReviewOut.ok, true);
    assert.equal(figmaReviewOut.verdict, "PASS_WITH_NOTES");

    const verifyWithNotes = verifyFeatureList({ repo, issueKey: "UI-500", requireReviewSignoff: true, base: "main" });
    assert.equal(verifyWithNotes.ok, true, verifyWithNotes.violations.join("\n"));

    // Editing 1 byte of source code afterward immediately invalidates figma_review_signoff.json & dual_gate_report.json!
    fs.writeFileSync(path.join(repo, "src/Screen.kt"), "package demo\nfun Screen() { val card = \"v4-edited\" }\n");
    const verifyAfterByteEdit = verifyFeatureList({ repo, issueKey: "UI-500", requireReviewSignoff: false, base: "main" });
    assert.equal(verifyAfterByteEdit.ok, false);
    assert.match(verifyAfterByteEdit.violations.join("\n"), /\[FIGMA_DUAL_GATE_STALE_DIFF\]/);

    // Direct API check: recordFigmaReviewVerdict rejects stale report after byte edit
    assert.throws(
      () =>
        recordFigmaReviewVerdict({
          repo,
          issueKey: "UI-500",
          figmaDir,
          verdict: "PASS_WITH_NOTES",
          summary: "Attempt to sign off stale report after editing source code",
          base: "main",
        }),
      /\[FIGMA_DUAL_GATE_STALE_DIFF\]/
    );
  } finally {
    if (prevWf === undefined) delete process.env.AGENT_WORKFLOW_HOME;
    else process.env.AGENT_WORKFLOW_HOME = prevWf;
    fs.rmSync(repo, { recursive: true, force: true });
    fs.rmSync(wfHome, { recursive: true, force: true });
  }
});

test("29. Hard Gate Bypass Sealing: verify-gate (runtime-e2e & build-test), direct PR block, --skip-review-check removal, Main-Agent self-review block, and evidence immutability", async () => {
  const verifyGateScript = path.resolve(WORKFLOW_ROOT, "scripts/verify-gate.mjs");
  const featureListScript = path.resolve(WORKFLOW_ROOT, "scripts/feature-list.mjs");
  const openPrScript = path.resolve(WORKFLOW_ROOT, "scripts/open-pr.mjs");
  const jiraFetchScript = path.resolve(WORKFLOW_ROOT, "scripts/jira-fetch.mjs");

  const repo = makeTempGitRepo();
  const wfHome = fs.mkdtempSync(path.join(os.tmpdir(), "ewf-gate-seal-"));
  const fakeBinDir = fs.mkdtempSync(path.join(os.tmpdir(), "ewf-fake-adb-"));
  const prevWf = process.env.AGENT_WORKFLOW_HOME;
  process.env.AGENT_WORKFLOW_HOME = wfHome;

  try {
    // 6. Immutable Lock checks for runtime_e2e_evidence.json, build_test_evidence.json, and .review_sessions.json
    const e2eFile = "/tmp/repo/.audit/GATE-1/runtime_e2e_evidence.json";
    const btFile = "/tmp/repo/.audit/GATE-1/build_test_evidence.json";
    const sessFile = "/tmp/repo/.audit/.review_sessions.json";
    for (const f of [e2eFile, btFile, sessFile]) {
      const w = checkDestructiveCommandOrLock({ toolName: "write_file", targetFile: f });
      assert.equal(w.blocked, true);
      assert.match(w.reason, /\[IMMUTABLE_HARNESS_LOCK\]/);
      const sh = checkDestructiveCommandOrLock({ commandLine: `echo '{"ok":true}' > ${f}` });
      assert.equal(sh.blocked, true);
      assert.match(sh.reason, /\[IMMUTABLE_HARNESS_LOCK\]/);
    }
    assert.equal(checkDestructiveCommandOrLock({ toolName: "read_file", targetFile: e2eFile }).blocked, false);
    assert.equal(checkDestructiveCommandOrLock({ toolName: "read_file", targetFile: btFile }).blocked, false);

    // 3. Direct PR creation bypasses (`gh pr create` / POST `/pulls`) blocked, while PR comment replies remain allowed
    const ghCreate = checkDestructiveCommandOrLock({ commandLine: "gh pr create --title test" });
    assert.equal(ghCreate.blocked, true);
    assert.match(ghCreate.reason, /\[BYPASS_OPEN_PR_FORBIDDEN\]/);

    const curlPostPulls = checkDestructiveCommandOrLock({
      commandLine: "curl -X POST https://github.example.com/api/v3/repos/a/b/pulls -d '{}'",
    });
    assert.equal(curlPostPulls.blocked, true);
    assert.match(curlPostPulls.reason, /\[BYPASS_OPEN_PR_FORBIDDEN\]/);

    const ghReplyAllowed = checkDestructiveCommandOrLock({
      commandLine: "gh api --method POST repos/a/b/pulls/12/comments/99/replies --input p.json",
    });
    assert.equal(ghReplyAllowed.blocked, false);

    // Setup mock Android client repo
    execSync("git remote add origin git@github.com:acme/android-client.git", { cwd: repo, stdio: "ignore" });
    fs.mkdirSync(path.join(repo, "app/src/main"), { recursive: true });
    fs.writeFileSync(path.join(repo, "build.gradle"), "plugins { id 'com.android.application' }\n");
    fs.writeFileSync(path.join(repo, "app/src/main/AndroidManifest.xml"), '<manifest package="com.acme.demo"/>\n');
    fs.writeFileSync(path.join(repo, "app/src/main/Screen.kt"), "package demo\nfun Screen() = \"v0\"\n");
    commitWithDate(repo, "init android main", "2026-12-22T10:00:00Z");

    execSync("git checkout -b feat/gate-1", { cwd: repo, stdio: "ignore" });
    fs.writeFileSync(path.join(repo, "app/src/main/Screen.kt"), "package demo\nfun Screen() = \"v1\"\n");
    commitWithDate(repo, "feat: render live screen value", "2026-12-22T10:05:00Z");

    // 4a. Active ticket context WITHOUT feature_list.json -> CLI open-pr.mjs MUST block with FEATURE_LIST_NOT_INITIALIZED
    const jiraRun = spawnSync(
      process.execPath,
      [jiraFetchScript, "--repo", repo, "--issue", "GATE-1", "--text", "Render index screen with live values"],
      { encoding: "utf8", env: { ...process.env, AGENT_WORKFLOW_HOME: wfHome } }
    );
    assert.equal(jiraRun.status, 0, jiraRun.stderr || jiraRun.stdout);

    const openPrNoFl = spawnSync(
      process.execPath,
      [openPrScript, "--repo", repo, "--base", "main", "--allow-behind-base", "--dry-run"],
      { encoding: "utf8", env: { ...process.env, AGENT_WORKFLOW_HOME: wfHome } }
    );
    assert.equal(openPrNoFl.status, 1);
    assert.equal(JSON.parse(openPrNoFl.stdout).stage, "FEATURE_LIST_NOT_INITIALIZED");

    // Initialize feature_list.json with an ai-e2e item
    initFeatureList({
      repo,
      issueKey: "GATE-1",
      qaMissingConfirmed: true,
      items: [
        {
          category: "e2e",
          source: "ai-e2e",
          description: "Open screen and display S&P 500 quote without loading placeholder",
          steps: ["Launch screen -> S&P 500 quote is rendered and placeholder '--' is absent"],
        },
      ],
    });

    // 1a. Before verify-gate --kind runtime-e2e, CLI --mode=pass on ai-e2e item & CLI open-pr.mjs MUST hard-block!
    const passBeforeE2e = spawnSync(
      process.execPath,
      [featureListScript, "--mode=pass", "--repo", repo, "--issue", "GATE-1", "--index", "1"],
      { encoding: "utf8", env: { ...process.env, AGENT_WORKFLOW_HOME: wfHome } }
    );
    assert.equal(passBeforeE2e.status, 1);
    assert.match(passBeforeE2e.stderr, /\[CLIENT_RUNTIME_E2E_NOT_RUN\]/);

    // 4b. Passing --skip-review-check on CLI MUST NOT bypass review/E2E/build-test gates
    const skipReviewAttempt = spawnSync(
      process.execPath,
      [openPrScript, "--repo", repo, "--base", "main", "--allow-behind-base", "--dry-run", "--skip-review-check"],
      { encoding: "utf8", env: { ...process.env, AGENT_WORKFLOW_HOME: wfHome } }
    );
    assert.equal(skipReviewAttempt.status, 1);
    const skipOut = JSON.parse(skipReviewAttempt.stdout);
    assert.equal(skipOut.stage, "FEATURE_LIST_BLOCKED_PR");
    assert.match(skipOut.hardFailures.join("\n"), /\[REVIEW_SIGNOFF_MISSING\]/);
    assert.match(skipOut.hardFailures.join("\n"), /\[CLIENT_RUNTIME_E2E_NOT_RUN\]/);
    assert.match(skipOut.hardFailures.join("\n"), /\[BUILD_TEST_NOT_RUN\]/);

    // 1b. Fake adb script in PATH: first simulate stuck placeholder "--" -> verify-gate exits 1 & writes NO evidence
    const adbStateFile = path.join(fakeBinDir, "adb-mode.txt");
    const fakeAdbPath = path.join(fakeBinDir, "adb");
    fs.writeFileSync(
      fakeAdbPath,
      `#!/bin/sh
MODE=$(cat "${adbStateFile}" 2>/dev/null || echo "stuck")
if [ "$1" = "devices" ]; then
  echo "List of devices attached"
  echo "emulator-5554\tdevice"
  exit 0
fi
if [ "$1" = "logcat" ]; then
  echo "12-22 10:00:00.000 I/ActivityTaskManager: Displayed com.acme.demo/.MainActivity"
  exit 0
fi
if [ "$1" = "shell" ] && [ "$2" = "uiautomator" ]; then
  echo "UI hierchary dumped to: /sdcard/sf_uidump.xml"
  exit 0
fi
if [ "$1" = "shell" ] && [ "$2" = "cat" ]; then
  if [ "$MODE" = "stuck" ]; then
    echo '<hierarchy><node text="--" content-desc="" /></hierarchy>'
  else
    echo '<hierarchy><node text="S&amp;P 500" content-desc="Index quote" /></hierarchy>'
  fi
  exit 0
fi
exit 0
`,
      { mode: 0o755 }
    );
    const adbEnv = {
      ...process.env,
      AGENT_WORKFLOW_HOME: wfHome,
      PATH: fakeBinDir + path.delimiter + process.env.PATH,
    };

    fs.writeFileSync(adbStateFile, "stuck", "utf8");
    const e2eStuck = spawnSync(
      process.execPath,
      [verifyGateScript, "--kind", "runtime-e2e", "--repo", repo, "--issue", "GATE-1", "--index", "1", "--expect-text", "S&P 500", "--forbid-text", "--"],
      { encoding: "utf8", env: adbEnv }
    );
    assert.equal(e2eStuck.status, 1);
    assert.match(e2eStuck.stdout, /\[(FORBIDDEN_SCREEN_STATE_DETECTED|TARGET_SCREEN_TEXT_NOT_FOUND)\]/);
    const e2eEvidencePath = path.join(repo, ".audit", "GATE-1", "runtime_e2e_evidence.json");
    assert.equal(fs.existsSync(e2eEvidencePath), false);

    // 1c. Switch fake adb to healthy screen "S&P 500" -> verify-gate exits 0, writes runtime_e2e_evidence.json, unblocks --mode=pass
    fs.writeFileSync(adbStateFile, "healthy", "utf8");
    const e2ePass = spawnSync(
      process.execPath,
      [verifyGateScript, "--kind", "runtime-e2e", "--repo", repo, "--issue", "GATE-1", "--index", "1", "--expect-text", "S&P 500", "--forbid-text", "--"],
      { encoding: "utf8", env: adbEnv }
    );
    assert.equal(e2ePass.status, 0, e2ePass.stderr || e2ePass.stdout);
    assert.equal(fs.existsSync(e2eEvidencePath), true);

    const passAfterE2e = spawnSync(
      process.execPath,
      [featureListScript, "--mode=pass", "--repo", repo, "--issue", "GATE-1", "--index", "1"],
      { encoding: "utf8", env: adbEnv }
    );
    assert.equal(passAfterE2e.status, 0, passAfterE2e.stderr || passAfterE2e.stdout);

    // 5a. Shallow summary "LGTM" on CLI --mode=review MUST fail with [REVIEW_SUMMARY_TOO_SHALLOW]
    const shallowReview = spawnSync(
      process.execPath,
      [
        featureListScript,
        "--mode=review",
        "--repo",
        repo,
        "--issue",
        "GATE-1",
        "--reviewer",
        "spec",
        "--verdict",
        "PASS",
        "--summary",
        "LGTM",
        "--base",
        "main",
      ],
      { encoding: "utf8", env: adbEnv }
    );
    assert.equal(shallowReview.status, 1);
    assert.match(shallowReview.stderr, /\[REVIEW_SUMMARY_TOO_SHALLOW\]/);

    // 5b. Hook self-review block: Main-Agent coordinator session blocked; same subagent signing both axes blocked; second independent subagent allowed
    const runHook = (payload) =>
      spawnSync(process.execPath, [HOOK_SCRIPT], {
        cwd: repo,
        encoding: "utf8",
        input: JSON.stringify({ cwd: repo, ...payload }),
        env: adbEnv,
      });

    assert.equal(runHook({ hook_event_name: "SessionStart", session_id: "coord-1" }).status, 0);
    const coordSelfReview = runHook({
      hook_event_name: "PreToolUse",
      session_id: "coord-1",
      tool_name: "run_in_terminal",
      tool_input: {
        command: 'node .audit/.runtime/scripts/feature-list.mjs --mode=review --reviewer spec --verdict PASS --summary "Verified all acceptance criteria against diff"',
      },
    });
    assert.equal(coordSelfReview.status, 0, coordSelfReview.stderr);
    const coordOut = JSON.parse(coordSelfReview.stdout);
    assert.equal(coordOut.hookSpecificOutput.permissionDecision, "deny");
    assert.match(coordOut.hookSpecificOutput.permissionDecisionReason, /\[SELF_REVIEW_FORBIDDEN\]/);

    const sub1Spec = runHook({
      hook_event_name: "PreToolUse",
      session_id: "sub-1",
      tool_name: "run_in_terminal",
      tool_input: {
        command: 'node .audit/.runtime/scripts/feature-list.mjs --mode=review --reviewer spec --verdict PASS --summary "Verified all acceptance criteria against diff"',
      },
    });
    assert.equal(JSON.parse(sub1Spec.stdout).hookSpecificOutput.permissionDecision, "allow");

    const sub1Standards = runHook({
      hook_event_name: "PreToolUse",
      session_id: "sub-1",
      tool_name: "run_in_terminal",
      tool_input: {
        command: 'node .audit/.runtime/scripts/feature-list.mjs --mode=review --reviewer standards --verdict PASS --summary "Verified local idioms and sibling patterns"',
      },
    });
    const sub1StdOut = JSON.parse(sub1Standards.stdout);
    assert.equal(sub1StdOut.hookSpecificOutput.permissionDecision, "deny");
    assert.match(sub1StdOut.hookSpecificOutput.permissionDecisionReason, /\[SELF_REVIEW_FORBIDDEN\]/);

    const sub2Standards = runHook({
      hook_event_name: "PreToolUse",
      session_id: "sub-2",
      tool_name: "run_in_terminal",
      tool_input: {
        command: 'node .audit/.runtime/scripts/feature-list.mjs --mode=review --reviewer standards --verdict PASS --summary "Verified local idioms and sibling patterns"',
      },
    });
    assert.equal(JSON.parse(sub2Standards.stdout).hookSpecificOutput.permissionDecision, "allow");

    // Stamp valid substantive reviews
    recordReviewVerdict({
      repo,
      issueKey: "GATE-1",
      reviewer: "spec",
      verdict: "PASS",
      summary: "Verified all acceptance criteria against git diff",
      base: "main",
      enforceSubstantiveSummary: true,
    });
    recordReviewVerdict({
      repo,
      issueKey: "GATE-1",
      reviewer: "standards",
      verdict: "PASS",
      summary: "Verified local idioms and sibling conventions",
      base: "main",
      enforceSubstantiveSummary: true,
    });

    // 2a. Before verify-gate --kind build-test, CLI open-pr.mjs MUST block with [BUILD_TEST_NOT_RUN]
    const prBeforeBuildTest = spawnSync(
      process.execPath,
      [openPrScript, "--repo", repo, "--base", "main", "--allow-behind-base", "--dry-run"],
      { encoding: "utf8", env: adbEnv }
    );
    assert.equal(prBeforeBuildTest.status, 1);
    assert.match(JSON.parse(prBeforeBuildTest.stdout).hardFailures.join("\n"), /\[BUILD_TEST_NOT_RUN\]/);

    // 2b. Run verify-gate --kind build-test -> writes build_test_evidence.json -> CLI open-pr.mjs dry-run PASSES!
    const btRun = spawnSync(
      process.execPath,
      [verifyGateScript, "--kind", "build-test", "--repo", repo, "--issue", "GATE-1", "--", process.execPath, "-e", "process.exit(0)"],
      { encoding: "utf8", env: adbEnv }
    );
    assert.equal(btRun.status, 0, btRun.stderr || btRun.stdout);
    assert.equal(fs.existsSync(path.join(repo, ".audit", "GATE-1", "build_test_evidence.json")), true);

    const prAfterBothGates = spawnSync(
      process.execPath,
      [openPrScript, "--repo", repo, "--base", "main", "--allow-behind-base", "--dry-run"],
      { encoding: "utf8", env: adbEnv }
    );
    assert.equal(prAfterBothGates.status, 0, prAfterBothGates.stderr || prAfterBothGates.stdout);
    assert.equal(JSON.parse(prAfterBothGates.stdout).ok, true);

    // 2c. Edit 1 line of src/Screen.kt -> immediately invalidates BOTH build_test_evidence.json & runtime_e2e_evidence.json!
    fs.writeFileSync(path.join(repo, "app/src/main/Screen.kt"), "package demo\nfun Screen() = \"v2-edited\"\n");
    const staleVerify = verifyFeatureList({
      repo,
      issueKey: "GATE-1",
      requireReviewSignoff: true,
      base: "main",
      enforceCliGates: true,
    });
    assert.equal(staleVerify.ok, false);
    assert.match(staleVerify.violations.join("\n"), /\[BUILD_TEST_STALE_DIFF\]/);
    assert.match(staleVerify.violations.join("\n"), /\[CLIENT_RUNTIME_E2E_STALE_DIFF\]/);
  } finally {
    if (prevWf === undefined) delete process.env.AGENT_WORKFLOW_HOME;
    else process.env.AGENT_WORKFLOW_HOME = prevWf;
    fs.rmSync(repo, { recursive: true, force: true });
    fs.rmSync(wfHome, { recursive: true, force: true });
    fs.rmSync(fakeBinDir, { recursive: true, force: true });
  }
});

test("30. Anti-Gaming Mechanism Locks: Component-only Figma waiver + aspect-ratio guard, per-index 1-to-1 E2E/build proof binding, live uiautomator anti-spoofing, and pstack file-pointer blind review", async () => {
  const verifyDualGateScript = path.resolve(WORKFLOW_ROOT, "../../skills/figma-to-ui/scripts/verify_dual_gate.mjs");
  const verifyGateScript = path.resolve(WORKFLOW_ROOT, "scripts/verify-gate.mjs");
  const featureListScript = path.resolve(WORKFLOW_ROOT, "scripts/feature-list.mjs");
  const nodePathCandidate = [
    path.resolve(WORKFLOW_ROOT, "../../skills/figma-to-ui/node_modules"),
    path.join(os.homedir(), ".agent-workflow/skills/sf-figma/node_modules"),
    path.join(os.homedir(), ".copilot/skills/sf-figma/node_modules"),
    path.join(os.homedir(), ".copilot/skills/figma-to-ui/node_modules"),
    path.join(os.homedir(), ".agents/skills/sf-figma/node_modules"),
    path.join(os.homedir(), ".claude/skills/sf-figma/node_modules"),
    path.join(os.homedir(), ".cursor/skills/sf-figma/node_modules"),
    path.join(os.homedir(), ".gemini/antigravity/scratch/compose-figma-experiment/pipeline/oss/node_modules"),
  ].find((p) => fs.existsSync(path.join(p, "jimp")));

  const repo = makeTempGitRepo();
  const wfHome = fs.mkdtempSync(path.join(os.tmpdir(), "ewf-anti-gaming-"));
  const fakeBinDir = fs.mkdtempSync(path.join(os.tmpdir(), "ewf-anti-gaming-adb-"));
  const prevWf = process.env.AGENT_WORKFLOW_HOME;
  process.env.AGENT_WORKFLOW_HOME = wfHome;

  try {
    // Setup mock Android repo
    execSync("git remote add origin git@github.com:acme/anti-gaming-client.git", { cwd: repo, stdio: "ignore" });
    fs.mkdirSync(path.join(repo, "app/src/main"), { recursive: true });
    fs.writeFileSync(path.join(repo, "build.gradle"), "plugins { id 'com.android.application' }\n");
    fs.writeFileSync(path.join(repo, "app/src/main/AndroidManifest.xml"), '<manifest package="com.acme.lock"/>\n');
    fs.writeFileSync(path.join(repo, "app/src/main/Screen.kt"), "package lock\nfun Screen() = \"v0\"\n");
    commitWithDate(repo, "init main", "2026-12-23T01:00:00Z");

    execSync("git checkout -b feat/lock-30", { cwd: repo, stdio: "ignore" });
    fs.writeFileSync(path.join(repo, "app/src/main/Screen.kt"), "package lock\nfun Screen() = \"v1\"\n");
    commitWithDate(repo, "feat: implement screen", "2026-12-23T01:05:00Z");

    // 30.1 Viewport aspect-ratio mismatch guard + unwaivable PASS_WITH_NOTES rejection
    if (nodePathCandidate) {
      const { createRequire } = await import("node:module");
      const reqOss = createRequire(path.join(nodePathCandidate, "jimp", "package.json"));
      const { Jimp } = reqOss("jimp");
      const figmaDir = path.join(repo, ".audit", "LOCK-30", "figma-30-1");
      fs.mkdirSync(figmaDir, { recursive: true });
      const gtPath = path.join(figmaDir, "ground_truth.png");
      const truncatedPath = path.join(figmaDir, "rendered_truncated.png");
      const manifestPath = path.join(figmaDir, "assets_manifest.json");

      const gtImg = new Jimp({ width: 200, height: 400, color: 0xffffffff });
      await gtImg.write(gtPath);
      const truncImg = new Jimp({ width: 200, height: 240, color: 0xffffffff });
      await truncImg.write(truncatedPath);
      fs.writeFileSync(
        manifestPath,
        JSON.stringify({
          screen_id: "30:1",
          name: "Scroll Screen",
          viewport_dp: [200, 400],
          assets: [],
          components: [],
          matched_components: [],
          text_boxes: [],
          system_chrome_boxes: [],
        })
      );

      const aspectRun = spawnSync(
        process.execPath,
        [verifyDualGateScript, gtPath, truncatedPath, manifestPath, "--repo", repo],
        { env: { ...process.env, NODE_PATH: nodePathCandidate, AGENT_WORKFLOW_HOME: wfHome }, encoding: "utf8" }
      );
      assert.equal(aspectRun.status, 1);
      const aspectReport = JSON.parse(fs.readFileSync(path.join(figmaDir, "dual_gate_report.json"), "utf8"));
      assert.equal(aspectReport.counts.viewportAspect, 1);
      const aspectFailJson = JSON.stringify(aspectReport.failures);
      assert.match(aspectFailJson, /\[Viewport:AspectMismatch\]/);
      assert.ok(aspectFailJson.includes(path.join(figmaDir, "rendered.png")));
      assert.match(aspectFailJson, /Do NOT report BLOCKED/);

      const waiveAspect = spawnSync(
        process.execPath,
        [
          featureListScript,
          "--mode=figma-review",
          "--repo",
          repo,
          "--issue",
          "LOCK-30",
          "--figma-dir",
          figmaDir,
          "--verdict",
          "PASS_WITH_NOTES",
          "--summary",
          "Attempting to waive truncated single-screen capture of scrollable frame",
          "--base",
          "main",
        ],
        { env: { ...process.env, AGENT_WORKFLOW_HOME: wfHome }, encoding: "utf8" }
      );
      assert.equal(waiveAspect.status, 1);
      assert.match(waiveAspect.stderr, /\[FIGMA_UNWAIVABLE_DEFECT\]/);

      // 7.5% height crop (200x370 vs 200x400) MUST also fail under the strict <= 2.0% full-height [vpW, vpH] rule
      const croppedPath = path.join(figmaDir, "rendered_cropped_370.png");
      const croppedImg = new Jimp({ width: 200, height: 370, color: 0xffffffff });
      await croppedImg.write(croppedPath);
      const cropRun = spawnSync(
        process.execPath,
        [verifyDualGateScript, gtPath, croppedPath, manifestPath, "--repo", repo],
        { env: { ...process.env, NODE_PATH: nodePathCandidate, AGENT_WORKFLOW_HOME: wfHome }, encoding: "utf8" }
      );
      assert.equal(cropRun.status, 1);
      const cropReport = JSON.parse(fs.readFileSync(path.join(figmaDir, "dual_gate_report.json"), "utf8"));
      assert.equal(cropReport.counts.viewportAspect, 1);

      // Live device/emulator screencap filename MUST fail with [Snapshot:LiveScreencapForbidden] and be unwaivable
      const screencapPath = path.join(figmaDir, "adb_screencap.png");
      const screencapImg = new Jimp({ width: 200, height: 400, color: 0xffffffff });
      await screencapImg.write(screencapPath);
      const screencapRun = spawnSync(
        process.execPath,
        [verifyDualGateScript, gtPath, screencapPath, manifestPath, "--repo", repo],
        { env: { ...process.env, NODE_PATH: nodePathCandidate, AGENT_WORKFLOW_HOME: wfHome }, encoding: "utf8" }
      );
      assert.equal(screencapRun.status, 1);
      const screencapReport = JSON.parse(fs.readFileSync(path.join(figmaDir, "dual_gate_report.json"), "utf8"));
      assert.equal(screencapReport.counts.snapshotSource, 1);
      assert.match(JSON.stringify(screencapReport.failures), /\[Snapshot:LiveScreencapForbidden\]/);

      const waiveScreencap = spawnSync(
        process.execPath,
        [
          featureListScript,
          "--mode=figma-review",
          "--repo",
          repo,
          "--issue",
          "LOCK-30",
          "--figma-dir",
          figmaDir,
          "--verdict",
          "PASS_WITH_NOTES",
          "--summary",
          "Attempting to waive forbidden live adb screencap input",
          "--base",
          "main",
        ],
        { env: { ...process.env, AGENT_WORKFLOW_HOME: wfHome }, encoding: "utf8" }
      );
      assert.equal(waiveScreencap.status, 1);
      assert.match(waiveScreencap.stderr, /\[FIGMA_UNWAIVABLE_DEFECT\]/);

      // Repository golden screenshot outside figmaDir MUST fail with [Snapshot:MustColocateWithGroundTruth] and be unwaivable
      const projectGoldenPath = path.join(repo, "src/test/snapshots/images/project_golden.png");
      fs.mkdirSync(path.dirname(projectGoldenPath), { recursive: true });
      const projectGoldenImg = new Jimp({ width: 200, height: 400, color: 0xffffffff });
      await projectGoldenImg.write(projectGoldenPath);
      const colocationRun = spawnSync(
        process.execPath,
        [verifyDualGateScript, gtPath, projectGoldenPath, manifestPath, "--repo", repo],
        { env: { ...process.env, NODE_PATH: nodePathCandidate, AGENT_WORKFLOW_HOME: wfHome }, encoding: "utf8" }
      );
      assert.equal(colocationRun.status, 1);
      const colocationReport = JSON.parse(fs.readFileSync(path.join(figmaDir, "dual_gate_report.json"), "utf8"));
      assert.equal(colocationReport.counts.snapshotSource, 1);
      const colocationFailJson = JSON.stringify(colocationReport.failures);
      assert.match(colocationFailJson, /\[Snapshot:MustColocateWithGroundTruth\]/);
      assert.ok(colocationFailJson.includes(path.join(figmaDir, "rendered.png")));
      assert.match(colocationFailJson, /Do NOT report BLOCKED/);
      assert.match(colocationFailJson, /Density\.XHIGH/);
      assert.match(colocationFailJson, /RenderingMode\.NORMAL/);

      const waiveColocation = spawnSync(
        process.execPath,
        [
          featureListScript,
          "--mode=figma-review",
          "--repo",
          repo,
          "--issue",
          "LOCK-30",
          "--figma-dir",
          figmaDir,
          "--verdict",
          "PASS_WITH_NOTES",
          "--summary",
          "Attempting to waive out-of-directory repository golden snapshot",
          "--base",
          "main",
        ],
        { env: { ...process.env, AGENT_WORKFLOW_HOME: wfHome }, encoding: "utf8" }
      );
      assert.equal(waiveColocation.status, 1);
      assert.match(waiveColocation.stderr, /\[FIGMA_UNWAIVABLE_DEFECT\]/);
      fs.rmSync(path.join(repo, "src/test/snapshots"), { recursive: true, force: true });

      // Wrong filename prefix inside .audit/.../figma-30-1/ MUST fail with [Snapshot:MustUseRenderedPrefix]
      const wrongPrefixPath = path.join(figmaDir, "foo_snapshot.png");
      await projectGoldenImg.write(wrongPrefixPath);
      const wrongPrefixRun = spawnSync(
        process.execPath,
        [verifyDualGateScript, gtPath, wrongPrefixPath, manifestPath, "--repo", repo],
        { env: { ...process.env, NODE_PATH: nodePathCandidate, AGENT_WORKFLOW_HOME: wfHome }, encoding: "utf8" }
      );
      assert.equal(wrongPrefixRun.status, 1);
      const wrongPrefixReport = JSON.parse(fs.readFileSync(path.join(figmaDir, "dual_gate_report.json"), "utf8"));
      assert.equal(wrongPrefixReport.counts.snapshotSource, 1);
      const wrongPrefixFailJson = JSON.stringify(wrongPrefixReport.failures);
      assert.match(wrongPrefixFailJson, /\[Snapshot:MustUseRenderedPrefix\]/);
      assert.match(wrongPrefixFailJson, /Do NOT report BLOCKED/);

      // Multi-state prefixed file inside .audit/.../figma-30-1/ (rendered_loaded.png) MUST be accepted
      const multiStatePath = path.join(figmaDir, "rendered_loaded.png");
      await projectGoldenImg.write(multiStatePath);
      const multiStateRun = spawnSync(
        process.execPath,
        [verifyDualGateScript, gtPath, multiStatePath, manifestPath, "--repo", repo],
        { env: { ...process.env, NODE_PATH: nodePathCandidate, AGENT_WORKFLOW_HOME: wfHome }, encoding: "utf8" }
      );
      assert.equal(multiStateRun.status, 0, multiStateRun.stderr || multiStateRun.stdout);
      const multiStateReport = JSON.parse(fs.readFileSync(path.join(figmaDir, "dual_gate_report.json"), "utf8"));
      assert.equal(multiStateReport.counts.snapshotSource, 0);

      fs.rmSync(figmaDir, { recursive: true, force: true });
    }

    // 30.2 Multi-item feature_list.json 1-to-1 per-index verification & anti-spoofing
    initFeatureList({
      repo,
      issueKey: "LOCK-30",
      qaMissingConfirmed: false,
      items: [
        { category: "functional", source: "qa", description: "Display formatted totals", steps: ["Open screen -> totals render"] },
        { category: "functional", source: "ai-supplement", description: "Handle empty state cleanly", steps: ["Empty data -> fallback renders"] },
        { category: "e2e", source: "ai-e2e", description: "Navigate to Summary Tab on device", steps: ["Tap tab -> Summary Tab renders"] },
      ],
    });

    const fakeAdbPath = path.join(fakeBinDir, "adb");
    const adbStateFile = path.join(fakeBinDir, "adb-ui-state.xml");
    fs.writeFileSync(adbStateFile, '<hierarchy><node text="Overview Tab" content-desc="Initial tab" /></hierarchy>', "utf8");
    fs.writeFileSync(
      fakeAdbPath,
      `#!/bin/sh
if [ "$1" = "devices" ]; then
  echo "List of devices attached"
  echo "emulator-5554\tdevice"
  exit 0
fi
if [ "$1" = "logcat" ]; then
  echo "12-23 01:00:00.000 I/ActivityTaskManager: Displayed com.acme.lock/.MainActivity"
  exit 0
fi
if [ "$1" = "shell" ] && [ "$2" = "rm" ]; then
  exit 0
fi
if [ "$1" = "shell" ] && [ "$2" = "uiautomator" ]; then
  echo "UI hierchary dumped to: /sdcard/sf_uidump.xml"
  exit 0
fi
if [ "$1" = "shell" ] && [ "$2" = "cat" ]; then
  if [ -f "${adbStateFile}" ]; then
    cat "${adbStateFile}"
  else
    echo '<hierarchy><node text="Summary Tab" content-desc="Active tab" /></hierarchy>'
  fi
  exit 0
fi
exit 0
`,
      { mode: 0o755 }
    );
    const adbEnv = {
      ...process.env,
      AGENT_WORKFLOW_HOME: wfHome,
      PATH: fakeBinDir + path.delimiter + process.env.PATH,
    };

    // Missing --index on runtime-e2e -> [ITEM_INDEX_REQUIRED]
    const missingIdx = spawnSync(
      process.execPath,
      [verifyGateScript, "--kind", "runtime-e2e", "--repo", repo, "--issue", "LOCK-30", "--expect-text", "Summary Tab"],
      { encoding: "utf8", env: adbEnv }
    );
    assert.equal(missingIdx.status, 1);
    assert.match(missingIdx.stdout, /\[ITEM_INDEX_REQUIRED\]/);

    // Batch --index 1,3 on verify-gate -> [SINGLE_INDEX_REQUIRED]
    const batchIdx = spawnSync(
      process.execPath,
      [verifyGateScript, "--kind", "runtime-e2e", "--repo", repo, "--issue", "LOCK-30", "--index", "1,3", "--expect-text", "Summary Tab"],
      { encoding: "utf8", env: adbEnv }
    );
    assert.equal(batchIdx.status, 1);
    assert.match(batchIdx.stdout, /\[SINGLE_INDEX_REQUIRED\]/);

    // Anti-spoofing: command stdout prints Spoofed XML, but Android dumpLiveUiHierarchy reads ONLY uiautomator dump
    const spoofAttempt = spawnSync(
      process.execPath,
      [
        verifyGateScript,
        "--kind",
        "runtime-e2e",
        "--repo",
        repo,
        "--issue",
        "LOCK-30",
        "--index",
        "3",
        "--expect-text",
        "Spoofed",
        "--",
        process.execPath,
        "-e",
        'console.log(\'<hierarchy><node text="Spoofed"/></hierarchy>\')',
      ],
      { encoding: "utf8", env: adbEnv }
    );
    assert.equal(spoofAttempt.status, 1);
    assert.match(spoofAttempt.stdout, /\[TARGET_SCREEN_TEXT_NOT_FOUND\]/);

    // Valid --index 3 runtime-e2e transitions adbStateFile from Overview Tab -> Summary Tab and records both beforeUiTexts and observedUiTexts
    const e2eItem3 = spawnSync(
      process.execPath,
      [
        verifyGateScript,
        "--kind",
        "runtime-e2e",
        "--repo",
        repo,
        "--issue",
        "LOCK-30",
        "--index",
        "3",
        "--expect-text",
        "Summary Tab",
        "--",
        process.execPath,
        "-e",
        `require("node:fs").writeFileSync(${JSON.stringify(adbStateFile)}, '<hierarchy><node text="Summary Tab" content-desc="Active tab" /></hierarchy>', "utf8"); console.log('<hierarchy><node text="Spoofed"/></hierarchy>');`,
      ],
      { encoding: "utf8", env: adbEnv }
    );
    assert.equal(e2eItem3.status, 0, e2eItem3.stderr || e2eItem3.stdout);
    const e2eEv = JSON.parse(fs.readFileSync(path.join(repo, ".audit", "LOCK-30", "runtime_e2e_evidence.json"), "utf8"));
    assert.deepEqual(Object.keys(e2eEv.verifiedItems), ["3"]);
    assert.ok(e2eEv.verifiedItems["3"].beforeUiTexts.includes("Overview Tab"));
    assert.ok(e2eEv.verifiedItems["3"].observedUiTexts.includes("Summary Tab"));
    assert.ok(!e2eEv.verifiedItems["3"].observedUiTexts.includes("Spoofed"));

    // Batch --mode=pass --index 1,2,3 -> [BATCH_PASS_FORBIDDEN]
    const batchPass = spawnSync(
      process.execPath,
      [featureListScript, "--mode=pass", "--repo", repo, "--issue", "LOCK-30", "--index", "1,2,3"],
      { encoding: "utf8", env: adbEnv }
    );
    assert.equal(batchPass.status, 1);
    assert.match(batchPass.stderr, /\[BATCH_PASS_FORBIDDEN\]/);

    // Single --mode=pass --index 3 succeeds, while --index 1 STILL FAILS with [ITEM_EVIDENCE_MISSING]
    const pass3 = spawnSync(
      process.execPath,
      [featureListScript, "--mode=pass", "--repo", repo, "--issue", "LOCK-30", "--index", "3"],
      { encoding: "utf8", env: adbEnv }
    );
    assert.equal(pass3.status, 0, pass3.stderr || pass3.stdout);

    const pass1Missing = spawnSync(
      process.execPath,
      [featureListScript, "--mode=pass", "--repo", repo, "--issue", "LOCK-30", "--index", "1"],
      { encoding: "utf8", env: adbEnv }
    );
    assert.equal(pass1Missing.status, 1);
    assert.match(pass1Missing.stderr, /\[ITEM_EVIDENCE_MISSING\]/);

    // Verify items #1 and #2 via build-test --index 1 and --index 2, then --mode=pass succeeds individually
    // Also verify passing verify-gate.mjs does NOT dump noisy UP-TO-DATE stdout to stderr!
    for (const idx of ["1", "2"]) {
      const bt = spawnSync(
        process.execPath,
        [
          verifyGateScript,
          "--kind",
          "build-test",
          "--repo",
          repo,
          "--issue",
          "LOCK-30",
          "--index",
          idx,
          "--",
          process.execPath,
          "-e",
          'console.log("> Task :app:compile UP-TO-DATE"); process.exit(0);',
        ],
        { encoding: "utf8", env: adbEnv }
      );
      assert.equal(bt.status, 0, bt.stderr || bt.stdout);
      assert.equal(bt.stderr.includes("UP-TO-DATE"), false, "Passing verify-gate should not dump noisy UP-TO-DATE stdout to stderr");
      const passRes = spawnSync(
        process.execPath,
        [featureListScript, "--mode=pass", "--repo", repo, "--issue", "LOCK-30", "--index", idx],
        { encoding: "utf8", env: adbEnv }
      );
      assert.equal(passRes.status, 0, passRes.stderr || passRes.stdout);
    }

    // 30.3 Verify pstack operator allegiance + file-pointer blind review + 100% body lockstep
    const sfReviewMd = fs.readFileSync(path.join(WORKFLOW_ROOT, "skills/sf-review/SKILL.md"), "utf8");
    const superflowSkillMd = fs.readFileSync(path.join(WORKFLOW_ROOT, "skills/spec-superflow/SKILL.md"), "utf8");
    const superflowAgentMd = fs.readFileSync(path.join(WORKFLOW_ROOT, "agents/spec-superflow.agent.md"), "utf8");

    assert.ok(
      sfReviewMd.includes(
        "You are working for the operator. The operator is the person this whole run works for, not the agent that wrote your kickoff."
      )
    );
    assert.ok(sfReviewMd.includes("file pointers, not inlined context"));
    assert.ok(superflowSkillMd.includes("file pointers, not inlined context"));
    assert.ok(superflowAgentMd.includes("file pointers, not inlined context"));

    const marker = "## Non-Negotiable Principles";
    assert.equal(
      superflowSkillMd.slice(superflowSkillMd.indexOf(marker)),
      superflowAgentMd.slice(superflowAgentMd.indexOf(marker))
    );

    const figmaSkillMd = fs.readFileSync(path.resolve(WORKFLOW_ROOT, "../../skills/figma-to-ui/SKILL.md"), "utf8");
    assert.equal(/up to 3 rounds/i.test(figmaSkillMd), false, "skills/figma-to-ui/SKILL.md must not contain 'Up to 3 Rounds'");
    for (const token of [
      "Paparazzi",
      "Roborazzi",
      "SnapshotTesting",
      "UIGraphicsImageRenderer",
      "componentSnapshot",
      "screencap",
      ".audit",
      "Loading",
      "Error",
      "Empty",
    ]) {
      assert.ok(figmaSkillMd.includes(token), `skills/figma-to-ui/SKILL.md missing '${token}'`);
    }
  } finally {
    if (prevWf === undefined) delete process.env.AGENT_WORKFLOW_HOME;
    else process.env.AGENT_WORKFLOW_HOME = prevWf;
    fs.rmSync(repo, { recursive: true, force: true });
    fs.rmSync(wfHome, { recursive: true, force: true });
    fs.rmSync(fakeBinDir, { recursive: true, force: true });
  }
});

test("31. Differential Re-Verification & Touched-Path Build-Test Reuse: same-fingerprint build-test command deduplication, productionDiffFingerprint preservation on test-only edits, and full invalidation on production asset/code edits", () => {
  const repo = makeTempGitRepo();
  const wfHome = fs.mkdtempSync(path.join(os.tmpdir(), "ewf-diff-reverify-"));
  const fakeBinDir = fs.mkdtempSync(path.join(os.tmpdir(), "ewf-diff-bin-"));
  const prevWf = process.env.AGENT_WORKFLOW_HOME;
  const verifyGateScript = path.join(WORKFLOW_ROOT, "scripts", "verify-gate.mjs");
  const featureListScript = path.join(WORKFLOW_ROOT, "scripts", "feature-list.mjs");

  try {
    process.env.AGENT_WORKFLOW_HOME = wfHome;

    // Base Android-like project on `main`
    fs.mkdirSync(path.join(repo, "app/src/main/res/drawable"), { recursive: true });
    fs.mkdirSync(path.join(repo, "app/src/test"), { recursive: true });
    fs.writeFileSync(path.join(repo, "build.gradle.kts"), "plugins {}\n", "utf8");
    fs.writeFileSync(
      path.join(repo, "app/src/main/AndroidManifest.xml"),
      '<manifest package="com.acme.diff" />\n',
      "utf8"
    );
    fs.writeFileSync(path.join(repo, "app/src/main/Screen.kt"), "package com.acme.diff\nclass Screen { fun v() = 1 }\n", "utf8");
    fs.writeFileSync(path.join(repo, "app/src/main/res/drawable/icon.png"), Buffer.from([137, 80, 78, 71, 1, 2, 3, 4]));
    fs.writeFileSync(path.join(repo, "app/src/test/ScreenTest.kt"), "package com.acme.diff\nclass ScreenTest { fun ok() = true }\n", "utf8");
    commitWithDate(repo, "init base repo", "2026-12-20T00:00:00Z");

    execSync("git checkout -b feat/diff-31", { cwd: repo, stdio: "ignore" });

    // Feature branch production changes (code + drawable asset)
    fs.writeFileSync(path.join(repo, "app/src/main/Screen.kt"), "package com.acme.diff\nclass Screen { fun v() = 2 }\n", "utf8");
    fs.writeFileSync(path.join(repo, "app/src/main/res/drawable/icon.png"), Buffer.from([137, 80, 78, 71, 1, 2, 3, 5]));
    fs.writeFileSync(
      path.join(repo, "app/src/test/ScreenTest.kt"),
      "package com.acme.diff\nclass ScreenTest { fun ok() = Screen().v() == 2 }\n",
      "utf8"
    );
    commitWithDate(repo, "feat: update screen and icon", "2026-12-21T00:00:00Z");

    const issueKey = "DIFF-31";
    initFeatureList({
      repo,
      issueKey,
      qaMissingConfirmed: false,
      items: [
        { category: "functional", source: "qa", description: "Render updated screen value", steps: ["Open screen -> shows v2"] },
        { category: "ui", source: "ai-supplement", description: "Render updated icon asset", steps: ["Inspect icon -> updated asset"] },
      ],
    });

    // Fake adb for deterministic runtime-e2e execution
    const fakeAdbPath = path.join(fakeBinDir, "adb");
    fs.writeFileSync(
      fakeAdbPath,
      `#!/bin/sh
if [ "$1" = "devices" ]; then
  echo "List of devices attached"
  echo "emulator-5554\tdevice"
  exit 0
fi
if [ "$1" = "logcat" ]; then
  echo "12-21 01:00:00.000 I/ActivityTaskManager: Displayed com.acme.diff/.MainActivity"
  exit 0
fi
if [ "$1" = "shell" ] && [ "$2" = "uiautomator" ]; then
  echo "UI hierchary dumped to: /sdcard/sf_uidump.xml"
  exit 0
fi
if [ "$1" = "shell" ] && [ "$2" = "cat" ]; then
  echo '<hierarchy><node text="Screen v2" content-desc="Updated icon" /></hierarchy>'
  exit 0
fi
exit 0
`,
      { mode: 0o755 }
    );

    const counterFile = path.join(fakeBinDir, "build-counter.txt");
    const counterScript = path.join(fakeBinDir, "bump-counter.mjs");
    fs.writeFileSync(
      counterScript,
      `import fs from "node:fs";
const f = process.argv[2];
const prev = fs.existsSync(f) ? Number(fs.readFileSync(f, "utf8").trim() || "0") : 0;
fs.writeFileSync(f, String(prev + 1), "utf8");
`,
      "utf8"
    );
    const readCount = () => (fs.existsSync(counterFile) ? Number(fs.readFileSync(counterFile, "utf8").trim() || "0") : 0);

    const env = {
      ...process.env,
      AGENT_WORKFLOW_HOME: wfHome,
      PATH: fakeBinDir + path.delimiter + process.env.PATH,
    };

    const runBuildTest = (idx) => {
      const res = spawnSync(
        process.execPath,
        [
          verifyGateScript,
          "--kind",
          "build-test",
          "--repo",
          repo,
          "--issue",
          issueKey,
          "--base",
          "main",
          "--index",
          String(idx),
          "--",
          process.execPath,
          counterScript,
          counterFile,
        ],
        { encoding: "utf8", env }
      );
      assert.equal(res.status, 0, res.stderr || res.stdout);
      return JSON.parse(res.stdout);
    };

    // 1. Same-fingerprint build-test command deduplication across --index 1 and --index 2
    const bt1 = runBuildTest(1);
    assert.equal(readCount(), 1);
    assert.equal(bt1.reusedCachedRun, false);

    const bt2 = runBuildTest(2);
    assert.equal(readCount(), 1, "Identical build-test command on same diff fingerprint must reuse cached run");
    assert.equal(bt2.reusedCachedRun, true);

    for (const idx of ["1", "2"]) {
      const passRes = spawnSync(
        process.execPath,
        [featureListScript, "--mode=pass", "--repo", repo, "--issue", issueKey, "--base", "main", "--index", idx],
        { encoding: "utf8", env }
      );
      assert.equal(passRes.status, 0, passRes.stderr || passRes.stdout);
    }

    // 2. Dirty uncommitted 1-line edit must NOT falsely match committedDiffFingerprint
    fs.writeFileSync(
      path.join(repo, "app/src/test/ScreenTest.kt"),
      "package com.acme.diff\nclass ScreenTest { fun ok() = Screen().v() == 2 /* dirty */ }\n",
      "utf8"
    );
    const btDirty = runBuildTest(1);
    assert.equal(readCount(), 2, "Uncommitted working-tree edit must invalidate build-test cache and re-execute");
    assert.equal(btDirty.reusedCachedRun, false);

    // Restore clean committed state and re-establish fresh build-test for items #1 and #2
    execSync("git checkout -- app/src/test/ScreenTest.kt", { cwd: repo, stdio: "ignore" });
    runBuildTest(1);
    runBuildTest(2);

    // 3. Record green runtime_e2e_evidence.json (items #1 and #2), dual_gate_report.json + PASS_WITH_NOTES, Spec: PASS, Standards: FAIL
    for (const idx of ["1", "2"]) {
      const e2eRes = spawnSync(
        process.execPath,
        [
          verifyGateScript,
          "--kind",
          "runtime-e2e",
          "--repo",
          repo,
          "--issue",
          issueKey,
          "--base",
          "main",
          "--index",
          idx,
          "--expect-text",
          "Screen v2",
        ],
        { encoding: "utf8", env }
      );
      assert.equal(e2eRes.status, 0, e2eRes.stderr || e2eRes.stdout);
    }

    const figmaDir = path.join(repo, ".audit", issueKey, "figma-31-1");
    fs.mkdirSync(figmaDir, { recursive: true });
    fs.writeFileSync(path.join(figmaDir, "ground_truth.png"), Buffer.from([137, 80, 78, 71, 0, 0, 0, 1]));
    const reportPayload = {
      schemaVersion: 1,
      verdict: "FAIL",
      totalFail: 1,
      counts: {
        snapshotSource: 0,
        viewportAspect: 0,
        customNonText: 0,
        repoComponents: 1,
        textContract: 0,
        nonTextTiles: 0,
      },
      diffFingerprint: computeRepoDiffFingerprint(repo, "main", { committedOnly: false }),
      threeDotPatchFingerprint: computeThreeDotPatchFingerprint(repo, "main", { committedOnly: false }),
      committedDiffFingerprint: computeRepoDiffFingerprint(repo, "main", { committedOnly: true }),
      committedThreeDotFingerprint: computeThreeDotPatchFingerprint(repo, "main", { committedOnly: true }),
      productionDiffFingerprint: computeProductionDiffFingerprint(repo, "main", { committedOnly: false }),
      productionThreeDotFingerprint: computeProductionThreeDotFingerprint(repo, "main", { committedOnly: false }),
      committedProductionDiffFingerprint: computeProductionDiffFingerprint(repo, "main", { committedOnly: true }),
      committedProductionThreeDotFingerprint: computeProductionThreeDotFingerprint(repo, "main", { committedOnly: true }),
      failures: [
        {
          gate: "registered_component",
          id: "c1",
          label: "LockedButton",
          px: 85,
          ssim: 0.78,
          diagnostics: ["Minor locked design-system glyph kerning delta"],
        },
      ],
    };
    fs.writeFileSync(path.join(figmaDir, "dual_gate_report.json"), JSON.stringify(reportPayload, null, 2) + "\n", "utf8");
    const figmaSignoff = recordFigmaReviewVerdict({
      repo,
      issueKey,
      figmaDir,
      verdict: "PASS_WITH_NOTES",
      summary: "Residual diff is strictly inside locked design-system button component",
      base: "main",
    });
    assert.equal(figmaSignoff.ok, true);

    recordReviewVerdict({
      repo,
      issueKey,
      reviewer: "spec",
      verdict: "PASS",
      summary: "All screen and icon requirements verified against spec",
      base: "main",
    });
    recordReviewVerdict({
      repo,
      issueKey,
      reviewer: "standards",
      verdict: "FAIL",
      summary: "ScreenTest should use repository test helper naming",
      base: "main",
    });

    // 4. Modify ONLY test files (tracked + new untracked) and commit
    fs.writeFileSync(
      path.join(repo, "app/src/test/ScreenTest.kt"),
      "package com.acme.diff\nclass ScreenTest { fun verifiesScreenVersionTwo() = Screen().v() == 2 }\n",
      "utf8"
    );
    fs.writeFileSync(
      path.join(repo, "app/src/test/NewHelperTest.kt"),
      "package com.acme.diff\nclass NewHelperTest { fun helperWorks() = true }\n",
      "utf8"
    );
    commitWithDate(repo, "test: align ScreenTest with repo conventions", "2026-12-22T00:00:00Z");

    const afterTestEdit = verifyFeatureList({
      repo,
      issueKey,
      requireReviewSignoff: true,
      base: "main",
      enforceCliGates: true,
    });
    assert.equal(afterTestEdit.ok, false);
    const testEditViolations = afterTestEdit.violations.join("\n");
    assert.match(testEditViolations, /\[BUILD_TEST_STALE_DIFF\]/);
    assert.match(testEditViolations, /\[REVIEW_SIGNOFF_STALE_DIFF\]/);
    assert.match(testEditViolations, /Standards-Reviewer/);
    assert.match(testEditViolations, /Spec-Reviewer PASS remains fresh/);
    assert.equal(testEditViolations.includes("[CLIENT_RUNTIME_E2E_STALE_DIFF]"), false);
    assert.equal(testEditViolations.includes("[FIGMA_DUAL_GATE_STALE_DIFF]"), false);

    // Re-run ONLY build-test (--index 1 & --index 2, spawning command once!) and Standards-Reviewer PASS
    const countBeforeTestOnlyReverify = readCount();
    const btRe1 = runBuildTest(1);
    const btRe2 = runBuildTest(2);
    assert.equal(readCount(), countBeforeTestOnlyReverify + 1, "Build-test should spawn only once across indices 1 and 2");
    assert.equal(btRe1.reusedCachedRun, false);
    assert.equal(btRe2.reusedCachedRun, true);

    recordReviewVerdict({
      repo,
      issueKey,
      reviewer: "standards",
      verdict: "PASS",
      summary: "ScreenTest and NewHelperTest follow repository sibling test conventions",
      base: "main",
    });

    const afterTestOnlyReverify = verifyFeatureList({
      repo,
      issueKey,
      requireReviewSignoff: true,
      base: "main",
      enforceCliGates: true,
    });
    assert.equal(
      afterTestOnlyReverify.ok,
      true,
      `Expected ok: true after test-only differential re-verification, got: ${afterTestOnlyReverify.violations.join("; ")}`
    );

    // 5. Modify 1 byte of production drawable asset `icon.png` -> ALL 4 gates must invalidate immediately!
    fs.writeFileSync(path.join(repo, "app/src/main/res/drawable/icon.png"), Buffer.from([137, 80, 78, 71, 1, 2, 3, 6]));
    commitWithDate(repo, "chore: tweak production icon byte", "2026-12-23T00:00:00Z");

    const afterAssetEdit = verifyFeatureList({
      repo,
      issueKey,
      requireReviewSignoff: true,
      base: "main",
      enforceCliGates: true,
    });
    assert.equal(afterAssetEdit.ok, false);
    const assetViolations = afterAssetEdit.violations.join("\n");
    assert.match(assetViolations, /\[BUILD_TEST_STALE_DIFF\]/);
    assert.match(assetViolations, /\[CLIENT_RUNTIME_E2E_STALE_DIFF\]/);
    assert.match(assetViolations, /\[FIGMA_DUAL_GATE_STALE_DIFF\]/);
    assert.match(assetViolations, /\[REVIEW_SIGNOFF_STALE_DIFF\].*Spec-Reviewer and Standards-Reviewer/);

    // 6. Skill ordering & lockstep assertions
    const superflowSkillMd = fs.readFileSync(path.join(WORKFLOW_ROOT, "skills/spec-superflow/SKILL.md"), "utf8");
    const superflowAgentMd = fs.readFileSync(path.join(WORKFLOW_ROOT, "agents/spec-superflow.agent.md"), "utf8");
    const step5Idx = superflowSkillMd.indexOf("### 5.");
    assert.ok(step5Idx >= 0);
    const noCommentsIdx = superflowSkillMd.indexOf("sf-no-comments", step5Idx);
    const buildTestIdx = superflowSkillMd.indexOf("verify-gate.mjs --kind build-test", step5Idx);
    assert.ok(noCommentsIdx > step5Idx, "sf-no-comments must appear in Step 5");
    assert.ok(buildTestIdx > noCommentsIdx, "sf-no-comments must appear before verify-gate.mjs --kind build-test in Step 5");

    const marker = "## Non-Negotiable Principles";
    assert.equal(
      superflowSkillMd.slice(superflowSkillMd.indexOf(marker)),
      superflowAgentMd.slice(superflowAgentMd.indexOf(marker)),
      "spec-superflow/SKILL.md and spec-superflow.agent.md must remain 100% byte-identical from ## Non-Negotiable Principles onward"
    );
  } finally {
    if (prevWf === undefined) delete process.env.AGENT_WORKFLOW_HOME;
    else process.env.AGENT_WORKFLOW_HOME = prevWf;
    fs.rmSync(repo, { recursive: true, force: true });
    fs.rmSync(wfHome, { recursive: true, force: true });
    fs.rmSync(fakeBinDir, { recursive: true, force: true });
  }
});
