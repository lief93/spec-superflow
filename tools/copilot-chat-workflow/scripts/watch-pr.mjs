#!/usr/bin/env node
/**
 * watch-pr.mjs
 * Zero-dependency Node ESM port of pstack's `watch-pr` PR watcher, adapted for:
 *   1. Direct `GITHUB_TOKEN` / `GH_TOKEN` REST + GraphQL against both GitHub.com and
 *      intranet GitHub Enterprise Server (`/api/v3` & `/api/graphql`), with `gh` CLI fallback.
 *   2. Both GitHub `StatusContext` (intranet Jenkins webhook statuses) and `CheckRun`
 *      (GitHub Actions / Apps), plus PR bot comments (Jenkins / Sonar / lint bots).
 *   3. Optional Jenkins log excerpts and SonarQube PR quality gates/issues from configured services.
 *
 * Exit codes (100% compatible with upstream pstack `watch-pr`):
 *   0  : READY / MERGED / STATUS (`--status-only`)
 *   2  : BLOCKER (`merge-conflicts`)
 *   3  : BLOCKER (`review-threads`)
 *   4  : BLOCKER (`failing-checks`)
 *   5  : TIMEOUT (`pending-checks` still running at `--timeout`, or `status-unavailable`)
 *   6  : BLOCKER (`merge-gate`: `closed-without-merge`, `draft-pr`, or `changes-requested`)
 *   7  : BLOCKER (`status-query`: auth/API error or checks unavailable after retries)
 *   64 : Invalid CLI usage
 */
import fs from "node:fs";
import { pathToFileURL } from "node:url";
import path from "node:path";
import { execSync, spawn } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import { computeWorkspaceRunRoot } from "./jira-fetch.mjs";
import { parseGitHubRemote, resolveGitHubApiBase, resolveGitHubGraphqlUrl } from "./open-pr.mjs";

export const REVIEW_THREADS_QUERY = `
query ReviewThreads($owner: String!, $repo: String!, $pr: Int!, $after: String) {
  repository(owner: $owner, name: $repo) {
    pullRequest(number: $pr) {
      reviewDecision
      reviewThreads(first: 100, after: $after) {
        pageInfo {
          hasNextPage
          endCursor
        }
        nodes {
          id
          isResolved
          comments(first: 10) {
            nodes {
              databaseId
              body
              createdAt
              path
              line
              author { login }
            }
          }
        }
      }
    }
  }
}
`;

export const PR_COMMIT_STATUS_QUERY = `
query PrCommitStatuses($owner: String!, $repo: String!, $pr: Int!) {
  repository(owner: $owner, name: $repo) {
    pullRequest(number: $pr) {
      commits(last: 30) {
        nodes {
          commit {
            oid
            statusCheckRollup {
              state
            }
          }
        }
      }
    }
  }
}
`;

const AUTOMATION_TOKENS = ["bugbot", "security review", "pr review automation", "review automation"];
const APPROVAL_GATE_RE = /^(?:code review gate|review[-_ ]?gate|approval(?:\/|$)|owner[-_ ]?approval)/i;

export class WatcherQueryError extends Error {
  constructor(failure) {
    super(failure.detail);
    this.name = "WatcherQueryError";
    this.failure = failure;
  }
}

export class ChecksUnavailable extends WatcherQueryError {
  constructor(detail) {
    super({ kind: "checks-unavailable", retryable: true, detail });
    this.name = "ChecksUnavailable";
  }
}

export function parsePrUrl(value) {
  try {
    const u = new URL(String(value || "").trim());
    const parts = u.pathname.split("/").filter(Boolean);
    if ((u.protocol !== "https:" && u.protocol !== "http:") || parts.length < 4 || parts[2] !== "pull") {
      throw new Error("not a GitHub/GHE pull request URL");
    }
    const num = Number(parts[3]);
    if (!Number.isInteger(num) || num <= 0) throw new Error("invalid PR number in URL");
    return {
      host: u.host,
      owner: parts[0],
      repo: parts[1],
      number: num,
    };
  } catch (err) {
    throw new WatcherQueryError({
      kind: "invalid-context-url",
      retryable: false,
      rawValue: String(value || ""),
      detail: `could not parse PR URL: ${value} (${err.message})`,
    });
  }
}

