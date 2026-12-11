#!/usr/bin/env node
/**
 * pick-golden-refs.mjs
 * Zero-doc convention discovery via Git commit recency weighting.
 *
 * Why: Legacy enterprise repos contain mixed generations of code (3-year-old tech debt
 * alongside last month's reviewed standards). Naive grep picks the first hit and copies debt.
 *
 * Mechanism:
 *   1. Scans git commit history in the target module/directory (--months 6 default).
 *   2. Pairs production source files with their companion unit test files.
 *   3. Promotes recently merged (production + recent companion test) pairs as [Golden Reference Pairs].
 *   4. Flags files untouched for > --legacy-months (default 18) as [Legacy Denylist].
 *   5. Fingerprints DI & test conventions directly from the Golden Reference code.
 */
import fs from "node:fs";
import path from "node:path";
import { execSync } from "node:child_process";

const SOURCE_EXTS = new Set([".kt", ".java", ".swift", ".ts", ".tsx", ".ets", ".js", ".jsx"]);

function parseArgs(argv) {
  const args = {
    repo: process.cwd(),
    target: ".",
    months: 6,
    legacyMonths: 18,
    top: 3,
  };
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--repo" && argv[i + 1]) args.repo = path.resolve(argv[++i]);
    else if (a === "--target" && argv[i + 1]) args.target = argv[++i];
    else if (a === "--months" && argv[i + 1]) args.months = Number(argv[++i]);
    else if (a === "--legacy-months" && argv[i + 1]) args.legacyMonths = Number(argv[++i]);
    else if (a === "--top" && argv[i + 1]) args.top = Number(argv[++i]);
    else if (!a.startsWith("--") && args.target === ".") args.target = a;
  }
  return args;
}

export function isTestFile(relPath) {
  const norm = relPath.replace(/\\/g, "/");
  if (/(^|\/)(test|tests|__tests__|androidTest|iosTest|ohosTest)(\/|$)/i.test(norm)) return true;
  const base = path.basename(norm);
  return /(Test|Tests|Spec)\.(kt|java|swift|ts|tsx|ets|js|jsx)$|\.(test|spec)\.(ts|tsx|ets|js|jsx)$/.test(base);
}

function isSourceFile(relPath) {
  const ext = path.extname(relPath);
  if (!SOURCE_EXTS.has(ext)) return false;
  if (/(\.d\.ts|build\/|dist\/|node_modules\/|\.gradle\/)/i.test(relPath)) return false;
  return true;
}

function walkFiles(rootDir, subDir) {
  const absStart = path.resolve(rootDir, subDir);
  const startDir = fs.existsSync(absStart) && fs.statSync(absStart).isFile() ? path.dirname(absStart) : absStart;
  if (!fs.existsSync(startDir)) return [];
  const results = [];
  const stack = [startDir];
  while (stack.length) {
    const cur = stack.pop();
    for (const entry of fs.readdirSync(cur, { withFileTypes: true })) {
      if (entry.name.startsWith(".") || ["node_modules", "build", "dist", "Pods", "DerivedData"].includes(entry.name)) {
        continue;
      }
      const full = path.join(cur, entry.name);
      if (entry.isDirectory()) stack.push(full);
      else {
        const rel = path.relative(rootDir, full).replace(/\\/g, "/");
        if (isSourceFile(rel)) results.push(rel);
      }
    }
  }
  return results;
}

function collectGitFileStats(repoDir) {
  const stats = new Map();
  let raw = "";
  try {
    raw = execSync('git log --no-merges --format="COMMIT|%ct|%h|%an" --name-only -n 1000', {
      cwd: repoDir,
      encoding: "utf8",
      maxBuffer: 32 * 1024 * 1024,
      stdio: ["ignore", "pipe", "ignore"],
    });
  } catch {
    return stats;
  }

  let curCommit = null;
  for (const line of raw.split(/\r?\n/)) {
    if (!line.trim()) continue;
    if (line.startsWith("COMMIT|")) {
      const [, ts, sha, author] = line.split("|");
      curCommit = { ts: Number(ts), sha, author };
    } else if (curCommit) {
      const rel = line.trim().replace(/\\/g, "/");
      const existing = stats.get(rel);
      if (!existing) {
        stats.set(rel, {
          latestTs: curCommit.ts,
          latestSha: curCommit.sha,
          latestAuthor: curCommit.author,
          recentTouches: 1,
        });
      } else {
        existing.recentTouches += 1;
        if (curCommit.ts > existing.latestTs) {
          existing.latestTs = curCommit.ts;
          existing.latestSha = curCommit.sha;
          existing.latestAuthor = curCommit.author;
        }
      }
    }
  }
  return stats;
}

function findCompanionTest(prodRel, allRepoSourceFiles) {
  const ext = path.extname(prodRel);
  const stem = path.basename(prodRel, ext);
  const candidates = new Set([
    `${stem}Test${ext}`,
    `${stem}Tests${ext}`,
    `${stem}Spec${ext}`,
    `${stem}.test${ext}`,
    `${stem}.spec${ext}`,
  ]);
  for (const f of allRepoSourceFiles) {
    if (!isTestFile(f)) continue;
    if (candidates.has(path.basename(f))) return f;
  }
  return null;
}

