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
2. **DETERMINISTIC COMPONENT REUSE + SAFE FALLBACK**:
   - Check `math_hints.json`'s `matched_components` first and reuse every registered shared component (mapping `component_properties` to props).
   - If a reused shared component fails the visual gate after fixing parameters, **do NOT modify the shared component** — fall back to a page-local `private` function implementing `RAW_NODE_SPEC` 1:1 and mark it with:
     `// TODO(design-system): fallback from <ComponentName> due to visual diff`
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
3. **Implement UI**: Write clean, modular, responsive screen code with private helpers/colors to avoid symbol clashes.
4. **Render Real Screenshot**:
   - **Greenfield Android (repo already has Paparazzi)**: `./gradlew :app:recordPaparazziDebug --tests <TestClass>`
   - **Existing Android Repo without Paparazzi**: Split the pure visual screen into stateless `<Feature>Content.kt` (matching the repository's own string/resource/theme conventions, with no ViewModel/DI/Navigation coupling inside `<Feature>Content.kt`), and run the external snapshot & dual-gate bridge:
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
  > **Is this diff caused by code disagreeing with `raw_v1.json`, or is the code already faithful to `raw_v1.json` with the diff caused solely by font/platform rendering differences?**
  - **Code disagrees with `raw_v1.json`** → **`FAIL`** (cite exact code line vs `raw_v1.json` mismatch and bounce back to builder to fix).
  - **Code is faithful to `raw_v1.json`** → **`PASS_WITH_NOTES`** (pass with a 1-sentence note for developer awareness).
