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
