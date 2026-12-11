#!/usr/bin/env node
/**
 * final-diff-audit.mjs
 * Deterministic Pre-Review & Pre-PR Static Diff Audit against base branch.
 *
 * Catches subtle violations even if introduced during Stage 3a (before signature snapshot):
 *   1. Test-Only Constructor Parameter (0 production callers pass the new param, only tests pass it).
 *   2. Hoisted Internal Collaborator (production callers WERE updated too, e.g. `new OrderService(repo, new FeeHelper())`,
 *      where every production call-site passes a constant/inline concrete instantiation while tests pass mocks).
 *   3. Single-Implementation Hypothetical Interface (brand-new production `interface` / `protocol` with <=1
 *      production implementation created solely so tests can mock it — Matt Pocock DEEPENING.md violation).
 *   4. Legacy Guard / Code Deletions inventory (Chesterton's Fence report for spec-reviewer).
 *   5. Residual debug probes (`[DEBUG-`, `console.log`, `println`, `@VisibleForTesting`) & untracked repo clutter.
 */
import fs from "node:fs";
import path from "node:path";
import { execSync } from "node:child_process";
import { isTestFile } from "./pick-golden-refs.mjs";
import { isSupportedAstFile, extractSignatureContract } from "./ast-engine.mjs";
import { auditDiffAgainstMemory } from "./memory-engine.mjs";

function parseArgs(argv) {
  const args = { repo: process.cwd(), base: "main" };
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--repo" && argv[i + 1]) args.repo = path.resolve(argv[++i]);
    else if (a === "--base" && argv[i + 1]) args.base = argv[++i];
  }
  return args;
}

function getGitTop(repoDir) {
  return execSync("git rev-parse --show-toplevel", {
    cwd: repoDir,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
  }).trim();
}

