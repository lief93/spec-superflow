#!/usr/bin/env node
/**
 * feature-list.mjs
 * Official Anthropic `feature_list.json` External Checklist Harness
 * (Reference: Anthropic Engineering, "Effective Harnesses for Long-Running Agents").
 *
 * Stores the per-ticket structured JSON requirement list OUTSIDE the target repository
 * under `~/.agent-workflow/runs/<workspace>/<issue-key>/feature_list.json`.
 *
 * Official 4-field item schema (zero mandatory unit-test coupling):
 *   {
 *     "category": "functional",
 *     "description": "...",
 *     "steps": ["..."],
 *     "passes": false
 *   }
 *
 * Invariant enforced via `feature_list.lock.json`:
 *   - Stage 1 (`--mode=init`) writes `feature_list.json` (`"passes": false`) and locks
 *     each item's `{ category, description, steps }` SHA-256 digest.
 *   - Subsequent coding/verification stages may ONLY flip `"passes": false -> true`
 *     (either via `--mode=pass --index <1..N>` or by editing `"passes"` in JSON).
 *   - Deleting items, editing `description`/`steps`, or leaving any item `"passes": false`
 *     fails `--mode=verify` (and blocks `open-pr.mjs` when a feature list was initialized).
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { execSync } from "node:child_process";
import { computeWorkspaceRunRoot } from "./jira-fetch.mjs";

function getGitTop(repoDir) {
  try {
    const top = execSync("git rev-parse --show-toplevel", {
      cwd: repoDir,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    return fs.existsSync(top) ? fs.realpathSync(top) : top;
  } catch {
    return path.resolve(repoDir);
  }
}

function hashImmutableFields(item) {
  const canonical = JSON.stringify({
    category: String(item.category || "functional").trim(),
    description: String(item.description || "").trim(),
    steps: Array.isArray(item.steps) ? item.steps.map((s) => String(s).trim()) : [],
  });
  return crypto.createHash("sha256").update(canonical, "utf8").digest("hex");
}

export function resolveFeatureListPaths(repoDir, explicitIssueKey = "") {
  const gitTop = getGitTop(repoDir);
  const runRoot = computeWorkspaceRunRoot(gitTop);
  const statePath = path.join(runRoot, "state.json");
  let issueDir = "";
  let issueKey = explicitIssueKey;

  if (fs.existsSync(statePath)) {
    try {
      const st = JSON.parse(fs.readFileSync(statePath, "utf8"));
      if (!issueKey && st.activeIssueKey) issueKey = st.activeIssueKey;
      if (!explicitIssueKey && st.issueDir) issueDir = st.issueDir;
    } catch {}
  }

  if (!issueDir) {
    const safeKey = String(issueKey || "ACTIVE")
      .trim()
      .replace(/[^a-zA-Z0-9._-]+/g, "-");
    issueDir = path.join(runRoot, safeKey);
  }

  return {
    gitTop,
    runRoot,
    issueKey: issueKey || path.basename(issueDir),
    issueDir,
    listPath: path.join(issueDir, "feature_list.json"),
    lockPath: path.join(issueDir, "feature_list.lock.json"),
  };
}

export function initFeatureList({ repo = process.cwd(), issueKey = "", items = [] }) {
  if (!Array.isArray(items) || items.length === 0) {
    throw new Error("initFeatureList requires a non-empty array of items");
  }

  const paths = resolveFeatureListPaths(repo, issueKey);
  fs.mkdirSync(paths.issueDir, { recursive: true });

  const normalized = items.map((raw, idx) => {
    const description = String(raw?.description || "").trim();
    if (!description) {
      throw new Error(`feature_list item #${idx + 1} is missing a non-empty "description"`);
    }
    const category = String(raw?.category || "functional").trim();
    const rawSteps = Array.isArray(raw?.steps)
      ? raw.steps
      : typeof raw?.steps === "string" && raw.steps.trim()
      ? [raw.steps.trim()]
      : ["Verify requirement end-to-end"];
    const steps = rawSteps.map((s) => String(s).trim()).filter(Boolean);
    return {
      category,
      description,
      steps: steps.length > 0 ? steps : ["Verify requirement end-to-end"],
      passes: false,
    };
  });

  const lockPayload = {
    createdAt: new Date().toISOString(),
    issueKey: paths.issueKey,
    count: normalized.length,
    items: normalized.map((item, index) => ({
      index: index + 1,
      description: item.description,
      sha256: hashImmutableFields(item),
    })),
  };

  fs.writeFileSync(paths.listPath, JSON.stringify(normalized, null, 2) + "\n", "utf8");
  fs.writeFileSync(paths.lockPath, JSON.stringify(lockPayload, null, 2) + "\n", "utf8");

  // Ensure state.json points to this issueDir if state.json does not exist yet
  const statePath = path.join(paths.runRoot, "state.json");
  let state = {};
  if (fs.existsSync(statePath)) {
    try {
      state = JSON.parse(fs.readFileSync(statePath, "utf8"));
    } catch {}
  }
  if (!state.issueDir) state.issueDir = paths.issueDir;
  if (!state.activeIssueKey) state.activeIssueKey = paths.issueKey;
  fs.mkdirSync(paths.runRoot, { recursive: true });
  fs.writeFileSync(statePath, JSON.stringify(state, null, 2) + "\n", "utf8");

  return {
    ok: true,
    issueKey: paths.issueKey,
    listPath: paths.listPath,
    count: normalized.length,
    items: normalized,
  };
}

/**
 * Flips `"passes": true` for 1-based `--index` (e.g. `1`, `2`, or `"1,2"`) without touching immutable fields.
 */
