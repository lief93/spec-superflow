#!/usr/bin/env node
/**
 * pick-golden-refs.mjs
 * 100% Language-Agnostic Zero-Doc Convention Discovery via Git Commit Recency Weighting.
 *
 * Works across ANY programming language (Kotlin, Java, Swift, TypeScript/JS, Python, Go,
 * Rust, C/C++, C#, Ruby, Dart, PHP, Scala, Vue/Svelte, etc.) without language-specific whitelists:
 *   1. Scans git commit history in the target module/directory (--months 6 default).
 *   2. Identifies source vs companion unit-test files across universal naming conventions
 *      (`*Test.*`, `*_test.*`, `test_*.*`, `*.test.*`, `*.spec.*`, `test/`, `tests/`, `spec/`).
 *   3. Promotes recently merged (production + companion test) pairs as [Golden Reference Pairs].
 *   4. Flags files untouched for > --legacy-months (default 18) as [Legacy Denylist].
 */
import fs from "node:fs";
import path from "node:path";
import { execSync } from "node:child_process";

const NON_CODE_EXTS = new Set([
  ".md",
  ".markdown",
  ".txt",
  ".rst",
  ".adoc",
  ".json",
  ". lock",
  ".lock",
  ".sum",
  ".yaml",
  ".yml",
  ".toml",
  ".ini",
  ".cfg",
  ".conf",
  ".properties",
  ".xml",
  ".plist",
  ".strings",
  ".storyboard",
  ".xib",
  ".html",
  ".css",
  ".scss",
  ".less",
  ".svg",
  ".png",
  ".jpg",
  ".jpeg",
  ".gif",
  ".webp",
  ".ico",
  ".bmp",
  ".ttf",
  ".otf",
  ".woff",
  ".woff2",
  ".pdf",
  ".zip",
  ".tar",
  ".gz",
  ".jar",
  ".aar",
  ".wasm",
  ".so",
  ".dylib",
  ".dll",
  ".exe",
  ".bin",
  ".pb",
  ".db",
  ".sqlite",
  ".mp3",
  ".mp4",
  ".mov",
  ".pro",
  ".bat",
  ".cmd",
]);

const IGNORED_DIRS = new Set([
  "node_modules",
  "build",
  "dist",
  "out",
  "target",
  "vendor",
  "Pods",
  "DerivedData",
  "coverage",
  "__pycache__",
]);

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
  const norm = String(relPath || "").replace(/\\/g, "/");
  if (/(^|\/)(test|tests|__tests__|spec|specs|androidTest|iosTest|ohosTest|testing)(\/|$)/i.test(norm)) {
    return true;
  }
  const base = path.basename(norm);
  if (/^test_[^.]+\.[a-z0-9]+$/i.test(base)) return true; // Python `test_foo.py`
  if (/(_test|_tests|_spec|\.test|\.spec)\.[a-z0-9]+$/i.test(base)) return true; // Go/Rust/Python/TS/Ruby `foo_test.go`, `foo.test.ts`, `foo_spec.rb`
  if (/(Test|Tests|Spec|IT)\.[a-z0-9]+$/.test(base)) return true; // JVM/Swift/C#/C++ `FooTest.kt`, `FooTests.cs`
  return false;
}