function extractFingerprint(absFile) {
  if (!fs.existsSync(absFile)) return [];
  const txt = fs.readFileSync(absFile, "utf8").slice(0, 12000);
  const tags = [];
  const patterns = [
    ["@HiltViewModel", /@HiltViewModel\b/],
    ["@Inject constructor", /@Inject\s+constructor\b|@Inject\b/],
    ["@Autowired", /@Autowired\b/],
    ["@Injectable", /@Injectable\b/],
    ["StateFlow/SharedFlow", /\b(Mutable)?(StateFlow|SharedFlow)\b/],
    ["Jetpack Compose @Composable", /@Composable\b/],
    ["SwiftUI View / @Observable", /\b(@Observable|ObservableObject|:\s*View)\b/],
    ["ArkUI @Component", /@Component\b/],
    ["MockK", /\bio\.mockk\b|\bmockk\s*\(/],
    ["Mockito", /\borg\.mockito\b/],
    ["Turbine Flow Test", /\bapp\.cash\.turbine\b|\.test\s*\{/],
    ["Paparazzi Snapshot", /\bapp\.cash\.paparazzi\b/],
    ["JUnit5", /\borg\.junit\.jupiter\b/],
    ["JUnit4", /\borg\.junit\.Test\b/],
    ["Vitest/Jest", /\b(describe|it|test|expect)\s*\(/],
    ["XCTest / Swift Testing", /\b(XCTestCase|@Test)\b/],
  ];
  for (const [label, re] of patterns) {
    if (re.test(txt)) tags.push(label);
  }
  return tags;
}

export function pickGoldenReferences({ repo, target = ".", months = 6, legacyMonths = 18, top = 3 }) {
  const gitTop = (() => {
    try {
      return execSync("git rev-parse --show-toplevel", { cwd: repo, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
    } catch {
      return repo;
    }
  })();

  const relTarget = path.isAbsolute(target) ? path.relative(gitTop, target) : target;
  const scopedFiles = walkFiles(gitTop, relTarget);
  const allRepoFiles = relTarget === "." ? scopedFiles : walkFiles(gitTop, ".");
  const gitStats = collectGitFileStats(gitTop);

  // Use the latest commit timestamp in the repo as reference "now" if repo clock differs, else wall clock
  let maxRepoTs = 0;
  for (const s of gitStats.values()) if (s.latestTs > maxRepoTs) maxRepoTs = s.latestTs;
  const nowSec = maxRepoTs > 0 ? Math.max(Math.floor(Date.now() / 1000), maxRepoTs) : Math.floor(Date.now() / 1000);
  const recentCutoff = nowSec - months * 30 * 86400;
  const legacyCutoff = nowSec - legacyMonths * 30 * 86400;

  const prodFiles = scopedFiles.filter((f) => !isTestFile(f));
  const records = prodFiles.map((prodRel) => {
    const st = gitStats.get(prodRel) || { latestTs: 0, latestSha: "uncommitted", latestAuthor: "local", recentTouches: 0 };
    const testRel = findCompanionTest(prodRel, allRepoFiles);
    const testSt = testRel ? gitStats.get(testRel) : null;
    const pairTs = testSt ? Math.max(st.latestTs, testSt.latestTs) : st.latestTs;
    const isRecent = st.latestTs >= recentCutoff;
    const isLegacy = st.latestTs > 0 && st.latestTs < legacyCutoff;
    return {
      productionFile: prodRel,
      companionTestFile: testRel,
      latestCommitSha: st.latestSha,
      latestCommitIso: st.latestTs ? new Date(st.latestTs * 1000).toISOString().slice(0, 10) : "unknown",
      latestTs: st.latestTs,
      pairTs,
      hasCompanionTest: Boolean(testRel),
      isRecent,
      isLegacy,
    };
  });

  // Sort: 1) non-legacy with companion test + recent first, 2) recent without test, 3) newest overall
  const nonLegacy = records.filter((r) => !r.isLegacy);
  const pool = nonLegacy.length > 0 ? nonLegacy : records;
  pool.sort((a, b) => {
    const scoreA = (a.isRecent ? 4 : 0) + (a.hasCompanionTest ? 2 : 0);
    const scoreB = (b.isRecent ? 4 : 0) + (b.hasCompanionTest ? 2 : 0);
    if (scoreB !== scoreA) return scoreB - scoreA;
    return b.pairTs - a.pairTs;
  });

  const goldenReferences = pool.slice(0, top).map((item) => {
    const prodTags = extractFingerprint(path.join(gitTop, item.productionFile));
    const testTags = item.companionTestFile ? extractFingerprint(path.join(gitTop, item.companionTestFile)) : [];
    return {
      ...item,
      conventions: [...new Set([...prodTags, ...testTags])],
    };
  });

  const legacyDenylist = records
    .filter((r) => r.isLegacy)
    .sort((a, b) => a.latestTs - b.latestTs)
    .map((r) => ({
      file: r.productionFile,
      lastTouched: r.latestCommitIso,
      warning: `Untouched for >${legacyMonths} months. Do NOT copy DI, constructor, or base-class patterns from this legacy file.`,
    }));

  return {
    ok: true,
    scope: relTarget || ".",
    recentWindowMonths: months,
    legacyThresholdMonths: legacyMonths,
    goldenReferences,
    legacyDenylist,
  };
}

if (process.argv[1] && (import.meta.url === `file://${process.argv[1]}` || import.meta.url === `file://${fs.realpathSync(process.argv[1])}`)) {
  const args = parseArgs(process.argv);
  const res = pickGoldenReferences(args);
  console.log(JSON.stringify(res, null, 2));
}
