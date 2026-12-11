#!/usr/bin/env node
/**
 * signature-and-quality-gate.mjs
 * Deterministic AST Signature Freeze & Complexity/Sprout-Class Ratchet Gate.
 *
 * Modes:
 *   --mode=post-impl   : Run after Stage 3a (business implementation). Enforces diff-only OOP
 *                        complexity ratchet (<=40 lines/fn, <=3 nesting, <=8 cyclomatic, <=4 params,
 *                        >400-line legacy file net addition <=30 lines -> Sprout Class), then snapshots
 *                        all production class constructors & public signatures and locks TEST_AUTHORING phase.
 *   --mode=guard-test  : Run during/after Stage 3b (unit test authoring). Verifies 0 mutations to any
 *                        production class constructor or public signature (--restore rolls back tampering).
 *   --mode=unlock      : Marks TEST_AUTHORING complete and transitions state to VERIFICATION.
 *   --mode=vscode-hook : Native VS Code Copilot Chat Hook handler (PreToolUse / PostToolUse / SubagentStop / Stop).
 */
import fs from "node:fs";
import path from "node:path";
import { execSync } from "node:child_process";
import { computeWorkspaceRunRoot } from "./jira-fetch.mjs";
import { isTestFile } from "./pick-golden-refs.mjs";
import {
  isSupportedAstFile,
  extractSignatureContract,
  diffSignatureContracts,
  analyzeFunctionMetrics,
} from "./ast-engine.mjs";
import {
  recallSession,
  recallForPrompt,
  checkFileAccess,
  recallForCompaction,
  auditDiffAgainstMemory,
  extractToolTarget,
  getMemoryLayerDirs,
  markBugRedRequiredIfBugPrompt,
  checkDestructiveCommandOrLock,
  runSingleFileRepoLinter,
  recordBugRedTestResult,
  checkBugRedGateBeforeWrite,
  enforceBugRedPostBashRollback,
  verifyBugRedSatisfiedForCommit,
} from "./memory-engine.mjs";
import { runFinalDiffAudit } from "./final-diff-audit.mjs";

const THRESHOLDS = {
  maxBusinessFnLines: 40,
  maxDeclarativeUiFnLines: 65,
  maxNestingDepth: 3,
  maxCyclomaticComplexity: 8,
  maxBusinessFnParams: 4,
  legacyGodFileThresholdLines: 400,
  legacyGodFileMaxNetAddedLines: 30,
};

function parseArgs(argv) {
  const args = {
    mode: "post-impl",
    repo: process.cwd(),
    base: "HEAD",
    issue: "",
    restore: false,
  };
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith("--mode=")) args.mode = a.split("=")[1];
    else if (a === "--mode" && argv[i + 1]) args.mode = argv[++i];
    else if (a === "--repo" && argv[i + 1]) args.repo = path.resolve(argv[++i]);
    else if (a === "--base" && argv[i + 1]) args.base = argv[++i];
    else if (a === "--issue" && argv[i + 1]) args.issue = argv[++i];
    else if (a === "--restore") args.restore = true;
  }
  return args;
}

