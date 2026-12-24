---
name: figma-to-ui
description: Implement a Figma design screen into production-grade responsive UI (Android Compose, iOS SwiftUI, or HarmonyOS ArkUI) with 100% open-source tools, zero vision models, auto-discovered external component registry, sibling-page precedent verification, and a 2-stage Dual-Threshold Orthogonal Gate. Use when the user provides a Figma URL/fileKey/nodeId and asks to build, restore, or update a mobile UI screen.
---

# Figma-to-UI (`sf-figma` — Zero-Vision, Auto-Bootstrapped Component Registry)

Convert a Figma frame into clean, responsive, data-driven UI code that reuses the repository's existing page shells & shared components and passes real rendered screenshot verification — **zero vision models, zero repo pollution**.

## Core Engineering Rules
1. **ZERO VISION**: Never read or inspect PNG/JPG screenshots. Work strictly from `framelink.json`, `math_hints.json`, `assets_manifest.json`, and `verify_dual_gate.mjs` text diagnostics (querying `raw_v1.json` only by specific node `id` when inspecting a reported `[FAIL]` `RAW_NODE_SPEC` or folded node).
2. **REPOSITORY CONVENTIONS OVER RAW FIGMA LITERALS**:
   - **The baseline is the spec. You do not touch it.** If the baseline looks wrong, stop and ask, don't edit it.
   - Figma defines **what** the screen shows (hierarchy, layout intent, visual semantics); the host repository's existing sibling screens define **how** code expresses it (shared components, theme/design-system tokens, resource/localization access, and state wiring).
   - Map Figma values onto the repository's established conventions and design system whenever the codebase already defines them; use raw Figma numeric/style literals only in greenfield repos or dimensions where the repository has no established convention. Never bypass or wrap-override repository conventions just to chase raw Figma numbers.
3. **AUTO-BOOTSTRAPPED EXTERNAL COMPONENT REGISTRY + SIBLING PRECEDENT**:
   - External per-project registry is persisted at `~/.agent-workflow/memory/projects/<project-slug>/component_registry.json` and mirrored inside the workspace at `<repoRoot>/.audit/.runtime/component_registry.json` (`math_hints.json` exposes `workspace_registry_path`, `component_registry_path`, and `component_registry_exists`). Always read/write `workspace_registry_path` (`<repoRoot>/.audit/.runtime/component_registry.json`, excluded via `.git/info/exclude`) so edits stay inside the workspace with zero permission prompts and zero tracked files in Git (`figma_fetch.mjs` syncs it bidirectionally to persistent external memory).
   - **First-run bootstrap (or new unmatched Figma instances)**: When `component_registry_exists` is `false` (or `figma_component_candidates` contains unmatched components), scan the repository's shared UI component directory and 2–3 complete data-driven sibling screens (`git log`) to map existing code components across 3 tiers:
     - **`"page_shell"` & `"atomic"` (domain-agnostic containers & Design System controls):** Reusable across all features regardless of business domain (audited at component-level `80.0% / 0.72` for Design-System token micro-diffs):
       - `"page_shell"`: the complete outer page container/scaffold actually used by data-driven sibling screens (owning cross-cutting page state/error parameters as well as top-bar chrome; bind `"figma_box_region": "top_bar"` or `"figma_name_contains"` so visual verification masks/aligns its header band while runtime state/error handling delegates to the container rather than hand-rolling duplicate branches inside `content`);
       - `"atomic"`: shared Design System controls (buttons, inputs, switches, bars).
     - **`"business_composite"` (domain-bearing cards/rows/sections):** Judge strictly by **domain semantics**, never by superficial structural similarity (e.g., two unrelated domain concepts that both happen to display text and an icon):
       - *Different domain semantics* → write a dedicated component (never force cross-domain reuse or register it in `component_registry.json`).
       - *Same domain semantics & identical component contract* → reuse directly (matched strictly via exact `figma_component_set_ids` / `figma_component_ids` / `child_component_ids`, never `figma_name_contains`).
       - *Same domain semantics, many divergent visual details* → extend the existing component **non-destructively** (defaulted/additive parameters so all existing callers and pages remain 100% unaffected, verified on existing callers via `sf-blast-radius`), **without** registering the divergent variant in `component_registry.json` at `80%` to excuse unimplemented details (the rendered variant must still match its Figma design details at strict `94% / 0.88`); **if uncertain whether non-destructive extension or a separate component is cleaner, present the concrete reasons and trade-offs via `sf-clarify` for the developer to decide**.
   - **Sibling-page precedent & strict default threshold (`px >= 80.0%, SSIM >= 0.72`)**:
     - By default, all registered components (including `page_shell` top-bars) must satisfy **`px >= 80.0%, SSIM >= 0.72`**, which tolerates genuine Design-System micro-diffs (standard icon strokes, corner radii, subtle token shifts, `<= 12dp` bar/button height differences) while **failing** on wrong theme colors, wrong button variants, disabled state bugs, or `2x` height mismatches.
     - If a reused component fails `80% / 0.72`, **first check whether you missed a supported component prop/variant** (e.g. `backgroundColor`, `immersive`, `showTopBar`, `variant`).
     - **NEVER lower `component_thresholds` or per-component `thresholds` below `80% / 0.72` without proven sibling precedent**: only if you verify via existing sibling screens in the repository (`git log` / sibling screen imports, or `figma_fetch.mjs --check-siblings` when sibling frames share the same Figma file) that the codebase already uses that exact component with its built-in styling/icons may you record a precedent-backed `thresholds` override (citing the sibling file/commit in `"notes"`) or let Stage 2 adjudicate `PASS_WITH_NOTES` once all configurable props match. Otherwise treat an unresolvable `> 20%` diff as a real mismatch and clarify with the user rather than forcing a mismatched component or silently lowering thresholds.