export function parseArgs(argv) {
  const opts = {
    repoDir: process.cwd(),
    remote: "origin",
    host: null,
    owner: null,
    repo: null,
    pr: null,
    prUrl: null,
    statusOnly: false,
    allowDraft: false,
    pretty: false,
    interval: 30,
    timeout: 480,
    maxQueryErrors: 4,
    noChecksGraceSeconds: 60,
  };

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const next = () => {
      if (i + 1 >= argv.length) throw new Error(`missing value for ${a}`);
      return argv[++i];
    };
    if (a === "--repo-dir" || a === "--cwd") opts.repoDir = path.resolve(next());
    else if (a === "--repo") {
      const val = next().trim();
      if (val.includes("/") && !fs.existsSync(val) && !val.startsWith(".")) {
        const segs = val.split("/").filter(Boolean);
        if (segs.length === 2) {
          opts.owner = segs[0];
          opts.repo = segs[1];
        } else if (segs.length === 3) {
          opts.host = segs[0];
          opts.owner = segs[1];
          opts.repo = segs[2];
        } else {
          opts.repoDir = path.resolve(val);
        }
      } else if (fs.existsSync(val) || val.startsWith(".") || path.isAbsolute(val)) {
        opts.repoDir = path.resolve(val);
      } else {
        opts.repo = val;
      }
    } else if (a === "--repo-name") opts.repo = next().trim();
    else if (a === "--owner") opts.owner = next().trim();
    else if (a === "--host") opts.host = next().trim();
    else if (a === "--remote") opts.remote = next().trim();
    else if (a === "--pr") {
      const raw = next().trim();
      if (/^https?:\/\//i.test(raw)) {
        opts.prUrl = raw;
      } else {
        const n = Number(raw.replace(/^#/, ""));
        if (!Number.isInteger(n) || n <= 0) throw new Error(`--pr must be a positive integer or PR URL, got: ${raw}`);
        opts.pr = n;
      }
    } else if (a === "--interval") {
      const v = Number(next());
      if (!Number.isFinite(v) || v <= 0) throw new Error("--interval must be > 0");
      opts.interval = v;
    } else if (a === "--timeout") {
      const v = Number(next());
      if (!Number.isFinite(v) || v < 0) throw new Error("--timeout must be >= 0");
      opts.timeout = v;
    } else if (a === "--max-query-errors") {
      const v = Number(next());
      if (!Number.isInteger(v) || v <= 0) throw new Error("--max-query-errors must be a positive integer");
      opts.maxQueryErrors = v;
    } else if (a === "--no-checks-grace") {
      const v = Number(next());
      if (!Number.isFinite(v) || v < 0) throw new Error("--no-checks-grace must be >= 0");
      opts.noChecksGraceSeconds = v;
    } else if (a === "--status-only") opts.statusOnly = true;
    else if (a === "--allow-draft") opts.allowDraft = true;
    else if (a === "--pretty") opts.pretty = true;
    else if (a === "--help" || a === "-h") {
      opts.help = true;
    } else {
      throw new Error(`unknown argument: ${a}`);
    }
  }
  return opts;
}

function gateOr(kind, details, reportedState) {
  if (
    APPROVAL_GATE_RE.test(details.name) ||
    /waiting for (?:review|owner) approval/i.test(details.description || "")
  ) {
    return {
      ...details,
      kind: "code-review-gate",
      reportedState,
    };
  }
  return { ...details, kind, reportedState };
}

export function classifyStatusContext(node) {
  const details = {
    name: String(node.context || "status"),
    description: typeof node.description === "string" ? node.description : "",
    link: typeof node.target_url === "string" ? node.target_url : typeof node.targetUrl === "string" ? node.targetUrl : "",
    workflow: "status-context",
  };
  const state = String(node.state || "").toUpperCase();
  if (state === "PENDING" || state === "EXPECTED") return gateOr("pending", details, "PENDING");
  if (state === "SUCCESS") return { ...details, kind: "passed", reportedState: "SUCCESS" };
  return gateOr("failed", details, state || "FAILURE");
}

export function classifyCheckRun(node) {
  const outTitle = typeof node.output?.title === "string" ? node.output.title : "";
  const outSummary = typeof node.output?.summary === "string" ? node.output.summary.split(/\r?\n/, 1)[0] : "";
  const details = {
    name: String(node.name || "check-run"),
    description: outTitle || outSummary || (typeof node.description === "string" ? node.description : ""),
    link:
      typeof node.details_url === "string"
        ? node.details_url
        : typeof node.html_url === "string"
          ? node.html_url
          : typeof node.detailsUrl === "string"
            ? node.detailsUrl
            : "",
    workflow: typeof node.app?.slug === "string" ? node.app.slug : typeof node.workflow === "string" ? node.workflow : "check-run",
  };
  const status = String(node.status || "").toUpperCase();
  const conclusion = String(node.conclusion || "").toUpperCase();
  if (status && status !== "COMPLETED") return gateOr("pending", details, "PENDING");
  if (conclusion === "SUCCESS") return { ...details, kind: "passed", reportedState: "SUCCESS" };
  if (conclusion === "NEUTRAL" || conclusion === "SKIPPED") return { ...details, kind: "skipped", reportedState: conclusion };
  if (conclusion === "ACTION_REQUIRED") return gateOr("failed", details, conclusion);
  return { ...details, kind: "failed", reportedState: conclusion || "FAILURE" };
}

function isBugbotComment(comment) {
  if (!comment) return false;
  const author = String(comment.authorLogin || "").toLowerCase();
  const body = String(comment.body || "").toLowerCase();
  return (
    author.includes("bugbot") ||
    author.includes("[bot]") ||
    author.endsWith("-bot") ||
    (author === "cursor" &&
      ["bugbot", "cursor_automation_id", "agentic security review", "severity"].some((tok) => body.includes(tok)))
  );
}

function passKey(comment) {
  if (!comment?.body) return null;
  for (const pattern of [/RUN_ID:\s*([a-zA-Z0-9_.:-]+)/, /CURSOR_AUTOMATION_ID:\s*([a-zA-Z0-9_.:-]+)/]) {
    const m = pattern.exec(comment.body);
    if (m?.[1]) return m[1];
  }
  return null;
}

export function buildReviewThreads(rawThreads) {
  const keys = new Set();
  let keyless = false;
  for (const t of rawThreads) {
    if (!isBugbotComment(t.firstComment)) continue;
    const k = passKey(t.firstComment);
    if (k === null) keyless = true;
    else keys.add(k);
  }
  const passes = keys.size > 0 ? keys.size : keyless ? 1 : 0;
  return rawThreads
    .filter((t) => !t.resolved)
    .map(({ id, firstComment }) => ({
      id,
      firstComment,
      isBugbot: isBugbotComment(firstComment),
      bugbotReviewPasses: passes,
    }));
}

export function assessGitHubMerge({ mergeStateStatus, headRollupState }) {
  if (mergeStateStatus === "BLOCKED") {
    if (headRollupState === "ERROR" || headRollupState === "FAILURE") {
      return { kind: "refused", mergeStateStatus, headRollupState };
    }
    return { kind: "allowed", basis: "rollup", mergeStateStatus, headRollupState };
  }
  return { kind: "allowed", basis: "merge-state", mergeStateStatus, headRollupState };
}

/**
 * Normalizes classic Jenkins URLs and Blue Ocean URLs into candidate `<buildBase>` URLs
 * from which `<buildBase>/consoleText` can be fetched.
 */
export function resolveJenkinsBuildBaseCandidates(rawTargetUrl) {
  if (!rawTargetUrl || !/^https?:\/\//i.test(rawTargetUrl)) return [];
  try {
    const u = new URL(rawTargetUrl);
    const origin = `${u.protocol}//${u.host}`;
    const cleanPath = u.pathname.replace(/\/+$/, "");

    // 1. Blue Ocean: /blue/organizations/jenkins/<pipelinePath>/detail/<branchOrJob>/<buildNum>(/...)
    const blueMatch = cleanPath.match(
      /^(.*?)\/blue\/organizations\/jenkins\/([^/]+)\/detail\/([^/]+)\/(\d+)(?:\/.*)?$/
    );
    if (blueMatch) {
      const prefix = blueMatch[1] || "";
      const pipelineSegs = decodeURIComponent(blueMatch[2])
        .split("/")
        .filter(Boolean)
        .map((s) => `job/${encodeURIComponent(s)}`);
      const detailBranch = decodeURIComponent(blueMatch[3]);
      const buildNum = blueMatch[4];
      const baseJobPath = `${origin}${prefix}/${pipelineSegs.join("/")}`;
      const candidates = [`${baseJobPath}/job/${encodeURIComponent(detailBranch)}/${buildNum}`];
      if (pipelineSegs[pipelineSegs.length - 1] === `job/${encodeURIComponent(detailBranch)}`) {
        candidates.push(`${baseJobPath}/${buildNum}`);
      } else {
        candidates.push(`${baseJobPath}/${buildNum}`);
      }
      return [...new Set(candidates)];
    }

    // 2. Classic Jenkins URL: /.../job/<name>/<buildNum>(/display/redirect|/console|...)
    const classicMatch = cleanPath.match(/^(.*\/job\/[^/]+\/\d+)(?:\/.*)?$/);
    if (classicMatch) {
      return [`${origin}${classicMatch[1]}`];
    }
    return [];
  } catch {
    return [];
  }
}

function buildJenkinsAuthHeader() {
  const token = (process.env.JENKINS_TOKEN || process.env.JENKINS_API_TOKEN || "").trim();
  if (!token) return "";
  const user = (process.env.JENKINS_USER || process.env.JENKINS_USERNAME || "").trim();
  if (user && !token.includes(":")) {
    return `Basic ${Buffer.from(`${user}:${token}`).toString("base64")}`;
  }
  if (token.includes(":")) {
    return `Basic ${Buffer.from(token).toString("base64")}`;
  }
  return `Bearer ${token}`;
}

export function extractJenkinsFailureExcerpt(rawText, maxLines = 70) {
  const clean = String(rawText || "")
    // Strip ANSI escape codes and Jenkins ConsoleNote base64 blocks
    .replace(/\x1B\[[0-9;]*[a-zA-Z]/g, "")
    .replace(/\x1B\[8mha:[^\x1B]*\x1B\[0m/g, "");
  const lines = clean.split(/\r?\n/).map((l) => l.trimEnd());
  if (lines.length === 0) return "";

  const ERROR_LINE_RE =
    /(?:\bFAILURE:|\* What went wrong:|Execution failed for task|\bFAILED\b|\bERROR\b|\berror:|^e:\s|AssertionError|Exception:|Caused by:|BUILD FAILED)/;

  const pickedIndices = new Set();
  for (let i = Math.max(0, lines.length - 600); i < lines.length; i++) {
    if (ERROR_LINE_RE.test(lines[i])) {
      for (let k = Math.max(0, i - 1); k <= Math.min(lines.length - 1, i + 4); k++) {
        pickedIndices.add(k);
      }
    }
  }
  // Always include final 30 non-empty tail lines
  let tailCount = 0;
  for (let i = lines.length - 1; i >= 0 && tailCount < 30; i--) {
    if (lines[i].trim()) {
      pickedIndices.add(i);
      tailCount++;
    }
  }

  const ordered = [...pickedIndices].sort((a, b) => a - b);
  const sliced = ordered.slice(-maxLines).map((idx) => lines[idx]);
  return sliced.join("\n").slice(-6000);
}

// Check links are untrusted. Credentials belong only to the configured service and path.
function trustedService(base, link) {
  if (!base || !link) return null;
  try {
    const root = new URL(base);
    const target = new URL(link);
    if (!["https:", "http:"].includes(root.protocol) || root.origin !== target.origin ||
        root.username || root.password || target.username || target.password) return null;
    const prefix = root.pathname.replace(/\/+$/, "");
    if (target.pathname !== prefix && !target.pathname.startsWith(prefix + "/")) return null;
    return { base: root.origin + prefix, target };
  } catch {
    return null;
  }
}

async function sonarDetails(check, prNumber, fetchFn) {
  const service = trustedService(process.env.SONAR_HOST_URL, check.link);
  const token = process.env.SONAR_TOKEN?.trim();
  if (!service || !token) return check;
  const params = service.target.searchParams;
  const key = params.get("id") || params.get("projectKey") || process.env.SONAR_PROJECT_KEY;
  if (!key || (params.has("pullRequest") && params.get("pullRequest") !== String(prNumber))) return check;
  if (!/sonar/i.test(check.name + " " + check.workflow) && !params.has("pullRequest")) return check;

  async function get(endpoint, query) {
    const search = new URLSearchParams({ ...query, pullRequest: String(prNumber) });
    const url = `${service.base}/api/${endpoint}?${search}`;
    let res = await fetchFn(url, {
      headers: { Authorization: `Bearer ${token}`, Accept: "application/json" },
      redirect: "error", signal: AbortSignal.timeout(12000),
    });
    if (res.status === 401) {
      const basic = Buffer.from(`${token}:`).toString("base64");
      res = await fetchFn(url, {
        headers: { Authorization: `Basic ${basic}`, Accept: "application/json" },
        redirect: "error", signal: AbortSignal.timeout(12000),
      });
    }
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return res.json();
  }
  const sonar = { projectKey: key };
  try {
    const { projectStatus } = await get("qualitygates/project_status", { projectKey: key });
    sonar.status = projectStatus.status;
    sonar.conditions = (projectStatus.conditions || []).filter(c => c.status !== "OK")
      .map(({ metricKey, comparator, actualValue, errorThreshold }) => ({ metricKey, comparator, actualValue, errorThreshold }));
    const { issues } = await get("issues/search", { componentKeys: key, resolved: "false", ps: "10" });
    sonar.issues = issues.slice(0, 10).map(({ rule, component, line, severity, message }) =>
      ({ rule, component, line, severity, message: String(message || "").slice(0, 300) }));
  } catch (err) {
    sonar.error = /^HTTP \d{3}$/.test(err.message) ? err.message : "Sonar diagnostics unavailable";
  }
  return { ...check, sonar };
}

export async function enrichFailedChecksWithJenkinsLogs(failedChecks, fetchFn = fetch) {
  const authHeader = buildJenkinsAuthHeader();
  if (!authHeader || !Array.isArray(failedChecks) || failedChecks.length === 0) {
    return failedChecks;
  }

  const enriched = [];
  for (const check of failedChecks) {
    const candidates = resolveJenkinsBuildBaseCandidates(check.link);
    if (candidates.length === 0) {
      enriched.push(check);
      continue;
    }
    let excerpt = "";
    let resolvedConsoleUrl = "";
    for (const base of candidates) {
      const consoleUrl = `${base}/consoleText`;
      if (!trustedService(process.env.JENKINS_URL, consoleUrl)) continue;
      try {
        const res = await fetchFn(consoleUrl, {
          headers: { Authorization: authHeader, Accept: "text/plain" },
          redirect: "error",
          signal: AbortSignal.timeout(12000),
        });
        if (res.ok) {
          const text = await res.text();
          excerpt = extractJenkinsFailureExcerpt(text);
          resolvedConsoleUrl = consoleUrl;
          break;
        }
      } catch {}
    }
    if (excerpt) {
      enriched.push({
        ...check,
        jenkinsConsoleUrl: resolvedConsoleUrl,
        jenkinsConsoleExcerpt: excerpt,
      });
    } else {
      enriched.push(check);
    }
  }
  return enriched;
}

function runSubprocess(argv, cwd = process.cwd()) {
  return new Promise((resolve, reject) => {
    const child = spawn(argv[0], argv.slice(1), {
      cwd,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (d) => (stdout += d));
    child.stderr.on("data", (d) => (stderr += d));
    child.on("error", reject);
    child.on("close", (code) => resolve({ code: code ?? -1, stdout, stderr }));
  });
}

function mapRestMergeState(raw) {
  const s = String(raw || "").toUpperCase();
  const allowed = ["BEHIND", "BLOCKED", "CLEAN", "CONFLICTING", "DIRTY", "DRAFT", "HAS_HOOKS", "UNKNOWN", "UNSTABLE"];
  return allowed.includes(s) ? s : "UNKNOWN";
}

export class GitHubForgeReader {
  constructor({ repoDir = process.cwd(), remote = "origin", fetchFn = fetch } = {}) {
    this.repoDir = repoDir;
    this.remote = remote;
    this.fetchFn = fetchFn;
  }

  getToken() {
    return (process.env.GITHUB_TOKEN || process.env.GH_TOKEN || "").trim();
  }

  headers() {
    const token = this.getToken();
    const h = {
      Accept: "application/vnd.github+json",
      "User-Agent": "spec-superflow-watch-pr",
    };
    if (token) h.Authorization = `Bearer ${token}`;
    return h;
  }

  async restGetJson(host, apiPath) {
    const token = this.getToken();
    if (token || process.env.GITHUB_API_URL) {
      const url = `${resolveGitHubApiBase(host)}${apiPath}`;
      let res;
      try {
        res = await this.fetchFn(url, {
          headers: this.headers(),
          signal: AbortSignal.timeout(15000),
        });
      } catch (err) {
        throw new WatcherQueryError({
          kind: "command-exit",
          retryable: true,
          code: 1,
          detail: `REST GET ${apiPath} network error: ${err.message}`,
        });
      }
      if (!res.ok) {
        const body = (await res.text().catch(() => "")).slice(0, 200);
        const retryable = res.status >= 500 || res.status === 429;
        throw new WatcherQueryError({
          kind: "command-exit",
          retryable,
          code: res.status,
          detail: `REST GET ${apiPath} HTTP ${res.status}: ${body}`,
        });
      }
      return res.json();
    }

    // Fallback to `gh api` when no GITHUB_TOKEN env var is set
    const ghArgs = ["gh", "api"];
    if (host && host !== "github.com") ghArgs.push("--hostname", host);
    ghArgs.push(apiPath);
    const out = await runSubprocess(ghArgs, this.repoDir);
    if (out.code !== 0) {
      throw new WatcherQueryError({
        kind: "command-exit",
        retryable: !/401|403|404|not logged in/i.test(out.stderr),
        code: out.code,
        detail: (out.stderr || out.stdout || "gh api failed").trim().split(/\r?\n/, 1)[0],
      });
    }
    return JSON.parse(out.stdout);
  }

  async graphqlPost(host, query, variables) {
    const token = this.getToken();
    if (token || process.env.GITHUB_GRAPHQL_URL || process.env.GITHUB_API_URL) {
      const url = resolveGitHubGraphqlUrl(host);
      const res = await this.fetchFn(url, {
        method: "POST",
        headers: { ...this.headers(), "Content-Type": "application/json" },
        body: JSON.stringify({ query, variables }),
        signal: AbortSignal.timeout(15000),
      });
      if (!res.ok) {
        throw new Error(`GraphQL HTTP ${res.status}`);
      }
      const json = await res.json();
      if (Array.isArray(json.errors) && json.errors.length > 0 && !json.data) {
        throw new Error(json.errors[0]?.message || "GraphQL error");
      }
      return json;
    }

    const ghArgs = ["gh", "api", "graphql"];
    if (host && host !== "github.com") ghArgs.push("--hostname", host);
    ghArgs.push("-f", `query=${query}`);
    for (const [k, v] of Object.entries(variables)) {
      if (v === null || v === undefined) continue;
      ghArgs.push(typeof v === "number" ? "-F" : "-f", `${k}=${v}`);
    }
    const out = await runSubprocess(ghArgs, this.repoDir);
    if (out.code !== 0) throw new Error((out.stderr || "gh api graphql failed").trim());
    return JSON.parse(out.stdout);
  }

  originRepo() {
    try {
      const raw = execSync(`git remote get-url "${this.remote}"`, {
        cwd: this.repoDir,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
      }).trim();
      return parseGitHubRemote(raw);
    } catch {
      return null;
    }
  }

  currentBranch() {
    try {
      return execSync("git symbolic-ref --quiet --short HEAD", {
        cwd: this.repoDir,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
      }).trim();
    } catch {
      return "";
    }
  }

  recordedPrFromState(branch) {
    try {
      const runRoot = computeWorkspaceRunRoot(this.repoDir);
      const stateFile = path.join(runRoot, "state.json");
      if (!fs.existsSync(stateFile)) return null;
      const st = JSON.parse(fs.readFileSync(stateFile, "utf8"));
      const lp = st?.lastOpenedPr;
      if (lp && Number.isInteger(lp.number) && lp.number > 0) {
        if (!branch || !lp.headBranch || lp.headBranch === branch) {
          return lp;
        }
      }
    } catch {}
    return null;
  }

  async resolveContext({ host, owner, repo, pr, prUrl }) {
    if (prUrl) {
      const parsed = parsePrUrl(prUrl);
      return {
        host: host || parsed.host,
        owner: owner || parsed.owner,
        repo: repo || parsed.repo,
        number: pr || parsed.number,
      };
    }

    const origin = this.originRepo();
    const effHost = host || origin?.host || "github.com";
    const effOwner = owner || origin?.owner || null;
    const effRepo = repo || origin?.repo || null;

    if (pr && effOwner && effRepo) {
      return { host: effHost, owner: effOwner, repo: effRepo, number: pr };
    }

    const branch = this.currentBranch();
    const recorded = this.recordedPrFromState(branch);
    if (recorded) {
      return {
        host: host || recorded.host || effHost,
        owner: effOwner || recorded.owner,
        repo: effRepo || recorded.repo,
        number: pr || recorded.number,
      };
    }

    if (effOwner && effRepo && branch) {
      const list = await this.restGetJson(
        effHost,
        `/repos/${effOwner}/${effRepo}/pulls?head=${encodeURIComponent(`${effOwner}:${branch}`)}&state=open`
      );
      if (Array.isArray(list) && list.length > 0 && Number.isInteger(list[0].number)) {
        return { host: effHost, owner: effOwner, repo: effRepo, number: list[0].number };
      }
    }

    throw new WatcherQueryError({
      kind: "invalid-context-url",
      retryable: false,
      rawValue: branch || "",
      detail: `could not infer open PR for branch '${branch || "HEAD"}' — pass --pr <number|url>`,
    });
  }

  async confirmHead(context, expected) {
    const pr = await this.restGetJson(context.host, `/repos/${context.owner}/${context.repo}/pulls/${context.number}`);
    if (pr.state !== "open" || pr.draft || pr.head?.sha !== expected.headSha ||
        pr.head?.ref !== expected.headBranch || pr.base?.ref !== expected.baseBranch) {
      throw new WatcherQueryError({ kind: "pr-mismatch", retryable: false,
        detail: "PR changed during CI checks. Reconcile the current PR before resuming." });
    }
  }

  async pullRequestAndThreads(context) {
    const prObj = await this.restGetJson(
      context.host,
      `/repos/${context.owner}/${context.repo}/pulls/${context.number}`
    );

    const state = prObj.merged || prObj.merged_at ? "MERGED" : String(prObj.state || "open").toUpperCase() === "CLOSED" ? "CLOSED" : "OPEN";
    const mergeable = prObj.mergeable === true ? "MERGEABLE" : prObj.mergeable === false ? "CONFLICTING" : "UNKNOWN";
    const mergeStateStatus = mapRestMergeState(prObj.mergeable_state);

    let reviewDecision = null;
    let threads = [];
    let graphqlSucceeded = false;

    if (state === "OPEN") {
      try {
        const rawThreads = [];
        let after = null;
        do {
          const gql = await this.graphqlPost(context.host, REVIEW_THREADS_QUERY, {
            owner: context.owner,
            repo: context.repo,
            pr: context.number,
            after,
          });
          const prNode = gql?.data?.repository?.pullRequest;
          if (!prNode) break;
          graphqlSucceeded = true;
          if (prNode.reviewDecision) reviewDecision = prNode.reviewDecision;
          const rt = prNode.reviewThreads;
          for (const node of rt?.nodes || []) {
            const first = node?.comments?.nodes?.[0] || null;
            rawThreads.push({
              id: String(node.id),
              resolved: Boolean(node.isResolved),
              firstComment: first
                ? {
                    id: first.databaseId || null,
                    authorLogin: first.author?.login ?? null,
                    body: String(first.body || ""),
                    path: first.path ?? null,
                    line: Number.isInteger(first.line) ? first.line : null,
                    createdAt: String(first.createdAt || ""),
                  }
                : null,
            });
          }
          after = rt?.pageInfo?.hasNextPage ? rt.pageInfo.endCursor : null;
        } while (after);

        if (graphqlSucceeded) {
          threads = buildReviewThreads(rawThreads);
        }
      } catch {
        graphqlSucceeded = false;
      }

      if (!graphqlSucceeded) {
        // Pure REST fallback for older GHE appliances without GraphQL reviewThreads
        const [reviews, comments] = await Promise.all([
          this.restGetJson(context.host, `/repos/${context.owner}/${context.repo}/pulls/${context.number}/reviews?per_page=100`),
          this.restGetJson(context.host, `/repos/${context.owner}/${context.repo}/pulls/${context.number}/comments?per_page=100`),
        ]);

        if (Array.isArray(reviews)) {
          const latestByUser = new Map();
          for (const rv of reviews) {
            const login = rv?.user?.login;
            const st = String(rv?.state || "").toUpperCase();
            if (!login || st === "COMMENTED" || st === "PENDING") continue;
            latestByUser.set(login, st);
          }
          const vals = [...latestByUser.values()];
          if (vals.includes("CHANGES_REQUESTED")) reviewDecision = "CHANGES_REQUESTED";
          else if (vals.includes("APPROVED")) reviewDecision = "APPROVED";
        }

        if (Array.isArray(comments) && comments.length > 0) {
          const prAuthor = prObj?.user?.login || "";
          const byRoot = new Map();
          for (const c of comments) {
            const rootId = c.in_reply_to_id || c.id;
            if (!byRoot.has(rootId)) byRoot.set(rootId, []);
            byRoot.get(rootId).push(c);
          }
          const rawThreads = [];
          for (const [rootId, list] of byRoot.entries()) {
            list.sort((a, b) => String(a.created_at || "").localeCompare(String(b.created_at || "")));
            const first = list[0];
            const last = list[list.length - 1];
            const firstAuthor = first?.user?.login || null;
            const lastAuthor = last?.user?.login || null;
            // In REST-only fallback (which lacks `isResolved`), treat thread as resolved if PR author replied last
            // or if the root comment itself was written by the PR author.
            const resolved =
              Boolean(prAuthor) && (firstAuthor === prAuthor || (list.length > 1 && lastAuthor === prAuthor));
            rawThreads.push({
              id: `rest-thread-${rootId}`,
              resolved,
              firstComment: {
                id: first.id,
                authorLogin: firstAuthor,
                body: String(first.body || ""),
                path: first.path ?? null,
                line: Number.isInteger(first.line) ? first.line : Number.isInteger(first.original_line) ? first.original_line : null,
                createdAt: String(first.created_at || ""),
              },
            });
          }
          threads = buildReviewThreads(rawThreads);
        }
      }
    }

    const facts = {
      context,
      url: prObj.html_url || `https://${context.host}/${context.owner}/${context.repo}/pull/${context.number}`,
      mergeable,
      mergeStateStatus,
      reviewDecision,
      headRefOid: prObj?.head?.sha || null,
      headRefName: String(prObj?.head?.ref || ""),
      baseRefName: String(prObj?.base?.ref || ""),
      state,
      mergedAt: prObj?.merged_at || null,
      isDraft: Boolean(prObj?.draft),
    };

    return { facts, threads };
  }

  async resolveChecks(context, headSha) {
    if (!headSha) {
      throw new ChecksUnavailable("PR headRefOid is missing");
    }
    const [combinedStatus, checkRunsObj] = await Promise.all([
      this.restGetJson(
        context.host,
        `/repos/${context.owner}/${context.repo}/commits/${encodeURIComponent(headSha)}/status`
      ),
      this.restGetJson(
        context.host,
        `/repos/${context.owner}/${context.repo}/commits/${encodeURIComponent(headSha)}/check-runs?per_page=100`
      ),
    ]);
    if (!Array.isArray(combinedStatus?.statuses) || !Array.isArray(checkRunsObj?.check_runs)) {
      throw new ChecksUnavailable("Incomplete commit status or check-runs response");
    }

    const checks = [];
    const statuses = Array.isArray(combinedStatus?.statuses) ? combinedStatus.statuses : [];
    for (const st of statuses) {
      checks.push(classifyStatusContext(st));
    }

    const runs = Array.isArray(checkRunsObj?.check_runs) ? checkRunsObj.check_runs : [];
    // Deduplicate check-runs by name keeping latest id
    const latestRunByName = new Map();
    for (const r of runs) {
      const key = String(r.name || r.id || "");
      const prev = latestRunByName.get(key);
      if (!prev || (Number(r.id) || 0) >= (Number(prev.id) || 0)) {
        latestRunByName.set(key, r);
      }
    }
    for (const r of latestRunByName.values()) {
      checks.push(classifyCheckRun(r));
    }

    const rawRollup = combinedStatus?.state ? String(combinedStatus.state).toUpperCase() : null;
    const headRollupState =
      checks.some((c) => c.kind === "failed")
        ? "FAILURE"
        : checks.some((c) => c.kind === "pending")
          ? "PENDING"
          : checks.length > 0
            ? "SUCCESS"
            : rawRollup === "FAILURE" || rawRollup === "ERROR"
              ? rawRollup
              : null;

    return {
      source: "rest-combined",
      checks,
      headRollupState,
    };
  }

  async recentBotIssueComments(context) {
    try {
      const list = await this.restGetJson(
        context.host,
        `/repos/${context.owner}/${context.repo}/issues/${context.number}/comments?per_page=100&sort=created&direction=desc`
      );
      if (!Array.isArray(list)) return [];
      const sorted = [...list].sort((a, b) =>
        String(a?.created_at || "").localeCompare(String(b?.created_at || ""))
      );
      return sorted
        .filter((c) => {
          const login = String(c?.user?.login || "").toLowerCase();
          const type = String(c?.user?.type || "").toLowerCase();
          const body = String(c?.body || "").toLowerCase();
          return (
            type === "bot" ||
            /(?:^|[-_])ci(?:$|[-_])|\[bot\]$|-bot$|jenkins|sonar|github-actions|bugbot/i.test(login) ||
            body.includes("build failed") ||
            body.includes("jenkins") ||
            body.includes("sonarqube")
          );
        })
        .slice(-3)
        .map((c) => ({
          id: c.id,
          authorLogin: c?.user?.login || null,
          createdAt: c.created_at || "",
          bodyExcerpt: String(c.body || "")
            .split(/\r?\n/)
            .slice(0, 30)
            .join("\n")
            .slice(0, 2500),
        }));
    } catch {
      return [];
    }
  }

  async hadPreviousPassingCi(context, headRefOid) {
    try {
      const gql = await this.graphqlPost(context.host, PR_COMMIT_STATUS_QUERY, {
        owner: context.owner,
        repo: context.repo,
        pr: context.number,
      });
      const nodes = gql?.data?.repository?.pullRequest?.commits?.nodes || [];
      return nodes.some((n) => n?.commit?.oid && n.commit.oid !== headRefOid && n.commit.statusCheckRollup?.state === "SUCCESS");
    } catch {
      return false;
    }
  }
}

export function classifyPr(row, allowDraft = false) {
  if (row.kind === "merged") {
    return { kind: "merged", pr: { kind: "merged-pr", context: row.context, mergedAt: row.facts.mergedAt } };
  }
  if (row.kind === "closed") {
    return { kind: "blocker", blocker: { kind: "merge-gate", pr: row.context, reason: "closed-without-merge" } };
  }

  // Strict pstack order: Conflicts -> Review Threads -> Failing Checks -> Merge Gate -> Waiting -> Ready
  if (
    row.facts.mergeable === "CONFLICTING" ||
    row.facts.mergeStateStatus === "DIRTY" ||
    row.facts.mergeStateStatus === "CONFLICTING"
  ) {
    return { kind: "blocker", blocker: { kind: "merge-conflicts", pr: row.context, facts: row.facts } };
  }

  if (row.threads.length > 0) {
    return { kind: "blocker", blocker: { kind: "review-threads", pr: row.context, threads: row.threads } };
  }

  if (row.ci.kind === "ci-failing" || row.ci.kind === "ci-github-rejected") {
    return {
      kind: "blocker",
      blocker: {
        kind: "failing-checks",
        pr: row.context,
        ci: row.ci,
        ...(row.recentBotComments?.length ? { recentBotComments: row.recentBotComments } : {}),
      },
    };
  }

  if (row.facts.isDraft && !allowDraft && row.ci.kind !== "ci-pending") {
    return { kind: "blocker", blocker: { kind: "merge-gate", pr: row.context, reason: "draft-pr" } };
  }
  if (row.facts.reviewDecision === "CHANGES_REQUESTED") {
    return { kind: "blocker", blocker: { kind: "merge-gate", pr: row.context, reason: "changes-requested" } };
  }

  if (row.ci.kind === "ci-pending") {
    return { kind: "waiting", frontier: row.context, pending: row.ci.pending };
  }

  return {
    kind: "ready",
    pr: {
      kind: "ready-pr",
      context: row.context,
      url: row.facts.url,
      headSha: row.facts.headRefOid,
      proof: {
        mergeability: "clear",
        threads: [],
        ci: row.ci,
        gate: {
          state: "OPEN",
          reviewDecision: row.facts.reviewDecision,
          draft: row.facts.isDraft ? "draft-allowed" : "not-draft",
        },
      },
    },
  };
}

export async function readSnapshot({
  reader,
  context,
  startedAtSeconds,
  nowSeconds,
  noChecksGraceSeconds,
  expected,
  statusOnly = false,
  fetchFn = fetch,
}) {
  const { facts, threads } = await reader.pullRequestAndThreads(context);
  if (expected && (facts.headRefOid !== expected.headSha || facts.headRefName !== expected.headBranch ||
      facts.baseRefName !== expected.baseBranch)) {
    throw new WatcherQueryError({ kind: "pr-mismatch", retryable: false,
      detail: "PR head or base changed. Verify the current branch and SHA before resuming." });
  }
  if (facts.state === "MERGED" || facts.mergedAt !== null) {
    return { kind: "merged", context, facts };
  }
  if (facts.state === "CLOSED") {
    return { kind: "closed", context, facts };
  }

  const checkRead = await reader.resolveChecks(context, facts.headRefOid);
  if (!checkRead.checks.some(c => c.kind !== "code-review-gate") && !statusOnly &&
      !threads.length && facts.mergeable !== "CONFLICTING" && facts.mergeStateStatus !== "DIRTY" &&
      facts.reviewDecision !== "CHANGES_REQUESTED" && !facts.isDraft) {
    const elapsed = nowSeconds - startedAtSeconds;
    throw new ChecksUnavailable(
      `No CI checks registered on ${facts.headRefOid?.slice(0, 7) || "HEAD"} after ${Math.round(elapsed)}s`
    );
  }

  let failed = checkRead.checks.filter((c) => c.kind === "failed");
  const pending = checkRead.checks.filter((c) => c.kind === "pending");
  const prevGreen =
    failed.length > 0 || pending.length === 0 ? await reader.hadPreviousPassingCi(context, facts.headRefOid) : false;
  const github = assessGitHubMerge({
    mergeStateStatus: facts.mergeStateStatus,
    headRollupState: checkRead.headRollupState,
  });

  let recentBotComments = [];
  if (failed.length > 0 && !statusOnly) {
    [failed, recentBotComments] = await Promise.all([
      Promise.all(failed.map(c => sonarDetails(c, context.number, fetchFn)))
        .then(checks => enrichFailedChecksWithJenkinsLogs(checks, fetchFn)),
      reader.recentBotIssueComments(context),
    ]);
  }

  let ci;
  if (failed.length > 0) {
    ci = {
      kind: "ci-failing",
      source: checkRead.source,
      all: checkRead.checks,
      failed,
      pending,
      hadPreviousPassingCi: prevGreen,
      github,
    };
  } else if (github.kind === "refused") {
    ci = {
      kind: "ci-github-rejected",
      source: checkRead.source,
      all: checkRead.checks,
      failed: [],
      pending,
      hadPreviousPassingCi: prevGreen,
      github,
    };
  } else if (pending.length > 0) {
    ci = {
      kind: "ci-pending",
      source: checkRead.source,
      all: checkRead.checks,
      failed: [],
      pending,
      hadPreviousPassingCi: prevGreen,
    };
  } else {
    ci = {
      kind: "ci-clean",
      source: checkRead.source,
      all: checkRead.checks,
      failed: [],
      pending: [],
      hadPreviousPassingCi: prevGreen,
      github,
    };
  }

  return {
    kind: "open",
    context,
    facts,
    threads,
    ci,
    recentBotComments,
    reviewAutomationRunning: checkRead.checks.some(
      (c) => c.kind === "pending" && AUTOMATION_TOKENS.some((tok) => c.name.toLowerCase().includes(tok))
    ),
  };
}

export function queryBackoffSeconds(interval, failures) {
  const base = Math.max(interval, 0.05);
  return Math.min(base * 2 ** (failures - 1), 300);
}

export function renderPretty(verdict) {
  switch (verdict.kind) {
    case "STATUS": {
      const lines = ["| PR | CI | Review | Merge |", "| --- | --- | --- | --- |"];
      for (const row of verdict.rows) {
        const url = row.facts?.url || `https://${row.context.host || "github.com"}/${row.context.owner}/${row.context.repo}/pull/${row.context.number}`;
        const ci =
          row.kind !== "open"
            ? "—"
            : row.ci.kind === "ci-clean"
              ? "✅"
              : row.ci.kind === "ci-pending"
                ? `⏳ ${row.ci.pending.length} pending`
                : `❌ ${row.ci.failed.length} failed`;
        const rev = row.kind !== "open" ? "—" : row.threads.length ? `📝 ${row.threads.length} open` : "✅";
        const mrg =
          row.kind === "merged"
            ? "✅ merged"
            : row.kind === "closed"
              ? "❌ closed"
              : row.facts.mergeable === "CONFLICTING" || row.facts.mergeStateStatus === "DIRTY"
                ? "⚠️ conflict"
                : row.facts.reviewDecision === "CHANGES_REQUESTED"
                  ? "⚠️ changes requested"
                  : "✅";
        lines.push(`| [#${row.context.number}](${url}) | ${ci} | ${rev} | ${mrg} |`);
      }
      return `${lines.join("\n")}\n`;
    }
    case "WAITING":
      return `WAITING: pr=#${verdict.frontier.number}; ${verdict.reason.pending.length} check(s) pending (${verdict.reason.pending.map((p) => p.name).join(", ")})\n`;
    case "RETRY":
      return `RETRY: ${verdict.failure.detail} (retrying in ${verdict.retryInSeconds}s)\n`;
    case "READY":
      return `READY: PR #${verdict.scope.pr.context.number} has no merge conflicts, no unresolved review threads, and all CI checks passed\n`;
    case "TIMEOUT":
      return verdict.reason.kind === "pending-checks"
        ? `TIMEOUT: checks still pending (${verdict.reason.pending.map((p) => p.name).join(", ")})\n`
        : `TIMEOUT: status unavailable (${verdict.reason.failure?.detail || ""})\n`;
    case "BLOCKER": {
      const b = verdict.blocker;
      if (b.kind === "merge-conflicts") {
        return `BLOCKER: merge-conflicts pr=#${b.pr.number} mergeable=${b.facts.mergeable} mergeStateStatus=${b.facts.mergeStateStatus}\n`;
      }
      if (b.kind === "review-threads") {
        return [
          `BLOCKER: review-threads pr=#${b.pr.number} unresolved=${b.threads.length}`,
          ...b.threads.map(
            (t) =>
              `${t.id} ${t.firstComment?.path ?? "None"}:${t.firstComment?.line ?? "None"} @${t.firstComment?.authorLogin ?? "unknown"} ${(t.firstComment?.body || "").split(/\r?\n/, 1)[0].slice(0, 180)}`
          ),
        ].join("\n") + "\n";
      }
      if (b.kind === "failing-checks") {
        const lines = [`BLOCKER: failing-checks pr=#${b.pr.number} failed=${b.ci.failed.length}`];
        for (const f of b.ci.failed) {
          lines.push(`- ${f.name} [${f.reportedState}] ${f.description} ${f.link}`.trim());
          if (f.jenkinsConsoleExcerpt) {
            lines.push(`  Jenkins log excerpt (${f.jenkinsConsoleUrl}):\n${f.jenkinsConsoleExcerpt}`);
          }
          if (f.sonar) lines.push("  Sonar: " + JSON.stringify(f.sonar));
        }
        return `${lines.join("\n")}\n`;
      }
      if (b.kind === "merge-gate") {
        return `BLOCKER: ${b.reason} pr=#${b.pr.number}\n`;
      }
      return `BLOCKER: status-query failures=${b.failures} detail=${b.failure?.detail || ""}\n`;
    }
    default:
      return `${JSON.stringify(verdict)}\n`;
  }
}

export async function watchPullRequest(rawOptions, runtime = {}) {
  const clock = runtime.clock || {
    now: () => performance.now() / 1000,
    observedAt: () => new Date().toISOString(),
    sleep: (sec) => delay(sec * 1000),
  };
  const fetchFn = runtime.fetchFn || fetch;
  const reader =
    runtime.reader ||
    new GitHubForgeReader({
      repoDir: rawOptions.repoDir,
      remote: rawOptions.remote,
      fetchFn,
    });
  const emit = runtime.emit || (() => {});

  let seq = 0;
  const stamp = (payload) => ({
    schemaVersion: 1,
    sequence: ++seq,
    observedAt: clock.observedAt(),
    mode: "single",
    ...payload,
  });

  let context;
  try {
    context = await reader.resolveContext(rawOptions);
  } catch (err) {
    const failure =
      err instanceof WatcherQueryError
        ? err.failure
        : { kind: "command-exit", retryable: false, code: 1, detail: err.message };
    return stamp({
      kind: "BLOCKER",
      terminal: true,
      exitCode: 7,
      blocker: { kind: "status-query", failures: 1, failure },
    });
  }

  const started = clock.now();
  let failures = 0;
  let lastWaitSignature = "";

  const deadlinePassed = () => rawOptions.timeout > 0 && clock.now() - started >= rawOptions.timeout;
  const boundedSleep = async (seconds) => {
    const rem = rawOptions.timeout > 0 ? Math.max(0, rawOptions.timeout - (clock.now() - started)) : seconds;
    await clock.sleep(Math.min(seconds, rem));
  };

  while (true) {
    let row;
    try {
      row = await readSnapshot({
        reader,
        context,
        startedAtSeconds: started,
        nowSeconds: clock.now(),
        noChecksGraceSeconds: rawOptions.noChecksGraceSeconds,
        expected: rawOptions.expected,
        statusOnly: rawOptions.statusOnly,
        fetchFn,
      });
      failures = 0;
    } catch (err) {
      if (!(err instanceof WatcherQueryError)) throw err;
      if (err instanceof ChecksUnavailable && clock.now() - started < rawOptions.noChecksGraceSeconds) {
        const waitSec = Math.min(rawOptions.interval, Math.max(0.05, rawOptions.noChecksGraceSeconds - (clock.now() - started)));
        emit(
          stamp({
            kind: "RETRY",
            terminal: false,
            failure: err.failure,
            consecutiveFailures: 0,
            retryInSeconds: Number(waitSec.toFixed(2)),
          })
        );
        if (deadlinePassed()) {
          return stamp({
            kind: "TIMEOUT",
            terminal: true,
            exitCode: 5,
            reason: { kind: "status-unavailable", failure: err.failure },
          });
        }
        await boundedSleep(waitSec);
        continue;
      }

      failures += 1;
      if (!err.failure.retryable || failures >= rawOptions.maxQueryErrors) {
        return stamp({
          kind: "BLOCKER",
          terminal: true,
          exitCode: 7,
          blocker: { kind: "status-query", failures, failure: err.failure },
        });
      }
      const retryInSeconds = queryBackoffSeconds(rawOptions.interval, failures);
      emit(
        stamp({
          kind: "RETRY",
          terminal: false,
          failure: err.failure,
          consecutiveFailures: failures,
          retryInSeconds,
        })
      );
      if (deadlinePassed()) {
        return stamp({
          kind: "TIMEOUT",
          terminal: true,
          exitCode: 5,
          reason: { kind: "status-unavailable", failure: err.failure },
        });
      }
      await boundedSleep(retryInSeconds);
      continue;
    }

    if (rawOptions.statusOnly) {
      return stamp({
        kind: "STATUS",
        terminal: true,
        exitCode: 0,
        reason: "status-only",
        rows: [row],
      });
    }

    const decision = classifyPr(row, rawOptions.allowDraft);
    if (decision.kind === "blocker") {
      const codeMap = {
        "merge-conflicts": 2,
        "review-threads": 3,
        "failing-checks": 4,
        "merge-gate": 6,
      };
      return stamp({
        kind: "BLOCKER",
        terminal: true,
        exitCode: codeMap[decision.blocker.kind] ?? 7,
        blocker: decision.blocker,
      });
    }

    if (decision.kind === "ready" || decision.kind === "merged") {
      if (decision.kind === "ready" && rawOptions.expected) {
        try {
          await reader.confirmHead(context, rawOptions.expected);
        } catch (err) {
          return stamp({ kind: "BLOCKER", terminal: true, exitCode: 7,
            blocker: { kind: "status-query", failures: 1, failure: err.failure || { detail: err.message } } });
        }
      }
      return stamp({
        kind: "READY",
        terminal: true,
        exitCode: 0,
        scope: { kind: "single", pr: decision.pr },
      });
    }

    // `decision.kind === "waiting"`
    const waitSig = decision.pending.map((p) => `${p.name}:${p.reportedState}`).join("|");
    if (waitSig !== lastWaitSignature) {
      lastWaitSignature = waitSig;
      emit(
        stamp({
          kind: "WAITING",
          terminal: false,
          frontier: decision.frontier,
          reason: { kind: "pending-checks", pending: decision.pending },
        })
      );
    }

    if (deadlinePassed()) {
      return stamp({
        kind: "TIMEOUT",
        terminal: true,
        exitCode: 5,
        reason: { kind: "pending-checks", pending: decision.pending },
      });
    }

    await boundedSleep(rawOptions.interval);
  }
}

function isDirectCliRun(metaUrl) {
  const entry = process.argv[1];
  if (!entry || entry.startsWith("/$bunfs/")) return false;
  if (metaUrl === pathToFileURL(entry).href) return true;
  try {
    return metaUrl === pathToFileURL(fs.realpathSync(entry)).href;
  } catch {
    return false;
  }
}

if (isDirectCliRun(import.meta.url)) {
  let opts;
  try {
    opts = parseArgs(process.argv.slice(2));
  } catch (err) {
    process.stderr.write(`watch-pr error: ${err.message}\n`);
    process.exitCode = 64;
    opts = null;
  }

  if (opts?.help) {
    process.stdout.write(
      "Usage: node watch-pr.mjs [--repo <dir>] [--pr <number|url>] [--interval <sec>] [--timeout <sec>] [--no-checks-grace <sec>] [--status-only] [--allow-draft] [--pretty]\n"
    );
    process.exitCode = 0;
  } else if (opts) {
    const render = opts.pretty ? renderPretty : (v) => `${JSON.stringify(v)}\n`;
    watchPullRequest(opts, {
      emit: (v) => process.stdout.write(render(v)),
    })
      .then((verdict) => {
        process.stdout.write(render(verdict));
        process.exitCode = verdict.exitCode;
      })
      .catch((err) => {
        process.stderr.write(`${JSON.stringify({ ok: false, error: err.message })}\n`);
        process.exitCode = 1;
      });
  }
}
