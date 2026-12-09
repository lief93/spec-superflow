/**
 * ast-engine.mjs
 * Self-contained offline Tree-sitter WASM AST analyzer for:
 *   - Kotlin (.kt, .kts)
 *   - Java (.java)
 *   - Swift (.swift)
 *   - TypeScript / TSX / ArkTS / JavaScript (.ts, .tsx, .ets, .js, .jsx, .mjs)
 *
 * Provides:
 *   1. extractSignatureContract(filePath, sourceCode):
 *      - ALL constructors of every class/struct/record (regardless of public/internal visibility)
 *      - ALL public/exported methods, fields, and interfaces
 *      - Test-only backdoor markers (@VisibleForTesting, testMode/forTesting flags)
 *   2. analyzeFunctionMetrics(filePath, sourceCode):
 *      - Per-function line range, code line count, parameter count, max control-flow nesting depth,
 *        and cyclomatic complexity.
 */
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const GRAMMARS_DIR = path.join(__dirname, "grammars");

const require = createRequire(import.meta.url);
const Parser = require(path.join(GRAMMARS_DIR, "tree-sitter.cjs"));

let initPromise = null;
const langCache = new Map();

const EXT_TO_LANG = {
  ".kt": { id: "kotlin", wasm: "tree-sitter-kotlin.wasm" },
  ".kts": { id: "kotlin", wasm: "tree-sitter-kotlin.wasm" },
  ".java": { id: "java", wasm: "tree-sitter-java.wasm" },
  ".swift": { id: "swift", wasm: "tree-sitter-swift.wasm" },
  ".ts": { id: "typescript", wasm: "tree-sitter-typescript.wasm" },
  ".ets": { id: "typescript", wasm: "tree-sitter-typescript.wasm" },
  ".tsx": { id: "tsx", wasm: "tree-sitter-tsx.wasm" },
  ".js": { id: "javascript", wasm: "tree-sitter-javascript.wasm" },
  ".mjs": { id: "javascript", wasm: "tree-sitter-javascript.wasm" },
  ".cjs": { id: "javascript", wasm: "tree-sitter-javascript.wasm" },
  ".jsx": { id: "javascript", wasm: "tree-sitter-javascript.wasm" },
};

export function isSupportedAstFile(filePath) {
  return Boolean(EXT_TO_LANG[path.extname(filePath).toLowerCase()]);
}

async function getLanguageForFile(filePath) {
  const spec = EXT_TO_LANG[path.extname(filePath).toLowerCase()];
  if (!spec) return null;
  if (!initPromise) {
    initPromise = Parser.init({
      locateFile: () => path.join(GRAMMARS_DIR, "tree-sitter.wasm"),
    });
  }
  await initPromise;
  if (!langCache.has(spec.wasm)) {
    const lang = await Parser.Language.load(path.join(GRAMMARS_DIR, spec.wasm));
    langCache.set(spec.wasm, lang);
  }
  return { id: spec.id, language: langCache.get(spec.wasm) };
}

export async function parseSource(filePath, content) {
  const info = await getLanguageForFile(filePath);
  if (!info) return null;
  const parser = new Parser();
  parser.setLanguage(info.language);
  const tree = parser.parse(content);
  return { langId: info.id, tree };
}