function resolveBase(gitTop, preferred) {
  for (const ref of [preferred, "origin/main", "main", "master", "HEAD~1", "HEAD"]) {
    if (!ref) continue;
    try {
      execSync(`git rev-parse --verify ${ref}`, { cwd: gitTop, stdio: "ignore" });
      try {
        return execSync(`git merge-base ${ref} HEAD`, {
          cwd: gitTop,
          encoding: "utf8",
          stdio: ["ignore", "pipe", "ignore"],
        }).trim();
      } catch {
        return ref;
      }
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

function listAllSourceFiles(gitTop) {
  const tracked = execSync("git ls-files", { cwd: gitTop, encoding: "utf8" }).split(/\r?\n/).filter(Boolean);
  const untracked = execSync("git ls-files --others --exclude-standard", { cwd: gitTop, encoding: "utf8" })
    .split(/\r?\n/)
    .filter(Boolean);
  return [...new Set([...tracked, ...untracked])].filter((f) => isSupportedAstFile(f) && fs.existsSync(path.join(gitTop, f)));
}

function countParamsInCtorSig(sig) {
  const m = sig.match(/\(([\s\S]*)\)/);
  if (!m) return 0;
  const inner = m[1].trim();
  if (!inner) return 0;
  let depth = 0;
  let count = 1;
  for (const ch of inner) {
    if (ch === "(" || ch === "<" || ch === "[") depth++;
    else if (ch === ")" || ch === ">" || ch === "]") depth = Math.max(0, depth - 1);
    else if (ch === "," && depth === 0) count++;
  }
  return count;
}

function extractInvocationArgsList(sourceText, className) {
  // Finds `new ClassName(...)` or `ClassName(...)` invocations (excluding class/constructor declarations)
  const calls = [];
  const re = new RegExp(`(?:\\bnew\\s+)?\\b${className}\\s*\\(`, "g");
  for (const m of sourceText.matchAll(re)) {
    const startIdx = m.index;
    const lineStart = sourceText.lastIndexOf("\n", startIdx) + 1;
    const prefixOnLine = sourceText.slice(lineStart, startIdx);
    if (/\b(class|struct|record|interface|protocol|public|private|protected|internal|init)\b/.test(prefixOnLine) && !/=\s*$|return\s*$/.test(prefixOnLine.trim())) {
      continue;
    }
    const openParen = startIdx + m[0].length - 1;
    let depth = 1;
    let idx = openParen + 1;
    const args = [];
    let argStart = idx;
    while (idx < sourceText.length && depth > 0) {
      const c = sourceText[idx];
      if (c === "(" || c === "[" || c === "{") depth++;
      else if (c === ")" || c === "]" || c === "}") {
        depth--;
        if (depth === 0) {
          const piece = sourceText.slice(argStart, idx).trim();
          if (piece) args.push(piece);
          break;
        }
      } else if (c === "," && depth === 1) {
        args.push(sourceText.slice(argStart, idx).trim());
        argStart = idx + 1;
      }
      idx++;
    }
    if (depth === 0) calls.push(args);
  }
  return calls;
}

function isInlineConcreteOrConstantArg(argExpr) {
  const a = argExpr.replace(/^[a-zA-Z0-9_]+\s*[:=]\s*/, "").trim(); // strip named-arg prefix `helper = ...` / `helper: ...`
  if (/^new\s+[A-Z][A-Za-z0-9_]*\s*\(/.test(a)) return true; // Java/TS `new FeeHelper()`
  if (/^[A-Z][A-Za-z0-9_]*\s*\(\s*\)$/.test(a)) return true; // Kotlin/Swift zero-arg `FeeHelper()`
  if (/^(SystemClock|Clock\.system|Dispatchers\.|CoroutineScope|Default[A-Z]|true|false|null|nil|\d+)/.test(a)) return true;
  if (/^(\([^)]*\)\s*->|\{[\s\S]*\}|\(\)\s*=>)/.test(a)) return true; // inline lambda clock/provider
  return false;
}

export async function runFinalDiffAudit({ repo, base = "main" }) {
  const gitTop = getGitTop(repo);
  const baseSha = resolveBase(gitTop, base);
  const allFiles = listAllSourceFiles(gitTop);
  const prodFiles = allFiles.filter((f) => !isTestFile(f));
  const testFiles = allFiles.filter((f) => isTestFile(f));

  const prodContents = new Map(prodFiles.map((f) => [f, fs.readFileSync(path.join(gitTop, f), "utf8")]));
  const testContents = new Map(testFiles.map((f) => [f, fs.readFileSync(path.join(gitTop, f), "utf8")]));

  const diffNames = execSync(`git diff --name-only ${baseSha} --`, { cwd: gitTop, encoding: "utf8" })
    .split(/\r?\n/)
    .filter(Boolean);
  const untracked = execSync("git ls-files --others --exclude-standard", { cwd: gitTop, encoding: "utf8" })
    .split(/\r?\n/)
    .filter(Boolean);
  const changedFiles = [...new Set([...diffNames, ...untracked])];

  const hardFailures = [];
  const legacyDeletionWarnings = [];
  const newlyAddedInterfaces = [];

  // 1. Check untracked repo markdown / debug clutter
  for (const u of untracked) {
    if (/\.(md|log|tmp|bak|orig|tsv)$/i.test(u) || /^\.scratch\/|^\.out-of-scope\/|^CONTEXT\.md$/i.test(u)) {
      hardFailures.push(
        `[Repo Pollution Forbidden] Untracked file '${u}' inside repository. Workflow state and docs must stay outside the repo.`
      );
    }
  }

  // 2. Inspect every changed production file
  for (const rel of changedFiles) {
    if (isTestFile(rel) || !isSupportedAstFile(rel)) continue;
    const abs = path.join(gitTop, rel);
    if (!fs.existsSync(abs)) continue;

    const newContent = prodContents.get(rel) || fs.readFileSync(abs, "utf8");
    const oldContent = getFileAtRef(gitTop, baseSha, rel);
    const newContract = await extractSignatureContract(rel, newContent);
    const oldContract = oldContent !== null ? await extractSignatureContract(rel, oldContent) : null;

    if (!newContract) continue;

    for (const b of newContract.backdoors) {
      if (!oldContract || newContract.backdoors.length > oldContract.backdoors.length) {
        hardFailures.push(`[Test Backdoor Forbidden] ${rel}:${b.line} introduced ${b.kind}: ${b.snippet}`);
      }
    }

    // Track brand-new interfaces/protocols in production
    for (const [clsName, cls] of Object.entries(newContract.classes)) {
      if ((cls.kind === "interface" || cls.kind === "protocol") && (!oldContract || !oldContract.classes[clsName])) {
        newlyAddedInterfaces.push({ file: rel, name: clsName });
      }
    }

    // Check existing classes whose constructor grew new parameters!
    if (oldContract) {
      for (const [clsName, oldCls] of Object.entries(oldContract.classes)) {
        const newCls = newContract.classes[clsName];
        if (!newCls) continue;
        if (JSON.stringify(oldCls.constructors) === JSON.stringify(newCls.constructors)) continue;

        const oldMaxParams = Math.max(0, ...oldCls.constructors.map(countParamsInCtorSig));
        const newMaxParams = Math.max(0, ...newCls.constructors.map(countParamsInCtorSig));

        if (newMaxParams > oldMaxParams || newCls.constructors.length > oldCls.constructors.length) {
          // Scan all production call sites vs test call sites for `clsName(...)`
          const shortName = clsName.split(".").pop();
          const prodCalls = [];
          for (const [, txt] of prodContents) {
            prodCalls.push(...extractInvocationArgsList(txt, shortName));
          }
          const testCalls = [];
          for (const [, txt] of testContents) {
            testCalls.push(...extractInvocationArgsList(txt, shortName));
          }

          const prodCallsUsingNewArity = prodCalls.filter((args) => args.length >= newMaxParams);
          const testCallsUsingNewArity = testCalls.filter((args) => args.length >= newMaxParams);

          if (prodCallsUsingNewArity.length === 0 && testCallsUsingNewArity.length > 0) {
            hardFailures.push(
              `[TEST_ONLY_CONSTRUCTOR_PARAM] ${rel} (${clsName}): constructor grew from ${oldMaxParams} to ${newMaxParams} params (or added overload), with 0 production callers using the new parameter and ${testCallsUsingNewArity.length} test call(s) using it.`
            );
          } else if (prodCallsUsingNewArity.length > 0 && testCallsUsingNewArity.length > 0) {
            // Check if EVERY production caller passes an inline concrete helper / constant at the new parameter slot(s)!
            let allNewSlotsAreInlineConcrete = true;
            for (let slot = oldMaxParams; slot < newMaxParams; slot++) {
              const slotArgs = prodCallsUsingNewArity.map((a) => a[slot] || "");
              const uniqueNormalized = new Set(slotArgs.map((s) => s.replace(/\s+/g, "")));
              const everyIsConcrete = slotArgs.every(isInlineConcreteOrConstantArg);
              if (!(everyIsConcrete && uniqueNormalized.size === 1)) {
                allNewSlotsAreInlineConcrete = false;
              }
            }
            if (allNewSlotsAreInlineConcrete) {
              const sampleArg = prodCallsUsingNewArity[0][oldMaxParams];
              hardFailures.push(
                `[HOISTED_INTERNAL_COLLABORATOR] ${rel} (${clsName}): constructor added parameter at index ${oldMaxParams + 1}, and ALL ${prodCallsUsingNewArity.length} production caller(s) hardcode inline concrete instance '${sampleArg}' (zero production polymorphism; varied only in tests). Keep internal collaborators inside the module or extract an internal pure function.`
              );
            }
          }
        }
      }
    }
  }

  // 3. Single-Implementation Hypothetical Interface Check (Matt Pocock DEEPENING.md: 1 adapter = fake seam)
  for (const iface of newlyAddedInterfaces) {
    const implRe = new RegExp(`\\b(class|struct|object)\\s+[A-Za-z0-9_]+[^\\n{]*?(:|\\bimplements\\b)[^{]*\\b${iface.name}\\b`, "g");
    let prodImplCount = 0;
    for (const [, txt] of prodContents) {
      const matches = txt.match(implRe);
      if (matches) prodImplCount += matches.length;
    }
    let usedInTests = false;
    const testRefRe = new RegExp(`\\b${iface.name}\\b`);
    for (const [, txt] of testContents) {
      if (testRefRe.test(txt)) {
        usedInTests = true;
        break;
      }
    }
    if (prodImplCount <= 1 && usedInTests) {
      hardFailures.push(
        `[SINGLE_IMPL_TEST_INTERFACE] ${iface.file}: newly added interface/protocol '${iface.name}' has only ${prodImplCount} production implementation(s) and is mocked/faked in tests ('One adapter means a hypothetical seam'). Do not create 1-impl interfaces solely for unit-test mocking.`
      );
    }
  }

  // 4. Inspect unified diff for residual debug logs & legacy guard deletions
  let rawDiff = "";
  try {
    rawDiff = execSync(`git diff ${baseSha} --`, { cwd: gitTop, encoding: "utf8", maxBuffer: 32 * 1024 * 1024 });
  } catch {}

  let curDiffFile = "";
  for (const line of rawDiff.split(/\r?\n/)) {
    if (line.startsWith("+++ b/")) {
      curDiffFile = line.slice(6).trim();
      continue;
    }
    if (line.startsWith("--- ") || line.startsWith("@@ ")) continue;
    if (!curDiffFile) continue;

    if (line.startsWith("+")) {
      const code = line.slice(1);
      if (/\[DEBUG-[a-zA-Z0-9_-]+\]/.test(code)) {
        hardFailures.push(`[Debug Probe Leftover] ${curDiffFile}: '${code.trim()}'`);
      }
      if (!isTestFile(curDiffFile) && /\b(console\.log|System\.out\.println|println|printStackTrace)\s*\(/.test(code)) {
        hardFailures.push(`[Debug Print Leftover] ${curDiffFile}: '${code.trim()}'`);
      }
    } else if (line.startsWith("-") && !isTestFile(curDiffFile)) {
      const removed = line.slice(1).trim();
      if (/\b(if\s*\(.*(!=\s*null|!==\s*null|!=\s*nil)|try\s*\{|catch\s*\()/.test(removed)) {
        legacyDeletionWarnings.push({
          file: curDiffFile,
          removedLine: removed,
          note: "Legacy null-check or try/catch was deleted. Spec Reviewer MUST verify Jira explicitly requested removing this guard (Chesterton's Fence).",
        });
      }
    }
  }

  // 5. Project Memory Rule Enforcement (`block-write` & `require-companion`)
  const memAudit = auditDiffAgainstMemory({ repo: gitTop, base, changedFiles });
  if (!memAudit.ok) {
    for (const v of memAudit.violations) {
      hardFailures.push(v);
    }
  }

  // 6. Legacy UI-Kit, Multi-Locale i18n, Responsive Layout & Zero-Build-Pollution Audits
  const allTracked = execSync("git ls-files", { cwd: gitTop, encoding: "utf8" }).split(/\r?\n/).filter(Boolean);

  // 6a. Prevent polluting legacy build.gradle / libs.versions.toml with external snapshot plugins
  for (const rel of changedFiles) {
    if (/(build\.gradle(\.kts)?|settings\.gradle(\.kts)?|libs\.versions\.toml)$/.test(rel)) {
      const abs = path.join(gitTop, rel);
      if (!fs.existsSync(abs)) continue;
      const curTxt = fs.readFileSync(abs, "utf8");
      const oldTxt = getFileAtRef(gitTop, baseSha, rel) || "";
      if (!/paparazzi|roborazzi/i.test(oldTxt) && /paparazzi|roborazzi/i.test(curTxt)) {
        hardFailures.push(
          `[BUILD_CONFIG_POLLUTION_FORBIDDEN] '${rel}' introduced unrequested snapshot plugin dependency. Render legacy Compose snapshots externally via legacy-compose-snapshot.mjs without modifying repository Gradle build files.`
        );
      }
    }
  }

  // 6b. Multi-locale Android strings.xml key parity
  const allStringsXml = allTracked.filter((f) => /\/res\/values[^/]*\/strings\.xml$/.test(f));
  const defaultStringsRel = allStringsXml.find((f) => /\/res\/values\/strings\.xml$/.test(f));
  if (defaultStringsRel && allStringsXml.length > 1 && changedFiles.includes(defaultStringsRel)) {
    const newDefaultXml = fs.readFileSync(path.join(gitTop, defaultStringsRel), "utf8");
    const oldDefaultXml = getFileAtRef(gitTop, baseSha, defaultStringsRel) || "";
    const extractKeys = (xml) => {
      const keys = new Set();
      for (const m of xml.matchAll(/<string\s+([^>]+)>/g)) {
        const attrs = m[1];
        if (/translatable\s*=\s*"false"/.test(attrs)) continue;
        const km = attrs.match(/\bname\s*=\s*"([^"]+)"/);
        if (km) keys.add(km[1]);
      }
      return keys;
    };
    const oldKeys = extractKeys(oldDefaultXml);
    const addedKeys = [...extractKeys(newDefaultXml)].filter((k) => !oldKeys.has(k));
    if (addedKeys.length > 0) {
      for (const sibRel of allStringsXml) {
        if (sibRel === defaultStringsRel) continue;
        const sibAbs = path.join(gitTop, sibRel);
        if (!fs.existsSync(sibAbs)) continue;
        const sibKeys = extractKeys(fs.readFileSync(sibAbs, "utf8"));
        const missing = addedKeys.filter((k) => !sibKeys.has(k));
        if (missing.length > 0) {
          hardFailures.push(
            `[MISSING_LOCALE_TRANSLATION] '${sibRel}' is missing ${missing.length} newly added string key(s) from '${defaultStringsRel}': [${missing.slice(0, 8).join(", ")}]. Keep multi-locale strings.xml files in parity.`
          );
        }
      }
    }
  }

  // 6c. Compose UI File Discipline: 0 hardcoded UI copy in Text("..."), 0 inline Color(0x...) inside @Composable, <=1 .offset()
  for (const rel of changedFiles) {
    if (isTestFile(rel) || !rel.endsWith(".kt")) continue;
    const abs = path.join(gitTop, rel);
    if (!fs.existsSync(abs)) continue;
    const content = prodContents.get(rel) || fs.readFileSync(abs, "utf8");
    if (!content.includes("@Composable")) continue;

    // Check .offset( abuse
    const offsetHits = (content.match(/\.offset\s*\(/g) || []).length;
    if (offsetHits > 1) {
      hardFailures.push(
        `[UI_ABSOLUTE_OFFSET_FORBIDDEN] ${rel} contains ${offsetHits} '.offset(...)' calls (max 1). Build responsive flow layouts with Column/Row/Box/LazyColumn, padding, and Arrangement.spacedBy.`
      );
    }

    // Inspect lines inside `@Composable` functions (excluding `@Preview` functions and top-level `val` token declarations)
    const lines = content.split(/\r?\n/);
    let inPreview = false;
    let inComposableBody = false;
    let braceDepth = 0;
    let pendingComposable = false;

    for (let idx = 0; idx < lines.length; idx++) {
      const ln = lines[idx];
      const trimmed = ln.trim();
      if (trimmed.startsWith("//")) continue;

      if (/^@Preview\b/.test(trimmed)) {
        inPreview = true;
      }
      if (/^@Composable\b/.test(trimmed)) {
        pendingComposable = true;
      }
      if (pendingComposable && /\bfun\s+[A-Za-z0-9_]+/.test(trimmed) && ln.includes("{")) {
        inComposableBody = !inPreview;
        pendingComposable = false;
        braceDepth = 0;
      }

      if (inComposableBody || inPreview) {
        for (const ch of ln) {
          if (ch === "{") braceDepth++;
          else if (ch === "}") braceDepth--;
        }
        if (inComposableBody) {
          // 1. Check inline raw hex Color(0x...) inside @Composable body (top-level `private val X = Color(0x...)` outside fun is allowed)
          if (!/^\s*(?:private\s+|internal\s+)?val\s+[A-Za-z0-9_]+\s*=/.test(ln) && /\bColor\s*\(\s*0x[0-9A-Fa-f]{6,8}\s*\)/.test(ln)) {
            hardFailures.push(
              `[UI_INLINE_HEX_COLOR_FORBIDDEN] ${rel}:${idx + 1} inlines magic hex '${trimmed.slice(0, 80)}'. Use MaterialTheme.colorScheme or declare named semantic color token constants outside @Composable functions.`
            );
          }
          // 2. Check hardcoded alphabetic/CJK UI copy inside Text("...")
          const textLit = ln.match(/\b(?:Text|PgModalTitle|PgModalBackHeader)\s*\(\s*(?:text\s*=\s*)?"([^"$\\]+)"/);
          if (textLit && /[A-Za-z]{2,}|[\u4e00-\u9fa5]+/.test(textLit[1])) {
            hardFailures.push(
              `[UI_HARDCODED_TEXT_FORBIDDEN] ${rel}:${idx + 1} hardcodes UI string "${textLit[1]}". Extract user-facing strings to strings.xml and reference via stringResource(R.string.*).`
            );
          }
        }
        if (braceDepth <= 0 && ln.includes("}")) {
          inComposableBody = false;
          inPreview = false;
          braceDepth = 0;
        }
      }
    }
  }

  return {
    ok: hardFailures.length === 0,
    baseSha,
    changedFilesCount: changedFiles.length,
    memoryRulesChecked: memAudit.checkedRules,
    hardFailures,
    legacyDeletionWarnings,
  };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const args = parseArgs(process.argv);
  runFinalDiffAudit(args).then((res) => {
    console.log(JSON.stringify(res, null, 2));
    process.exit(res.ok ? 0 : 1);
  });
}
