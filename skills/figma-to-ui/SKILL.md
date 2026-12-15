---
name: figma-to-ui
description: Implement a Figma design screen into production-grade responsive UI (Android Compose, iOS SwiftUI, or HarmonyOS ArkUI) with 100% open-source tools, zero vision models, deterministic component reuse, and a 2-stage Dual-Layer Orthogonal Gate. Use when the user provides a Figma URL/fileKey/nodeId and asks to build, restore, or update a mobile UI screen.
---

# Figma-to-UI (Zero-Vision, Cross-Platform)

Convert a Figma frame into clean, responsive, data-driven UI code verified against real rendered screenshots — **zero vision models required**.

## One-Time Setup (Per Repo)
1. Install script dependencies once inside this skill directory:
   ```bash
   cd .github/skills/figma-to-ui && npm install
   ```
2. Set `FIGMA_TOKEN` in your environment.
3. *(Optional)* Copy `references/component_registry.example.json` to your repo (e.g. `component_registry.json`) and map your Design System components to Figma `componentSetId` / `componentId`.

## Core Engineering Rules
1. **ZERO VISION**: Never read or inspect PNG/JPG screenshots. Work strictly from `framelink.json`, `math_hints.json`, `assets_manifest.json`, `raw_v1.json`, and `verify_dual_gate.mjs` text diagnostics.
2. **REPOSITORY PAGE SCAFFOLD & DESIGN-SYSTEM PRECEDENCE (CODEBASE ARCHITECTURE > FIGMA DRIFT)**:
   - In an existing repository, inspect 1–2 recent sibling screens (`git log`) first and **always use the repository's standard page container / scaffold** (wrapping navigation bar, `loading`, `error`, `retry`, status-bar/safe-area insets, lifecycle) and **existing shared Design System components** (plus any `matched_components` in `math_hints.json`), implementing the Figma normal-state layout inside the scaffold's `content` slot.
   - **Do NOT modify shared components** unless the ticket explicitly asks to change them, and **NEVER abandon, unwrap, or replace the repository's standard page scaffold or shared Design System components with raw 1:1 `private` drawings because of a visual/metric diff against Figma** (designers frequently draw approximate headers/shells in Figma; production architecture and shared components always win). Configure the scaffold/component's supported public props/slots as closely to Figma as its API allows, and write page-local `private` functions only for genuinely screen-specific UI inside the `content` slot that no existing component covers.
3. **RESPONSIVE FLOW LAYOUT**:
   - Build screens with responsive containers (`Column`/`Row`/`Box`/`LazyColumn` on Compose; `VStack`/`HStack`/`ZStack`/`List` on SwiftUI; `Column`/`Row`/`Stack`/`List` on ArkUI).
   - Target **`0` `.offset()` calls** (derive exact `padding` and `spacedBy` gaps from `math_hints.json` / `raw_v1.json`; reserve `.offset()` strictly for genuinely bleeding/overlapping decorations).
   - Respect `raw_v1.json` bottom-to-top z-order (`children` array order).
4. **DATA-DRIVEN MODELS**:
   - Define typed UI state & item models (`data class` / `struct` / `interface`) for repeated cards/rows and pass a default-populated `uiState` into the top-level screen.
5. **USE EXPORTED ASSETS AS-IS**:
   - Copy every needed PNG from `assets_manifest.json` into the platform resource folder and render at its `absoluteRenderBounds`-aligned `box_dp` dimensions. Never hand-draw exported assets.
6. **NO FONT-WIDTH HACKS**:
   - Never tweak `letterSpacing` to chase cross-font glyph width differences. On Compose, always set `PlatformTextStyle(includeFontPadding = false)` and `LineHeightStyle(Alignment.Center, Trim.None)`.

## Mandatory 2-Stage Workflow

### Stage 1: Fetch, Build, Render & Self-Repair (Up to 3 Rounds)
0. **Screen Node Pre-Flight (HARD BLOCKER — NEVER GUESS UI FROM TEXT)**:
   - Verify the Figma URL points to a **single concrete Screen Frame** (`?node-id=X-Y`, NOT a whole-repo file URL without `node-id`, and NOT a `0-1` Page `CANVAS` or multi-screen `SECTION`).
   - If the URL lacks a screen `node-id` (or `figma_fetch.mjs` reports `FIGMA_MULTI_SCREEN_CONTAINER_BLOCKED`), run candidate discovery if `FIGMA_TOKEN` is set:
     ```bash
     FIGMA_TOKEN=$FIGMA_TOKEN node <skill_dir>/scripts/figma_fetch.mjs --discover <fileKey> --query "<Jira screen title/keywords>"
     ```
     Then **STOP immediately** and ask the user to confirm or provide the exact target screen Frame `node-id` / URL. **NEVER implement UI purely from Jira prose when a concrete Figma screen node has not been fetched!**
