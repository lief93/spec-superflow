#!/usr/bin/env node
/**
 * discover-ui-kit.mjs
 * Automatic Zero-Doc Legacy UI-Kit, Theme Token, Localization & Architecture Scanner.
 *
 * Scans an existing repository before Figma-to-UI implementation so the generated UI
 * blends seamlessly into the legacy project's architecture and UI conventions:
 *   1. Android `namespace` / iOS module / web package root
 *   2. Shared UI components (`uicomponent/`, `designsystem/`, `components/`, `widget/`)
 *   3. Theme & color/shape/typography token files (`theme/`)
 *   4. Multi-locale string resource files (`res/values-<lang>/strings.xml`, `Localizable.strings`)
 *   5. Feature architecture pattern (`ViewModel`, `State`, `Action`, `Effect`, `Environment`, `DI`, `Navigation`)
 */
import fs from "node:fs";
import path from "node:path";
import { execSync } from "node:child_process";

function parseArgs(argv) {
  const args = { repo: process.cwd() };
  for (let i = 2; i < argv.length; i++) {
    if (argv[i] === "--repo" && argv[i + 1]) args.repo = path.resolve(argv[++i]);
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

export function detectAndroidNamespace(gitTop) {
  for (const rel of ["app/build.gradle", "app/build.gradle.kts"]) {
    const p = path.join(gitTop, rel);
    if (!fs.existsSync(p)) continue;
    const txt = fs.readFileSync(p, "utf8");
    const m = txt.match(/\bnamespace\s*[= ]\s*['"]([^'"]+)['"]/);
    if (m) return m[1].trim();
  }
  return "";
}

export function discoverLegacyUiKit(repoDir) {
  const gitTop = getGitTop(repoDir);
  const tracked = execSync("git ls-files", { cwd: gitTop, encoding: "utf8" })
    .split(/\r?\n/)
    .filter(Boolean);

  const namespace = detectAndroidNamespace(gitTop);

  // 1. Discover shared UI components
  const uiComponentFiles = tracked.filter((f) =>
    /(uicomponent|designsystem|ui\/components|common\/ui|widgets?)\/.*\.(kt|swift|tsx)$/i.test(f)
  );
  const sharedComposables = [];
  for (const rel of uiComponentFiles) {
    const abs = path.join(gitTop, rel);
    if (!fs.existsSync(abs)) continue;
    const content = fs.readFileSync(abs, "utf8");
    const re = /@Composable\s+fun\s+([A-Z][A-Za-z0-9_]*)\s*\(([\s\S]*?)\)\s*(?::|\{|=\s*)/g;
    for (const m of content.matchAll(re)) {
      const params = m[2]
        .split(/\r?\n/)
        .map((l) => l.trim().replace(/,\s*$/, ""))
        .filter(Boolean)
        .slice(0, 6)
        .join(", ");
      sharedComposables.push({
        name: m[1],
        file: rel,
        signature: `${m[1]}(${params})`,
      });
    }
  }

  // 2. Discover Theme & Token files
  const themeFiles = tracked.filter((f) => /(theme|tokens)\/.*\.(kt|swift|tsx|ts)$/i.test(f));
  const themeTokens = [];
  for (const rel of themeFiles) {
    const abs = path.join(gitTop, rel);
    if (!fs.existsSync(abs)) continue;
    const content = fs.readFileSync(abs, "utf8");
    for (const m of content.matchAll(/^(?:val|const val)\s+([A-Za-z0-9_]+)\s*=/gm)) {
      themeTokens.push({ name: m[1], file: rel });
    }
  }

  // 3. Discover Localization files (multi-locale parity requirement!)
  const androidStringsFiles = tracked.filter((f) => /\/res\/values[^/]*\/strings\.xml$/.test(f)).sort();
  const iosStringsFiles = tracked.filter((f) => /Localizable\.strings$/.test(f)).sort();

  // 4. Discover Feature Architecture Layers & Navigation
  const hasHiltViewModel = tracked.some((f) => {
    if (!f.endsWith("ViewModel.kt")) return false;
    try {
      return fs.readFileSync(path.join(gitTop, f), "utf8").includes("@HiltViewModel");
    } catch {
      return false;
    }
  });
  const hasStatefulViewModel = tracked.some((f) => {
    if (!f.endsWith("ViewModel.kt")) return false;
    try {
      return fs.readFileSync(path.join(gitTop, f), "utf8").includes("StatefulViewModel<");
    } catch {
      return false;
    }
  });
  const hasEnvironmentDiPattern = tracked.some((f) => /\/features\/.*\/di\/.*Module\.kt$/.test(f));
  const navHostFiles = tracked.filter((f) => /NavHost\.kt$|NavGraph\.kt$|Flow\.kt$/.test(f));

  return {
    ok: true,
    namespace,
    sharedUiComponentFilesCount: uiComponentFiles.length,
    sharedComposables: sharedComposables.slice(0, 40),
    themeFiles,
    themeTokensSample: themeTokens.slice(0, 35),
    localization: {
      androidStringsFiles,
      multiLocaleParityRequired: androidStringsFiles.length > 1,
      iosStringsFiles,
    },
    architectureContract: {
      hasHiltViewModel,
      hasStatefulViewModel,
      hasEnvironmentDiPattern,
      navHostFiles,
      mandatoryUiSplitPattern:
        "Split every Figma feature into: (1) Pure stateless `<Feature>Content.kt` + `<Feature>State.kt` + `<Feature>Action.kt` (zero Hilt/Navigation imports, using `stringResource(R.string.*)` & `painterResource(R.drawable.*)` + named top-level semantic Color tokens, 0 inline `Color(0x...)` inside `@Composable`, 0 hardcoded UI strings in `Text(...)`, 0 `.offset()` layout hacks), and (2) `<Feature>Screen.kt` + `@HiltViewModel <Feature>ViewModel.kt` + `I<Feature>Environment.kt` + Hilt `@Module` + `NavHost` route wiring + `<Feature>ViewModelTest.kt`.",
    },
  };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const args = parseArgs(process.argv);
  console.log(JSON.stringify(discoverLegacyUiKit(args.repo), null, 2));
}
