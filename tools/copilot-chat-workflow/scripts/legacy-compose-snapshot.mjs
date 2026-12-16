#!/usr/bin/env node
/**
 * legacy-compose-snapshot.mjs
 * Zero-Repo-Pollution Paparazzi Snapshot Renderer & Dual-Layer Figma Verifier for Legacy Android Projects.
 *
 * Renders any legacy Android repository's stateless `@Composable` screen (`<Feature>Content`)
 * inside an external cached `com.android.library` Paparazzi micro-host (`~/.agent-workflow/paparazzi-host`)
 * using the legacy repo's exact `namespace` (`R.string.*`, `R.drawable.*`), `res/values-<lang>/strings.xml`,
 * `res/drawable`, `foundation/{theme,uicomponent}`, and feature UI files — WITHOUT modifying a single line
 * of the target business repository's `build.gradle` or `libs.versions.toml`!
 *
 * Then immediately runs `verify_dual_gate.mjs` (`ground_truth.png` vs rendered PNG) and returns the
 * 5-dimension pure-math visual diagnostics (zero vision models!).
 *
 * Usage:
 *   node legacy-compose-snapshot.mjs \
 *     --repo /path/to/Compose-ToDo \
 *     --feature-dir app/src/main/java/com/wisnu/kurniawan/composetodolist/features/notification/setting/ui \
 *     --composable com.wisnu.kurniawan.composetodolist.features.notification.setting.ui.NotificationSettingContent \
 *     --call "NotificationSettingContent()" \
 *     --figma-dir /path/to/figma_out/notification_settings
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execSync, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { getWorkflowHome } from "./memory-engine.mjs";
import { computeWorkspaceRunRoot } from "./jira-fetch.mjs";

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

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

function parseArgs(argv) {
  const args = {
    repo: process.cwd(),
    featureDir: "",
    extraDirs: [],
    composable: "",
    callExpr: "",
    figmaDir: "",
    hostDir: "",
    outPng: "",
  };
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--repo" && argv[i + 1]) args.repo = path.resolve(argv[++i]);
    else if (a === "--feature-dir" && argv[i + 1]) args.featureDir = argv[++i];
    else if (a === "--extra-dirs" && argv[i + 1]) {
      args.extraDirs = argv[++i].split(",").map((s) => s.trim()).filter(Boolean);
    } else if (a === "--composable" && argv[i + 1]) args.composable = argv[++i];
    else if (a === "--call" && argv[i + 1]) args.callExpr = argv[++i];
    else if (a === "--figma-dir" && argv[i + 1]) args.figmaDir = path.resolve(argv[++i]);
    else if (a === "--host-dir" && argv[i + 1]) args.hostDir = path.resolve(argv[++i]);
    else if (a === "--out-png" && argv[i + 1]) args.outPng = path.resolve(argv[++i]);
  }
  return args;
}

function findGradle813Binary() {
  const distsRoot = path.join(os.homedir(), ".gradle", "wrapper", "dists");
  if (fs.existsSync(distsRoot)) {
    const dirs = fs
      .readdirSync(distsRoot)
      .filter((d) => /^gradle-(8\.|9\.)/.test(d))
      .sort((a, b) => {
        const rank = (name) => {
          if (name.startsWith("gradle-8.1")) return 0;
          if (name.startsWith("gradle-8.")) return 1;
          if (name.startsWith("gradle-9.0")) return 2;
          return 3;
        };
        return rank(a) - rank(b) || a.localeCompare(b);
      });
    for (const d of dirs) {
      const sub = path.join(distsRoot, d);
      if (!fs.statSync(sub).isDirectory()) continue;
      for (const h of fs.readdirSync(sub)) {
        const bin = path.join(sub, h, d.replace(/-bin$|-all$/, ""), "bin", "gradle");
        if (fs.existsSync(bin)) return bin;
      }
    }
  }
  return "gradle";
}

function findAndroidSdkDir(repoDir) {
  if (process.env.ANDROID_HOME && fs.existsSync(process.env.ANDROID_HOME)) return process.env.ANDROID_HOME;
  if (process.env.ANDROID_SDK_ROOT && fs.existsSync(process.env.ANDROID_SDK_ROOT)) return process.env.ANDROID_SDK_ROOT;
  const repoLocal = path.join(repoDir, "local.properties");
  if (fs.existsSync(repoLocal)) {
    const m = fs.readFileSync(repoLocal, "utf8").match(/^sdk\.dir=(.+)$/m);
    if (m && fs.existsSync(m[1].trim())) return m[1].trim();
  }
  const macDefault = path.join(os.homedir(), "Library/Android/sdk");
  return fs.existsSync(macDefault) ? macDefault : "";
}

function copyMatchingFiles(srcDir, destDir, filterFn) {
  if (!fs.existsSync(srcDir)) return 0;
  let count = 0;
  for (const entry of fs.readdirSync(srcDir, { withFileTypes: true })) {
    const s = path.join(srcDir, entry.name);
    const d = path.join(destDir, entry.name);
    if (entry.isDirectory()) {
      count += copyMatchingFiles(s, d, filterFn);
    } else if (!filterFn || filterFn(s, entry.name)) {
      fs.mkdirSync(path.dirname(d), { recursive: true });
      fs.copyFileSync(s, d);
      count++;
    }
  }
  return count;
}

function isPureUiSafeKotlinFile(absFile) {
  const txt = fs.readFileSync(absFile, "utf8");
  // Skip Hilt ViewModel, Dagger Module, NavHost, or AndroidX Lifecycle/AppCompat ViewModel wrappers
  if (/@HiltViewModel|@Module|@InstallIn|StatefulViewModel<|NavGraphBuilder|AppCompatDelegate|hiltViewModel/.test(txt)) {
    return false;
  }
  return true;
}

function resolveVerifyDualGateScript() {
  const candidates = [
    path.join(getWorkflowHome(), "skills", "sf-figma", "scripts", "verify_dual_gate.mjs"),
    path.join(getWorkflowHome(), "skills", "figma-to-ui", "scripts", "verify_dual_gate.mjs"),
    path.resolve(__dirname, "../../../skills/figma-to-ui/scripts/verify_dual_gate.mjs"),
    path.join(os.homedir(), ".agents/skills/sf-figma/scripts/verify_dual_gate.mjs"),
  ];
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  return candidates[0];
}

function resolveNodePathForGate() {
  const candidates = [
    path.join(getWorkflowHome(), "skills", "sf-figma", "node_modules"),
    path.join(getWorkflowHome(), "skills", "figma-to-ui", "node_modules"),
    path.join(os.homedir(), ".copilot", "skills", "sf-figma", "node_modules"),
    path.join(os.homedir(), ".copilot", "skills", "figma-to-ui", "node_modules"),
    path.join(os.homedir(), ".agents", "skills", "sf-figma", "node_modules"),
    path.resolve(__dirname, "../../../skills/figma-to-ui/node_modules"),
    path.join(os.homedir(), ".gemini/antigravity/scratch/compose-figma-experiment/pipeline/oss/node_modules"),
  ];
  for (const c of candidates) {
    if (fs.existsSync(path.join(c, "jimp"))) return c;
  }
  return "";
}

export function runLegacyComposeSnapshot(opts) {
  const gitTop = execSync("git rev-parse --show-toplevel", {
    cwd: opts.repo,
    encoding: "utf8",
  }).trim();
  const namespace = detectAndroidNamespace(gitTop) || "com.legacy.snapshot";
  const hostRoot = opts.hostDir || path.join(getWorkflowHome(), "paparazzi-host");

  let viewportDp = [393, 852];
  let manifestPath = "";
  let groundTruthPng = "";
  if (opts.figmaDir) {
    manifestPath = path.join(opts.figmaDir, "assets_manifest.json");
    groundTruthPng = path.join(opts.figmaDir, "ground_truth.png");
    if (fs.existsSync(manifestPath)) {
      const mf = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
      if (Array.isArray(mf.viewport_dp) && mf.viewport_dp.length === 2) {
        viewportDp = mf.viewport_dp;
      }
    }
  }

  const pxWidth = Math.round(viewportDp[0] * 2);
  const pxHeight = Math.round(viewportDp[1] * 2);

  // 1. Write external Paparazzi host scaffold (0 files touched inside gitTop!)
  fs.mkdirSync(path.join(hostRoot, "app"), { recursive: true });
  fs.writeFileSync(
    path.join(hostRoot, "settings.gradle.kts"),
    [
      "pluginManagement {",
      "    repositories { google(); mavenCentral(); gradlePluginPortal() }",
      "}",
      "dependencyResolutionManagement {",
      "    repositoriesMode.set(RepositoriesMode.FAIL_ON_PROJECT_REPOS)",
      "    repositories { google(); mavenCentral() }",
      "}",
      'rootProject.name = "LegacyPaparazziBridge"',
      'include(":app")',
      "",
    ].join("\n"),
    "utf8"
  );
  fs.writeFileSync(
    path.join(hostRoot, "build.gradle.kts"),
    [
      "plugins {",
      '    id("com.android.library") version "8.7.3" apply false',
      '    id("org.jetbrains.kotlin.android") version "2.0.21" apply false',
      '    id("org.jetbrains.kotlin.plugin.compose") version "2.0.21" apply false',
      '    id("app.cash.paparazzi") version "1.3.5" apply false',
      "}",
      "",
    ].join("\n"),
    "utf8"
  );
  fs.writeFileSync(
    path.join(hostRoot, "gradle.properties"),
    "android.useAndroidX=true\nkotlin.code.style=official\norg.gradle.jvmargs=-Xmx2048m -Dfile.encoding=UTF-8\n",
    "utf8"
  );
  const sdkDir = findAndroidSdkDir(gitTop);
  if (sdkDir) {
    fs.writeFileSync(path.join(hostRoot, "local.properties"), `sdk.dir=${sdkDir}\n`, "utf8");
  }
  fs.writeFileSync(
    path.join(hostRoot, "app", "build.gradle.kts"),
    [
      "plugins {",
      '    id("com.android.library")',
      '    id("org.jetbrains.kotlin.android")',
      '    id("org.jetbrains.kotlin.plugin.compose")',
      '    id("app.cash.paparazzi")',
      "}",
      "android {",
      `    namespace = "${namespace}"`,
      "    compileSdk = 35",
      "    defaultConfig { minSdk = 26 }",
      "    compileOptions {",
      "        sourceCompatibility = JavaVersion.VERSION_17",
      "        targetCompatibility = JavaVersion.VERSION_17",
      "    }",
      '    kotlinOptions { jvmTarget = "17" }',
      "    buildFeatures { compose = true }",
      "}",
      "dependencies {",
      '    implementation(platform("androidx.compose:compose-bom:2024.10.01"))',
      '    implementation("androidx.compose.ui:ui")',
      '    implementation("androidx.compose.foundation:foundation")',
      '    implementation("androidx.compose.material3:material3")',
      '    implementation("androidx.compose.material:material-icons-extended")',
      '    testImplementation("junit:junit:4.13.2")',
      "}",
      "",
    ].join("\n"),
    "utf8"
  );

  // 2. Clean & sync pure UI source files + res/{values*,drawable*} into hostRoot/app/src/main
  const hostMainJava = path.join(hostRoot, "app/src/main/java");
  const hostMainRes = path.join(hostRoot, "app/src/main/res");
  const hostTestJava = path.join(hostRoot, "app/src/test/java");
  fs.rmSync(hostMainJava, { recursive: true, force: true });
  fs.rmSync(hostMainRes, { recursive: true, force: true });
  fs.rmSync(hostTestJava, { recursive: true, force: true });

  // Copy strings.xml & drawables from target repo
  const repoRes = path.join(gitTop, "app/src/main/res");
  if (fs.existsSync(repoRes)) {
    for (const d of fs.readdirSync(repoRes)) {
      if (/^values|^drawable/.test(d)) {
        copyMatchingFiles(
          path.join(repoRes, d),
          path.join(hostMainRes, d),
          (_abs, name) =>
            name === "strings.xml" || /\.(png|webp|jpg|jpeg|xml)$/i.test(name) && !/themes|styles|ic_launcher/i.test(name)
        );
      }
    }
  }

  // Copy requested feature pure UI files + extra foundation directories
  const javaRoot = path.join(gitTop, "app/src/main/java");
  const dirsToSync = [opts.featureDir, ...(opts.extraDirs || [])].filter(Boolean);
  let syncedKotlinFiles = 0;
  for (const relDir of dirsToSync) {
    const absSrcDir = path.isAbsolute(relDir) ? relDir : path.join(gitTop, relDir);
    if (!fs.existsSync(absSrcDir)) continue;
    const relToJava = path.relative(javaRoot, absSrcDir);
    const destDir = relToJava.startsWith("..")
      ? path.join(hostMainJava, path.basename(absSrcDir))
      : path.join(hostMainJava, relToJava);
    syncedKotlinFiles += copyMatchingFiles(
      absSrcDir,
      destDir,
      (absF, name) => name.endsWith(".kt") && isPureUiSafeKotlinFile(absF)
    );
  }

  const fqComposable = opts.composable;
  const simpleFn = fqComposable.split(".").pop();
  const callCode = opts.callExpr || `${simpleFn}()`;

  // 3. Write Paparazzi test
  const testFile = path.join(hostTestJava, "snapshot/LegacyFigmaSnapshotTest.kt");
  fs.mkdirSync(path.dirname(testFile), { recursive: true });
  fs.writeFileSync(
    testFile,
    [
      "package snapshot",
      "",
      "import app.cash.paparazzi.DeviceConfig",
      "import app.cash.paparazzi.Paparazzi",
      `import ${fqComposable}`,
      "import org.junit.Rule",
      "import org.junit.Test",
      "",
      "class LegacyFigmaSnapshotTest {",
      "    @get:Rule",
      "    val paparazzi = Paparazzi(",
      "        deviceConfig = DeviceConfig.PIXEL_5.copy(",
      `            screenWidth = ${pxWidth},`,
      `            screenHeight = ${pxHeight},`,
      "            density = com.android.resources.Density.XHIGH,",
      "            softButtons = false",
      "        ),",
      "        showSystemUi = false",
      "    )",
      "",
      "    @Test",
      "    fun captureScreen() {",
      `        paparazzi.snapshot("legacy_screen") { ${callCode} }`,
      "    }",
      "}",
      "",
    ].join("\n"),
    "utf8"
  );

  // 4. Execute Gradle Paparazzi recording
  const gradleBin = findGradle813Binary();
  const snapProc = spawnSync(
    gradleBin,
    [":app:recordPaparazziDebug", "--tests", "snapshot.LegacyFigmaSnapshotTest", "--console=plain"],
    {
      cwd: hostRoot,
      encoding: "utf8",
      timeout: 300_000,
      maxBuffer: 32 * 1024 * 1024,
    }
  );

  if (snapProc.status !== 0) {
    return {
      ok: false,
      stage: "PAPARAZZI_RENDER_FAILED",
      syncedKotlinFiles,
      error: `${snapProc.stdout || ""}\n${snapProc.stderr || ""}`.slice(-2500),
    };
  }

  const snapImagesDir = path.join(hostRoot, "app/src/test/snapshots/images");
  const snapFiles = fs.existsSync(snapImagesDir)
    ? fs.readdirSync(snapImagesDir).filter((f) => f.endsWith("legacy_screen.png"))
    : [];
  if (snapFiles.length === 0) {
    return { ok: false, stage: "SNAPSHOT_PNG_NOT_FOUND", syncedKotlinFiles };
  }
  const renderedPng = path.join(snapImagesDir, snapFiles[0]);
  if (opts.outPng) {
    fs.mkdirSync(path.dirname(opts.outPng), { recursive: true });
    fs.copyFileSync(renderedPng, opts.outPng);
  }

  // Auto-stage rendered UI screenshot(s) into active external run's `screenshots/` folder for `open-pr.mjs`!
  let stagedScreenshots = [];
  try {
    const runRoot = computeWorkspaceRunRoot(gitTop);
    const stateFile = path.join(runRoot, "state.json");
    if (fs.existsSync(stateFile)) {
      const st = JSON.parse(fs.readFileSync(stateFile, "utf8"));
      const issueDir = st.issueDir || (st.activeIssueKey ? path.join(runRoot, st.activeIssueKey) : "");
      if (issueDir) {
        const shotsDir = path.join(issueDir, "screenshots");
        fs.mkdirSync(shotsDir, { recursive: true });
        if (groundTruthPng && fs.existsSync(groundTruthPng)) {
          const refDest = path.join(shotsDir, "01-figma-reference.png");
          fs.copyFileSync(groundTruthPng, refDest);
          stagedScreenshots.push(refDest);
        }
        const actualDest = path.join(shotsDir, "02-ui-rendered.png");
        fs.copyFileSync(opts.outPng || renderedPng, actualDest);
        stagedScreenshots.push(actualDest);
      }
    }
  } catch {}

  // 5. Run Dual-Layer Orthogonal Pixel/SSIM Gate if `--figma-dir` has `ground_truth.png`
  if (groundTruthPng && fs.existsSync(groundTruthPng)) {
    const gateScript = resolveVerifyDualGateScript();
    const nodePath = resolveNodePathForGate();
    const gateArgs = [gateScript, groundTruthPng, opts.outPng || renderedPng];
    if (manifestPath && fs.existsSync(manifestPath)) gateArgs.push(manifestPath);

    const gateProc = spawnSync(process.execPath, gateArgs, {
      cwd: hostRoot,
      encoding: "utf8",
      env: {
        ...process.env,
        ...(nodePath ? { NODE_PATH: nodePath } : {}),
      },
      maxBuffer: 16 * 1024 * 1024,
    });

    return {
      ok: gateProc.status === 0,
      stage: gateProc.status === 0 ? "DUAL_GATE_PASS" : "DUAL_GATE_FAIL",
      namespace,
      syncedKotlinFiles,
      renderedPng: opts.outPng || renderedPng,
      groundTruthPng,
      dualGateDiagnostics: `${gateProc.stdout || ""}\n${gateProc.stderr || ""}`.trim(),
    };
  }

  return {
    ok: true,
    stage: "SNAPSHOT_RENDERED",
    namespace,
    syncedKotlinFiles,
    renderedPng: opts.outPng || renderedPng,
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
  if (!args.featureDir || !args.composable) {
    process.stderr.write(
      "Usage: node legacy-compose-snapshot.mjs --repo <dir> --feature-dir <relDir> --composable <fqName> [--figma-dir <dir>]\n"
    );
    process.exitCode = 2;
  } else {
    const res = runLegacyComposeSnapshot(args);
    process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
    process.exitCode = res.ok ? 0 : 1;
  }
}
