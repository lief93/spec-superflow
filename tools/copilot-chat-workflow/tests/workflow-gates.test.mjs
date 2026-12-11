import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execSync, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

import { pickGoldenReferences } from "../scripts/pick-golden-refs.mjs";
import { extractSignatureContract, diffSignatureContracts } from "../scripts/ast-engine.mjs";
import { runPostImplGate, runTestSignatureGuard } from "../scripts/signature-and-quality-gate.mjs";
import { runFinalDiffAudit } from "../scripts/final-diff-audit.mjs";
import { computeWorkspaceRunRoot } from "../scripts/jira-fetch.mjs";
import { parseGitHubRemote, resolveGitHubApiBase, publishPullRequest } from "../scripts/open-pr.mjs";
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
    assert.ok(res.goldenReferences[0].conventions.includes("@HiltViewModel"));
    assert.ok(res.goldenReferences[0].conventions.includes("MockK"));
    assert.equal(res.legacyDenylist.length, 1);
    assert.equal(res.legacyDenylist[0].file, "src/main/payment/LegacyPaymentManager.kt");
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test("2. post-impl gate rejects >400-line God-class bloat, >40-line God-method, >3 nesting, >8 complexity, >4 params, then passes Sprout Class", async () => {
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

    // Fault Injection: dump a 45-line procedural God method with 5 params, 4-deep nesting, complexity > 8 directly into the >400-line legacy class!
    const badMethod = [
      "  fun handleEverything(a: Int, b: Int, c: Int, d: Int, e: Int): Int {",
      "    var total = 0",
      "    if (a > 0 && b > 0) {",
      "      if (c > 0 || d > 0) {",
      "        for (i in 0..a) {",
      "          if (e > 10 && i % 2 == 0 || a == 99) {",
      "            total += 1",
      "          }",
      "        }",
      "      }",
      "    }",
    ];
    for (let k = 1; k <= 34; k++) badMethod.push(`    total += ${k}`);
    badMethod.push("    return total", "  }", "}");

    const bloated = legacyLines.slice(0, -1).concat(badMethod).join("\n");
    fs.writeFileSync(legacyFile, bloated);

    const failRes = await runPostImplGate({ repo, base: "HEAD", issue: "PROJ-101" });
    assert.equal(failRes.ok, false);
    const joined = failRes.violations.join("\n");
    assert.match(joined, /\[God-Class Anti-Bloat \/ Sprout Class Required\]/);
    assert.match(joined, /\[God-Method Line Limit\]/);
    assert.match(joined, /\[Deep Nesting Smell\]/);
    assert.match(joined, /\[High Cyclomatic Complexity\]/);
    assert.match(joined, /\[Data Clump Parameter Limit\]/);
    // Crucially: untouched existingBigMethod was NOT flagged!
    assert.doesNotMatch(joined, /existingBigMethod/);

    // Fix via Sprout Class: create cohesive QuotaPolicy.kt + 2-line delegation in LegacyPaymentManager.kt
    const cleanLegacy = legacyLines
      .slice(0, -1)
      .concat([
        "  private val quotaPolicy = CrossBorderQuotaPolicy()",
        "  fun canTransfer(amountCents: Long): Boolean = quotaPolicy.isAllowed(amountCents)",
        "}",
      ])
      .join("\n");
    fs.writeFileSync(legacyFile, cleanLegacy);
    fs.writeFileSync(
      path.join(repo, "src/main/payment/CrossBorderQuotaPolicy.kt"),
      [
        "package com.app.payment",
        "internal class CrossBorderQuotaPolicy(private val dailyMaxCents: Long = 500_000L) {",
        "  fun isAllowed(amountCents: Long): Boolean = amountCents in 1..dailyMaxCents",
        "}",
      ].join("\n")
    );

    const passRes = await runPostImplGate({ repo, base: "HEAD", issue: "PROJ-101" });
    assert.equal(passRes.ok, true);
    assert.equal(passRes.phase, "TEST_AUTHORING_LOCKED");

    // Verify 0 workflow pollution files inside git repository
    const untracked = execSync("git ls-files --others --exclude-standard", { cwd: repo, encoding: "utf8" });
    assert.equal(untracked.trim(), "src/main/payment/CrossBorderQuotaPolicy.kt");

    // 3. Verify Native VS Code PreToolUse Hook blocks constructor mutation during TEST_AUTHORING!
    const mutatedContent = [
      "package com.app.payment",
      "internal class CrossBorderQuotaPolicy(private val dailyMaxCents: Long = 500_000L, private val clock: Any = Any()) {",
      "  fun isAllowed(amountCents: Long): Boolean = amountCents in 1..dailyMaxCents",
      "}",
    ].join("\n");

    const hookDeny = spawnSync(
      process.execPath,
      [GATE_SCRIPT, "--mode=vscode-hook"],
      {
        cwd: repo,
        encoding: "utf8",
        input: JSON.stringify({
          hook_event_name: "PreToolUse",
          cwd: repo,
          tool_name: "create_file",
          tool_input: {
            filePath: "src/main/payment/CrossBorderQuotaPolicy.kt",
            content: mutatedContent,
          },
        }),
      }
    );
    assert.equal(hookDeny.status, 0);
    const denyJson = JSON.parse(hookDeny.stdout.trim());
    assert.equal(denyJson.hookSpecificOutput.permissionDecision, "deny");
    assert.match(denyJson.hookSpecificOutput.permissionDecisionReason, /\[Constructor Frozen\]/);

    // Also verify terminal side-door `sed -i` is denied by PreToolUse hook!
    const shellDeny = spawnSync(
      process.execPath,
      [GATE_SCRIPT, "--mode=vscode-hook"],
      {
        cwd: repo,
        encoding: "utf8",
        input: JSON.stringify({
          hook_event_name: "PreToolUse",
          cwd: repo,
          tool_name: "run_in_terminal",
          tool_input: { command: "sed -i '' 's/dailyMaxCents/hack/' src/main/payment/CrossBorderQuotaPolicy.kt" },
        }),
      }
    );
    const shellDenyJson = JSON.parse(shellDeny.stdout.trim());
    assert.equal(shellDenyJson.hookSpecificOutput.permissionDecision, "deny");

    // Verify legitimate escape hatch: adding a stateless `internal fun` helper WITHOUT touching constructors is ALLOWED!
    const withInternalPureFn = [
      "package com.app.payment",
      "internal class CrossBorderQuotaPolicy(private val dailyMaxCents: Long = 500_000L) {",
      "  fun isAllowed(amountCents: Long): Boolean = isWithinRange(amountCents, dailyMaxCents)",
      "}",
      "internal fun isWithinRange(amount: Long, max: Long): Boolean = amount in 1..max",
    ].join("\n");
    fs.writeFileSync(path.join(repo, "src/main/payment/CrossBorderQuotaPolicy.kt"), withInternalPureFn);

    const guardPass = await runTestSignatureGuard({ repo, issue: "PROJ-101", restore: false });
    assert.equal(guardPass.ok, true);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
    fs.rmSync(runRoot, { recursive: true, force: true });
  }
});

