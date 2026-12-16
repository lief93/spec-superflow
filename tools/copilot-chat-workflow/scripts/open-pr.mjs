#!/usr/bin/env node
/**
 * open-pr.mjs
 * Deterministic Stage 5 GitHub / GitHub Enterprise PR Publisher.
 *
 * Responsibilities:
 *   1. Hard-blocks PR submission if `final-diff-audit.mjs` or `feature_list.json` dual-axis
 *      blind-review signoff fails.
 *   2. Protects default trunk: if HEAD is still on `main`/`master`, automatically cuts a
 *      feature branch (`feat/<issue-key>` or `fix/<issue-key>`) before pushing.
 *   3. Uploads UI screenshots (from `--screenshot` or `<issueDir>/screenshots/*.png`) via pure
 *      Git plumbing (`hash-object` -> `mktree` -> `commit-tree`) to an orphan asset ref
 *      `refs/heads/pr-assets/<branch-slug>` — ZERO PNG pollution in working tree or PR diff!
 *   4. Guarantees every PR body carries structured `## Jira` link, `## UI Screenshots` (when
 *      present), and `## Checklist` (populated from `feature_list.json` & blind-review signoff),
 *      while respecting repository `.github/pull_request_template.md` when present.
 *   5. Pushes branch to `origin` and creates/updates the Pull Request via `gh` CLI or REST API
 *      (GitHub.com & GitHub Enterprise Server `/api/v3`).
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execSync, spawnSync } from "node:child_process";
import { computeWorkspaceRunRoot, advanceBatchQueue } from "./jira-fetch.mjs";
import { runFinalDiffAudit } from "./final-diff-audit.mjs";
import { resolveFeatureListPaths, verifyFeatureList } from "./feature-list.mjs";

const IMAGE_EXT_RE = /\.(png|jpe?g|webp|gif)$/i;

export function parseGitHubRemote(remoteUrl) {
  const clean = String(remoteUrl || "").trim();
  // SSH: git@github.example.com:owner/repo.git or ssh://git@github.example.com/owner/repo.git
  let m = clean.match(/^git@([^:]+):([^/]+)\/(.+?)(?:\.git)?$/);
  if (m) return { host: m[1], owner: m[2], repo: m[3] };

  m = clean.match(/^ssh:\/\/(?:[^@]+@)?([^/:]+)(?::\d+)?\/([^/]+)\/(.+?)(?:\.git)?$/);
  if (m) return { host: m[1], owner: m[2], repo: m[3] };

  // HTTPS: https://github.example.com/owner/repo.git
  m = clean.match(/^https?:\/\/(?:[^@]+@)?([^/]+)\/([^/]+)\/(.+?)(?:\.git)?$/);
  if (m) return { host: m[1], owner: m[2], repo: m[3] };

  return null;
}

export function resolveGitHubApiBase(host) {
  if (process.env.GITHUB_API_URL) return process.env.GITHUB_API_URL.replace(/\/+$/, "");
  if (!host || host.toLowerCase() === "github.com") return "https://api.github.com";
  return `https://${host}/api/v3`;
}

export function resolveGitHubGraphqlUrl(host) {
  if (process.env.GITHUB_GRAPHQL_URL) return process.env.GITHUB_GRAPHQL_URL.replace(/\/+$/, "");
  if (process.env.GITHUB_API_URL) {
    const base = process.env.GITHUB_API_URL.replace(/\/+$/, "");
    return base.endsWith("/api/v3") ? `${base.slice(0, -7)}/api/graphql` : `${base}/graphql`;
  }
  if (!host || host.toLowerCase() === "github.com") return "https://api.github.com/graphql";
  return `https://${host}/api/graphql`;
}

function parseArgs(argv) {
  const args = {
    repo: process.cwd(),
    base: "",
    branch: "",
    title: "",
    body: "",
    bodyFile: "",
    jiraUrl: "",
    screenshots: [],
    advanceQueue: false,
    draft: process.env.GITHUB_PR_DRAFT === "true",
    remote: "origin",
    dryRun: false,
  };
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--repo" && argv[i + 1]) args.repo = path.resolve(argv[++i]);
    else if (a === "--base" && argv[i + 1]) args.base = argv[++i].trim();
    else if (a === "--branch" && argv[i + 1]) args.branch = argv[++i].trim();
    else if (a === "--title" && argv[i + 1]) args.title = argv[++i].trim();
    else if (a === "--body" && argv[i + 1]) args.body = argv[++i];
    else if (a === "--body-file" && argv[i + 1]) args.bodyFile = path.resolve(argv[++i]);
    else if (a === "--jira-url" && argv[i + 1]) args.jiraUrl = argv[++i].trim();
    else if (a === "--screenshot" && argv[i + 1]) args.screenshots.push(argv[++i].trim());
    else if (a === "--advance-queue") args.advanceQueue = true;
    else if (a === "--remote" && argv[i + 1]) args.remote = argv[++i].trim();
    else if (a === "--draft") args.draft = true;
    else if (a === "--ready") args.draft = false;
    else if (a === "--dry-run") args.dryRun = true;
    else if (a === "--allow-behind-base") args.allowBehindBase = true;
    else if (a === "--allow-dirty") args.allowDirty = true;
    else if (a === "--fetch-upstream") args.fetchUpstream = true;
    else if (a === "--skip-review-check") args.skipReviewCheck = true;
  }
  return args;
}

function getGitTop(repoDir) {
  const top = execSync("git rev-parse --show-toplevel", {
    cwd: repoDir,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
  }).trim();
  return fs.existsSync(top) ? fs.realpathSync(top) : top;
}

function stripRemotePrefix(branchName, remote = "origin") {
  let s = String(branchName || "").trim();
  if (!s) return "";
  if (s.startsWith(`refs/remotes/${remote}/`)) return s.slice(`refs/remotes/${remote}/`.length);
  if (s.startsWith("refs/heads/")) return s.slice("refs/heads/".length);
  if (s.startsWith(`${remote}/`)) return s.slice(`${remote}/`.length);
  return s;
}

function detectBaseBranch(gitTop, remote, explicitBase, ticketCtx = null) {
  if (explicitBase) return stripRemotePrefix(explicitBase, remote);
  if (ticketCtx?.state?.baseBranch) {
    return stripRemotePrefix(ticketCtx.state.baseBranch, remote);
  }
  if (ticketCtx?.batchQueue?.baseBranch) {
    return stripRemotePrefix(ticketCtx.batchQueue.baseBranch, remote);
  }
  try {
    const sym = execSync(`git symbolic-ref refs/remotes/${remote}/HEAD`, {
      cwd: gitTop,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    const prefix = `refs/remotes/${remote}/`;
    if (sym.startsWith(prefix)) return sym.slice(prefix.length);
  } catch {}
  for (const candidate of ["main", "master", "develop"]) {
    try {
      execSync(`git rev-parse --verify "${candidate}"`, { cwd: gitTop, stdio: "ignore" });
      return candidate;
    } catch {}
  }
  return "main";
}

function loadActiveTicketContext(gitTop) {
  const runRoot = computeWorkspaceRunRoot(gitTop);
  const statePath = path.join(runRoot, "state.json");
  if (!fs.existsSync(statePath)) return null;
  try {
    const state = JSON.parse(fs.readFileSync(statePath, "utf8"));
    const issueDir = state.issueDir || path.join(runRoot, state.activeIssueKey || "");
    const ctxFile = path.join(issueDir, "jira-context.json");
    const ticket = fs.existsSync(ctxFile) ? JSON.parse(fs.readFileSync(ctxFile, "utf8")) : null;
    const listFile = path.join(issueDir, "feature_list.json");
    const featureList = fs.existsSync(listFile) ? JSON.parse(fs.readFileSync(listFile, "utf8")) : null;
    const queueFile = path.join(runRoot, "batch-queue.json");
    const batchQueue = fs.existsSync(queueFile) ? JSON.parse(fs.readFileSync(queueFile, "utf8")) : null;
    return { runRoot, issueDir, state, ticket, featureList, batchQueue };
  } catch {
    return null;
  }
}

export function detectRepoPrTemplate(gitTop) {
  const candidates = [
    ".github/pull_request_template.md",
    ".github/PULL_REQUEST_TEMPLATE.md",
    "docs/pull_request_template.md",
    "PULL_REQUEST_TEMPLATE.md",
    "pull_request_template.md",
  ];
  for (const rel of candidates) {
    const abs = path.join(gitTop, rel);
    if (fs.existsSync(abs) && fs.statSync(abs).isFile()) {
      return { relPath: rel, content: fs.readFileSync(abs, "utf8") };
    }
  }
  return null;
}

function humanizeScreenshotLabel(filename) {
  const base = path.basename(filename, path.extname(filename)).replace(/^\d+[-_]?/, "");
  if (/figma|ref|ground.?truth|design/i.test(base)) return "Figma Reference";
  if (/actual|render|impl|ui/i.test(base)) return "Rendered UI";
  if (/comp|diff/i.test(base)) return "Visual Comparison";
  return base.replace(/[-_]+/g, " ").replace(/\b\w/g, (c) => c.toUpperCase()) || "UI Screenshot";
}

const REPO_SNAPSHOT_DIR_RE =
  /(?:^|\/)(?:snapshots?|__snapshots__|screenshots?|roborazzi|paparazzi|goldens?|visual[-_]?tests?)(?:\/|$)/i;
const APP_ICON_ASSET_DIR_RE =
  /(?:^|\/)(?:res\/(?:drawable|mipmap)[^/]*|Assets\.xcassets|AppIcon\.appiconset|rawfile|resources\/base\/media)\//i;

function isCleanlyTrackedInHead(gitTop, absFilePath) {
  try {
    const rel = path.relative(gitTop, absFilePath).replace(/\\/g, "/");
    if (!rel || rel.startsWith("..")) return null;
    const tracked = spawnSync("git", ["ls-files", "--error-unmatch", "--", rel], {
      cwd: gitTop,
      stdio: "ignore",
    });
    if (tracked.status !== 0) return null;
    const clean = spawnSync("git", ["diff", "HEAD", "--quiet", "--", rel], {
      cwd: gitTop,
      stdio: "ignore",
    });
    return clean.status === 0 ? rel : null;
  } catch {
    return null;
  }
}

function gitCatFileExists(gitTop, revSpec) {
  try {
    const proc = spawnSync("git", ["cat-file", "-e", revSpec], { cwd: gitTop, stdio: "ignore" });
    return proc.status === 0;
  } catch {
    return false;
  }
}

export function collectScreenshotSpecs(gitTop, explicitSpecs = [], issueDir = "", compareRef = "", baseBranch = "") {
  const items = [];
  const seenPaths = new Set();

  const addSpec = (raw, autoDiscovered = false) => {
    if (!raw) return;
    let label = "";
    let target = String(raw).trim();
    const eqIdx = target.indexOf("=");
    if (eqIdx > 0 && !/^https?:\/\//i.test(target.slice(0, eqIdx + 3))) {
      label = target.slice(0, eqIdx).trim();
      target = target.slice(eqIdx + 1).trim();
    }
    if (/^https?:\/\//i.test(target)) {
      if (seenPaths.has(target)) return;
      seenPaths.add(target);
      items.push({ label: label || "UI Screenshot", externalUrl: target, filePath: "", autoDiscovered });
      return;
    }
    const abs = path.isAbsolute(target) ? target : path.resolve(gitTop, target);
    if (!fs.existsSync(abs) || !fs.statSync(abs).isFile() || !IMAGE_EXT_RE.test(abs)) return;
    const real = fs.realpathSync(abs);
    if (seenPaths.has(real)) return;
    seenPaths.add(real);
    items.push({
      label: label || humanizeScreenshotLabel(abs),
      filePath: real,
      externalUrl: "",
      autoDiscovered,
    });
  };

  for (const spec of explicitSpecs) addSpec(spec, false);
  if (items.length > 0) {
    return items;
  }

  if (issueDir) {
    const shotsDir = path.join(issueDir, "screenshots");
    if (fs.existsSync(shotsDir) && fs.statSync(shotsDir).isDirectory()) {
      const files = fs
        .readdirSync(shotsDir)
        .filter((f) => IMAGE_EXT_RE.test(f))
        .sort();
      for (const f of files) addSpec(path.join(shotsDir, f), true);
    }
  }

  // If `verify_dual_gate.mjs` already populated `.audit/<issue>/screenshots/`, use them directly!
  if (items.length > 0) {
    return items;
  }

  // Auto-discover newly added/updated UI snapshots in the repository's existing snapshot/screenshot directories
  // (e.g. Paparazzi `src/test/snapshots/`, Roborazzi, iOS `__Snapshots__/`, HarmonyOS/web `screenshots/`):
  //   - With Figma (`figma-*/ground_truth.png` present): `Figma Reference` | `Rendered UI`
  //   - Without Figma + existing snapshot modified (`M`/`R` against `compareRef`): `Before` | `After` side-by-side!
  //   - Without Figma + brand-new snapshot (`A`/untracked, no prior image): single `After` preview!
  try {
    const diffRange = compareRef ? `${compareRef}..HEAD` : "HEAD~1..HEAD";
    const baseRev = compareRef || baseBranch || "HEAD~1";
    const statusLines = execSync(`git diff --name-status -M "${diffRange}" --`, {
      cwd: gitTop,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    })
      .split(/\r?\n/)
      .filter(Boolean);

    const snapshotChanges = [];
    const seenRel = new Set();
    for (const line of statusLines) {
      const parts = line.split("\t");
      const code = (parts[0] || "").trim();
      if (!code || code.startsWith("D")) continue;
      const isRename = code.startsWith("R") && parts.length >= 3;
      const oldRel = isRename ? parts[1].trim() : (parts[1] || "").trim();
      const newRel = isRename ? parts[2].trim() : oldRel;
      if (!newRel || seenRel.has(newRel)) continue;
      if (!IMAGE_EXT_RE.test(newRel) || !REPO_SNAPSHOT_DIR_RE.test(newRel) || APP_ICON_ASSET_DIR_RE.test(newRel)) {
        continue;
      }
      seenRel.add(newRel);
      const hadPrior = (code.startsWith("M") || isRename) && gitCatFileExists(gitTop, `${baseRev}:${oldRel}`);
      snapshotChanges.push({ newRel, oldRel: hadPrior ? oldRel : "", hadPrior });
    }

    const untrackedImgs = execSync("git ls-files --others --exclude-standard", {
      cwd: gitTop,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    })
      .split(/\r?\n/)
      .filter(Boolean);
    for (const rel of untrackedImgs) {
      if (seenRel.has(rel)) continue;
      if (!IMAGE_EXT_RE.test(rel) || !REPO_SNAPSHOT_DIR_RE.test(rel) || APP_ICON_ASSET_DIR_RE.test(rel)) continue;
      seenRel.add(rel);
      const hadPrior = gitCatFileExists(gitTop, `${baseRev}:${rel}`);
      snapshotChanges.push({ newRel: rel, oldRel: hadPrior ? rel : "", hadPrior });
    }

    const cappedChanges = snapshotChanges.sort((a, b) => a.newRel.localeCompare(b.newRel)).slice(0, 4);
    if (cappedChanges.length > 0) {
      let figmaGt = "";
      if (issueDir && fs.existsSync(issueDir)) {
        const figmaDirs = fs
          .readdirSync(issueDir)
          .filter((d) => d.startsWith("figma-"))
          .sort();
        for (const fd of figmaDirs) {
          const gt = path.join(issueDir, fd, "ground_truth.png");
          if (fs.existsSync(gt)) {
            figmaGt = gt;
            break;
          }
        }
      }

      if (figmaGt) {
        addSpec(`Figma Reference=${figmaGt}`, true);
        for (const ch of cappedChanges) {
          addSpec(path.join(gitTop, ch.newRel), true);
        }
      } else {
        const multi = cappedChanges.length > 1;
        for (const ch of cappedChanges) {
          const absNew = path.join(gitTop, ch.newRel);
          if (!fs.existsSync(absNew)) continue;
          const shortTitle = humanizeScreenshotLabel(absNew);
          if (ch.hadPrior && ch.oldRel) {
            items.push({
              label: multi ? `Before (${shortTitle})` : "Before",
              filePath: "",
              externalUrl: "",
              baseRelPath: ch.oldRel,
              baseRev,
              baseBranchName: baseBranch || "",
              autoDiscovered: true,
            });
            addSpec(`${multi ? `After (${shortTitle})` : "After"}=${absNew}`, true);
          } else {
            addSpec(`${shortTitle}=${absNew}`, true);
          }
        }
      }
    }
  } catch {}

  return items;
}

/**
 * Uploads local UI screenshot files to an orphan Git ref (`refs/heads/pr-assets/<branch-slug>`)
 * using pure Git object plumbing (`hash-object` -> `mktree` -> `commit-tree` -> `push`).
 * Leaves HEAD, `.git/index`, working tree, and the PR feature branch 100% untouched!
 */
export function stageScreenshotsToOrphanBranch({
  gitTop,
  remoteName = "origin",
  ghRemote,
  headBranch,
  screenshots = [],
  dryRun = false,
}) {
  if (!Array.isArray(screenshots) || screenshots.length === 0) {
    return { assetBranch: "", uploaded: [] };
  }

  const branchSlug = String(headBranch || "pr")
    .replace(/[^a-zA-Z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "");
  const assetBranch = `pr-assets/${branchSlug}`;
  const host = ghRemote?.host || "github.com";
  const owner = ghRemote?.owner || "owner";
  const repo = ghRemote?.repo || "repo";

  const resolved = [];
  const treeEntries = [];

  screenshots.forEach((item, idx) => {
    if (item.externalUrl) {
      resolved.push({ label: item.label, url: item.externalUrl, source: "external-url" });
      return;
    }
    // Prior baseline snapshot (`Before`) from target `baseBranch` (or `baseRev` blob if `baseBranch` isn't a named branch ref)
    if (item.baseRelPath) {
      const cleanBaseBranch = String(item.baseBranchName || "").trim();
      const isNamedBranch =
        cleanBaseBranch &&
        !cleanBaseBranch.startsWith("HEAD") &&
        !/^[0-9a-f]{7,40}$/i.test(cleanBaseBranch) &&
        (gitCatFileExists(gitTop, `${remoteName}/${cleanBaseBranch}:${item.baseRelPath}`) ||
          gitCatFileExists(gitTop, `${cleanBaseBranch}:${item.baseRelPath}`));
      if (isNamedBranch) {
        const encodedBase = cleanBaseBranch.split("/").map(encodeURIComponent).join("/");
        const encodedPath = item.baseRelPath.split("/").map(encodeURIComponent).join("/");
        const baseWebUrl = `https://${host}/${owner}/${repo}/blob/${encodedBase}/${encodedPath}?raw=true`;
        resolved.push({ label: item.label, url: baseWebUrl, fileName: path.basename(item.baseRelPath), source: "base-branch" });
        return;
      }
      const safeBeforeName = `${String(idx + 1).padStart(2, "0")}-before-${path
        .basename(item.baseRelPath)
        .replace(/[^a-zA-Z0-9._-]+/g, "-")}`;
      if (!dryRun && item.baseRev) {
        const blobProc = spawnSync("git", ["rev-parse", `${item.baseRev}:${item.baseRelPath}`], {
          cwd: gitTop,
          encoding: "utf8",
        });
        if (blobProc.status === 0 && blobProc.stdout.trim()) {
          treeEntries.push(`100644 blob ${blobProc.stdout.trim()}\t${safeBeforeName}`);
        }
      }
      resolved.push({
        label: item.label,
        url: `https://${host}/${owner}/${repo}/blob/${assetBranch}/${safeBeforeName}?raw=true`,
        fileName: safeBeforeName,
        source: "orphan-asset-branch",
      });
      return;
    }
    // If the snapshot image is already committed cleanly on `headBranch` inside the repo's snapshot folder,
    // reference its native `headBranch` blob URL directly (works even on GHE servers blocking `pr-assets/*` branch names!)
    const trackedRel = isCleanlyTrackedInHead(gitTop, item.filePath);
    if (trackedRel) {
      const encodedBranch = headBranch.split("/").map(encodeURIComponent).join("/");
      const encodedPath = trackedRel.split("/").map(encodeURIComponent).join("/");
      const headWebUrl = `https://${host}/${owner}/${repo}/blob/${encodedBranch}/${encodedPath}?raw=true`;
      resolved.push({ label: item.label, url: headWebUrl, fileName: path.basename(trackedRel), source: "head-branch" });
      return;
    }
    const safeName = `${String(idx + 1).padStart(2, "0")}-${path
      .basename(item.filePath)
      .replace(/[^a-zA-Z0-9._-]+/g, "-")}`;
    const rawWebUrl = `https://${host}/${owner}/${repo}/blob/${assetBranch}/${safeName}?raw=true`;

    if (!dryRun) {
      const hashProc = spawnSync("git", ["hash-object", "-w", "--", item.filePath], {
        cwd: gitTop,
        encoding: "utf8",
      });
      if (hashProc.status === 0 && hashProc.stdout.trim()) {
        treeEntries.push(`100644 blob ${hashProc.stdout.trim()}\t${safeName}`);
      }
    }
    resolved.push({ label: item.label, url: rawWebUrl, fileName: safeName, source: "orphan-asset-branch" });
  });

  let commitSha = "";
  let pushed = false;
  if (!dryRun && treeEntries.length > 0) {
    const treeProc = spawnSync("git", ["mktree"], {
      cwd: gitTop,
      input: `${treeEntries.join("\n")}\n`,
      encoding: "utf8",
    });
    if (treeProc.status === 0 && treeProc.stdout.trim()) {
      const treeSha = treeProc.stdout.trim();
      const commitProc = spawnSync(
        "git",
        ["commit-tree", treeSha, "-m", `chore(pr-assets): attach UI screenshots for ${headBranch}`],
        { cwd: gitTop, encoding: "utf8" }
      );
      if (commitProc.status === 0 && commitProc.stdout.trim()) {
        commitSha = commitProc.stdout.trim();
        const pushProc = spawnSync(
          "git",
          ["push", remoteName, `${commitSha}:refs/heads/${assetBranch}`, "--force"],
          { cwd: gitTop, encoding: "utf8" }
        );
        pushed = pushProc.status === 0;
      }
    }
  }

  return {
    assetBranch,
    commitSha,
    pushed: dryRun ? false : pushed,
    uploaded: resolved,
  };
}