export function markFeaturePassed({ repo = process.cwd(), issueKey = "", indices = [] }) {
  const paths = resolveFeatureListPaths(repo, issueKey);
  if (!fs.existsSync(paths.listPath)) {
    throw new Error(`No feature_list.json found at ${paths.listPath}`);
  }
  const list = JSON.parse(fs.readFileSync(paths.listPath, "utf8"));
  if (!Array.isArray(list)) {
    throw new Error(`Invalid feature_list.json format at ${paths.listPath}`);
  }

  for (const idx1 of indices) {
    const n = Number(idx1);
    if (!Number.isInteger(n) || n < 1 || n > list.length) {
      throw new Error(`Invalid 1-based item index '${idx1}' (valid range: 1..${list.length})`);
    }
    list[n - 1].passes = true;
  }

  fs.writeFileSync(paths.listPath, JSON.stringify(list, null, 2) + "\n", "utf8");
  const passedCount = list.filter((x) => x && x.passes === true).length;
  return {
    ok: true,
    listPath: paths.listPath,
    passedCount,
    totalCount: list.length,
  };
}

export function verifyFeatureList({ repo = process.cwd(), issueKey = "" } = {}) {
  const paths = resolveFeatureListPaths(repo, issueKey);
  if (!fs.existsSync(paths.lockPath) && !fs.existsSync(paths.listPath)) {
    return {
      ok: true,
      present: false,
      itemsCount: 0,
      passedCount: 0,
      violations: [],
    };
  }

  const violations = [];
  if (!fs.existsSync(paths.listPath)) {
    violations.push(
      `[FEATURE_LIST_DELETED] External checklist '${paths.listPath}' was deleted after initialization. Restore it and verify every requirement.`
    );
    return { ok: false, present: true, itemsCount: 0, passedCount: 0, violations };
  }

  let currentList = null;
  try {
    currentList = JSON.parse(fs.readFileSync(paths.listPath, "utf8"));
  } catch (err) {
    violations.push(`[FEATURE_LIST_CORRUPT_JSON] Failed to parse '${paths.listPath}': ${err.message}`);
    return { ok: false, present: true, itemsCount: 0, passedCount: 0, violations };
  }

  if (!Array.isArray(currentList)) {
    violations.push(`[FEATURE_LIST_INVALID] '${paths.listPath}' must remain a JSON array of feature items.`);
    return { ok: false, present: true, itemsCount: 0, passedCount: 0, violations };
  }

  if (fs.existsSync(paths.lockPath)) {
    let lock = null;
    try {
      lock = JSON.parse(fs.readFileSync(paths.lockPath, "utf8"));
    } catch {}
    if (lock && Array.isArray(lock.items)) {
      if (currentList.length !== lock.items.length) {
        violations.push(
          `[FEATURE_LIST_TAMPERED] Item count changed from ${lock.items.length} to ${currentList.length}. Deleting or merging checklist requirements is forbidden; only flip "passes" to true.`
        );
      } else {
        for (let i = 0; i < lock.items.length; i++) {
          const locked = lock.items[i];
          const cur = currentList[i] || {};
          const curHash = hashImmutableFields(cur);
          if (curHash !== locked.sha256) {
            violations.push(
              `[FEATURE_LIST_TAMPERED] Item #${i + 1} ("${locked.description}") had its category/description/steps modified. Per Anthropic feature_list.json rules, only the "passes" field may change.`
            );
          }
        }
      }
    }
  }

  let passedCount = 0;
  for (let i = 0; i < currentList.length; i++) {
    const item = currentList[i];
    if (item && item.passes === true) {
      passedCount++;
    } else {
      violations.push(
        `[FEATURE_LIST_INCOMPLETE] Item #${i + 1} ("${item?.description || "unnamed"}") still has "passes": false. Complete and verify its steps before opening a PR.`
      );
    }
  }

  return {
    ok: violations.length === 0,
    present: true,
    listPath: paths.listPath,
    itemsCount: currentList.length,
    passedCount,
    violations,
  };
}

function parseCliArgs(argv) {
  const args = {
    mode: "verify",
    repo: process.cwd(),
    issue: "",
    itemsJson: "",
    fromFile: "",
    index: "",
  };
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith("--mode=")) args.mode = a.slice("--mode=".length);
    else if (a === "--mode" && argv[i + 1]) args.mode = argv[++i];
    else if (a === "--repo" && argv[i + 1]) args.repo = path.resolve(argv[++i]);
    else if (a === "--issue" && argv[i + 1]) args.issue = argv[++i];
    else if (a === "--items-json" && argv[i + 1]) args.itemsJson = argv[++i];
    else if (a === "--from-file" && argv[i + 1]) args.fromFile = path.resolve(argv[++i]);
    else if (a === "--index" && argv[i + 1]) args.index = argv[++i];
  }
  return args;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const args = parseCliArgs(process.argv);
  if (args.mode === "init") {
    const rawJson = args.fromFile ? fs.readFileSync(args.fromFile, "utf8") : args.itemsJson;
    const items = JSON.parse(rawJson);
    const res = initFeatureList({ repo: args.repo, issueKey: args.issue, items });
    console.log(JSON.stringify(res, null, 2));
    process.exit(0);
  }
  if (args.mode === "pass") {
    const indices = String(args.index || "")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    const res = markFeaturePassed({ repo: args.repo, issueKey: args.issue, indices });
    console.log(JSON.stringify(res, null, 2));
    process.exit(0);
  }
  if (args.mode === "verify") {
    const res = verifyFeatureList({ repo: args.repo, issueKey: args.issue });
    console.log(JSON.stringify(res, null, 2));
    process.exit(res.ok ? 0 : 1);
  }
  console.error(`Unknown --mode=${args.mode}`);
  process.exit(1);
}