export function isSourceFile(relPath) {
  const norm = String(relPath || "").replace(/\\/g, "/");
  if (!norm || /(\.d\.ts$)/i.test(norm)) return false;
  const segments = norm.split("/");
  for (let i = 0; i < segments.length - 1; i++) {
    const seg = segments[i];
    if (seg.startsWith(".") || IGNORED_DIRS.has(seg)) return false;
  }
  const base = path.basename(norm);
  if (base.startsWith(".") || /^(gradlew|mvnw|Makefile|Dockerfile|LICENSE|NOTICE|CHANGELOG|README)(\..+)?$/i.test(base)) {
    return false;
  }
  if (/^(build|settings)\.gradle(\.kts)?$/i.test(base)) return false;
  if (/^(package|tsconfig|jsconfig|composer|Cargo|pyproject)\.json$/i.test(base)) return false;
  const ext = path.extname(base).toLowerCase();
  if (!ext || NON_CODE_EXTS.has(ext)) return false;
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
      if (entry.name.startsWith(".") || IGNORED_DIRS.has(entry.name)) {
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
  const lowerStem = stem.toLowerCase();
  const candidates = new Set([
    `${stem}Test${ext}`.toLowerCase(),
    `${stem}Tests${ext}`.toLowerCase(),
    `${stem}Spec${ext}`.toLowerCase(),
    `${stem}_test${ext}`.toLowerCase(),
    `${stem}_tests${ext}`.toLowerCase(),
    `${stem}_spec${ext}`.toLowerCase(),
    `test_${lowerStem}${ext}`,
    `${stem}.test${ext}`.toLowerCase(),
    `${stem}.spec${ext}`.toLowerCase(),
  ]);
  for (const f of allRepoSourceFiles) {
    if (!isTestFile(f)) continue;
    if (candidates.has(path.basename(f).toLowerCase())) return f;
  }
  return null;
}

export function pickGoldenReferences({ repo, target = ".", months = 6, legacyMonths = 18, top = 3 }) {
  const gitTop = (() => {
    try {
      return execSync("git rev-parse --show-toplevel", {
        cwd: repo,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
      }).trim();
    } catch {
      return repo;
    }
  })();

  const relTarget = path.isAbsolute(target) ? path.relative(gitTop, target) : target;
  const scopedFiles = walkFiles(gitTop, relTarget);
  const allRepoFiles = relTarget === "." ? scopedFiles : walkFiles(gitTop, ".");
  const gitStats = collectGitFileStats(gitTop);

  let maxRepoTs = 0;
  for (const s of gitStats.values()) if (s.latestTs > maxRepoTs) maxRepoTs = s.latestTs;
  const nowSec = maxRepoTs > 0 ? Math.max(Math.floor(Date.now() / 1000), maxRepoTs) : Math.floor(Date.now() / 1000);
  const recentCutoff = nowSec - months * 30 * 86400;
  const legacyCutoff = nowSec - legacyMonths * 30 * 86400;

  const prodFiles = scopedFiles.filter((f) => !isTestFile(f));
  const records = prodFiles.map((prodRel) => {
    const st = gitStats.get(prodRel) || {
      latestTs: 0,
      latestSha: "uncommitted",
      latestAuthor: "local",
      recentTouches: 0,
    };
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

  const nonLegacy = records.filter((r) => !r.isLegacy);
  const pool = nonLegacy.length > 0 ? nonLegacy : records;
  pool.sort((a, b) => {
    const scoreA = (a.isRecent ? 4 : 0) + (a.hasCompanionTest ? 2 : 0);
    const scoreB = (b.isRecent ? 4 : 0) + (b.hasCompanionTest ? 2 : 0);
    if (scoreB !== scoreA) return scoreB - scoreA;
    return b.pairTs - a.pairTs;
  });

  const goldenReferences = pool.slice(0, top);

  const legacyDenylist = records
    .filter((r) => r.isLegacy)
    .sort((a, b) => a.latestTs - b.latestTs)
    .map((r) => ({
      file: r.productionFile,
      lastTouched: r.latestCommitIso,
      warning: `Untouched for >${legacyMonths} months. Do NOT copy outdated patterns from this legacy file.`,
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

function isDirectCliRun(metaUrl) {
  const entry = process.argv[1];
  if (!entry || entry.startsWith("/$bunfs/")) return false;
  if (metaUrl === `file://${entry}`) return true;
  try {
    return metaUrl === `file://${fs.realpathSync(entry)}`;
  } catch {
    return false;
  }
}

if (isDirectCliRun(import.meta.url)) {
  const args = parseArgs(process.argv);
  const res = pickGoldenReferences(args);
  console.log(JSON.stringify(res, null, 2));
}