test("3. Multi-language AST constructor freeze catches Swift init, Java package-private ctor, and TypeScript ctor pollution", async () => {
  // Swift: adding internal `init(repo: Repo, clock: Clock)` must be caught!
  const swiftOld = await extractSignatureContract(
    "OrderVm.swift",
    "public final class OrderVm {\n  public init(repo: Repo) {}\n  public func submit() -> Bool { return true }\n}"
  );
  const swiftBad = await extractSignatureContract(
    "OrderVm.swift",
    "public final class OrderVm {\n  public init(repo: Repo) {}\n  init(repo: Repo, clock: Clock) {}\n  public func submit() -> Bool { return true }\n}"
  );
  const swiftCleanPure = await extractSignatureContract(
    "OrderVm.swift",
    "public final class OrderVm {\n  public init(repo: Repo) {}\n  public func submit() -> Bool { return calcValid() }\n}\nfunc calcValid() -> Bool { return true }"
  );
  assert.ok(diffSignatureContracts(swiftOld, swiftBad, "OrderVm.swift").some((v) => v.includes("[Constructor Frozen]")));
  assert.equal(diffSignatureContracts(swiftOld, swiftCleanPure, "OrderVm.swift").length, 0);

  // Java: adding overloaded package-private constructor for test must be caught; package-private static helper allowed!
  const javaOld = await extractSignatureContract(
    "OrderSvc.java",
    "public class OrderSvc { public OrderSvc(Repo r) {} public boolean pay(int x) { return true; } }"
  );
  const javaBad = await extractSignatureContract(
    "OrderSvc.java",
    "public class OrderSvc { public OrderSvc(Repo r) {} OrderSvc(Repo r, Helper h) {} public boolean pay(int x) { return true; } }"
  );
  const javaCleanPure = await extractSignatureContract(
    "OrderSvc.java",
    "public class OrderSvc { public OrderSvc(Repo r) {} public boolean pay(int x) { return isPositive(x); } static boolean isPositive(int x) { return x > 0; } }"
  );
  assert.ok(diffSignatureContracts(javaOld, javaBad, "OrderSvc.java").some((v) => v.includes("[Constructor Frozen]")));
  assert.equal(diffSignatureContracts(javaOld, javaCleanPure, "OrderSvc.java").length, 0);

  // TypeScript: adding optional test parameter to constructor caught; non-exported helper function allowed!
  const tsOld = await extractSignatureContract(
    "order.ts",
    "export class OrderSvc { constructor(private readonly repo: Repo) {} pay(n: number): boolean { return n > 0; } }"
  );
  const tsBad = await extractSignatureContract(
    "order.ts",
    "export class OrderSvc { constructor(private readonly repo: Repo, private readonly clock = Date.now) {} pay(n: number): boolean { return n > 0; } }"
  );
  const tsCleanPure = await extractSignatureContract(
    "order.ts",
    "export class OrderSvc { constructor(private readonly repo: Repo) {} pay(n: number): boolean { return checkPositive(n); } }\nfunction checkPositive(n: number) { return n > 0; }"
  );
  assert.ok(diffSignatureContracts(tsOld, tsBad, "order.ts").some((v) => v.includes("[Constructor Frozen]")));
  assert.equal(diffSignatureContracts(tsOld, tsCleanPure, "order.ts").length, 0);
});