4. **RESPONSIVE FLOW LAYOUT**:
   - Build custom `content` with responsive containers (`Column`/`Row`/`Box`/`LazyColumn` on Compose; `VStack`/`HStack`/`ZStack`/`List` on SwiftUI; `Column`/`Row`/`Stack`/`List` on ArkUI).
   - Target **`0` `.offset()` calls** (derive exact `padding` and `spacedBy` gaps from `math_hints.json` (`boxes`); reserve `.offset()` strictly for genuinely bleeding/overlapping decorations).
   - Respect `framelink.json` / `raw_v1.json` bottom-to-top z-order (`children` array order).
5. **CLEAN PRODUCTION SIGNATURES, SEMANTIC LISTS & DOMAIN MODELS**:
   - Follow `sf-design` and sibling screens' state-hoisting conventions. Whenever 2 or more repeated cards/items/rows share a structure, define typed item models and render them via a real list container (`LazyColumn`/`LazyRow` on Compose, `List`/`LazyVStack` on SwiftUI, `List`/`ForEach` on ArkUI)—never copy-paste hardcoded blocks for each item. Keep production screen/component signatures free of hardcoded mock/preview default payloads—pass sample/preview state strictly at `@Preview` or snapshot-test call sites.
6. **USE EXPORTED ASSETS AS-IS (ZERO GUESSING)**:
   - Never invent or guess shapes, icons, or colors from layer names. Copy every needed non-text graphic/icon PNG from `assets_manifest.json` (excluding only icons already owned inside a reused `matched_components` repository component) into the platform resource folder and render at its `box_dp` dimensions. Never hand-draw exported assets or blind-guess repository icons by name.
7. **NO FONT-WIDTH HACKS**:
   - Never tweak `letterSpacing` to chase cross-font glyph width differences. On Compose, set `PlatformTextStyle(includeFontPadding = false)` and `LineHeightStyle(Alignment.Center, Trim.None)` on custom text styles.

## Mandatory 2-Stage Workflow

### Stage 1: Fetch, Bootstrap Component Registry (First Run), UI Subagent Inner Loop (Until 0 Unwaivable Failures) & Main Agent Final Gate
Online requests inherit FIGMA_TOKEN from the process environment. Never put the token on the command line.

0. **Screen Node Pre-Flight (STOP & ASK IF TARGET SCREEN OR STATE FRAMES ARE UNCERTAIN)**:
   - Check the fetched Figma node outline (`figmaTargets` or `probe_summary.json`) against the ticket. Whenever the URL lacks a screen `node-id`, points to a multi-screen page/section/flow board, does not clearly match the requested screen, **or whenever the ticket/spec requires UI states, variants, or fields (`Loading`, `Error`, `Empty`, tab/filter/toggle states, etc.) that are missing, hidden, or empty in the linked Figma Frame(s)**, first look up the fact in the same Figma file via `--discover`:
     ```bash
     node .audit/.runtime/skills/sf-figma/scripts/figma_fetch.mjs --discover <fileKey> [--query "<keywords>"]
     ```
     Then **STOP immediately via `sf-clarify`** whenever (a) the target screen Frame is uncertain, (b) `--discover` reveals candidate sibling state Frames to confirm, or (c) a ticket-required UI state or field has no matching Frame / is empty or conflicts with Figma—asking the user to confirm the discovered Frame(s), supply another Figma link, or confirm implementing that state without a separate Figma Frame using existing repository components (never silently assuming no Frame exists or inventing unshown UI).
