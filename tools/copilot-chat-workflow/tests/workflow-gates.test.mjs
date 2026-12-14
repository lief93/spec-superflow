import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execSync, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

import { pickGoldenReferences } from "../scripts/pick-golden-refs.mjs";
import { runPostImplGate, runTestSignatureGuard } from "../scripts/signature-and-quality-gate.mjs";
import { runFinalDiffAudit } from "../scripts/final-diff-audit.mjs";
import http from "node:http";
import { computeWorkspaceRunRoot, advanceBatchQueue } from "../scripts/jira-fetch.mjs";
import {
  parseGitHubRemote,
  resolveGitHubApiBase,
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
const GATE_SCRIPT = path.join(WORKFLOW_ROOT, "scripts", "signature-and-quality-gate.mjs");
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

test("1. pick-golden-refs ranks <6m (prod + test) pairs first and denylists >18m legacy files", () => {
  const repo = makeTempGitRepo();
  try {
    fs.mkdirSync(path.join(repo, "src/main/payment"), { recursive: true });
    fs.mkdirSync(path.join(repo, "src/test/payment"), { recursive: true });

    // 25 months ago legacy God manager (over 405 lines)
    const legacyLines = [
      "package com.app.payment",
      "class LegacyPaymentManager {",
      "  fun oldUntouchedMonster(token: String?): Boolean {",
      "    if (token != null) {",
    ];
    for (let i = 1; i <= 402; i++) legacyLines.push(`      val step${i} = ${i}`);
    legacyLines.push("      return true", "    }", "    return false", "  }", "}");

    fs.writeFileSync(path.join(repo, "src/main/payment/LegacyPaymentManager.kt"), legacyLines.join("\n"));
    commitWithDate(repo, "legacy: initial manager", "2023-08-01T10:00:00Z");

    // 20 days ago modern Hilt ViewModel + companion MockK/Turbine unit test
    fs.writeFileSync(
      path.join(repo, "src/main/payment/ModernQuotaViewModel.kt"),
      [
        "package com.app.payment",
        "import kotlinx.coroutines.flow.MutableStateFlow",
        "import kotlinx.coroutines.flow.StateFlow",
        "@HiltViewModel",
        "class ModernQuotaViewModel @Inject constructor(private val repo: QuotaRepository) {",
        "  fun checkLimit(amount: Long): Boolean = repo.maxDaily() >= amount",
        "}",
      ].join("\n")
    );
    fs.writeFileSync(
      path.join(repo, "src/main/payment/PaymentModuleWiring.kt"),
      [
        "package com.app.payment",
        "object PaymentModuleWiring {",
        "  fun provide(repo: QuotaRepository) = ModernQuotaViewModel(repo)",
        "}",
      ].join("\n")
    );
    fs.writeFileSync(
      path.join(repo, "src/test/payment/ModernQuotaViewModelTest.kt"),
      [
        "package com.app.payment",
        "import io.mockk.mockk",
        "import org.junit.jupiter.api.Test",
        "class ModernQuotaViewModelTest {",
        "  @Test fun `allows within daily limit`() {",
        "    val vm = ModernQuotaViewModel(mockk())",
        "  }",
        "}",
      ].join("\n")
    );
    commitWithDate(repo, "feat(payment): add modern quota vm", "2026-11-20T10:00:00Z");

    const res = pickGoldenReferences({ repo, target: "src/main/payment", months: 6, legacyMonths: 18, top: 2 });
    assert.equal(res.ok, true);
    assert.equal(res.goldenReferences[0].productionFile, "src/main/payment/ModernQuotaViewModel.kt");
    assert.equal(res.goldenReferences[0].companionTestFile, "src/test/payment/ModernQuotaViewModelTest.kt");
    assert.equal(res.legacyDenylist.length, 1);
    assert.equal(res.legacyDenylist[0].file, "src/main/payment/LegacyPaymentManager.kt");

    // Verify 100% language-agnostic discovery on Python (`test_*.py`) and Go (`*_test.go`)!
    fs.mkdirSync(path.join(repo, "services/billing/tests"), { recursive: true });
    fs.writeFileSync(path.join(repo, "services/billing/invoice.py"), "def calc_total(x):\n    return x\n");
    fs.writeFileSync(path.join(repo, "services/billing/tests/test_invoice.py"), "def test_calc_total():\n    assert True\n");
    fs.mkdirSync(path.join(repo, "pkg/ledger"), { recursive: true });
    fs.writeFileSync(path.join(repo, "pkg/ledger/entry.go"), "package ledger\nfunc Post() bool { return true }\n");
    fs.writeFileSync(path.join(repo, "pkg/ledger/entry_test.go"), "package ledger\nimport \"testing\"\nfunc TestPost(t *testing.T) {}\n");
    commitWithDate(repo, "feat: add python and go modules", "2026-11-25T10:00:00Z");

    const pyRefs = pickGoldenReferences({ repo, target: "services/billing", months: 6, legacyMonths: 18, top: 2 });
    assert.equal(pyRefs.goldenReferences[0].productionFile, "services/billing/invoice.py");
    assert.equal(pyRefs.goldenReferences[0].companionTestFile, "services/billing/tests/test_invoice.py");

    const goRefs = pickGoldenReferences({ repo, target: "pkg/ledger", months: 6, legacyMonths: 18, top: 2 });
    assert.equal(goRefs.goldenReferences[0].productionFile, "pkg/ledger/entry.go");
    assert.equal(goRefs.goldenReferences[0].companionTestFile, "pkg/ledger/entry_test.go");
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test("2. post-impl gate allows cohesive additions to >400-line legacy files without false-positive bloat blocks, rejects debug/backdoor markers, and locks production files via SHA-256", async () => {
  const repo = makeTempGitRepo();
  const runRoot = computeWorkspaceRunRoot(repo);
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

    // 1. Test-only backdoor / debug probe on new `+` lines is rejected cleanly
    fs.writeFileSync(
      legacyFile,
      legacyLines
        .slice(0, -1)
        .concat(["  @VisibleForTesting fun exposeSecret() = 1", '  val probe = "[DEBUG-123]"', "}"])
        .join("\n")
    );
    const failRes = await runPostImplGate({ repo, base: "HEAD", issue: "PROJ-101" });
    assert.equal(failRes.ok, false);
    assert.match(failRes.violations.join("\n"), /\[Test Backdoor Forbidden\]/);
    assert.match(failRes.violations.join("\n"), /\[Debug Probe Leftover\]/);

    // 2. Cohesive +50-line addition inside a >400-line file is ALLOWED (0 false-positive line-count/param blocks!)
    const cohesiveAddition = ["  fun handleNewAction(a: Int, b: Int, c: Int, d: Int, e: Int): Int {"];
    for (let k = 1; k <= 48; k++) cohesiveAddition.push(`    val step${k} = a + b + c + d + e + ${k}`);
    cohesiveAddition.push("    return a", "  }", "}");
    const updatedLegacy = legacyLines.slice(0, -1).concat(cohesiveAddition).join("\n");
    fs.writeFileSync(legacyFile, updatedLegacy);

    const passRes = await runPostImplGate({ repo, base: "HEAD", issue: "PROJ-101" });
    assert.equal(passRes.ok, true);
    assert.equal(passRes.phase, "TEST_AUTHORING_LOCKED");

    // 3. Verify Native VS Code PreToolUse Hook blocks ANY production file edit during TEST_AUTHORING!
    const hookDeny = spawnSync(process.execPath, [GATE_SCRIPT, "--mode=vscode-hook"], {
      cwd: repo,
      encoding: "utf8",
      input: JSON.stringify({
        hook_event_name: "PreToolUse",
        cwd: repo,
        tool_name: "create_file",
        tool_input: {
          filePath: "src/main/payment/LegacyPaymentManager.kt",
          content: "// tampered",
        },
      }),
    });
    assert.equal(hookDeny.status, 0);
    const denyJson = JSON.parse(hookDeny.stdout.trim());
    assert.equal(denyJson.hookSpecificOutput.permissionDecision, "deny");
    assert.match(denyJson.hookSpecificOutput.permissionDecisionReason, /\[Production File Frozen in Test Phase\]/);

    // Terminal side-door `sed -i` is also denied by PreToolUse hook!
    const shellDeny = spawnSync(process.execPath, [GATE_SCRIPT, "--mode=vscode-hook"], {
      cwd: repo,
      encoding: "utf8",
      input: JSON.stringify({
        hook_event_name: "PreToolUse",
        cwd: repo,
        tool_name: "run_in_terminal",
        tool_input: { command: "sed -i '' 's/handleNewAction/hack/' src/main/payment/LegacyPaymentManager.kt" },
      }),
    });
    const shellDenyJson = JSON.parse(shellDeny.stdout.trim());
    assert.equal(shellDenyJson.hookSpecificOutput.permissionDecision, "deny");

    // Test files ARE allowed during TEST_AUTHORING!
    const testAllow = spawnSync(process.execPath, [GATE_SCRIPT, "--mode=vscode-hook"], {
      cwd: repo,
      encoding: "utf8",
      input: JSON.stringify({
        hook_event_name: "PreToolUse",
        cwd: repo,
        tool_name: "create_file",
        tool_input: {
          filePath: "src/test/payment/LegacyPaymentManagerTest.kt",
          content: "class LegacyPaymentManagerTest",
        },
      }),
    });
    assert.equal(testAllow.stdout.trim(), "");
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
    fs.rmSync(runRoot, { recursive: true, force: true });
  }
});

test("3. Language-agnostic SHA-256 production freeze protects Python, Go, Rust, Swift, and TypeScript identically and restores exact uncommitted Stage 3a bytes", async () => {
  const repo = makeTempGitRepo();
  const runRoot = computeWorkspaceRunRoot(repo);
  try {
    fs.mkdirSync(path.join(repo, "app/services"), { recursive: true });
    fs.mkdirSync(path.join(repo, "pkg/engine"), { recursive: true });
    fs.mkdirSync(path.join(repo, "crates/core/src"), { recursive: true });
    fs.mkdirSync(path.join(repo, "tests"), { recursive: true });

    fs.writeFileSync(path.join(repo, "app/services/payout.py"), "class PayoutService:\n    def __init__(self, repo):\n        self.repo = repo\n");
    fs.writeFileSync(path.join(repo, "pkg/engine/router.go"), "package engine\ntype Router struct{}\n");
    fs.writeFileSync(path.join(repo, "crates/core/src/lib.rs"), "pub struct Ledger { pub limit: i64 }\n");
    commitWithDate(repo, "init polyglot repo", "2026-10-01T10:00:00Z");

    // Stage 3a modifies Python and Rust production files (uncommitted!) and locks Stage 3b
    const stage3aPy = "class PayoutService:\n    def __init__(self, repo):\n        self.repo = repo\n    def send(self, cents):\n        return cents > 0\n";
    fs.writeFileSync(path.join(repo, "app/services/payout.py"), stage3aPy);
    const lockRes = await runPostImplGate({ repo, base: "HEAD", issue: "POLY-1" });
    assert.equal(lockRes.ok, true);

    // Stage 3b attempts to mutate Python ctor, delete Go file, create rogue Rust file, AND write legitimate `tests/test_payout.py`
    fs.writeFileSync(
      path.join(repo, "app/services/payout.py"),
      "class PayoutService:\n    def __init__(self, repo, fake_clock=None):\n        self.repo = repo\n"
    );
    fs.unlinkSync(path.join(repo, "pkg/engine/router.go"));
    fs.writeFileSync(path.join(repo, "crates/core/src/backdoor.rs"), "pub fn test_hook() {}\n");
    fs.writeFileSync(path.join(repo, "tests/test_payout.py"), "def test_send():\n    assert True\n");

    const guardCheck = await runTestSignatureGuard({ repo, restore: true });
    assert.equal(guardCheck.ok, false);
    assert.equal(guardCheck.violations.length, 3);
    assert.equal(guardCheck.restoredFiles.length, 3);

    // Verify exact uncommitted Stage 3a Python bytes restored, Go file restored, rogue Rust file deleted, and legitimate test preserved!
    assert.equal(fs.readFileSync(path.join(repo, "app/services/payout.py"), "utf8"), stage3aPy);
    assert.ok(fs.existsSync(path.join(repo, "pkg/engine/router.go")));
    assert.ok(!fs.existsSync(path.join(repo, "crates/core/src/backdoor.rs")));
    assert.ok(fs.existsSync(path.join(repo, "tests/test_payout.py")));

    const afterRestore = await runTestSignatureGuard({ repo, restore: false });
    assert.equal(afterRestore.ok, true);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
    fs.rmSync(runRoot, { recursive: true, force: true });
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

test("5. install.mjs installs all agents, skills, and language-agnostic scripts (zero WASM binaries) and supports --uninstall", () => {
  const tempHomeCopilot = fs.mkdtempSync(path.join(os.tmpdir(), "ewf-install-test-"));
  try {
    const out = execSync(`node "${INSTALL_SCRIPT}" --target "${tempHomeCopilot}"`, { encoding: "utf8" });
    const parsed = JSON.parse(out);
    assert.equal(parsed.ok, true);
    assert.ok(parsed.agents.length >= 9);
    assert.ok(parsed.agents.includes("spec-superflow.agent.md"));
    assert.ok(parsed.skills.includes("spec-superflow"));
    assert.ok(parsed.skills.includes("legacy-oop-discipline"));
    assert.ok(parsed.skills.includes("bug-scientific-loop"));
    assert.ok(parsed.skills.includes("figma-to-ui"));
    assert.ok(fs.existsSync(path.join(tempHomeCopilot, "hooks/workflow-guards.json")));
    assert.ok(!fs.existsSync(path.join(tempHomeCopilot, "scripts/grammars")));
    assert.ok(!fs.existsSync(path.join(tempHomeCopilot, "scripts/ast-engine.mjs")));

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
      execSync("git init --bare", { cwd: bareRemote, stdio: "ignore" });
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
      const bareFiles = execSync("git ls-tree --name-only refs/heads/pr-assets/feat-proj-909", {
        cwd: bareRemote,
        encoding: "utf8",
      }).trim();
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
    const subStart = spawnSync(process.execPath, [GATE_SCRIPT, "--mode=vscode-hook"], {
      cwd: repo,
      env: hookEnv,
      encoding: "utf8",
      input: JSON.stringify({ hook_event_name: "SubagentStart", cwd: repo, session_id: "vs-1" }),
    });
    const subStartJson = JSON.parse(subStart.stdout.trim());
    assert.equal(subStartJson.hookSpecificOutput.hookEventName, "SubagentStart");
    assert.match(subStartJson.hookSpecificOutput.additionalContext, /sync_confluence_strings\.sh/);

    // 5. VS Code PreToolUse Hook (Timing 3a): Physically DENIES hand-editing strings.xml!
    const preStrings = spawnSync(process.execPath, [GATE_SCRIPT, "--mode=vscode-hook"], {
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
    const postRead = spawnSync(process.execPath, [GATE_SCRIPT, "--mode=vscode-hook"], {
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
    const stopBlocked = spawnSync(process.execPath, [GATE_SCRIPT, "--mode=vscode-hook"], {
      cwd: repo,
      env: hookEnv,
      encoding: "utf8",
      input: JSON.stringify({ hook_event_name: "Stop", cwd: repo, session_id: "vs-stop-1" }),
    });
    const stopBlockedJson = JSON.parse(stopBlocked.stdout.trim());
    assert.equal(stopBlockedJson.hookSpecificOutput.decision, "block");
    assert.match(stopBlockedJson.hookSpecificOutput.reason, /MEMORY_COMPANION_REQUIRED: screen-requires-test/);

    fs.writeFileSync(path.join(repo, "app/src/test/java/ui/PayScreenTest.kt"), "package ui\nclass PayScreenTest\n");
    const stopAllowed = spawnSync(process.execPath, [GATE_SCRIPT, "--mode=vscode-hook"], {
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