function getGitTop(repoDir) {
  try {
    const top = execSync("git rev-parse --show-toplevel", {
      cwd: repoDir,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    return fs.existsSync(top) ? fs.realpathSync(top) : top;
  } catch {
    return fs.existsSync(repoDir) ? fs.realpathSync(repoDir) : repoDir;
  }
}

function realResolve(baseDir, targetPath) {
  const raw = path.resolve(baseDir, targetPath);
  if (fs.existsSync(raw)) return fs.realpathSync(raw);
  const parent = path.dirname(raw);
  if (fs.existsSync(parent)) return path.join(fs.realpathSync(parent), path.basename(raw));
  return raw;
}

function resolveBaseRef(gitTop, requestedBase) {
  for (const candidate of [requestedBase, "HEAD", "main", "master"]) {
    if (!candidate) continue;
    try {
      execSync(`git rev-parse --verify ${candidate}`, { cwd: gitTop, stdio: "ignore" });
      return candidate;
    } catch {}
  }
  return "HEAD";
}

function getFileAtRef(gitTop, ref, relPath) {
  try {
    return execSync(`git show ${ref}:${relPath}`, {
      cwd: gitTop,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    });
  } catch {
    return null;
  }
}

function getChangedFilesWithHunks(gitTop, baseRef) {
  const changed = new Map(); // relPath -> Set of modified new-file line numbers
  let diffOut = "";
  try {
    diffOut = execSync(`git diff -U0 ${baseRef} --`, {
      cwd: gitTop,
      encoding: "utf8",
      maxBuffer: 32 * 1024 * 1024,
      stdio: ["ignore", "pipe", "ignore"],
    });
  } catch {}

  let curFile = null;
  for (const line of diffOut.split(/\r?\n/)) {
    if (line.startsWith("+++ b/")) {
      curFile = line.slice(6).trim();
      if (!changed.has(curFile)) changed.set(curFile, new Set());
    } else if (curFile && line.startsWith("@@ ")) {
      const m = line.match(/\+(\d+)(?:,(\d+))?/);
      if (m) {
        const start = Number(m[1]);
        const count = m[2] !== undefined ? Number(m[2]) : 1;
        const set = changed.get(curFile);
        for (let ln = start; ln < start + Math.max(count, 1); ln++) set.add(ln);
      }
    }
  }

  // Also include untracked new source files!
  try {
    const untracked = execSync("git ls-files --others --exclude-standard", {
      cwd: gitTop,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    });
    for (const rel of untracked.split(/\r?\n/).map((s) => s.trim()).filter(Boolean)) {
      const abs = path.join(gitTop, rel);
      if (fs.existsSync(abs) && fs.statSync(abs).isFile()) {
        const lineCount = fs.readFileSync(abs, "utf8").split(/\r?\n/).length;
        const set = new Set();
        for (let ln = 1; ln <= lineCount; ln++) set.add(ln);
        changed.set(rel, set);
      }
    }
  } catch {}

  return changed;
}

function listAllProductionAstFiles(gitTop) {
  try {
    const tracked = execSync("git ls-files", { cwd: gitTop, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] })
      .split(/\r?\n/)
      .filter(Boolean);
    const untracked = execSync("git ls-files --others --exclude-standard", {
      cwd: gitTop,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    })
      .split(/\r?\n/)
      .filter(Boolean);
    return [...new Set([...tracked, ...untracked])].filter((f) => isSupportedAstFile(f) && !isTestFile(f));
  } catch {
    return [];
  }
}

export async function runPostImplGate({ repo, base = "HEAD", issue = "" }) {
  const gitTop = getGitTop(repo);
  const baseRef = resolveBaseRef(gitTop, base);
  const runRoot = computeWorkspaceRunRoot(gitTop);
  fs.mkdirSync(runRoot, { recursive: true });

  const statePath = path.join(runRoot, "state.json");
  const prevState = fs.existsSync(statePath) ? JSON.parse(fs.readFileSync(statePath, "utf8")) : {};
  const issueKey = issue || prevState.activeIssueKey || "CURRENT";
  const issueDir = path.join(runRoot, issueKey);
  fs.mkdirSync(issueDir, { recursive: true });

  const changedMap = getChangedFilesWithHunks(gitTop, baseRef);
  const violations = [];

  for (const [relPath, touchedLines] of changedMap.entries()) {
    if (!isSupportedAstFile(relPath) || isTestFile(relPath)) continue;
    const abs = path.join(gitTop, relPath);
    if (!fs.existsSync(abs)) continue;
    const newContent = fs.readFileSync(abs, "utf8");
    const oldContent = getFileAtRef(gitTop, baseRef, relPath);

    const newContract = await extractSignatureContract(relPath, newContent);
    const oldContract = oldContent !== null ? await extractSignatureContract(relPath, oldContent) : { backdoors: [] };

    // 1. Check test backdoors added during implementation
    if (newContract && newContract.backdoors.length > (oldContract?.backdoors?.length || 0)) {
      for (const b of newContract.backdoors) {
        violations.push(`[Test Backdoor Forbidden] ${relPath}:${b.line} contains ${b.kind}: ${b.snippet}`);
      }
    }

    // 2. Check Legacy God-Class Anti-Bloat (>400 lines in base -> max +30 net code lines; force Sprout Class!)
    const newMetrics = await analyzeFunctionMetrics(relPath, newContent);
    const oldMetrics = oldContent !== null ? await analyzeFunctionMetrics(relPath, oldContent) : null;
    if (oldMetrics !== null) {
      const netAdded = newMetrics.totalCodeLines - oldMetrics.totalCodeLines;
      if (
        oldMetrics.totalCodeLines > THRESHOLDS.legacyGodFileThresholdLines &&
        netAdded > THRESHOLDS.legacyGodFileMaxNetAddedLines
      ) {
        violations.push(
          `[God-Class Anti-Bloat / Sprout Class Required] ${relPath} already had ${oldMetrics.totalCodeLines} code lines (>${THRESHOLDS.legacyGodFileThresholdLines}) and gained +${netAdded} net code lines (limit +${THRESHOLDS.legacyGodFileMaxNetAddedLines}). Do NOT bloat legacy God classes: extract a cohesive new domain collaborator class (Sprout Class) and delegate to it in 2-3 lines.`
        );
      }
    }

    const findBaselineFn = (fn) => {
      if (!oldMetrics || !Array.isArray(oldMetrics.functions)) return null;
      const sameName = oldMetrics.functions.filter((f) => f.name === fn.name);
      if (sameName.length === 0) return null;
      if (sameName.length === 1) return sameName[0];
      // Disambiguate overloaded functions by closest paramCount & startLine
      sameName.sort(
        (a, b) =>
          Math.abs(a.paramCount - fn.paramCount) * 100 +
          Math.abs(a.startLine - fn.startLine) -
          (Math.abs(b.paramCount - fn.paramCount) * 100 + Math.abs(b.startLine - fn.startLine))
      );
      return sameName[0];
    };

    // 3. Function-level OOP Complexity Ratchet (brand-new functions strict; pre-existing legacy God functions allow <= +8 delegation lines & <= +2 CC)
    for (const fn of newMetrics.functions) {
      let overlapsDiff = false;
      for (let ln = fn.startLine; ln <= fn.endLine; ln++) {
        if (touchedLines.has(ln)) {
          overlapsDiff = true;
          break;
        }
      }
      if (!overlapsDiff) continue;

      const baseFn = findBaselineFn(fn);
      const maxLines = fn.isDeclarativeUi ? THRESHOLDS.maxDeclarativeUiFnLines : THRESHOLDS.maxBusinessFnLines;
      const legacyDeltaCap = fn.isDeclarativeUi ? 14 : 8;
      const effectiveMaxLines =
        baseFn && baseFn.codeLines > maxLines ? baseFn.codeLines + legacyDeltaCap : maxLines;
      if (fn.codeLines > effectiveMaxLines) {
        violations.push(
          `[God-Method Line Limit] ${relPath}:${fn.startLine} function '${fn.name}' has ${fn.codeLines} code lines (max ${effectiveMaxLines}). Split responsibilities into cohesive domain methods/collaborators.`
        );
      }
      const effectiveMaxNesting =
        baseFn && baseFn.maxNestingDepth > THRESHOLDS.maxNestingDepth
          ? baseFn.maxNestingDepth
          : THRESHOLDS.maxNestingDepth;
      if (fn.maxNestingDepth > effectiveMaxNesting) {
        violations.push(
          `[Deep Nesting Smell] ${relPath}:${fn.startLine} function '${fn.name}' reaches control-flow nesting depth ${fn.maxNestingDepth} (max ${effectiveMaxNesting}). Use guard clauses (early return), polymorphism, or state/strategy objects.`
        );
      }
      const effectiveMaxCc =
        baseFn && baseFn.cyclomaticComplexity > THRESHOLDS.maxCyclomaticComplexity
          ? baseFn.cyclomaticComplexity + 2
          : THRESHOLDS.maxCyclomaticComplexity;
      if (fn.cyclomaticComplexity > effectiveMaxCc) {
        violations.push(
          `[High Cyclomatic Complexity] ${relPath}:${fn.startLine} function '${fn.name}' has cyclomatic complexity ${fn.cyclomaticComplexity} (max ${effectiveMaxCc}). Replace sprawling if/switch chains with domain state machine, strategy dispatch, or cohesive value objects.`
        );
      }
      const effectiveMaxParams =
        baseFn && baseFn.paramCount > THRESHOLDS.maxBusinessFnParams
          ? baseFn.paramCount
          : THRESHOLDS.maxBusinessFnParams;
      if (!fn.isCtor && !fn.isDeclarativeUi && fn.paramCount > effectiveMaxParams) {
        violations.push(
          `[Data Clump Parameter Limit] ${relPath}:${fn.startLine} function '${fn.name}' takes ${fn.paramCount} parameters (max ${effectiveMaxParams}). Encapsulate related arguments into a typed domain parameter/value object.`
        );
      }
    }
  }

  if (violations.length > 0) {
    return { ok: false, phase: "POST_IMPL_QUALITY_GATE", violations };
  }

  // Snapshot ALL production AST files so test-worker cannot mutate ANY production class constructor!
  const prodFiles = listAllProductionAstFiles(gitTop);
  const snapshot = {
    createdAt: new Date().toISOString(),
    gitTop,
    baseRef,
    files: {},
  };
  for (const rel of prodFiles) {
    const abs = path.join(gitTop, rel);
    if (!fs.existsSync(abs)) continue;
    const content = fs.readFileSync(abs, "utf8");
    const contract = await extractSignatureContract(rel, content);
    if (contract) {
      snapshot.files[rel] = { contract, rawContent: content };
    }
  }

  const snapFile = path.join(issueDir, "prod-signatures.json");
  fs.writeFileSync(snapFile, JSON.stringify(snapshot, null, 2), "utf8");
  fs.writeFileSync(
    statePath,
    JSON.stringify(
      {
        activeIssueKey: issueKey,
        activePhase: "TEST_AUTHORING",
        issueDir,
        snapshotFile: snapFile,
        baseRef,
        updatedAt: new Date().toISOString(),
      },
      null,
      2
    ),
    "utf8"
  );

  return {
    ok: true,
    phase: "TEST_AUTHORING_LOCKED",
    snapshotFile: snapFile,
    protectedProductionFiles: Object.keys(snapshot.files).length,
  };
}

export async function runTestSignatureGuard({ repo, issue = "", restore = false }) {
  const gitTop = getGitTop(repo);
  const runRoot = computeWorkspaceRunRoot(gitTop);
  const statePath = path.join(runRoot, "state.json");
  if (!fs.existsSync(statePath)) {
    return { ok: true, skipped: true, reason: "No active run state found." };
  }
  const state = JSON.parse(fs.readFileSync(statePath, "utf8"));
  const issueKey = issue || state.activeIssueKey || "CURRENT";
  const snapFile = state.snapshotFile || path.join(runRoot, issueKey, "prod-signatures.json");
  if (!fs.existsSync(snapFile)) {
    return { ok: false, violations: [`Missing signature snapshot at ${snapFile}. Run --mode=post-impl first.`] };
  }

  const snapshot = JSON.parse(fs.readFileSync(snapFile, "utf8"));
  const violations = [];
  const restoredFiles = [];

  const currentProdFiles = listAllProductionAstFiles(gitTop);
  for (const rel of currentProdFiles) {
    const abs = path.join(gitTop, rel);
    const snapEntry = snapshot.files[rel];
    if (!snapEntry) {
      violations.push(
        `[New Production File Forbidden in Test Phase] ${rel}: test authoring cannot create new production source files.`
      );
      if (restore && fs.existsSync(abs)) {
        fs.unlinkSync(abs);
        restoredFiles.push(rel);
      }
      continue;
    }
    if (!fs.existsSync(abs)) {
      violations.push(`[Production File Deleted in Test Phase] ${rel}`);
      if (restore) {
        fs.writeFileSync(abs, snapEntry.rawContent, "utf8");
        restoredFiles.push(rel);
      }
      continue;
    }
    const curContent = fs.readFileSync(abs, "utf8");
    if (curContent === snapEntry.rawContent) continue;

    const curContract = await extractSignatureContract(rel, curContent);
    const diffs = diffSignatureContracts(snapEntry.contract, curContract, rel);
    if (diffs.length > 0) {
      violations.push(...diffs);
      if (restore) {
        fs.writeFileSync(abs, snapEntry.rawContent, "utf8");
        restoredFiles.push(rel);
      }
    }
  }

  return {
    ok: violations.length === 0,
    phase: state.activePhase,
    violations,
    restoredFiles,
  };
}

export async function auditAstComplexityRatchet({ repo, base = "main" }) {
  const gitTop = getGitTop(repo);
  let baseRef = "HEAD";
  for (const cand of [base, "origin/main", "main", "master", "HEAD"]) {
    if (!cand) continue;
    try {
      execSync(`git rev-parse --verify ${cand}`, { cwd: gitTop, stdio: "ignore" });
      try {
        baseRef = execSync(`git merge-base ${cand} HEAD`, {
          cwd: gitTop,
          encoding: "utf8",
          stdio: ["ignore", "pipe", "ignore"],
        }).trim();
      } catch {
        baseRef = cand;
      }
      break;
    } catch {}
  }

  const changedMap = getChangedFilesWithHunks(gitTop, baseRef);
  const violations = [];

  for (const [relPath, touchedLines] of changedMap.entries()) {
    if (!isSupportedAstFile(relPath) || isTestFile(relPath)) continue;
    const abs = path.join(gitTop, relPath);
    if (!fs.existsSync(abs)) continue;
    const newContent = fs.readFileSync(abs, "utf8");
    const oldContent = getFileAtRef(gitTop, baseRef, relPath);

    const newMetrics = await analyzeFunctionMetrics(relPath, newContent);
    const oldMetrics = oldContent !== null ? await analyzeFunctionMetrics(relPath, oldContent) : null;
    if (oldMetrics !== null) {
      const netAdded = newMetrics.totalCodeLines - oldMetrics.totalCodeLines;
      if (
        oldMetrics.totalCodeLines > THRESHOLDS.legacyGodFileThresholdLines &&
        netAdded > THRESHOLDS.legacyGodFileMaxNetAddedLines
      ) {
        violations.push(
          `[God-Class Anti-Bloat / Sprout Class Required] ${relPath} already had ${oldMetrics.totalCodeLines} code lines (>${THRESHOLDS.legacyGodFileThresholdLines}) and gained +${netAdded} net code lines (limit +${THRESHOLDS.legacyGodFileMaxNetAddedLines}). Extract a new Sprout Class/Composable file in the same package and delegate to it in 2-3 lines.`
        );
      }
    }

    const findBaselineFn = (fn) => {
      if (!oldMetrics || !Array.isArray(oldMetrics.functions)) return null;
      const sameName = oldMetrics.functions.filter((f) => f.name === fn.name);
      if (sameName.length === 0) return null;
      if (sameName.length === 1) return sameName[0];
      sameName.sort(
        (a, b) =>
          Math.abs(a.paramCount - fn.paramCount) * 100 +
          Math.abs(a.startLine - fn.startLine) -
          (Math.abs(b.paramCount - fn.paramCount) * 100 + Math.abs(b.startLine - fn.startLine))
      );
      return sameName[0];
    };

    for (const fn of newMetrics.functions) {
      let overlapsDiff = false;
      for (let ln = fn.startLine; ln <= fn.endLine; ln++) {
        if (touchedLines.has(ln)) {
          overlapsDiff = true;
          break;
        }
      }
      if (!overlapsDiff) continue;

      const baseFn = findBaselineFn(fn);
      const maxLines = fn.isDeclarativeUi ? THRESHOLDS.maxDeclarativeUiFnLines : THRESHOLDS.maxBusinessFnLines;
      const legacyDeltaCap = fn.isDeclarativeUi ? 14 : 8;
      const effectiveMaxLines = baseFn && baseFn.codeLines > maxLines ? baseFn.codeLines + legacyDeltaCap : maxLines;
      if (fn.codeLines > effectiveMaxLines) {
        violations.push(
          `[God-Method Line Limit] ${relPath}:${fn.startLine} '${fn.name}' has ${fn.codeLines} code lines (max ${effectiveMaxLines}). Extract new UI/business logic into a Sprout helper/class.`
        );
      }
      const effectiveMaxNesting =
        baseFn && baseFn.maxNestingDepth > THRESHOLDS.maxNestingDepth
          ? baseFn.maxNestingDepth
          : THRESHOLDS.maxNestingDepth;
      if (fn.maxNestingDepth > effectiveMaxNesting) {
        violations.push(
          `[Deep Nesting Smell] ${relPath}:${fn.startLine} '${fn.name}' reaches nesting depth ${fn.maxNestingDepth} (max ${effectiveMaxNesting}).`
        );
      }
      const effectiveMaxCc =
        baseFn && baseFn.cyclomaticComplexity > THRESHOLDS.maxCyclomaticComplexity
          ? baseFn.cyclomaticComplexity + 2
          : THRESHOLDS.maxCyclomaticComplexity;
      if (fn.cyclomaticComplexity > effectiveMaxCc) {
        violations.push(
          `[High Cyclomatic Complexity] ${relPath}:${fn.startLine} '${fn.name}' has cyclomatic complexity ${fn.cyclomaticComplexity} (max ${effectiveMaxCc}).`
        );
      }
      const effectiveMaxParams =
        baseFn && baseFn.paramCount > THRESHOLDS.maxBusinessFnParams
          ? baseFn.paramCount
          : THRESHOLDS.maxBusinessFnParams;
      if (!fn.isCtor && !fn.isDeclarativeUi && fn.paramCount > effectiveMaxParams) {
        violations.push(
          `[Data Clump Parameter Limit] ${relPath}:${fn.startLine} '${fn.name}' takes ${fn.paramCount} params (max ${effectiveMaxParams}).`
        );
      }
    }
  }

  return { ok: violations.length === 0, violations };
}

export async function evaluatePreCommitGates({ repoDir, commandLine = "" }) {
  const cmd = String(commandLine || "");
  if (!/\bgit\s+commit\b/.test(cmd) || /--allow-empty/.test(cmd)) {
    return { blocked: false };
  }
  //Block destructive force-push / hard-reset while checking shell commands
  const gitTop = getGitTop(repoDir);
  const astCheck = await auditAstComplexityRatchet({ repo: gitTop, base: "main" });
  const diffCheck = await runFinalDiffAudit({ repo: gitTop, base: "main" });
  const dirty = getWorkingTreeDirtyFiles(gitTop);
  const bugRedCommit = verifyBugRedSatisfiedForCommit({ repo: gitTop, changedFiles: dirty });
  const allViolations = [...astCheck.violations, ...diffCheck.hardFailures, ...bugRedCommit.violations];
  if (allViolations.length > 0) {
    return {
      blocked: true,
      reason:
        `[PRE_COMMIT_QUALITY_AND_MEMORY_GATE_FAILED] Fix the following violations before running git commit:\n` +
        allViolations.map((v) => `- ${v}`).join("\n"),
    };
  }
  return { blocked: false };
}

export function isTestAuthoringActive(repoDir) {
  try {
    const gitTop = getGitTop(repoDir);
    const runRoot = computeWorkspaceRunRoot(gitTop);
    const statePath = path.join(runRoot, "state.json");
    if (!fs.existsSync(statePath)) return { active: false, gitTop, state: null };
    const state = JSON.parse(fs.readFileSync(statePath, "utf8"));
    return { active: state.activePhase === "TEST_AUTHORING", gitTop, state };
  } catch {
    return { active: false, gitTop: repoDir, state: null };
  }
}

export async function evaluatePreToolSignatureFreeze({ repoDir, toolName, input = {} }) {
  const { active, gitTop, state } = isTestAuthoringActive(repoDir);
  if (!active || !state) return { active: false, blocked: false };

  if (/terminal|bash|shell|command/i.test(toolName)) {
    const cmd = String(input.command || input.commandLine || input.cmd || "");
    if (/(sed\s+-i|perl\s+-i|python3?\s+-c|node\s+-e|git\s+checkout|git\s+reset|>>?|(\|\s*tee\b))/.test(cmd)) {
      return {
        active: true,
        blocked: true,
        reason:
          "Signature Freeze Active (TEST_AUTHORING): shell file-mutation commands are blocked during unit test authoring. Edit test files directly via file editing tools.",
      };
    }
  }

  const { targetFile } = extractToolTarget(toolName, input);
  const targetPathRaw = targetFile || input.filePath || input.path || input.file || "";
  if (!targetPathRaw) return { active: true, blocked: false };

  // Only inspect write/edit tools, never read-only tools
  if (/^(read|view|read_file|readfile|cat|open_file|get_file_contents|grep|glob|list)$/i.test(toolName)) {
    return { active: true, blocked: false };
  }

  const absTarget = realResolve(repoDir, targetPathRaw);
  const relTarget = path.relative(gitTop, absTarget).replace(/\\/g, "/");
  if (relTarget.startsWith("..") || !isSupportedAstFile(relTarget) || isTestFile(relTarget)) {
    return { active: true, blocked: false };
  }

  const snapFile = state.snapshotFile;
  if (!snapFile || !fs.existsSync(snapFile)) return { active: true, blocked: false };

  const snapshot = JSON.parse(fs.readFileSync(snapFile, "utf8"));
  const snapEntry = snapshot.files[relTarget];
  if (!snapEntry) {
    return {
      active: true,
      blocked: true,
      reason: `PERMISSION_DENIED [Signature Freeze]: Cannot create new production file '${relTarget}' during unit test phase.`,
    };
  }

  let proposedContent = null;
  const oldStr = input.oldString ?? input.old_string;
  const newStr = input.newString ?? input.new_string;
  if (typeof input.content === "string") {
    proposedContent = input.content;
  } else if (typeof oldStr === "string" && typeof newStr === "string") {
    const diskContent = fs.existsSync(absTarget) ? fs.readFileSync(absTarget, "utf8") : snapEntry.rawContent;
    if (diskContent.includes(oldStr)) {
      proposedContent = diskContent.replace(oldStr, newStr);
    }
  }

  if (proposedContent !== null) {
    const proposedContract = await extractSignatureContract(relTarget, proposedContent);
    const diffs = diffSignatureContracts(snapEntry.contract, proposedContract, relTarget);
    if (diffs.length > 0) {
      return {
        active: true,
        blocked: true,
        reason:
          `PERMISSION_DENIED [AST Signature Freeze]: Test phase cannot alter production constructors or public signatures.\n` +
          diffs.join("\n") +
          `\nTest through the pre-agreed public seam, or extract a package-private/internal pure helper function without changing any class constructor.`,
      };
    }
  }

  return { active: true, blocked: false };
}

function getWorkingTreeDirtyFiles(gitTop) {
  try {
    const unstaged = execSync("git diff --name-only", {
      cwd: gitTop,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    })
      .split(/\r?\n/)
      .filter(Boolean);
    const staged = execSync("git diff --cached --name-only", {
      cwd: gitTop,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    })
      .split(/\r?\n/)
      .filter(Boolean);
    const untracked = execSync("git ls-files --others --exclude-standard", {
      cwd: gitTop,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    })
      .split(/\r?\n/)
      .filter(Boolean);
    return [...new Set([...unstaged, ...staged, ...untracked])];
  } catch {
    return [];
  }
}

function checkStopBounceAllowed(repoDir, sessionId) {
  try {
    const { stateDir } = getMemoryLayerDirs(repoDir);
    fs.mkdirSync(stateDir, { recursive: true });
    const key = String(sessionId || "default").replace(/[^a-zA-Z0-9_-]/g, "_");
    const f = path.join(stateDir, `stop-bounce-${key}.json`);
    let count = 0;
    if (fs.existsSync(f)) {
      count = JSON.parse(fs.readFileSync(f, "utf8")).count || 0;
    }
    if (count >= 2) return false;
    fs.writeFileSync(f, JSON.stringify({ count: count + 1, updatedAt: new Date().toISOString() }), "utf8");
    return true;
  } catch {
    return false;
  }
}

async function handleVsCodeHook() {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  const raw = Buffer.concat(chunks).toString("utf8").trim();
  if (!raw) process.exit(0);

  let payload;
  try {
    payload = JSON.parse(raw);
  } catch {
    process.exit(0);
  }

  const cwd = payload.cwd || process.cwd();
  let gitTop = cwd;
  try {
    gitTop = getGitTop(cwd);
  } catch {}

  const eventName = payload.hook_event_name || payload.hookEventName || "";
  const sessionId = String(payload.session_id || payload.sessionId || "");
  const toolName = String(payload.tool_name || payload.toolName || "");
  const input = payload.tool_input || payload.toolInput || payload.parameters || {};

  // Timing 1: SessionStart & SubagentStart -> inject <=200-line MEMORY.md index
  if (/^(sessionStart|subagentStart)$/i.test(eventName)) {
    const canonical = /^subagent/i.test(eventName) ? "SubagentStart" : "SessionStart";
    const mem = recallSession({ repo: gitTop });
    console.log(
      JSON.stringify({
        hookSpecificOutput: {
          hookEventName: canonical,
          additionalContext: mem.context,
        },
      })
    );
    process.exit(0);
  }

  // Timing 2: UserPromptSubmit -> attach <=5 matched memory cards & detect Bug tickets
  if (/^userPromptSubmit$/i.test(eventName)) {
    const prompt = String(payload.prompt || payload.user_prompt || payload.message || "");
    markBugRedRequiredIfBugPrompt({ repo: gitTop, promptText: prompt });
    const rec = recallForPrompt({ repo: gitTop, prompt, sessionId });
    if (rec.reminder) {
      console.log(
        JSON.stringify({
          hookSpecificOutput: {
            hookEventName: "UserPromptSubmit",
            additionalContext: rec.reminder,
          },
        })
      );
    }
    process.exit(0);
  }

  // Timing 4: PreCompact -> preserve critical project rules across compaction
  if (/^preCompact$/i.test(eventName)) {
    const comp = recallForCompaction({ repo: gitTop });
    if (comp.context) {
      console.log(
        JSON.stringify({
          hookSpecificOutput: {
            hookEventName: "PreCompact",
            additionalContext: comp.context,
          },
        })
      );
    }
    process.exit(0);
  }

  // Timing 3a: PreToolUse -> Destructive Git Guard + Project Memory `block-write` + AST Signature Freeze
  if (/^preToolUse$/i.test(eventName)) {
    const { targetFile, commandLine } = extractToolTarget(toolName, input);
    const resolvedTarget = targetFile || input.filePath || input.path || input.file || "";

    const destructivePre = checkDestructiveCommandOrLock({ targetFile: resolvedTarget, commandLine });
    if (destructivePre.blocked) {
      console.log(
        JSON.stringify({
          hookSpecificOutput: {
            hookEventName: "PreToolUse",
            permissionDecision: "deny",
            permissionDecisionReason: destructivePre.reason,
          },
        })
      );
      process.exit(0);
    }

    const memPre = checkFileAccess({
      repo: gitTop,
      event: "before",
      toolName,
      targetFile: resolvedTarget,
      commandLine,
      sessionId,
    });
    if (!memPre.ok && memPre.decision === "deny") {
      console.log(
        JSON.stringify({
          hookSpecificOutput: {
            hookEventName: "PreToolUse",
            permissionDecision: "deny",
            permissionDecisionReason: memPre.reason,
          },
        })
      );
      process.exit(0);
    }

    const redPre = checkBugRedGateBeforeWrite({ repo: gitTop, toolName, targetFile: resolvedTarget });
    if (redPre.blocked) {
      console.log(
        JSON.stringify({
          hookSpecificOutput: {
            hookEventName: "PreToolUse",
            permissionDecision: "deny",
            permissionDecisionReason: redPre.reason,
          },
        })
      );
      process.exit(0);
    }

    if (/terminal|bash|shell|command/i.test(toolName) && commandLine) {
      const preCommit = await evaluatePreCommitGates({ repoDir: gitTop, commandLine });
      if (preCommit.blocked) {
        console.log(
          JSON.stringify({
            hookSpecificOutput: {
              hookEventName: "PreToolUse",
              permissionDecision: "deny",
              permissionDecisionReason: preCommit.reason,
            },
          })
        );
        process.exit(0);
      }
    }

    const sigPre = await evaluatePreToolSignatureFreeze({ repoDir: cwd, toolName, input });
    if (sigPre.blocked) {
      console.log(
        JSON.stringify({
          hookSpecificOutput: {
            hookEventName: "PreToolUse",
            permissionDecision: "deny",
            permissionDecisionReason: sigPre.reason,
          },
        })
      );
      process.exit(0);
    }
    process.exit(0);
  }

  // Timing 3b: PostToolUse -> 0-token-distance `<PostToolUse-context>` rule injection + Bug RED stamp + AST auto-rollback
  if (/^postToolUse$/i.test(eventName)) {
    const { targetFile, commandLine } = extractToolTarget(toolName, input);
    if (/terminal|bash|shell|command/i.test(toolName) && commandLine) {
      const toolResp = String(payload.tool_response || payload.toolResponse || "");
      recordBugRedTestResult({ repo: gitTop, commandLine, toolOutput: toolResp });
      enforceBugRedPostBashRollback({ repo: gitTop });
    }
    const resolvedPostTarget = targetFile || input.filePath || input.path || input.file || "";
    const memPost = checkFileAccess({
      repo: gitTop,
      event: "after",
      toolName,
      targetFile: resolvedPostTarget,
      commandLine,
      sessionId,
    });
    const lintReminder =
      /edit|write|create|replace|insert/i.test(toolName) && resolvedPostTarget
        ? runSingleFileRepoLinter({ repo: gitTop, targetFile: resolvedPostTarget })
        : "";
    const combinedPostReminder = [memPost.reminder || "", lintReminder].filter(Boolean).join("\n\n");

    const { active } = isTestAuthoringActive(gitTop);
    if (active) {
      const check = await runTestSignatureGuard({ repo: gitTop, restore: true });
      if (!check.ok) {
        console.log(
          JSON.stringify({
            decision: "block",
            reason:
              `AST Signature Freeze violation detected and automatically rolled back on [${check.restoredFiles.join(", ")}]:\n` +
              check.violations.join("\n") +
              `\nKeep all production constructors and public signatures untouched.`,
            ...(combinedPostReminder
              ? { hookSpecificOutput: { hookEventName: "PostToolUse", additionalContext: combinedPostReminder } }
              : {}),
          })
        );
        process.exit(0);
      }
    }

    if (combinedPostReminder) {
      console.log(
        JSON.stringify({
          hookSpecificOutput: {
            hookEventName: "PostToolUse",
            additionalContext: combinedPostReminder,
          },
        })
      );
    }
    process.exit(0);
  }

  // Timing 5: SubagentStop / Stop -> AST Signature Freeze + Project Memory Companion/Readonly Audit
  if (/^(subagentStop|agentStop|stop)$/i.test(eventName)) {
    const canonical = /^subagent/i.test(eventName) ? "SubagentStop" : "Stop";
    const { active } = isTestAuthoringActive(gitTop);
    if (active) {
      const check = await runTestSignatureGuard({ repo: gitTop, restore: true });
      if (!check.ok) {
        const reason =
          `AST Signature Freeze violation detected and automatically rolled back on [${check.restoredFiles.join(", ")}]:\n` +
          check.violations.join("\n") +
          `\nKeep all production constructors and public signatures untouched.`;
        console.log(
          JSON.stringify({
            decision: "block",
            reason,
            hookSpecificOutput: {
              hookEventName: canonical,
              decision: "block",
              reason,
            },
          })
        );
        process.exit(0);
      }
    }

    if (canonical === "Stop" && !active) {
      const dirtyFiles = getWorkingTreeDirtyFiles(gitTop);
      if (dirtyFiles.length > 0) {
        const memAudit = auditDiffAgainstMemory({ repo: gitTop, changedFiles: dirtyFiles });
        if (!memAudit.ok && checkStopBounceAllowed(gitTop, sessionId)) {
          const reason =
            `Project Memory Definition-of-Done check failed before completion:\n` +
            memAudit.violations.join("\n");
          console.log(
            JSON.stringify({
              decision: "block",
              reason,
              hookSpecificOutput: {
                hookEventName: "Stop",
                decision: "block",
                reason,
              },
            })
          );
          process.exit(0);
        }
      }
    }
  }
  process.exit(0);
}

async function main() {
  const args = parseArgs(process.argv);
  if (args.mode === "vscode-hook") {
    await handleVsCodeHook();
    return;
  }
  if (args.mode === "post-impl") {
    const res = await runPostImplGate(args);
    console.log(JSON.stringify(res, null, 2));
    process.exit(res.ok ? 0 : 1);
  }
  if (args.mode === "guard-test") {
    const res = await runTestSignatureGuard(args);
    console.log(JSON.stringify(res, null, 2));
    process.exit(res.ok ? 0 : 1);
  }
  if (args.mode === "unlock") {
    const check = await runTestSignatureGuard({ ...args, restore: false });
    if (!check.ok) {
      console.log(JSON.stringify(check, null, 2));
      process.exit(1);
    }
    const gitTop = getGitTop(args.repo);
    const runRoot = computeWorkspaceRunRoot(gitTop);
    const statePath = path.join(runRoot, "state.json");
    if (fs.existsSync(statePath)) {
      const st = JSON.parse(fs.readFileSync(statePath, "utf8"));
      st.activePhase = "VERIFICATION";
      st.updatedAt = new Date().toISOString();
      fs.writeFileSync(statePath, JSON.stringify(st, null, 2), "utf8");
    }
    console.log(JSON.stringify({ ok: true, phase: "VERIFICATION" }, null, 2));
    process.exit(0);
  }
  console.error(`Unknown --mode=${args.mode}`);
  process.exit(1);
}

if (process.argv[1] && (import.meta.url === `file://${process.argv[1]}` || import.meta.url === `file://${fs.realpathSync(process.argv[1])}`)) {
  main();
}