export function buildStructuredPrBody({
  rawBody = "",
  issueKey = "",
  issueUrl = "",
  summary = "",
  issues = [],
  figmaUrls = [],
  featureList = null,
  screenshots = [],
}) {
  const sections = [];
  const strippedAiRaw = String(rawBody || "")
    .replace(/^\s*(?:co-authored-by|assisted-by|generated[- ]by)\s*:[^\n]*(?:copilot|claude|anthropic|openai|cursor|codex|gemini|chatgpt|users\.noreply\.github\.com)[^\n]*$/gim, "")
    .replace(/^\s*(?:🤖\s*)?generated with\s+\[?(?:github\s+copilot|copilot|claude|cursor|codex|gemini)[^\n]*$/gim, "");
  const trimmedRaw = strippedAiRaw.trim();
  const cleanBase = String(process.env.JIRA_BASE_URL || "").replace(/\/+$/, "");

  // 1. Jira & Design Links Block (supports both single ticket and multi-Jira combined PRs!)
  const hasJiraSection = /^##\s+Jira\b/im.test(trimmedRaw) || (issueUrl && trimmedRaw.includes(issueUrl));
  const multiIssues = Array.isArray(issues) && issues.length > 1 ? issues : [];

  if (!hasJiraSection && (multiIssues.length > 0 || issueKey || issueUrl || figmaUrls.length > 0)) {
    const jiraLines = ["## Jira"];
    if (multiIssues.length > 0) {
      for (const item of multiIssues) {
        const k = item.issueKey || "";
        const u =
          item.issueUrl ||
          (cleanBase && k && !/^LOCAL-\d+$/i.test(k) ? `${cleanBase}/browse/${k}` : "");
        const typeTag = item.issueType ? ` *(${item.issueType})*` : "";
        const sumText = item.summary ? ` — ${item.summary}` : "";
        if (u) {
          jiraLines.push(`- **Ticket:** [${k || "Jira"}](${u})${typeTag}${sumText}`);
        } else if (k) {
          jiraLines.push(`- **Ticket:** \`${k}\`${typeTag}${sumText}`);
        }
      }
    } else if (issueUrl) {
      const label = issueKey || issueUrl.split("/").pop() || "Jira Ticket";
      jiraLines.push(`- **Ticket:** [${label}](${issueUrl})${summary ? ` — ${summary}` : ""}`);
    } else if (issueKey && !/^LOCAL-\d+$/i.test(issueKey)) {
      jiraLines.push(`- **Ticket:** \`${issueKey}\`${summary ? ` — ${summary}` : ""}`);
    }
    if (Array.isArray(figmaUrls) && figmaUrls.length > 0) {
      const links = figmaUrls.map((u, idx) => `[Figma Design${figmaUrls.length > 1 ? ` #${idx + 1}` : ""}](${u})`);
      jiraLines.push(`- **Design:** ${links.join(", ")}`);
    }
    if (jiraLines.length > 1) {
      sections.push(jiraLines.join("\n"));
    }
  }

  // 2. Main Engineering Briefing
  if (trimmedRaw) {
    sections.push(trimmedRaw);
  }

  // 3. UI Screenshots Section (2-column side-by-side pairs for Before/After or Figma/Rendered, single preview when 1 image)
  const hasScreenshotSection = /^##\s+(UI\s+)?Screenshots?\b/im.test(trimmedRaw);
  if (!hasScreenshotSection && Array.isArray(screenshots) && screenshots.length > 0) {
    const shotLines = ["## UI Screenshots"];
    const renderTable = (cols) => {
      const width = cols.length === 1 ? 340 : 280;
      shotLines.push(
        "",
        `| ${cols.map((c) => c.label).join(" | ")} |`,
        `| ${cols.map(() => ":---:").join(" | ")} |`,
        `| ${cols.map((c) => `<img src="${c.url}" alt="${c.label}" width="${width}" />`).join(" | ")} |`
      );
    };
    if (screenshots.length === 1) {
      renderTable(screenshots);
    } else if (screenshots.length % 2 === 0) {
      for (let i = 0; i < screenshots.length; i += 2) {
        renderTable(screenshots.slice(i, i + 2));
      }
    } else {
      renderTable(screenshots.slice(0, 3));
      for (const extra of screenshots.slice(3)) {
        shotLines.push("", `**${extra.label}**`, `<img src="${extra.url}" alt="${extra.label}" width="300" />`);
      }
    }
    sections.push(shotLines.join("\n"));
  }

  // 4. Requirement Acceptance Criteria & Plain-Language Test Scenarios Checklist (from feature_list.json)
  const hasChecklistSection = /^##\s+Checklist\b/im.test(trimmedRaw) || /- \[[ xX]\]\s+/.test(trimmedRaw);
  if (!hasChecklistSection && Array.isArray(featureList) && featureList.length > 0) {
    const checkLines = ["## Checklist"];
    const norm = (s) => String(s || "").trim().toLowerCase().replace(/[.!?:;]+$/, "");
    for (const item of featureList) {
      const mark = item.passes ? "x" : " ";
      const cat = item.category ? `**[${item.category}]** ` : "";
      const desc = String(item.description || "").trim();
      checkLines.push(`- [${mark}] ${cat}${desc}`);
      const steps = Array.isArray(item.steps)
        ? item.steps.map((s) => String(s || "").trim()).filter(Boolean)
        : [];
      if (steps.length === 1 && norm(steps[0]) === norm(desc)) continue;
      for (const step of steps) {
        checkLines.push(`  - ${step}`);
      }
    }
    sections.push(checkLines.join("\n"));
  }

  return `${sections.filter(Boolean).join("\n\n")}\n`;
}

export function ensureFeatureBranch(gitTop, baseBranch, preferredBranch, ticketCtx) {
  let curBranch = "";
  try {
    curBranch = execSync("git symbolic-ref --quiet --short HEAD", {
      cwd: gitTop,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  } catch {}
  const protectedBranches = new Set([baseBranch, "main", "master", "develop", "trunk"]);
  if (curBranch && !protectedBranches.has(curBranch)) return curBranch;

  let nextBranch = preferredBranch;
  if (!nextBranch) {
    const allKeys = Array.isArray(ticketCtx?.ticket?.issueKeys) && ticketCtx.ticket.issueKeys.length > 1
      ? ticketCtx.ticket.issueKeys.slice(0, 3).join("-")
      : ticketCtx?.ticket?.issueKey || ticketCtx?.state?.activeIssueKey || `task-${Date.now()}`;
    const key = allKeys.toLowerCase().replace(/[^a-z0-9._-]+/g, "-");
    const prefix = /bug/i.test(ticketCtx?.ticket?.issueType || "") ? "fix" : "feat";
    nextBranch = `${prefix}/${key}`;
  }
  execSync(`git checkout -B "${nextBranch}"`, { cwd: gitTop, stdio: ["ignore", "pipe", "pipe"] });
  return nextBranch;
}

function openOrUpdateViaGhCli({ gitTop, host, owner, repo, baseBranch, headBranch, title, body, draft }) {
  const ghCheck = spawnSync("gh", ["--version"], { encoding: "utf8" });
  if (ghCheck.status !== 0) return null;

  const repoSlug = host && host !== "github.com" ? `${host}/${owner}/${repo}` : `${owner}/${repo}`;
  const tmpBody = path.join(os.tmpdir(), `pr-body-${process.pid}-${Date.now()}.md`);
  fs.writeFileSync(tmpBody, body, "utf8");

  try {
    const existing = spawnSync(
      "gh",
      ["pr", "list", "--repo", repoSlug, "--head", headBranch, "--state", "open", "--json", "number,url"],
      { cwd: gitTop, encoding: "utf8" }
    );
    if (existing.status === 0 && existing.stdout.trim()) {
      const list = JSON.parse(existing.stdout.trim());
      if (Array.isArray(list) && list.length > 0) {
        const pr = list[0];
        const edit = spawnSync(
          "gh",
          ["pr", "edit", String(pr.number), "--repo", repoSlug, "--title", title, "--body-file", tmpBody],
          { cwd: gitTop, encoding: "utf8" }
        );
        if (edit.status === 0) {
          return { action: "updated", transport: "gh-cli", number: pr.number, url: pr.url };
        }
      }
    }

    const qualifiedHead = `${owner}:${headBranch}`;
    const createArgs = [
      "pr",
      "create",
      "--repo",
      repoSlug,
      "--base",
      baseBranch,
      "--head",
      qualifiedHead,
      "--title",
      title,
      "--body-file",
      tmpBody,
    ];
    if (draft) createArgs.push("--draft");

    const created = spawnSync("gh", createArgs, { cwd: gitTop, encoding: "utf8" });
    if (created.status === 0) {
      const url = created.stdout.trim().split(/\r?\n/).pop();
      const numMatch = url.match(/\/pull\/(\d+)/);
      return {
        action: "created",
        transport: "gh-cli",
        number: numMatch ? Number(numMatch[1]) : null,
        url,
      };
    }
    return { error: (created.stderr || created.stdout || "gh pr create failed").trim() };
  } finally {
    if (fs.existsSync(tmpBody)) fs.unlinkSync(tmpBody);
  }
}

async function openOrUpdateViaRestApi({ host, owner, repo, baseBranch, headBranch, title, body, draft }) {
  const token = (process.env.GITHUB_TOKEN || process.env.GH_TOKEN || "").trim();
  if (!token) {
    throw new Error(
      `Neither authenticated 'gh' CLI nor GITHUB_TOKEN/GH_TOKEN was available to open PR on ${host}/${owner}/${repo}.`
    );
  }
  const apiBase = resolveGitHubApiBase(host);
  const headers = {
    Authorization: `Bearer ${token}`,
    Accept: "application/vnd.github+json",
    "Content-Type": "application/json",
    "X-GitHub-Api-Version": "2022-11-28",
  };

  const listUrl = `${apiBase}/repos/${owner}/${repo}/pulls?head=${encodeURIComponent(`${owner}:${headBranch}`)}&state=open`;
  const listRes = await fetch(listUrl, { headers });
  if (listRes.ok) {
    const existing = await listRes.json();
    if (Array.isArray(existing) && existing.length > 0) {
      const pr = existing[0];
      const patchRes = await fetch(`${apiBase}/repos/${owner}/${repo}/pulls/${pr.number}`, {
        method: "PATCH",
        headers,
        body: JSON.stringify({ title, body }),
      });
      if (!patchRes.ok) {
        throw new Error(`GitHub REST PATCH PR #${pr.number} failed (${patchRes.status}): ${await patchRes.text()}`);
      }
      const updated = await patchRes.json();
      return { action: "updated", transport: "github-rest-api", number: updated.number, url: updated.html_url };
    }
  }

  const createRes = await fetch(`${apiBase}/repos/${owner}/${repo}/pulls`, {
    method: "POST",
    headers,
    body: JSON.stringify({ title, head: headBranch, base: baseBranch, body, draft: Boolean(draft) }),
  });
  if (!createRes.ok) {
    throw new Error(`GitHub REST POST PR failed (${createRes.status}): ${await createRes.text()}`);
  }
  const created = await createRes.json();
  return { action: "created", transport: "github-rest-api", number: created.number, url: created.html_url };
}

function refExists(gitTop, ref) {
  try {
    execSync(`git rev-parse --verify "${ref}"`, { cwd: gitTop, stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

/**
 * Fetches `<remote>/<baseBranch>` (when requested) and inspects whether `<remote>/<baseBranch>`
 * has moved ahead of `HEAD`, plus performs a zero-mutation in-memory merge conflict probe
 * (`git merge-tree`) so conflicts are caught and resolved cleanly before pushing a PR.
 */
export function inspectUpstreamBaseSync(gitTop, remoteName, baseBranch, { shouldFetch = false } = {}) {
  const upstreamRef = `${remoteName}/${baseBranch}`;
  if (shouldFetch) {
    try {
      execSync(`git fetch "${remoteName}" "${baseBranch}"`, {
        cwd: gitTop,
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch {}
  }
  if (!refExists(gitTop, upstreamRef)) {
    return { checked: false, upstreamRef, behindCount: 0, hasConflict: false, conflictedFiles: [] };
  }

  let behindCount = 0;
  try {
    behindCount =
      Number(
        execSync(`git rev-list --count HEAD.."${upstreamRef}"`, {
          cwd: gitTop,
          encoding: "utf8",
          stdio: ["ignore", "pipe", "ignore"],
        }).trim()
      ) || 0;
  } catch {}

  if (behindCount === 0) {
    return { checked: true, upstreamRef, behindCount: 0, hasConflict: false, conflictedFiles: [] };
  }

  let hasConflict = false;
  const conflictedFiles = [];
  const modern = spawnSync("git", ["merge-tree", "--write-tree", "HEAD", upstreamRef], {
    cwd: gitTop,
    env: { ...process.env, LC_ALL: "C" },
    encoding: "utf8",
  });
  const combinedOut = `${modern.stdout || ""}\n${modern.stderr || ""}`;
  if (!/unknown option [`'"]?--write-tree/i.test(combinedOut)) {
    if (modern.status !== 0) {
      hasConflict = true;
      for (const m of (modern.stdout || "").matchAll(/^[0-7]{6}\s+[0-9a-f]+\s+[123]\t(.+)$/gm)) {
        const f = m[1].trim();
        if (f && !conflictedFiles.includes(f)) conflictedFiles.push(f);
      }
      for (const m of combinedOut.matchAll(/^CONFLICT \([^)]+\): .*? in (.+)$/gm)) {
        const f = m[1].trim();
        if (f && !conflictedFiles.includes(f)) conflictedFiles.push(f);
      }
    }
  } else {
    try {
      const mb = execSync(`git merge-base HEAD "${upstreamRef}"`, {
        cwd: gitTop,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
      }).trim();
      const legacy = spawnSync("git", ["merge-tree", mb, "HEAD", upstreamRef], {
        cwd: gitTop,
        encoding: "utf8",
      });
      if ((legacy.stdout || "").includes("<<<<<<< ")) {
        hasConflict = true;
      }
    } catch {}
  }

  return {
    checked: true,
    upstreamRef,
    behindCount,
    hasConflict,
    conflictedFiles,
  };
}

export async function publishPullRequest(opts) {
  const gitTop = getGitTop(opts.repo);
  const remoteName = opts.remote || "origin";
  const ticketCtx = loadActiveTicketContext(gitTop);

  // 0a. Block PR creation if target base branch was flagged ambiguous in Step 1 and never confirmed!
  if (!opts.base && ticketCtx?.state?.baseBranchDecisionRequired === true) {
    const candidates = ticketCtx.state.candidateBaseBranches || [];
    return {
      ok: false,
      stage: "BASE_BRANCH_CONFIRMATION_REQUIRED",
      candidateBaseBranches: candidates,
      error:
        `Target base branch is ambiguous (${candidates.join(", ") || "multiple integration branches"}). ` +
        `Confirm the target branch with the user and run 'jira-fetch.mjs --base <branch>' (or pass '--base <branch>' to open-pr.mjs).`,
    };
  }

  const baseBranch = detectBaseBranch(gitTop, remoteName, opts.base, ticketCtx);

  // 0b. Pre-PR Upstream Sync & Conflict Gate: ensure `<remote>/<baseBranch>` has no unmerged or conflicting commits
  if (!opts.allowBehindBase) {
    const syncInfo = inspectUpstreamBaseSync(gitTop, remoteName, baseBranch, {
      shouldFetch: !opts.dryRun || Boolean(opts.fetchUpstream),
    });
    if (syncInfo.behindCount > 0) {
      const conflictTail =
        syncInfo.conflictedFiles.length > 0 ? ` (${syncInfo.conflictedFiles.join(", ")})` : "";
      return {
        ok: false,
        stage: syncInfo.hasConflict ? "UPSTREAM_CONFLICT_DETECTED" : "UPSTREAM_SYNC_REQUIRED",
        baseBranch,
        upstreamRef: syncInfo.upstreamRef,
        behindCount: syncInfo.behindCount,
        hasConflict: syncInfo.hasConflict,
        conflictedFiles: syncInfo.conflictedFiles,
        error: syncInfo.hasConflict
          ? `Upstream '${syncInfo.upstreamRef}' moved ahead by ${syncInfo.behindCount} commit(s) and CONFLICTS with HEAD${conflictTail}. Merge '${syncInfo.upstreamRef}' using the 'sf-conflict' skill, re-run build/tests & 'sf-review' signoff, then re-run open-pr.mjs.`
          : `Upstream '${syncInfo.upstreamRef}' moved ahead by ${syncInfo.behindCount} commit(s). Merge '${syncInfo.upstreamRef}' into your branch, verify build/tests & 'sf-review' signoff on the merged tree, then re-run open-pr.mjs.`,
      };
    }
  }

  const compareRef = refExists(gitTop, `${remoteName}/${baseBranch}`) ? `${remoteName}/${baseBranch}` : baseBranch;

  // 1. Ensure working tree has no accidental uncommitted task modifications first
  //    (so uncommitted files report UNCOMMITTED_CHANGES directly rather than misleading REVIEW_SIGNOFF_STALE_DIFF)
  const stagedTracked = execSync("git diff --cached --name-only", { cwd: gitTop, encoding: "utf8" }).trim();
  if (stagedTracked) {
    return {
      ok: false,
      stage: "UNCOMMITTED_CHANGES",
      error: `Staged changes have not been committed yet:\n${stagedTracked}\nCommit task-owned staged changes (or unstage local-only files) before opening a PR.`,
    };
  }
  const dirtyTracked = execSync("git status --porcelain --untracked-files=no", { cwd: gitTop, encoding: "utf8" }).trim();
  if (dirtyTracked && !opts.allowDirty) {
    return {
      ok: false,
      stage: "UNCOMMITTED_CHANGES",
      error:
        `Uncommitted tracked files detected:\n${dirtyTracked}\n` +
        `Commit task-owned changes first; or if these unstaged files are intentional local-only developer configs already verified not to break clean-HEAD compilation, re-run open-pr.mjs with '--allow-dirty' to exclude them from the PR.`,
    };
  }

  // 2a. Mandatory pre-push static gate (`final-diff-audit.mjs`)
  const audit = await runFinalDiffAudit({
    repo: gitTop,
    base: compareRef,
    committedOnly: Boolean(opts.allowDirty),
  });
  if (!audit.ok) {
    return {
      ok: false,
      stage: "FINAL_DIFF_AUDIT_BLOCKED_PR",
      hardFailures: audit.hardFailures,
    };
  }

  // 2b. Official Anthropic `feature_list.json` & Blind-Review Signoff verification (when initialized for this run):
  //     Whenever an active `feature_list.json` exists, dual-axis `Spec` + `Standards` signoff on the exact current diff is MANDATORY!
  const flPaths = resolveFeatureListPaths(gitTop);
  const hasActiveFeatureList = fs.existsSync(flPaths.listPath) || fs.existsSync(flPaths.lockPath);
  const featureCheck = verifyFeatureList({
    repo: gitTop,
    base: compareRef,
    requireReviewSignoff: hasActiveFeatureList && !opts.skipReviewCheck,
    skipSignoffCheck: Boolean(opts.skipReviewCheck),
    allowDirty: Boolean(opts.allowDirty),
  });
  if (!featureCheck.ok) {
    return {
      ok: false,
      stage: "FEATURE_LIST_BLOCKED_PR",
      hardFailures: featureCheck.violations,
    };
  }

  // 3. Ensure we are on a feature branch (never push directly to baseBranch/main/master)
  const headBranch = ensureFeatureBranch(gitTop, baseBranch, opts.branch, ticketCtx);

  // 4. Resolve GitHub remote
  const remoteUrl = execSync(`git remote get-url ${remoteName}`, { cwd: gitTop, encoding: "utf8" }).trim();
  const ghRemote = parseGitHubRemote(remoteUrl);
  if (!ghRemote) {
    return { ok: false, stage: "REMOTE_PARSE", error: `Unsupported GitHub remote URL: ${remoteUrl}` };
  }

  // 5. Collect & upload UI screenshots (auto-discovers repo snapshot folders + `.audit/<issue>/screenshots/`, zero PR diff pollution)
  const screenshotSpecs = collectScreenshotSpecs(
    gitTop,
    opts.screenshots || [],
    ticketCtx?.issueDir || "",
    compareRef,
    baseBranch
  );
  const assetRes = stageScreenshotsToOrphanBranch({
    gitTop,
    remoteName,
    ghRemote,
    headBranch,
    screenshots: screenshotSpecs,
    dryRun: Boolean(opts.dryRun),
  });
  // `base-branch` & `head-branch` snapshots live on pushed branches; `orphan-asset-branch` images embed when `dryRun` or `assetRes.pushed`
  const embeddableScreenshots = assetRes.uploaded.filter(
    (u) =>
      u.source === "external-url" ||
      u.source === "base-branch" ||
      u.source === "head-branch" ||
      opts.dryRun ||
      assetRes.pushed
  );

  // 6. Resolve PR Title & Structured Body (`## Jira`, briefing, `## UI Screenshots`, `## Checklist`)
  let rawBody = opts.body || "";
  if (!rawBody && opts.bodyFile && fs.existsSync(opts.bodyFile)) {
    rawBody = fs.readFileSync(opts.bodyFile, "utf8");
  }
  const lastCommitSubject = execSync("git log -1 --pretty=%s", { cwd: gitTop, encoding: "utf8" }).trim();
  const issueKey = ticketCtx?.ticket?.issueKey || ticketCtx?.state?.activeIssueKey || "";
  const allIssueKeys =
    Array.isArray(ticketCtx?.ticket?.issueKeys) && ticketCtx.ticket.issueKeys.length > 1
      ? ticketCtx.ticket.issueKeys
      : issueKey
        ? [issueKey]
        : [];
  const keyPrefix = allIssueKeys.join(", ");
  const cleanBase = String(process.env.JIRA_BASE_URL || "").replace(/\/+$/, "");
  const issueUrl =
    opts.jiraUrl ||
    ticketCtx?.ticket?.issueUrl ||
    (cleanBase && issueKey && !/^LOCAL-\d+$/i.test(issueKey) ? `${cleanBase}/browse/${issueKey}` : "");
  const title =
    opts.title ||
    (keyPrefix && !allIssueKeys.every((k) => lastCommitSubject.includes(k))
      ? `${keyPrefix}: ${lastCommitSubject}`
      : lastCommitSubject);

  if (!rawBody.trim()) {
    let commitsList = "";
    try {
      commitsList = execSync(`git log "${compareRef}..HEAD" --oneline`, {
        cwd: gitTop,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
      }).trim();
    } catch {}
    if (!commitsList) {
      commitsList = execSync("git log -1 --oneline", { cwd: gitTop, encoding: "utf8" }).trim();
    }
    rawBody = `## Why\nImplements ${issueKey || headBranch}.\n\n## What changed\n${commitsList
      .split(/\r?\n/)
      .map((l) => `- ${l}`)
      .join("\n")}`;
  }

  const body = buildStructuredPrBody({
    rawBody,
    issueKey,
    issueUrl,
    summary: ticketCtx?.ticket?.summary || "",
    issues: ticketCtx?.ticket?.issues || [],
    figmaUrls: ticketCtx?.ticket?.figmaUrls || [],
    featureList: ticketCtx?.featureList || null,
    screenshots: embeddableScreenshots,
  });
  const repoTemplate = detectRepoPrTemplate(gitTop);
  const bq = ticketCtx?.batchQueue;
  const remainingInQueue =
    bq && Array.isArray(bq.queue) && bq.currentIndex + 1 < bq.queue.length
      ? bq.queue.slice(bq.currentIndex + 1)
      : [];

  if (opts.dryRun) {
    return {
      ok: true,
      dryRun: true,
      host: ghRemote.host,
      owner: ghRemote.owner,
      repo: ghRemote.repo,
      baseBranch,
      headBranch,
      title,
      body,
      issueKeys: allIssueKeys,
      screenshots: embeddableScreenshots,
      assetBranch: assetRes.assetBranch,
      repoPrTemplate: repoTemplate?.relPath || null,
      remainingQueuedIssues: remainingInQueue,
      draft: Boolean(opts.draft),
    };
  }

  // 7. Push feature branch to remote
  execSync(`git push -u ${remoteName} "${headBranch}"`, {
    cwd: gitTop,
    stdio: ["ignore", "pipe", "pipe"],
  });

  // 8. Create or update PR (try `gh` CLI first, fall back to REST API if `gh` unavailable or fails)
  const ghCliResult = openOrUpdateViaGhCli({
    gitTop,
    ...ghRemote,
    baseBranch,
    headBranch,
    title,
    body,
    draft: opts.draft,
  });

  let prResult = ghCliResult;
  if (!ghCliResult || ghCliResult.error) {
    if (process.env.GITHUB_TOKEN || process.env.GH_TOKEN) {
      prResult = await openOrUpdateViaRestApi({
        ...ghRemote,
        baseBranch,
        headBranch,
        title,
        body,
        draft: opts.draft,
      });
    } else if (ghCliResult?.error) {
      return { ok: false, stage: "GH_PR_CREATE", error: ghCliResult.error };
    }
  }

  if (prResult?.number && ticketCtx?.runRoot) {
    try {
      const statePath = path.join(ticketCtx.runRoot, "state.json");
      const prev = fs.existsSync(statePath) ? JSON.parse(fs.readFileSync(statePath, "utf8")) : {};
      const nextState = {
        ...prev,
        lastOpenedPr: {
          host: ghRemote.host,
          owner: ghRemote.owner,
          repo: ghRemote.repo,
          number: prResult.number,
          url: prResult.url || "",
          headBranch,
          baseBranch,
          updatedAt: new Date().toISOString(),
        },
      };
      fs.mkdirSync(ticketCtx.runRoot, { recursive: true });
      fs.writeFileSync(statePath, JSON.stringify(nextState, null, 2), "utf8");
    } catch {}
  }

  const queueAdvance =
    opts.advanceQueue && remainingInQueue.length > 0
      ? advanceBatchQueue({ repo: gitTop, baseBranch })
      : null;

  return {
    ok: true,
    ...ghRemote,
    baseBranch,
    headBranch,
    title,
    issueKeys: allIssueKeys,
    draft: Boolean(opts.draft),
    screenshots: embeddableScreenshots,
    assetBranch: assetRes.pushed ? assetRes.assetBranch : null,
    remainingQueuedIssues: queueAdvance ? queueAdvance.remainingIssues || [] : remainingInQueue,
    queueAdvance,
    ...prResult,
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
  publishPullRequest(args)
    .then((res) => {
      process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
      process.exitCode = res.ok ? 0 : 1;
    })
    .catch((err) => {
      process.stderr.write(`${JSON.stringify({ ok: false, error: err.message }, null, 2)}\n`);
      process.exitCode = 1;
    });
}