function stripCommentsAndCollapse(str) {
  return String(str || "")
    .replace(/\/\*[\s\S]*?\*\//g, " ")
    .replace(/\/\/[^\n]*/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function headerBeforeBody(node, source, bodyTypes) {
  let endIdx = node.endIndex;
  for (let i = 0; i < node.namedChildCount; i++) {
    const ch = node.namedChild(i);
    if (bodyTypes.has(ch.type)) {
      endIdx = ch.startIndex;
      break;
    }
  }
  // For single-expression functions like Kotlin `fun foo(a: Int): Int = a + 1`, trim trailing `= expr`
  let raw = source.slice(node.startIndex, endIdx);
  if (bodyTypes.has("function_body")) {
    // Only trim top-level `=` outside parentheses `(...)` so default params `(x: Int = 1)` are preserved!
    let depth = 0;
    for (let i = 0; i < raw.length; i++) {
      const c = raw[i];
      if (c === "(" || c === "<" || c === "[") depth++;
      else if (c === ")" || c === ">" || c === "]") depth = Math.max(0, depth - 1);
      else if (c === "=" && depth === 0 && raw[i + 1] !== ">" && raw[i - 1] !== "!" && raw[i - 1] !== "=") {
        raw = raw.slice(0, i);
        break;
      }
    }
  }
  return stripCommentsAndCollapse(raw);
}

function getModifiersText(node, source) {
  const parts = [];
  for (let i = 0; i < node.namedChildCount; i++) {
    const ch = node.namedChild(i);
    if (ch.type === "modifiers" || ch.type === "accessibility_modifier" || ch.type.includes("annotation") || ch.type === "decorator") {
      parts.push(stripCommentsAndCollapse(source.slice(ch.startIndex, ch.endIndex)));
    }
  }
  return parts.join(" ");
}

function hasWord(text, word) {
  return new RegExp(`(?:^|\\W)${word}(?:\\W|$)`).test(text);
}

function findIdentifierName(node, source) {
  const nameField = node.childForFieldName?.("name");
  if (nameField) return source.slice(nameField.startIndex, nameField.endIndex).trim();
  for (let i = 0; i < node.namedChildCount; i++) {
    const ch = node.namedChild(i);
    if (["type_identifier", "simple_identifier", "identifier", "property_identifier"].includes(ch.type)) {
      return source.slice(ch.startIndex, ch.endIndex).trim();
    }
  }
  return "<anonymous>";
}

function detectBackdoors(source) {
  const hits = [];
  const lines = source.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const ln = lines[i];
    if (/@VisibleForTesting\b/.test(ln)) {
      hits.push({ line: i + 1, kind: "@VisibleForTesting", snippet: ln.trim() });
    }
    if (/\b(forTesting|testMode|isTestMode|__testOnly)\b/.test(ln)) {
      hits.push({ line: i + 1, kind: "test-only-flag", snippet: ln.trim() });
    }
  }
  return hits;
}

export async function extractSignatureContract(filePath, content) {
  const parsed = await parseSource(filePath, content);
  if (!parsed) return null;
  const { langId, tree } = parsed;
  const classes = {}; // className -> { kind, modifiers, constructors: [], publicMembers: [] }
  const topLevelExports = [];

  const ensureClass = (name, kind = "class", modifiers = "") => {
    if (!classes[name]) {
      classes[name] = { kind, modifiers, constructors: [], publicMembers: [] };
    }
    return classes[name];
  };

  function walkKotlin(node, enclosingClass = null) {
    if (node.type === "class_declaration" || node.type === "object_declaration") {
      const clsName = enclosingClass ? `${enclosingClass}.${findIdentifierName(node, content)}` : findIdentifierName(node, content);
      const rawPrefix = stripCommentsAndCollapse(content.slice(node.startIndex, Math.min(node.endIndex, node.startIndex + 200)));
      const isInterface = /\binterface\s+/.test(rawPrefix);
      const mods = getModifiersText(node, content);
      const entry = ensureClass(clsName, node.type === "object_declaration" ? "object" : isInterface ? "interface" : "class", mods);

      let foundPrimary = false;
      for (let i = 0; i < node.namedChildCount; i++) {
        const ch = node.namedChild(i);
        if (ch.type === "primary_constructor") {
          foundPrimary = true;
          entry.constructors.push(`primary:${stripCommentsAndCollapse(content.slice(ch.startIndex, ch.endIndex))}`);
        } else if (ch.type === "class_body") {
          for (let j = 0; j < ch.namedChildCount; j++) {
            const member = ch.namedChild(j);
            if (member.type === "secondary_constructor") {
              const hdr = headerBeforeBody(member, content, new Set(["statements", "block", "function_body", "constructor_delegation_call"]));
              entry.constructors.push(`secondary:${hdr}`);
            } else if (member.type === "function_declaration" || member.type === "property_declaration") {
              const mMods = getModifiersText(member, content);
              if (!hasWord(mMods, "private") && !hasWord(mMods, "internal")) {
                entry.publicMembers.push(headerBeforeBody(member, content, new Set(["function_body", "block"])));
              }
            } else if (member.type === "class_declaration" || member.type === "object_declaration" || member.type === "companion_object") {
              walkKotlin(member, clsName);
            }
          }
        }
      }
      if (!foundPrimary && entry.kind === "class") {
        entry.constructors.unshift("primary:()");
      }
      return;
    }

    if (node.type === "companion_object") {
      const compName = `${enclosingClass || "Top"}.Companion`;
      const entry = ensureClass(compName, "companion", getModifiersText(node, content));
      for (let i = 0; i < node.namedChildCount; i++) {
        const ch = node.namedChild(i);
        if (ch.type === "class_body") {
          for (let j = 0; j < ch.namedChildCount; j++) {
            const member = ch.namedChild(j);
            if (member.type === "function_declaration" || member.type === "property_declaration") {
              const mMods = getModifiersText(member, content);
              if (!hasWord(mMods, "private") && !hasWord(mMods, "internal")) {
                entry.publicMembers.push(headerBeforeBody(member, content, new Set(["function_body", "block"])));
              }
            }
          }
        }
      }
      return;
    }

    if (!enclosingClass && (node.type === "function_declaration" || node.type === "property_declaration")) {
      const mMods = getModifiersText(node, content);
      if (!hasWord(mMods, "private") && !hasWord(mMods, "internal")) {
        topLevelExports.push(headerBeforeBody(node, content, new Set(["function_body", "block"])));
      }
      return;
    }

    for (let i = 0; i < node.namedChildCount; i++) {
      walkKotlin(node.namedChild(i), enclosingClass);
    }
  }

  function walkJava(node, enclosingClass = null) {
    if (["class_declaration", "interface_declaration", "record_declaration", "enum_declaration"].includes(node.type)) {
      const clsName = enclosingClass ? `${enclosingClass}.${findIdentifierName(node, content)}` : findIdentifierName(node, content);
      const kind = node.type.replace("_declaration", "");
      const mods = getModifiersText(node, content);
      const entry = ensureClass(clsName, kind, mods);

      if (node.type === "record_declaration") {
        const params = node.childForFieldName("parameters");
        if (params) entry.constructors.push(`record:${stripCommentsAndCollapse(content.slice(params.startIndex, params.endIndex))}`);
      }

      const body = node.childForFieldName("body");
      if (body) {
        for (let i = 0; i < body.namedChildCount; i++) {
          const member = body.namedChild(i);
          if (member.type === "constructor_declaration" || member.type === "compact_constructor_declaration") {
            entry.constructors.push(`ctor:${headerBeforeBody(member, content, new Set(["constructor_body", "block"]))}`);
          } else if (member.type === "method_declaration" || member.type === "field_declaration") {
            const mMods = getModifiersText(member, content);
            if (kind === "interface" || hasWord(mMods, "public") || hasWord(mMods, "protected")) {
              entry.publicMembers.push(headerBeforeBody(member, content, new Set(["block"])));
            }
          } else if (["class_declaration", "interface_declaration", "record_declaration", "enum_declaration"].includes(member.type)) {
            walkJava(member, clsName);
          }
        }
      }
      if (entry.constructors.length === 0 && kind === "class") {
        entry.constructors.push("ctor:implicit()");
      }
      return;
    }
    for (let i = 0; i < node.namedChildCount; i++) walkJava(node.namedChild(i), enclosingClass);
  }

  function walkSwift(node, enclosingClass = null) {
    if (node.type === "class_declaration" || node.type === "protocol_declaration") {
      const clsName = enclosingClass ? `${enclosingClass}.${findIdentifierName(node, content)}` : findIdentifierName(node, content);
      const prefix = stripCommentsAndCollapse(content.slice(node.startIndex, Math.min(node.endIndex, node.startIndex + 120)));
      const isProtocol = node.type === "protocol_declaration";
      const isExtension = /\bextension\s+/.test(prefix);
      const kind = isProtocol ? "protocol" : isExtension ? "extension" : "type";
      const entry = ensureClass(clsName, kind, getModifiersText(node, content));

      const body = node.childForFieldName("body") || (() => {
        for (let i = 0; i < node.namedChildCount; i++) {
          const ch = node.namedChild(i);
          if (ch.type.includes("body")) return ch;
        }
        return null;
      })();

      if (body) {
        for (let i = 0; i < body.namedChildCount; i++) {
          const member = body.namedChild(i);
          if (member.type === "init_declaration" || member.type === "protocol_function_declaration") {
            const hdr = headerBeforeBody(member, content, new Set(["function_body", "code_block"]));
            if (member.type === "init_declaration") entry.constructors.push(`init:${hdr}`);
            else entry.publicMembers.push(hdr);
          } else if (member.type === "function_declaration" || member.type === "property_declaration") {
            const mMods = getModifiersText(member, content);
            if (isProtocol || hasWord(mMods, "public") || hasWord(mMods, "open")) {
              entry.publicMembers.push(headerBeforeBody(member, content, new Set(["function_body", "computed_property"])));
            }
          } else if (member.type === "class_declaration" || member.type === "protocol_declaration") {
            walkSwift(member, clsName);
          }
        }
      }
      if (entry.constructors.length === 0 && kind === "type") {
        entry.constructors.push("init:implicit()");
      }
      return;
    }
    if (!enclosingClass && (node.type === "function_declaration" || node.type === "property_declaration")) {
      const mMods = getModifiersText(node, content);
      if (hasWord(mMods, "public") || hasWord(mMods, "open")) {
        topLevelExports.push(headerBeforeBody(node, content, new Set(["function_body", "computed_property"])));
      }
      return;
    }
    for (let i = 0; i < node.namedChildCount; i++) walkSwift(node.namedChild(i), enclosingClass);
  }

  function walkTsJs(node, isExported = false) {
    if (node.type === "export_statement") {
      for (let i = 0; i < node.namedChildCount; i++) {
        walkTsJs(node.namedChild(i), true);
      }
      return;
    }
    if (node.type === "class_declaration" || node.type === "interface_declaration") {
      const clsName = findIdentifierName(node, content);
      const kind = node.type === "interface_declaration" ? "interface" : "class";
      const entry = ensureClass(clsName, kind, isExported ? "export" : "");
      const body = node.childForFieldName("body");
      if (body) {
        for (let i = 0; i < body.namedChildCount; i++) {
          const member = body.namedChild(i);
          if (member.type === "method_definition" || member.type === "method_signature" || member.type === "construct_signature") {
            const mName = findIdentifierName(member, content);
            const hdr = headerBeforeBody(member, content, new Set(["statement_block"]));
            if (mName === "constructor" || member.type === "construct_signature") {
              entry.constructors.push(`ctor:${hdr}`);
            } else {
              const mMods = getModifiersText(member, content);
              if (!hasWord(mMods, "private") && !mName.startsWith("#")) {
                entry.publicMembers.push(hdr);
              }
            }
          } else if (member.type === "public_field_definition" || member.type === "property_signature" || member.type === "field_definition") {
            const mName = findIdentifierName(member, content);
            const mMods = getModifiersText(member, content);
            if (!hasWord(mMods, "private") && !mName.startsWith("#")) {
              entry.publicMembers.push(stripCommentsAndCollapse(content.slice(member.startIndex, member.endIndex).split("=")[0]));
            }
          }
        }
      }
      if (entry.constructors.length === 0 && kind === "class") {
        entry.constructors.push("ctor:implicit()");
      }
      return;
    }
    if (isExported && (node.type === "function_declaration" || node.type === "type_alias_declaration" || node.type === "lexical_declaration")) {
      topLevelExports.push(headerBeforeBody(node, content, new Set(["statement_block"])));
      return;
    }
    if (node.type === "program") {
      for (let i = 0; i < node.namedChildCount; i++) walkTsJs(node.namedChild(i), false);
    }
  }

  if (langId === "kotlin") walkKotlin(tree.rootNode);
  else if (langId === "java") walkJava(tree.rootNode);
  else if (langId === "swift") walkSwift(tree.rootNode);
  else walkTsJs(tree.rootNode);

  for (const c of Object.values(classes)) {
    c.constructors.sort();
    c.publicMembers.sort();
  }
  topLevelExports.sort();

  return {
    langId,
    classes,
    topLevelExports,
    backdoors: detectBackdoors(content),
  };
}

export function diffSignatureContracts(oldContract, newContract, filePath) {
  const violations = [];
  if (!oldContract || !newContract) return violations;

  // 1. Forbidden test backdoors introduced
  if (newContract.backdoors.length > oldContract.backdoors.length) {
    for (const b of newContract.backdoors) {
      violations.push(`[Test Backdoor Forbidden] ${filePath}:${b.line} introduced ${b.kind}: ${b.snippet}`);
    }
  }

  // 2. Existing classes: constructors 100% frozen, public members cannot be mutated/added for test hooks
  for (const [clsName, oldCls] of Object.entries(oldContract.classes)) {
    const newCls = newContract.classes[clsName];
    if (!newCls) {
      violations.push(`[Class Removed/Renamed During Test Phase] ${filePath}: ${clsName}`);
      continue;
    }
    const oldCtors = JSON.stringify(oldCls.constructors);
    const newCtors = JSON.stringify(newCls.constructors);
    if (oldCtors !== newCtors) {
      violations.push(
        `[Constructor Frozen] ${filePath} (${clsName}): constructors changed from ${oldCtors} -> ${newCtors}`
      );
    }
    const oldPub = JSON.stringify(oldCls.publicMembers);
    const newPub = JSON.stringify(newCls.publicMembers);
    if (oldPub !== newPub) {
      violations.push(
        `[Public Surface Frozen] ${filePath} (${clsName}): public members changed during test phase.`
      );
    }
  }

  // 3. No brand-new production classes or interfaces may be added during test phase (prevents 1-impl test interfaces!)
  for (const [clsName, newCls] of Object.entries(newContract.classes)) {
    if (!oldContract.classes[clsName]) {
      violations.push(
        `[New Production Type Forbidden in Test Phase] ${filePath}: cannot add ${newCls.kind} ${clsName} while writing tests (extract package-private/internal pure function instead).`
      );
    }
  }

  // 4. Top-level public/exported declarations cannot be added/altered during test phase (must be internal / non-exported)
  if (JSON.stringify(oldContract.topLevelExports) !== JSON.stringify(newContract.topLevelExports)) {
    violations.push(
      `[Public Top-Level Signature Frozen] ${filePath}: top-level public/exported functions changed (extracted pure helpers for tests must be 'internal' in Kotlin, non-exported in TS/JS, or package-private in Java/Swift).`
    );
  }

  return violations;
}

const FUNCTION_NODE_TYPES = new Set([
  "function_declaration",
  "secondary_constructor",
  "method_declaration",
  "constructor_declaration",
  "init_declaration",
  "method_definition",
  "arrow_function",
]);

const NESTING_NODE_TYPES = new Set([
  "if_expression",
  "if_statement",
  "when_expression",
  "switch_statement",
  "switch_expression",
  "for_statement",
  "for_in_statement",
  "enhanced_for_statement",
  "while_statement",
  "do_while_statement",
  "try_expression",
  "try_statement",
]);

const DECISION_NODE_TYPES = new Set([
  "if_expression",
  "if_statement",
  "when_entry",
  "switch_case",
  "switch_rule",
  "for_statement",
  "for_in_statement",
  "enhanced_for_statement",
  "while_statement",
  "do_while_statement",
  "catch_block",
  "catch_clause",
  "ternary_expression",
  "conditional_expression",
  "elvis_expression",
]);

function countEffectiveCodeLines(linesSlice) {
  let count = 0;
  let inBlockComment = false;
  for (const raw of linesSlice) {
    const t = raw.trim();
    if (!t) continue;
    if (inBlockComment) {
      if (t.includes("*/")) inBlockComment = false;
      continue;
    }
    if (t.startsWith("/*")) {
      if (!t.includes("*/")) inBlockComment = true;
      continue;
    }
    if (t.startsWith("//")) continue;
    count++;
  }
  return count;
}

function countParamsOnFunction(fnNode) {
  for (let i = 0; i < fnNode.namedChildCount; i++) {
    const ch = fnNode.namedChild(i);
    if (["function_value_parameters", "formal_parameters", "parameter_clause"].includes(ch.type)) {
      return ch.namedChildCount;
    }
  }
  // Swift puts `parameter` nodes directly under function_declaration / init_declaration
  let directParams = 0;
  for (let i = 0; i < fnNode.namedChildCount; i++) {
    if (fnNode.namedChild(i).type === "parameter") directParams++;
  }
  return directParams;
}

export async function analyzeFunctionMetrics(filePath, content) {
  const parsed = await parseSource(filePath, content);
  if (!parsed) return { totalCodeLines: countEffectiveCodeLines(content.split(/\r?\n/)), functions: [] };
  const lines = content.split(/\r?\n/);
  const functions = [];

  function measureBody(bodyNode) {
    let maxDepth = 0;
    let complexity = 1;

    function dfs(n, depth) {
      // Don't attribute inner nested function's complexity to outer function
      if (n !== bodyNode && FUNCTION_NODE_TYPES.has(n.type)) return;

      let nextDepth = depth;
      if (NESTING_NODE_TYPES.has(n.type)) {
        // `else if` should not increment nesting depth vertically
        const parent = n.parent;
        const isElseIf =
          (n.type === "if_statement" || n.type === "if_expression") &&
          parent &&
          (parent.type === "else_clause" ||
            ((parent.type === "if_statement" || parent.type === "if_expression") &&
              parent.childForFieldName?.("alternative")?.id === n.id));
        if (!isElseIf) {
          nextDepth = depth + 1;
          if (nextDepth > maxDepth) maxDepth = nextDepth;
        }
      }

      if (DECISION_NODE_TYPES.has(n.type)) {
        const text = content.slice(n.startIndex, Math.min(n.endIndex, n.startIndex + 20)).trim();
        const isDefaultCase =
          (n.type === "when_entry" && text.startsWith("else")) ||
          (n.type === "switch_case" && text.startsWith("default"));
        if (!isDefaultCase) complexity++;
      } else if (n.type === "binary_expression" || n.type === "conjunction_expression" || n.type === "disjunction_expression") {
        if (n.type === "conjunction_expression" || n.type === "disjunction_expression") {
          complexity += Math.max(1, n.namedChildCount - 1);
        } else {
          // Check operator token between first two children
          const opSlice = content.slice(n.namedChild(0)?.endIndex ?? n.startIndex, n.namedChild(1)?.startIndex ?? n.endIndex);
          if (opSlice.includes("&&") || opSlice.includes("||") || opSlice.includes("??")) complexity++;
        }
      }

      for (let i = 0; i < n.namedChildCount; i++) {
        dfs(n.namedChild(i), nextDepth);
      }
    }

    dfs(bodyNode, 0);
    return { maxDepth, complexity };
  }

  function walk(node) {
    if (FUNCTION_NODE_TYPES.has(node.type)) {
      const startLine = node.startPosition.row + 1;
      const endLine = node.endPosition.row + 1;
      const fnText = content.slice(node.startIndex, Math.min(node.endIndex, node.startIndex + 220));
      const mods = getModifiersText(node, content);
      const name =
        node.type === "arrow_function" && node.parent?.type === "variable_declarator"
          ? findIdentifierName(node.parent, content)
          : findIdentifierName(node, content);
      const isCtor = ["secondary_constructor", "constructor_declaration", "init_declaration"].includes(node.type) || name === "constructor";
      const isDeclarativeUi =
        /@Composable\b/.test(mods) ||
        /@Composable\b/.test(fnText) ||
        path.extname(filePath).toLowerCase() === ".tsx" ||
        path.extname(filePath).toLowerCase() === ".ets";

      const { maxDepth, complexity } = measureBody(node);
      functions.push({
        name,
        startLine,
        endLine,
        codeLines: countEffectiveCodeLines(lines.slice(startLine - 1, endLine)),
        paramCount: countParamsOnFunction(node),
        isCtor,
        isDeclarativeUi,
        maxNestingDepth: maxDepth,
        cyclomaticComplexity: complexity,
      });
    }
    for (let i = 0; i < node.namedChildCount; i++) walk(node.namedChild(i));
  }

  walk(parsed.tree.rootNode);
  return {
    totalCodeLines: countEffectiveCodeLines(lines),
    functions,
  };
}
