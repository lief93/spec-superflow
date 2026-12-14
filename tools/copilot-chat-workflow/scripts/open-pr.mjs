#!/usr/bin/env node
/**
 * open-pr.mjs
 * Deterministic Stage 5 GitHub / GitHub Enterprise PR Publisher.
 *
 * Responsibilities:
 *   1. Hard-blocks PR submission if `final-diff-audit.mjs` fails (0 polluted constructors,
 *      0 debug probes, 0 untracked repo markdown files).
 *   2. Protects default trunk: if HEAD is still on `main`/`master`, automatically cuts a
 *      feature branch (`feat/<issue-key>` or `fix/<issue-key>`) before pushing.
 *   3. Pushes branch to `origin` (`git push -u origin <branch>`).
 *   4. Creates (or idempotently updates) the GitHub Pull Request via:
 *      - `gh` CLI when available & authenticated for the target host, OR
 *      - Native Node `fetch` against GitHub.com (`https://api.github.com`) or
 *        GitHub Enterprise Server (`https://<host>/api/v3`) using `GITHUB_TOKEN` / `GH_TOKEN`.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execSync, spawnSync } from "node:child_process";
import { computeWorkspaceRunRoot } from "./jira-fetch.mjs";
import { runFinalDiffAudit } from "./final-diff-audit.mjs";
import { verifyFeatureList } from "./feature-list.mjs";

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

function parseArgs(argv) {
  const args = {
    repo: process.cwd(),
    base: "",
    branch: "",
    title: "",
    body: "",
    bodyFile: "",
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
    else if (a === "--remote" && argv[i + 1]) args.remote = argv[++i].trim();
    else if (a === "--draft") args.draft = true;
    else if (a === "--ready") args.draft = false;
    else if (a === "--dry-run") args.dryRun = true;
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

function detectBaseBranch(gitTop, remote, explicitBase) {
  if (explicitBase) return explicitBase;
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
      execSync(`git rev-parse --verify ${remote}/${candidate}`, { cwd: gitTop, stdio: "ignore" });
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
    const ctxFile = path.join(state.issueDir || path.join(runRoot, state.activeIssueKey || ""), "jira-context.json");
    const ticket = fs.existsSync(ctxFile) ? JSON.stringify(fs.readFileSync(ctxFile, "utf8")) && JSON.parse(fs.readFileSync(ctxFile, "utf8")) : null;
    return { state, ticket };
  } catch {
    return null;
  }
}

export function ensureFeatureBranch(gitTop, baseBranch, preferredBranch, ticketCtx) {
  const curBranch = execSync("git symbolic-ref --short HEAD", { cwd: gitTop, encoding: "utf8" }).trim();
  const protectedBranches = new Set([baseBranch, "main", "master", "develop", "trunk"]);
  if (!protectedBranches.has(curBranch)) return curBranch;

  let nextBranch = preferredBranch;
  if (!nextBranch) {
    const key = (ticketCtx?.ticket?.issueKey || ticketCtx?.state?.activeIssueKey || `task-${Date.now()}`)
      .toLowerCase()
      .replace(/[^a-z0-9._-]+/g, "-");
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
    // Check if an open PR already exists for this branch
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

  // 1. Check existing open PR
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

  // 2. Create new PR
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

export async function publishPullRequest(opts) {
  const gitTop = getGitTop(opts.repo);
  const remoteName = opts.remote || "origin";
  const baseBranch = detectBaseBranch(gitTop, remoteName, opts.base);
  const compareRef = refExists(gitTop, `${remoteName}/${baseBranch}`) ? `${remoteName}/${baseBranch}` : baseBranch;

  // 1. Mandatory pre-push static gate (`final-diff-audit.mjs`)
  const audit = await runFinalDiffAudit({ repo: gitTop, base: compareRef });
  if (!audit.ok) {
    return {
      ok: false,
      stage: "FINAL_DIFF_AUDIT_BLOCKED_PR",
      hardFailures: audit.hardFailures,
    };
  }

  // 1b. Official Anthropic `feature_list.json` & Blind-Review Signoff verification (when initialized for this run)
  const featureCheck = verifyFeatureList({ repo: gitTop, base: compareRef });
  if (!featureCheck.ok) {
    return {
      ok: false,
      stage: "FEATURE_LIST_BLOCKED_PR",
      hardFailures: featureCheck.violations,
    };
  }

  // 2. Ensure working tree has no uncommitted tracked modifications
  const dirtyTracked = execSync("git status --porcelain --untracked-files=no", { cwd: gitTop, encoding: "utf8" }).trim();
  if (dirtyTracked) {
    return {
      ok: false,
      stage: "UNCOMMITTED_CHANGES",
      error: `Commit all staged/modified files before opening PR:\n${dirtyTracked}`,
    };
  }

  // 3. Ensure we are on a feature branch (never push directly to main/master)
  const ticketCtx = loadActiveTicketContext(gitTop);
  const headBranch = ensureFeatureBranch(gitTop, baseBranch, opts.branch, ticketCtx);

  // 4. Resolve PR Title & Body
  let body = opts.body || "";
  if (!body && opts.bodyFile && fs.existsSync(opts.bodyFile)) {
    body = fs.readFileSync(opts.bodyFile, "utf8");
  }
  const lastCommitSubject = execSync("git log -1 --pretty=%s", { cwd: gitTop, encoding: "utf8" }).trim();
  const issueKey = ticketCtx?.ticket?.issueKey || ticketCtx?.state?.activeIssueKey || "";
  const title =
    opts.title ||
    (issueKey && !lastCommitSubject.includes(issueKey) ? `${issueKey}: ${lastCommitSubject}` : lastCommitSubject);

  if (!body.trim()) {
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
    body = `## Why\nImplements ${issueKey || headBranch}.\n\n## What changed\n${commitsList
      .split(/\r?\n/)
      .map((l) => `- ${l}`)
      .join("\n")}\n`;
  }

  // 5. Resolve GitHub remote
  const remoteUrl = execSync(`git remote get-url ${opts.remote || "origin"}`, { cwd: gitTop, encoding: "utf8" }).trim();
  const ghRemote = parseGitHubRemote(remoteUrl);
  if (!ghRemote) {
    return { ok: false, stage: "REMOTE_PARSE", error: `Unsupported GitHub remote URL: ${remoteUrl}` };
  }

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
      draft: Boolean(opts.draft),
    };
  }

  // 6. Push branch to remote
  execSync(`git push -u ${opts.remote || "origin"} "${headBranch}"`, {
    cwd: gitTop,
    stdio: ["ignore", "pipe", "pipe"],
  });

  // 7. Create or update PR (try `gh` CLI first, fall back to REST API if `gh` unavailable or fails)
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

  return {
    ok: true,
    ...ghRemote,
    baseBranch,
    headBranch,
    title,
    draft: Boolean(opts.draft),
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
