#!/usr/bin/env node
/**
 * file-classify.mjs
 * Lightweight, 100% Language-Agnostic Source vs. Test Path Classifier.
 *
 * Used strictly by physical guardrails (Stage 3b Production-File SHA-256 Freeze,
 * Subagent Prod/Test Write Separation, and Pre-PR Diff Audit) to distinguish test paths
 * from non-test production/config paths across any programming language or platform.
 */
import path from "node:path";

const NON_CODE_EXTS = new Set([
  ".md",
  ".markdown",
  ".txt",
  ".rst",
  ".adoc",
  ".json",
  ".json5",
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
  ".har",
  ".hsp",
  ".hap",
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
  "oh_modules",
]);

export function isTestFile(relPath) {
  const norm = String(relPath || "").replace(/\\/g, "/");
  if (/(^|\/)(\.audit|\.agents|\.agent-workflow)(\/|$)/.test(norm)) return false;
  if (/(^|\/)(test|tests|__tests__|spec|specs|androidTest|iosTest|ohosTest|screenshotTest|testing)(\/|$)/i.test(norm)) {
    return true;
  }
  const base = path.basename(norm);
  if (/^test_[^.]+\.[a-z0-9]+$/i.test(base)) return true; // Python `test_foo.py`
  if (/(_test|_tests|_spec|\.test|\.spec)\.[a-z0-9]+$/i.test(base)) return true; // Go/Rust/TS/ArkTS/Ruby `foo_test.go`, `foo.test.ets`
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
  if (/^(package|tsconfig|jsconfig|composer|Cargo|pyproject|oh-package|build-profile|module|app)\.json5?$/i.test(base)) {
    return false;
  }
  const ext = path.extname(base).toLowerCase();
  if (!ext || NON_CODE_EXTS.has(ext)) return false;
  return true;
}