test("4. final-diff-audit catches hoisted constructor helpers (even when prod callers updated!), 1-impl interfaces, debug probes, and legacy guard deletions", async () => {
  const repo = makeTempGitRepo();
  try {
    fs.mkdirSync(path.join(repo, "src/main/order"), { recursive: true });
    fs.mkdirSync(path.join(repo, "src/test/order"), { recursive: true });

    fs.writeFileSync(
      path.join(repo, "src/main/order/OrderService.ts"),
      [
        "export class FeeCalculator { compute(x: number) { return x * 0.01; } }",
        "export class OrderService {",
        "  constructor(private readonly api: OrderApi) {}",
        "  submit(amount: number, token: string | null) {",
        "    if (token !== null) {",
        "      return this.api.send(amount);",
        "    }",
        "    return false;",
        "  }",
        "}",
      ].join("\n")
    );
    fs.writeFileSync(
      path.join(repo, "src/main/order/AppModule.ts"),
      "import { OrderService } from './OrderService';\nexport const createOrderService = (api: any) => new OrderService(api);\n"
    );
    commitWithDate(repo, "base commit", "2026-10-01T10:00:00Z");

    // Sneaky AI anti-pattern:
    // 1. Creates 1-impl interface IFeeGateway + FeeGatewayImpl
    // 2. Updates OrderService constructor to take FeeCalculator AND updates AppModule.ts caller to pass `new FeeCalculator()`!
    // 3. Deletes legacy `if (token !== null)` guard
    // 4. Leaves `[DEBUG-9f12]` probe
    fs.writeFileSync(
      path.join(repo, "src/main/order/OrderService.ts"),
      [
        "export interface IFeeGateway { rate(): number; }",
        "export class FeeGatewayImpl implements IFeeGateway { rate() { return 0.01; } }",
        "export class FeeCalculator { compute(x: number) { return x * 0.01; } }",
        "export class OrderService {",
        "  constructor(private readonly api: OrderApi, private readonly feeCalc: FeeCalculator) {}",
        "  submit(amount: number, token: string | null) {",
        '    const tag = "[DEBUG-9f12]";',
        "    return this.api.send(amount + this.feeCalc.compute(amount));",
        "  }",
        "}",
      ].join("\n")
    );
    fs.writeFileSync(
      path.join(repo, "src/main/order/AppModule.ts"),
      "import { OrderService, FeeCalculator } from './OrderService';\nexport const createOrderService = (api: any) => new OrderService(api, new FeeCalculator());\n"
    );
    fs.writeFileSync(
      path.join(repo, "src/test/order/OrderService.test.ts"),
      [
        "import { OrderService, IFeeGateway } from '../../main/order/OrderService';",
        "const fakeGw: IFeeGateway = { rate: () => 0 };",
        "const svc = new OrderService(mockApi, mockFeeCalc);",
      ].join("\n")
    );

    const audit = await runFinalDiffAudit({ repo, base: "main" });
    assert.equal(audit.ok, false);
    const failures = audit.hardFailures.join("\n");
    assert.match(failures, /\[HOISTED_INTERNAL_COLLABORATOR\]/);
    assert.match(failures, /\[SINGLE_IMPL_TEST_INTERFACE\]/);
    assert.match(failures, /\[Debug Probe Leftover\]/);
    assert.equal(audit.legacyDeletionWarnings.length, 1);
    assert.match(audit.legacyDeletionWarnings[0].removedLine, /token !== null/);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test("5. install.mjs installs all 9 agents, 3 skills, hooks, and offline grammars cleanly and supports --uninstall", () => {
  const tempHomeCopilot = fs.mkdtempSync(path.join(os.tmpdir(), "ewf-install-test-"));
  try {
    const out = execSync(`node "${INSTALL_SCRIPT}" --target "${tempHomeCopilot}"`, { encoding: "utf8" });
    const parsed = JSON.parse(out);
    assert.equal(parsed.ok, true);
    assert.equal(parsed.agents.length, 9);
    assert.ok(parsed.skills.includes("legacy-oop-discipline"));
    assert.ok(parsed.skills.includes("bug-scientific-loop"));
    assert.ok(parsed.skills.includes("figma-to-ui"));
    assert.ok(fs.existsSync(path.join(tempHomeCopilot, "hooks/workflow-guards.json")));
    assert.ok(fs.existsSync(path.join(tempHomeCopilot, "scripts/grammars/tree-sitter-kotlin.wasm")));

    execSync(`node "${INSTALL_SCRIPT}" --target "${tempHomeCopilot}" --uninstall`, { encoding: "utf8" });
    assert.ok(!fs.existsSync(path.join(tempHomeCopilot, "agents/jira-pilot.agent.md")));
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