1. **Fetch & Auto-Match External Registry (or Reuse Step 1 Grounding Output)**:
   Store per-task Figma output inside `<repoRoot>/.audit/<issue-key>/figma-<nodeId>` (automatically excluded via `.git/info/exclude`). Step 1/2 Coordinator probing & design read only `probe_summary.json` (zero coordinates/styles, full semantic text & slot outline); Step 4 UI implementation initially reads `framelink.json` (resolving `template` references in `globalVars`), `math_hints.json`, and `assets_manifest.json`—do **not** read the entire `raw_v1.json` upfront (use `RAW_NODE_SPEC` emitted by `verify_dual_gate.mjs` or look up specific node `id`s in `raw_v1.json` only on `[FAIL]` or folded nodes). If `raw_v1.json` was already fetched there during Step 1, reuse it directly (run `--reapply-registry` if `component_registry.json` changed); otherwise fetch now:
   ```bash
   node .audit/.runtime/skills/sf-figma/scripts/figma_fetch.mjs <fileKey> <nodeId> <repoRoot>/.audit/<issue-key>/figma-<nodeId> --repo <repoRoot>
   ```
2. **Read Structured Truth & Bootstrap/Update Component Registry if Needed**:
   - Read `<externalFigmaOutDir>/math_hints.json` (`workspace_registry_path`, `component_registry_path`, `component_registry_exists`, `matched_components`, `figma_component_candidates`, `viewport_bg_color`, `clamped_radii`, `scaled_texts`, `boxes`), `framelink.json` (resolving `template` references in `globalVars`), and `assets_manifest.json`—do **not** read the entire `raw_v1.json` upfront (query specific node `id`s in `raw_v1.json` only when inspecting a reported `[FAIL]` `RAW_NODE_SPEC` or folded node).
   - **If `component_registry_exists === false` (first UI page in this repo) or reusable repo components are not yet registered**:
     1. Inspect the repo's shared UI component folder and 2–3 sibling screens (`git log`) to identify the repo's `page_shell` container and shared `atomic` / `business_composite` components (optionally cross-checking sibling frames in the Figma file via `figma_fetch.mjs --check-siblings <fileKey> --name "<header/button>" --exclude-node <nodeId>`);
     2. Write `component_registry.json` to `workspace_registry_path` (`<repoRoot>/.audit/.runtime/component_registry.json`, see `.audit/.runtime/skills/sf-figma/references/component_registry.example.json`) and re-apply offline in 5ms (which automatically syncs it to persistent external project memory):
        ```bash
        node .audit/.runtime/skills/sf-figma/scripts/figma_fetch.mjs --reapply-registry <externalFigmaOutDir> --repo <repoRoot>
        ```