1. **Fetch & Normalize**:
   ```bash
   FIGMA_TOKEN=$FIGMA_TOKEN node <skill_dir>/scripts/figma_fetch.mjs <fileKey> <nodeId> ./figma_out/<screen> [component_registry.json]
   ```
2. **Read Structured Truth**:
   - `./figma_out/<screen>/framelink.json` (resolve `template` refs in `globalVars`)
   - `./figma_out/<screen>/math_hints.json` (`viewport_bg_color`, CSS-proportional `clamped_radii`, `scaled_texts`, `matched_components`, `boxes`)
   - `./figma_out/<screen>/assets_manifest.json` (exported PNGs, `components`, `text_boxes`, `system_chrome_boxes`)
   - `./figma_out/<screen>/raw_v1.json` (exact lossless Figma subtree & z-order)
3. **Implement UI**: Place the screen inside the repository's standard page scaffold/container (reusing its built-in `loading` / `error` / `retry` / header handling when the repo provides one), and write clean, modular, responsive `content` UI with private helpers to avoid symbol clashes.
4. **Render Real Screenshot**:
   - **Greenfield Android (repo already has Paparazzi)**: `./gradlew :app:recordPaparazziDebug --tests <TestClass>`
   - **Existing Android Repo without Paparazzi**: Keep the production screen wrapped in the repository's standard page scaffold, extract or pass the normal-state visual body `<Feature>Content.kt` (matching the repository's own string/resource/theme/component conventions, with no ViewModel/DI/Navigation coupling), and run the external snapshot & dual-gate bridge:
     ```bash
     node ~/.agent-workflow/scripts/legacy-compose-snapshot.mjs \
       --repo <repoRoot> \
       --feature-dir <relFeatureUiDir> \
       --composable <fully.qualified.FeatureContent> \
       --figma-dir <externalFigmaOutDir>
     ```
   - **iOS (SnapshotTesting)**: `xcodebuild test -scheme <Scheme> -destination <Simulator> -only-testing:<TestTarget>/<TestClass>`
   - **HarmonyOS (Hypium)**: `hvigorw test` / Hypium snapshot runner
5. **Run Dual-Layer Orthogonal Gate**:
   ```bash
   node <skill_dir>/scripts/verify_dual_gate.mjs ./figma_out/<screen>/ground_truth.png <rendered_png> ./figma_out/<screen>/assets_manifest.json
   ```
   - OS system chrome (Status Bar, Home Indicator, OS Keyboard) is automatically exempted.
   - **Exit code `0`**: **`PASS`** — Done!
   - **Exit code `1`**: Inspect every `[FAIL]` item + its attached `ASSET_SPEC` / `RAW_NODE_SPEC`, fix the root cause cleanly without breaking responsive layout, and repeat Steps 4–5 (up to 3 rounds).

### Stage 2: Independent Review Adjudication (Only if Residual `[FAIL]` Remains)
- The builder **cannot** self-waive residual failures. Instead, list each residual `[FAIL]` with its exact source file/line and `raw_v1.json` reference.
- Invoke an independent, read-only, zero-vision Review Agent to inspect the actual code against `raw_v1.json` and answer **one single question** per residual `[FAIL]`:
  > **Is this diff caused by screen-specific `content` code disagreeing with `raw_v1.json`, OR is the screen-specific code already faithful to `raw_v1.json` with the diff caused solely by (a) font/platform rendering differences or (b) built-in chrome/tokens/spacing owned by the repository's standard Page Scaffold or shared Design System components?**
  - **Screen-specific code disagrees with `raw_v1.json`** (or bypassed a repository Page Scaffold / shared component) → **`FAIL`** (cite exact code line vs `raw_v1.json` / repo component mismatch and bounce back to builder to fix).
  - **Screen-specific code is faithful to `raw_v1.json` and diff comes solely from font/platform rendering or reused repository Page Scaffold / Design System components** → **`PASS_WITH_NOTES`** (keep the repository's standard scaffold/component and pass with a 1-sentence note).