3. **Implement UI & Run UI Subagent Inner Loop Until `0` Unwaivable Failures**:
   - Reuse every `matched_components` entry (including wrapping the screen in the repo's `page_shell` when present and implementing the Figma body inside its `content` slot), and build custom `content` modularly and responsively.
   - **UI Implementation Subagent owns the iterative inner loop (`Implement -> Render [vpW, vpH] Snapshot -> Run verify_dual_gate.mjs -> Fix 100% of unwaivable [FAIL] items -> Repeat until custom failures reach 0`, keeping the best checkpoint and reverting an edit if visual gate metrics regress)** inside its own focused context (migrating/fixing modularly section-by-section on tall multi-section screens rather than stopping after partial fixes). If a UI subagent's context grows before reaching `0` unwaivable failures, it reports the remaining failure count and the Coordinator spawns a **fresh UI-fix subagent** pointed at `<externalFigmaOutDir>/dual_gate_report.json` until `0` custom/missing failures remain—partial fixes never advance.
4. **Render Full-Height Stateless Snapshot(s) & Cover All UI States**:
   - **Stateless Component Snapshots Only (Live Device Screencaps Forbidden):** `verify_dual_gate.mjs` only accepts deterministic, stateless UI component snapshots rendered directly from the pure UI layer (`@Composable` / SwiftUI `View` / ArkUI `@Component` or `@Builder`) with explicit state data—**never** feed `adb exec-out screencap`, `xcrun simctl io screenshot`, or `hdc shell snapshot_display` live device screenshots into `verify_dual_gate.mjs` (rejected in code via `[Snapshot:LiveScreencapForbidden]`).
   - **Decouple Repo-Committed Snapshots from `.audit/` Figma Verification PNGs:**
     - *Repository-committed snapshot tests:* Keep 100% fidelity to existing sibling snapshot tests in Git (preserving the repo's own `DeviceConfig`, `RenderingMode.SHRINK`, naming, and golden directories).
     - *Figma verification PNGs (`<repoRoot>/.audit/<issue-key>/figma-<nodeId>/rendered.png`, untracked via `.git/info/exclude`):* Always render at exact Figma `viewport_dp` (`[vpW, vpH]` full scrollable frame height, `showSystemUi = false`) so canvas aspect ratio matches `ground_truth.png` `1:1` (`<= 2.0%` tolerance). If you temporarily add a capture helper inside a repo test file to export `<externalFigmaOutDir>/rendered.png` using the project's internal dependencies, remove that temporary helper via file edit **before** running `verify_dual_gate.mjs` so `dual_gate_report.json` binds to the clean final `diffFingerprint`.
   - **Recommended Full-Height (`[vpW, vpH]`) Snapshot Runners Across All 3 Platforms:**
     - **Android (Compose):**
       - *Existing `Paparazzi` (preferred):* `Paparazzi(deviceConfig = DeviceConfig.PIXEL_5.copy(screenWidth = vpW * density, screenHeight = vpH * density, softButtons = false), showSystemUi = false)` — renders full `[vpW, vpH]` height (expanding scrollable lists without vertical clipping or `SHRINK` height loss).
       - *Existing `Roborazzi`:* `@Config(qualifiers = "w<vpW>dp-h<vpH>dp-xhdpi")` + `captureRoboImage("<externalFigmaOutDir>/rendered.png")`.
       - *Android repo without snapshot runner:* `legacy-compose-snapshot.mjs` (renders inside external `~/.agent-workflow/paparazzi-host` at exact `viewport_dp` `[vpW, vpH]`, touching zero repo files):
         ```bash
         node .audit/.runtime/scripts/legacy-compose-snapshot.mjs \
           --repo <repoRoot> \
           --feature-dir <relFeatureUiDir> \
           --extra-dirs <relFoundationThemeAndUiComponentDirs> \
           --composable <fully.qualified.ScreenOrContentComposable> \
           --call "<ScreenOrContentCallWithLoadedPreviewData>" \
           --figma-dir <externalFigmaOutDir>
         ```
     - **iOS (SwiftUI / UIKit):**
       - *Existing `swift-snapshot-testing` (`SnapshotTesting`, preferred):* `assertSnapshot(of: view, as: .image(layout: .fixed(width: vpW, height: vpH)))`.
       - *Zero-dependency `XCTest` fallback:* host the stateless view in `UIHostingController(rootView: view.frame(width: vpW, height: vpH))` and render at exact `CGSize(width: vpW, height: vpH)` via `UIGraphicsImageRenderer` to `<externalFigmaOutDir>/rendered.png`.
     - **HarmonyOS (ArkUI):**
       - *Native `ohosTest` (`Hypium` + `@ohos.arkui.componentSnapshot`):* render the stateless `@Builder` / `@Component` with explicit `.width(vpW).height(vpH)` via `componentSnapshot.createFromBuilder(...)` and pack the `PixelMap` to `<externalFigmaOutDir>/rendered.png` via `@ohos.multimedia.image` (`ImagePacker`).
   - **Full UI State Coverage (`Loaded/Success`, `Loading`, `Error`, `Empty`, Tab/Filter/Toggle Variants):**
     - *States with a Figma Frame:* Fetch each state's Frame into its own `.audit/<issue-key>/figma-<nodeId>/` directory, pass the matching deterministic `UiState` to render its full-height `[vpW, vpH]` snapshot, and run `verify_dual_gate.mjs` on **every** `figma-<nodeId>` directory (`open-pr.mjs` enforces all discovered `figma-*` directories).
     - *States confirmed to have no separate Figma Frame* (only after checking the Figma file via `--discover` and confirming with the user via `sf-clarify` when the ticket requires those states): **never** compare an `Error` or `Loading` render against the `Loaded` Figma `ground_truth.png`; instead, exercise and assert every confirmed non-Figma UI state (`Loading`, `Error`, `Empty`, switched tabs/toggles) in the repository's committed component/snapshot tests so all states are proven crash-free and non-blank.
5. **Run Dual-Threshold Orthogonal Gate (UI Subagent Inner Loop + Main Agent 1-Shot Final Check):**
   ```bash
   node .audit/.runtime/skills/sf-figma/scripts/verify_dual_gate.mjs <externalFigmaOutDir>/ground_truth.png <rendered_png> <externalFigmaOutDir>/assets_manifest.json --repo <repoRoot> [--component-px 80] [--component-ssim 0.72]
   ```
   - `verify_dual_gate.mjs` persists a repo-diff-fingerprinted `<externalFigmaOutDir>/dual_gate_report.json` (immutable via harness lock; read-only access allowed).
   - **UI Subagent inner loop:** Repeat Steps 4–5 inside the UI subagent until `0` custom/missing/aspect/border/icon failures remain, keeping the best checkpoint and reverting any edit if visual gate metrics regress (spawning a fresh UI-fix subagent pointed at `<externalFigmaOutDir>/dual_gate_report.json` if context grows—never advancing on partial fixes).
   - **Main Agent 1-shot final verification:** Once the UI subagent reports clean, **the Main Agent (Coordinator) MUST run `verify_dual_gate.mjs` personally once** in its own terminal and read `<externalFigmaOutDir>/dual_gate_report.json` (`failures[]`) directly—never trusting an implementation worker's prose summary, never editing UI code inline in the Coordinator, and bouncing any remaining unwaivable `[FAIL]` to a fresh subagent with file pointers.
   - **Custom `content` & exported assets** outside `matched_components` are audited at strict **`px >= 94.0% / SSIM >= 0.88`**, plus rigid icon-shape IoU (`>= 62%`), subtle surface background (`ΔRGB < 8.0`), and perimeter border contract checks (with automatic vertical content-origin alignment when a registered `page_shell` header has a different height from Figma's mock header).
   - **Registered `matched_components`** (`page_shell` / `business_composite` / `atomic`) are audited under **component-level thresholds** (`component_thresholds` in `component_registry.json` or `--component-px` / `--component-ssim`), verifying component presence & text while tolerating the repo component's own Design System token/height/icon differences.
   - **Exit code `0`**: **`PASS`** — Done!
   - **Exit code `1`**: Inspect every `[FAIL]` item in `<externalFigmaOutDir>/dual_gate_report.json` + its attached `ASSET_SPEC` / `RAW_NODE_SPEC`, fix 100% of genuine layout/mapping/icon/background/border defects cleanly (**never** dropping registered repo components or breaking established repository conventions to chase raw Figma pixel drift), and repeat Steps 4–5 until `0` unwaivable failures remain.

### Stage 2: Independent Review Adjudication (Only if Residual `[FAIL]` Remains)
- The builder and Coordinator **cannot** self-waive residual failures (`open-pr.mjs` and `feature-list.mjs --mode=verify` hard-block on missing, stale, or unresolved `dual_gate_report.json` failures).
- An independent, read-only, zero-vision Review Agent (`Spec Reviewer` / `sf-review`) MUST read `<externalFigmaOutDir>/dual_gate_report.json` raw `failures[]` directly alongside the code, `raw_v1.json`, `component_registry.json`, and sibling repository conventions:
  - **Code missed a layout/semantic intent in `raw_v1.json`, omitted/misconfigured a repository component, or violated sibling repository conventions** → **`FAIL`** (cite exact code line mismatch and bounce back to builder).
  - **Code faithfully implements the screen's semantic intent using the repository's established components & conventions, and 100% of residual `[FAIL]` items in `dual_gate_report.json` come solely from registered `repoComponents` or non-missing cross-font metrics** (`--mode=figma-review --verdict PASS_WITH_NOTES` is rejected in code if viewport aspect ratio mismatches or any `customNonText`, `nonTextTiles`, `[Text:Missing]`, or `[1.Presence]` defect remains) → stamp the binding signoff before `open-pr.mjs` will allow a PR:
    ```bash
    node .audit/.runtime/scripts/feature-list.mjs --mode=figma-review --repo <repoRoot> --figma-dir <externalFigmaOutDir> --verdict PASS_WITH_NOTES|FAIL --summary "<per-item justification>"
    ```
