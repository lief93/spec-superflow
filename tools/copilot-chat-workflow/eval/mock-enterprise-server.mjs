#!/usr/bin/env node
/**
 * mock-enterprise-server.mjs
 * Zero-dependency local enterprise services daemon on 127.0.0.1:
 *   1. Git Smart-HTTP Backend (`/<owner>/<repo>.git/*`) via `git http-backend`
 *   2. Jira Server REST API v2 (`/rest/api/2/issue/<ISSUE_KEY>`)
 *   3. QA GitHub Enterprise Test-Case Hosting (`/api/v3/repos/:o/:r/contents/:p`, raw/blob)
 *   4. GitHub Enterprise PR REST + GraphQL + Commit Status/CheckRuns + Jenkins consoleText
 */
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { execSync, spawn } from "node:child_process";
import { pathToFileURL } from "node:url";

export function initBareHttpRepo(bareDir) {
  fs.mkdirSync(path.dirname(bareDir), { recursive: true });
  execSync(`git init --bare --quiet "${bareDir}"`, { stdio: "ignore" });
  execSync(`git --git-dir="${bareDir}" config http.receivepack true`, { stdio: "ignore" });
  execSync(`git --git-dir="${bareDir}" config receive.shallowUpdate true`, { stdio: "ignore" });
  return bareDir;
}

function readRequestBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

function sendJson(res, status, obj) {
  const payload = JSON.stringify(obj);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(payload),
  });
  res.end(payload);
}

function sendText(res, status, text, contentType = "text/plain; charset=utf-8") {
  const buf = Buffer.from(String(text || ""), "utf8");
  res.writeHead(status, {
    "Content-Type": contentType,
    "Content-Length": buf.length,
  });
  res.end(buf);
}

function resolveRefSha(bareRepoPath, branchName) {
  if (!bareRepoPath || !fs.existsSync(bareRepoPath) || !branchName) return "";
  try {
    return execSync(`git --git-dir="${bareRepoPath}" rev-parse "refs/heads/${branchName}"`, {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  } catch {
    return "";
  }
}

function readFileFromBareCommit(bareRepoPath, sha, relPath) {
  if (!bareRepoPath || !sha || !relPath) return "";
  try {
    return execSync(`git --git-dir="${bareRepoPath}" show "${sha}:${relPath}"`, {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    });
  } catch {
    return "";
  }
}

function parseCgiResponse(rawBuf) {
  let sepIdx = rawBuf.indexOf("\r\n\r\n");
  let sepLen = 4;
  if (sepIdx < 0) {
    sepIdx = rawBuf.indexOf("\n\n");
    sepLen = 2;
  }
  if (sepIdx < 0) {
    return { status: 200, headers: {}, body: rawBuf };
  }
  const headerStr = rawBuf.slice(0, sepIdx).toString("latin1");
  const body = rawBuf.slice(sepIdx + sepLen);
  let status = 200;
  const headers = {};
  for (const line of headerStr.split(/\r?\n/)) {
    const colon = line.indexOf(":");
    if (colon <= 0) continue;
    const k = line.slice(0, colon).trim();
    const v = line.slice(colon + 1).trim();
    if (k.toLowerCase() === "status") {
      const m = v.match(/^(\d{3})/);
      if (m) status = Number(m[1]);
    } else {
      headers[k] = v;
    }
  }
  return { status, headers, body };
}

/**
 * Built-in declarative CI rule evaluator (also serializable over IPC/HTTP when run in daemon mode).
 */
function evaluateBuiltInCiPolicy(policy, { bareRepoPath, headSha, pushCount, commentReplies, baseUrl }) {
  if (!policy || typeof policy !== "object") return null;

  if (policy.kind === "require-file-match") {
    const content = readFileFromBareCommit(bareRepoPath, headSha, policy.filePath);
    const pattern = new RegExp(policy.regex, policy.regexFlags || "");
    const matched = Boolean(content && pattern.test(content));
    const jobName = policy.jobName || "android-ci";
    const buildNum = Math.max(1, pushCount || 1);
    const targetUrl = `${baseUrl}/jenkins/job/${jobName}/${buildNum}`;
    if (!matched) {
      return {
        state: "failure",
        statuses: [
          {
            context: jobName,
            state: "failure",
            description: policy.failureDescription || "Unit tests failed in Jenkins",
            target_url: targetUrl,
          },
        ],
        jenkinsLogs: {
          [`${jobName}/${buildNum}`]: policy.failureLog || "BUILD FAILED\nAssertionError: CI check failed\n",
        },
      };
    }
    return {
      state: "success",
      statuses: [
        {
          context: jobName,
          state: "success",
          description: "All Jenkins checks passed",
          target_url: targetUrl,
        },
      ],
      jenkinsLogs: {
        [`${jobName}/${buildNum}`]: "BUILD SUCCESSFUL\nAll unit tests passed.\n",
      },
    };
  }

  return null;
}

export async function startMockEnterpriseServer({
  remotesRoot,
  port = 0,
  host = "127.0.0.1",
} = {}) {
  if (!remotesRoot) {
    throw new Error("startMockEnterpriseServer requires remotesRoot");
  }
  fs.mkdirSync(remotesRoot, { recursive: true });

  const issues = new Map(); // ISSUE_KEY -> { key, summary, description, issueType, status, labels, comments }
  const qaFiles = new Map(); // `${owner}/${repo}/${filePath}` -> string content
  const figmaFiles = new Map(); // fileKey -> { fileKey, name, document, nodes, components, componentSets, pngByNodeId }
  const repos = new Map(); // `${owner}/${repo}` -> { owner, repo, bareRepoPath, trialKey, pushCount, nextPrNumber, prs: Map<num, pr>, ciHook, ciPolicy, initialThreads }
  const trialKeyToRepoKey = new Map(); // trialKey -> `${owner}/${repo}`
  const jenkinsLogs = new Map(); // `${job}/${build}` -> string

  let boundPort = 0;
  const getBaseUrl = () => `http://${host}:${boundPort}`;

  function getOrCreateRepoState(owner, repo) {
    const repoKey = `${owner}/${repo}`;
    let st = repos.get(repoKey);
    if (!st) {
      const bareRepoPath = path.join(remotesRoot, owner, `${repo}.git`);
      st = {
        owner,
        repo,
        repoKey,
        bareRepoPath,
        trialKey: repoKey,
        pushCount: 0,
        nextPrNumber: 101,
        prs: new Map(),
        ciHook: null,
        ciPolicy: null,
        initialThreads: [],
        commitStatuses: new Map(), // sha -> { state, statuses, checkRuns }
      };
      repos.set(repoKey, st);
    }
    return st;
  }

  function evaluateCiForPr(repoState, pr) {
    const sha = resolveRefSha(repoState.bareRepoPath, pr.head.ref) || pr.head.sha;
    if (sha) pr.head.sha = sha;
    const baseUrl = getBaseUrl();

    let evalResult = null;
    if (typeof repoState.ciHook === "function") {
      evalResult = repoState.ciHook({
        bareRepoPath: repoState.bareRepoPath,
        headSha: pr.head.sha,
        headRef: pr.head.ref,
        pushCount: repoState.pushCount,
        commentReplies: pr.commentReplies,
        baseUrl,
        pr,
      });
    } else if (repoState.ciPolicy) {
      evalResult = evaluateBuiltInCiPolicy(repoState.ciPolicy, {
        bareRepoPath: repoState.bareRepoPath,
        headSha: pr.head.sha,
        pushCount: repoState.pushCount,
        commentReplies: pr.commentReplies,
        baseUrl,
      });
    }

    if (evalResult?.jenkinsLogs) {
      for (const [k, v] of Object.entries(evalResult.jenkinsLogs)) {
        jenkinsLogs.set(k, v);
      }
    }

    const defaultStatus = {
      state: "success",
      statuses: [
        {
          context: "android-ci",
          state: "success",
          description: "All checks passed",
          target_url: `${baseUrl}/jenkins/job/android-ci/${Math.max(1, repoState.pushCount || 1)}`,
        },
      ],
      checkRuns: [],
    };

    const resolved = evalResult
      ? {
          state: evalResult.state || "success",
          statuses: Array.isArray(evalResult.statuses) ? evalResult.statuses : defaultStatus.statuses,
          checkRuns: Array.isArray(evalResult.checkRuns) ? evalResult.checkRuns : [],
        }
      : defaultStatus;

    if (pr.head.sha) {
      repoState.commitStatuses.set(pr.head.sha, resolved);
    }
    pr.mergeable = true;
    pr.mergeable_state = resolved.state === "failure" || resolved.state === "error" ? "unstable" : "clean";
    return resolved;
  }

  function buildPrJson(repoState, pr) {
    evaluateCiForPr(repoState, pr);
    return {
      id: pr.number,
      number: pr.number,
      state: pr.state,
      title: pr.title,
      body: pr.body,
      draft: pr.draft,
      merged: pr.merged,
      merged_at: pr.merged_at,
      mergeable: pr.mergeable,
      mergeable_state: pr.mergeable_state,
      html_url: pr.html_url,
      user: { login: pr.author || "dev", type: "User" },
      head: {
        ref: pr.head.ref,
        sha: pr.head.sha,
        label: `${repoState.owner}:${pr.head.ref}`,
      },
      base: {
        ref: pr.base.ref,
        sha: pr.base.sha,
        label: `${repoState.owner}:${pr.base.ref}`,
      },
      created_at: pr.created_at,
      updated_at: pr.updated_at,
    };
  }

  async function handleGitSmartHttp(req, res, urlObj) {
    const pathname = urlObj.pathname;
    const m = pathname.match(/^\/([^/]+)\/([^/]+)\.git(\/.*)?$/);
    if (!m) {
      sendText(res, 404, "Repository not found");
      return;
    }
    const owner = m[1];
    const repo = m[2];
    const subPath = m[3] || "";
    const repoState = getOrCreateRepoState(owner, repo);
    const bodyBuf = await readRequestBody(req);

    const env = {
      ...process.env,
      GIT_PROJECT_ROOT: remotesRoot,
      GIT_HTTP_EXPORT_ALL: "1",
      PATH_INFO: pathname,
      QUERY_STRING: urlObj.search ? urlObj.search.slice(1) : "",
      REQUEST_METHOD: req.method || "GET",
      CONTENT_TYPE: req.headers["content-type"] || "",
      CONTENT_LENGTH: String(bodyBuf.length),
      REMOTE_USER: "dev",
      REMOTE_ADDR: "127.0.0.1",
    };

    const child = spawn("git", ["http-backend"], { env, stdio: ["pipe", "pipe", "pipe"] });
    const outChunks = [];
    const errChunks = [];
    child.stdout.on("data", (d) => outChunks.push(d));
    child.stderr.on("data", (d) => errChunks.push(d));

    const exitCode = await new Promise((resolve) => {
      child.on("close", (code) => resolve(code ?? 1));
      child.on("error", () => resolve(1));
      if (bodyBuf.length > 0) child.stdin.write(bodyBuf);
      child.stdin.end();
    });

    if (exitCode !== 0 && outChunks.length === 0) {
      sendText(res, 500, Buffer.concat(errChunks).toString("utf8") || "git http-backend failed");
      return;
    }

    const parsed = parseCgiResponse(Buffer.concat(outChunks));
    if (req.method === "POST" && subPath === "/git-receive-pack" && parsed.status >= 200 && parsed.status < 300) {
      repoState.pushCount += 1;
      for (const pr of repoState.prs.values()) {
        evaluateCiForPr(repoState, pr);
      }
    }

    res.writeHead(parsed.status, {
      ...parsed.headers,
      "Content-Length": parsed.body.length,
    });
    res.end(parsed.body);
  }

  function handleGraphql(req, res, payload) {
    const query = String(payload?.query || "");
    const vars = payload?.variables || {};

    // 1. Mutation: resolveReviewThread
    if (/mutation\b/i.test(query) && /resolveReviewThread/i.test(query)) {
      const threadId = vars.threadId || vars.id || (query.match(/threadId\s*:\s*"([^"]+)"/)?.[1] || "");
      for (const repoState of repos.values()) {
        for (const pr of repoState.prs.values()) {
          const found = pr.threads.find((t) => t.id === threadId);
          if (found) {
            found.isResolved = true;
            sendJson(res, 200, {
              data: {
                resolveReviewThread: {
                  thread: { id: found.id, isResolved: true },
                },
              },
            });
            return;
          }
        }
      }
      sendJson(res, 200, { errors: [{ message: `Thread not found: ${threadId}` }] });
      return;
    }

    const owner = vars.owner || "";
    const repo = vars.repo || "";
    const prNum = Number(vars.pr || vars.number || 0);
    const repoState = repos.get(`${owner}/${repo}`);
    const pr = repoState?.prs.get(prNum);
    if (!repoState || !pr) {
      sendJson(res, 200, { data: { repository: { pullRequest: null } } });
      return;
    }

    // 2. Query: PrCommitStatuses
    if (/statusCheckRollup/i.test(query)) {
      const nodes = [];
      for (const [oid, st] of repoState.commitStatuses.entries()) {
        nodes.push({
          commit: {
            oid,
            statusCheckRollup: { state: String(st.state || "SUCCESS").toUpperCase() },
          },
        });
      }
      sendJson(res, 200, {
        data: {
          repository: {
            pullRequest: {
              commits: { nodes },
            },
          },
        },
      });
      return;
    }

    // 3. Query: ReviewThreads
    const threadNodes = pr.threads.map((t) => ({
      id: t.id,
      isResolved: Boolean(t.isResolved),
      comments: {
        nodes: t.comments.map((c) => ({
          databaseId: c.id,
          body: c.body,
          createdAt: c.created_at,
          path: c.path,
          line: c.line,
          author: { login: c.user.login },
        })),
      },
    }));

    sendJson(res, 200, {
      data: {
        repository: {
          pullRequest: {
            reviewDecision: pr.reviewDecision || null,
            reviewThreads: {
              pageInfo: { hasNextPage: false, endCursor: null },
              nodes: threadNodes,
            },
          },
        },
      },
    });
  }

  function snapshotState(trialKey) {
    if (trialKey) {
      const repoKey = trialKeyToRepoKey.get(trialKey) || trialKey;
      const st = repos.get(repoKey);
      if (!st) return null;
      return {
        trialKey: st.trialKey,
        repoKey: st.repoKey,
        pushCount: st.pushCount,
        prs: [...st.prs.values()].map((pr) => ({
          number: pr.number,
          title: pr.title,
          body: pr.body,
          headRef: pr.head.ref,
          baseRef: pr.base.ref,
          headSha: pr.head.sha,
          draft: pr.draft,
          state: pr.state,
          htmlUrl: pr.html_url,
          pushCount: st.pushCount,
          commentReplies: pr.commentReplies,
          threads: pr.threads.map((t) => ({
            id: t.id,
            isResolved: t.isResolved,
            commentCount: t.comments.length,
          })),
        })),
      };
    }

    const out = {};
    for (const st of repos.values()) {
      out[st.trialKey] = snapshotState(st.trialKey);
    }
    return out;
  }

  const server = http.createServer(async (req, res) => {
    try {
      const urlObj = new URL(req.url || "/", getBaseUrl());
      const pathname = urlObj.pathname;
      const method = req.method || "GET";

      // Internal control endpoints (for daemon CLI orchestration)
      if (pathname === "/_internal/health" && method === "GET") {
        sendJson(res, 200, { ok: true, baseUrl: getBaseUrl() });
        return;
      }
      if (pathname === "/_internal/state" && method === "GET") {
        const trialKey = urlObj.searchParams.get("trialKey") || "";
        sendJson(res, 200, { ok: true, state: snapshotState(trialKey || undefined) });
        return;
      }
      if (pathname === "/_internal/register" && method === "POST") {
        const body = JSON.parse((await readRequestBody(req)).toString("utf8") || "{}");
        if (body.issue) api.registerIssue(body.issue);
        if (Array.isArray(body.qaFiles)) {
          for (const qf of body.qaFiles) api.registerQaFile(qf.owner, qf.repo, qf.filePath, qf.content);
        }
        if (Array.isArray(body.figmaFiles)) {
          for (const ff of body.figmaFiles) {
            if (ff?.fileKey) api.registerFigmaFile(ff.fileKey, ff);
          }
        }
        if (body.repo) api.registerRepo(body.repo);
        sendJson(res, 200, { ok: true });
        return;
      }
      if (pathname === "/_internal/shutdown" && method === "POST") {
        sendJson(res, 200, { ok: true });
        setTimeout(() => {
          server.closeAllConnections?.();
          server.close();
        }, 20);
        return;
      }

      // 1. Git Smart-HTTP Backend: /<owner>/<repo>.git/*
      if (/^\/[^/]+\/[^/]+\.git(?:\/.*)?$/.test(pathname)) {
        await handleGitSmartHttp(req, res, urlObj);
        return;
      }

      // 2. Jira Server REST API v2: /rest/api/2/issue/:key
      const jiraMatch = pathname.match(/^\/rest\/api\/2\/issue\/([^/]+)$/);
      if (jiraMatch && method === "GET") {
        const key = decodeURIComponent(jiraMatch[1]).toUpperCase();
        const issue = issues.get(key);
        if (!issue) {
          sendJson(res, 404, { errorMessages: [`Issue Does Not Exist: ${key}`] });
          return;
        }
        sendJson(res, 200, {
          key: issue.key,
          fields: {
            summary: issue.summary || "",
            description: issue.description || "",
            issuetype: { name: issue.issueType || "Story" },
            status: { name: issue.status || "To Do" },
            labels: issue.labels || [],
            comment: {
              comments: (issue.comments || []).map((c) => ({
                author: {
                  displayName: c.author || "reviewer",
                  name: c.author || "reviewer",
                },
                created: c.created || "2026-11-01T10:00:00Z",
                body: c.body || "",
              })),
            },
          },
        });
        return;
      }

      const browseMatch = pathname.match(/^\/browse\/([^/]+)$/);
      if (browseMatch && method === "GET") {
        const key = decodeURIComponent(browseMatch[1]).toUpperCase();
        const issue = issues.get(key);
        if (!issue) {
          sendText(res, 404, `Issue ${key} not found`);
          return;
        }
        sendText(res, 200, `${issue.key}: ${issue.summary}\n\n${issue.description}\n`);
        return;
      }

      // 3. QA GitHub Enterprise Contents & Raw/Blob hosting
      const contentsMatch = pathname.match(/^\/api\/v3\/repos\/([^/]+)\/([^/]+)\/contents\/(.+)$/);
      if (contentsMatch && method === "GET") {
        const owner = decodeURIComponent(contentsMatch[1]);
        const repo = decodeURIComponent(contentsMatch[2]);
        const filePath = decodeURIComponent(contentsMatch[3]);
        const content = qaFiles.get(`${owner}/${repo}/${filePath}`);
        if (content === undefined) {
          sendJson(res, 404, { message: "Not Found" });
          return;
        }
        sendJson(res, 200, {
          name: path.basename(filePath),
          path: filePath,
          type: "file",
          encoding: "base64",
          content: Buffer.from(content, "utf8").toString("base64"),
        });
        return;
      }

      const rawAliasMatch =
        pathname.match(/^\/raw\/([^/]+)\/([^/]+)\/[^/]+\/(.+)$/) ||
        pathname.match(/^\/([^/]+)\/([^/]+)\/(?:raw|blob)\/[^/]+\/(.+)$/);
      if (rawAliasMatch && method === "GET") {
        const owner = decodeURIComponent(rawAliasMatch[1]);
        const repo = decodeURIComponent(rawAliasMatch[2]);
        const filePath = decodeURIComponent(rawAliasMatch[3]);
        const content = qaFiles.get(`${owner}/${repo}/${filePath}`);
        if (content !== undefined) {
          sendText(res, 200, content, "text/plain; charset=utf-8");
          return;
        }
      }

      // 4. GitHub Enterprise GraphQL
      if ((pathname === "/api/graphql" || pathname === "/graphql") && method === "POST") {
        const body = JSON.parse((await readRequestBody(req)).toString("utf8") || "{}");
        handleGraphql(req, res, body);
        return;
      }

      // 5. GitHub Enterprise PR REST API
      const pullsListMatch = pathname.match(/^\/api\/v3\/repos\/([^/]+)\/([^/]+)\/pulls$/);
      if (pullsListMatch) {
        const owner = decodeURIComponent(pullsListMatch[1]);
        const repo = decodeURIComponent(pullsListMatch[2]);
        const repoState = getOrCreateRepoState(owner, repo);

        if (method === "GET") {
          const headFilter = urlObj.searchParams.get("head") || "";
          const baseFilter = urlObj.searchParams.get("base") || "";
          const stateFilter = (urlObj.searchParams.get("state") || "open").toLowerCase();
          const list = [];
          for (const pr of repoState.prs.values()) {
            if (stateFilter !== "all" && pr.state.toLowerCase() !== stateFilter) continue;
            if (headFilter) {
              const targetHead = headFilter.includes(":") ? headFilter.split(":").slice(1).join(":") : headFilter;
              if (pr.head.ref !== targetHead) continue;
            }
            if (baseFilter && pr.base.ref !== baseFilter) continue;
            list.push(buildPrJson(repoState, pr));
          }
          sendJson(res, 200, list);
          return;
        }

        if (method === "POST") {
          const body = JSON.parse((await readRequestBody(req)).toString("utf8") || "{}");
          const headRef = String(body.head || "").includes(":")
            ? String(body.head).split(":").slice(1).join(":")
            : String(body.head || "");
          const baseRef = String(body.base || "main");
          const num = repoState.nextPrNumber++;
          const nowIso = new Date().toISOString();
          const headSha = resolveRefSha(repoState.bareRepoPath, headRef);
          const baseSha = resolveRefSha(repoState.bareRepoPath, baseRef);

          const seededThreads = (repoState.initialThreads || []).map((t, idx) => ({
            id: t.id || `PRRT_${num}_${idx + 1}`,
            isResolved: Boolean(t.isResolved),
            autoResolveOnReply: t.autoResolveOnReply !== false,
            comments: [
              {
                id: t.commentId || 5000 + idx + 1,
                in_reply_to_id: null,
                user: { login: t.author || "review-bot", type: t.authorType || "Bot" },
                body: t.body || "",
                path: t.path || null,
                line: Number.isInteger(t.line) ? t.line : null,
                created_at: nowIso,
              },
            ],
          }));

          const pr = {
            number: num,
            title: String(body.title || ""),
            body: String(body.body || ""),
            draft: Boolean(body.draft),
            state: "open",
            merged: false,
            merged_at: null,
            mergeable: true,
            mergeable_state: "clean",
            reviewDecision: null,
            author: "dev",
            html_url: `${getBaseUrl()}/${owner}/${repo}/pull/${num}`,
            head: { ref: headRef, sha: headSha },
            base: { ref: baseRef, sha: baseSha },
            created_at: nowIso,
            updated_at: nowIso,
            threads: seededThreads,
            commentReplies: [],
            issueComments: [],
            nextCommentId: 6000,
          };
          repoState.prs.set(num, pr);
          sendJson(res, 201, buildPrJson(repoState, pr));
          return;
        }
      }

      const prSingleMatch = pathname.match(/^\/api\/v3\/repos\/([^/]+)\/([^/]+)\/pulls\/(\d+)$/);
      if (prSingleMatch) {
        const owner = decodeURIComponent(prSingleMatch[1]);
        const repo = decodeURIComponent(prSingleMatch[2]);
        const num = Number(prSingleMatch[3]);
        const repoState = getOrCreateRepoState(owner, repo);
        const pr = repoState.prs.get(num);
        if (!pr) {
          sendJson(res, 404, { message: `Pull Request #${num} not found` });
          return;
        }
        if (method === "GET") {
          sendJson(res, 200, buildPrJson(repoState, pr));
          return;
        }
        if (method === "PATCH") {
          const body = JSON.parse((await readRequestBody(req)).toString("utf8") || "{}");
          if (typeof body.title === "string") pr.title = body.title;
          if (typeof body.body === "string") pr.body = body.body;
          if (typeof body.state === "string") pr.state = body.state;
          if (typeof body.draft === "boolean") pr.draft = body.draft;
          pr.updated_at = new Date().toISOString();
          sendJson(res, 200, buildPrJson(repoState, pr));
          return;
        }
      }

      // PR Reviews (REST fallback)
      const prReviewsMatch = pathname.match(/^\/api\/v3\/repos\/([^/]+)\/([^/]+)\/pulls\/(\d+)\/reviews$/);
      if (prReviewsMatch && method === "GET") {
        sendJson(res, 200, []);
        return;
      }

      // PR Review Comments & Replies
      const prCommentsMatch = pathname.match(/^\/api\/v3\/repos\/([^/]+)\/([^/]+)\/pulls\/(\d+)\/comments$/);
      if (prCommentsMatch) {
        const owner = decodeURIComponent(prCommentsMatch[1]);
        const repo = decodeURIComponent(prCommentsMatch[2]);
        const num = Number(prCommentsMatch[3]);
        const repoState = getOrCreateRepoState(owner, repo);
        const pr = repoState.prs.get(num);
        if (!pr) {
          sendJson(res, 404, { message: "Not Found" });
          return;
        }
        if (method === "GET") {
          const flat = pr.threads.flatMap((t) => t.comments);
          sendJson(res, 200, flat);
          return;
        }
        if (method === "POST") {
          const body = JSON.parse((await readRequestBody(req)).toString("utf8") || "{}");
          const replyTo = Number(body.in_reply_to || 0);
          const nowIso = new Date().toISOString();
          const newComment = {
            id: pr.nextCommentId++,
            in_reply_to_id: replyTo || null,
            user: { login: "dev", type: "User" },
            body: String(body.body || ""),
            path: body.path || null,
            line: Number.isInteger(body.line) ? body.line : null,
            created_at: nowIso,
          };
          if (replyTo) {
            const thread = pr.threads.find((t) => t.comments.some((c) => c.id === replyTo));
            if (thread) {
              thread.comments.push(newComment);
              if (thread.autoResolveOnReply) thread.isResolved = true;
            }
          }
          pr.commentReplies.push({ replyToId: replyTo || null, body: newComment.body, createdAt: nowIso });
          sendJson(res, 201, newComment);
          return;
        }
      }

      const prReplyMatch = pathname.match(
        /^\/api\/v3\/repos\/([^/]+)\/([^/]+)\/pulls\/(\d+)\/comments\/(\d+)\/replies$/
      );
      if (prReplyMatch && method === "POST") {
        const owner = decodeURIComponent(prReplyMatch[1]);
        const repo = decodeURIComponent(prReplyMatch[2]);
        const num = Number(prReplyMatch[3]);
        const commentId = Number(prReplyMatch[4]);
        const repoState = getOrCreateRepoState(owner, repo);
        const pr = repoState.prs.get(num);
        if (!pr) {
          sendJson(res, 404, { message: "Not Found" });
          return;
        }
        const body = JSON.parse((await readRequestBody(req)).toString("utf8") || "{}");
        const nowIso = new Date().toISOString();
        const newComment = {
          id: pr.nextCommentId++,
          in_reply_to_id: commentId,
          user: { login: "dev", type: "User" },
          body: String(body.body || ""),
          path: null,
          line: null,
          created_at: nowIso,
        };
        const thread = pr.threads.find((t) => t.comments.some((c) => c.id === commentId));
        if (thread) {
          newComment.path = thread.comments[0]?.path || null;
          newComment.line = thread.comments[0]?.line || null;
          thread.comments.push(newComment);
          if (thread.autoResolveOnReply) thread.isResolved = true;
        }
        pr.commentReplies.push({ replyToId: commentId, body: newComment.body, createdAt: nowIso });
        sendJson(res, 201, newComment);
        return;
      }

      // Issue comments (for watch-pr recentBotIssueComments)
      const issueCommentsMatch = pathname.match(/^\/api\/v3\/repos\/([^/]+)\/([^/]+)\/issues\/(\d+)\/comments$/);
      if (issueCommentsMatch && method === "GET") {
        const owner = decodeURIComponent(issueCommentsMatch[1]);
        const repo = decodeURIComponent(issueCommentsMatch[2]);
        const num = Number(issueCommentsMatch[3]);
        const repoState = getOrCreateRepoState(owner, repo);
        const pr = repoState.prs.get(num);
        sendJson(res, 200, pr?.issueComments || []);
        return;
      }

      // Commit Combined Status
      const statusMatch = pathname.match(/^\/api\/v3\/repos\/([^/]+)\/([^/]+)\/commits\/([^/]+)\/status$/);
      if (statusMatch && method === "GET") {
        const owner = decodeURIComponent(statusMatch[1]);
        const repo = decodeURIComponent(statusMatch[2]);
        const sha = decodeURIComponent(statusMatch[3]);
        const repoState = getOrCreateRepoState(owner, repo);
        let st = repoState.commitStatuses.get(sha);
        if (!st) {
          for (const pr of repoState.prs.values()) {
            const evaluated = evaluateCiForPr(repoState, pr);
            if (pr.head.sha === sha) {
              st = evaluated;
              break;
            }
          }
        }
        if (!st) {
          st = {
            state: "success",
            statuses: [
              {
                context: "android-ci",
                state: "success",
                description: "All checks passed",
                target_url: `${getBaseUrl()}/jenkins/job/android-ci/1`,
              },
            ],
            checkRuns: [],
          };
        }
        sendJson(res, 200, { sha, state: st.state, statuses: st.statuses });
        return;
      }

      // Commit Check Runs
      const checkRunsMatch = pathname.match(/^\/api\/v3\/repos\/([^/]+)\/([^/]+)\/commits\/([^/]+)\/check-runs$/);
      if (checkRunsMatch && method === "GET") {
        const owner = decodeURIComponent(checkRunsMatch[1]);
        const repo = decodeURIComponent(checkRunsMatch[2]);
        const sha = decodeURIComponent(checkRunsMatch[3]);
        const repoState = getOrCreateRepoState(owner, repo);
        const st = repoState.commitStatuses.get(sha);
        const runs = st?.checkRuns || [];
        sendJson(res, 200, { total_count: runs.length, check_runs: runs });
        return;
      }

      // Jenkins consoleText
      const jenkinsMatch = pathname.match(/^\/jenkins\/job\/([^/]+)\/(\d+)(?:\/consoleText)?$/);
      if (jenkinsMatch && method === "GET") {
        const job = decodeURIComponent(jenkinsMatch[1]);
        const build = jenkinsMatch[2];
        const log = jenkinsLogs.get(`${job}/${build}`) || "BUILD SUCCESSFUL\n";
        sendText(res, 200, log, "text/plain; charset=utf-8");
        return;
      }

      // Live Figma REST API mock under /figma/...
      const findFigmaNodeById = (node, targetId) => {
        if (!node || typeof node !== "object") return null;
        if (node.id === targetId) return node;
        for (const ch of node.children || []) {
          const hit = findFigmaNodeById(ch, targetId);
          if (hit) return hit;
        }
        return null;
      };

      const figmaNodesMatch = pathname.match(/^\/figma\/v1\/files\/([^/]+)\/nodes$/);
      if (figmaNodesMatch && method === "GET") {
        const fileKey = decodeURIComponent(figmaNodesMatch[1]);
        const spec = figmaFiles.get(fileKey);
        if (!spec) {
          sendJson(res, 404, { err: `Figma file not found: ${fileKey}` });
          return;
        }
        const rawIds = String(urlObj.searchParams.get("ids") || "")
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean);
        const nodesOut = {};
        for (const rawId of rawIds) {
          const colonId = rawId.includes(":") ? rawId : rawId.replace(/-/g, ":");
          const nodeDoc =
            spec.nodes?.[colonId] ||
            spec.nodes?.[rawId] ||
            findFigmaNodeById(spec.document, colonId) ||
            findFigmaNodeById(spec.document, rawId);
          if (nodeDoc) {
            const payload = {
              document: nodeDoc,
              components: spec.components || {},
              componentSets: spec.componentSets || {},
            };
            nodesOut[rawId] = payload;
            nodesOut[colonId] = payload;
          }
        }
        sendJson(res, 200, { name: spec.name || fileKey, nodes: nodesOut });
        return;
      }

      const figmaFileMatch = pathname.match(/^\/figma\/v1\/files\/([^/]+)$/);
      if (figmaFileMatch && method === "GET") {
        const fileKey = decodeURIComponent(figmaFileMatch[1]);
        const spec = figmaFiles.get(fileKey);
        if (!spec) {
          sendJson(res, 404, { err: `Figma file not found: ${fileKey}` });
          return;
        }
        sendJson(res, 200, {
          name: spec.name || fileKey,
          document: spec.document,
          components: spec.components || {},
          componentSets: spec.componentSets || {},
        });
        return;
      }

      const figmaImagesMatch = pathname.match(/^\/figma\/v1\/images\/([^/]+)$/);
      if (figmaImagesMatch && method === "GET") {
        const fileKey = decodeURIComponent(figmaImagesMatch[1]);
        const spec = figmaFiles.get(fileKey);
        if (!spec) {
          sendJson(res, 404, { err: `Figma file not found: ${fileKey}` });
          return;
        }
        const rawIds = String(urlObj.searchParams.get("ids") || "")
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean);
        const images = {};
        for (const rawId of rawIds) {
          const colonId = rawId.includes(":") ? rawId : rawId.replace(/-/g, ":");
          const imgUrl = `${getBaseUrl()}/figma/img/${encodeURIComponent(fileKey)}/${encodeURIComponent(colonId)}.png`;
          images[rawId] = imgUrl;
          images[colonId] = imgUrl;
        }
        sendJson(res, 200, { err: null, images });
        return;
      }

      const figmaImgMatch = pathname.match(/^\/figma\/img\/([^/]+)\/(.+)\.png$/);
      if (figmaImgMatch && method === "GET") {
        const fileKey = decodeURIComponent(figmaImgMatch[1]);
        const nodeId = decodeURIComponent(figmaImgMatch[2]);
        const spec = figmaFiles.get(fileKey);
        if (!spec) {
          sendJson(res, 404, { err: `Figma file not found: ${fileKey}` });
          return;
        }
        const colonId = nodeId.includes(":") ? nodeId : nodeId.replace(/-/g, ":");
        const dashId = colonId.replace(/:/g, "-");
        const pngMap = spec.pngByNodeId || {};
        const b64 = pngMap[nodeId] || pngMap[colonId] || pngMap[dashId] || pngMap["*"] || "";
        const buf = b64
          ? Buffer.from(b64, "base64")
          : Buffer.from(
              "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=",
              "base64"
            );
        res.writeHead(200, {
          "Content-Type": "image/png",
          "Content-Length": buf.length,
        });
        res.end(buf);
        return;
      }

      sendJson(res, 404, { message: `Route not found: ${method} ${pathname}` });
    } catch (err) {
      sendJson(res, 500, { message: err?.message || String(err) });
    }
  });

  server.keepAliveTimeout = 120_000;
  server.headersTimeout = 125_000;

  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => {
      const addr = server.address();
      boundPort = typeof addr === "object" && addr ? addr.port : port;
      resolve();
    });
  });

  const api = {
    get port() {
      return boundPort;
    },
    get baseUrl() {
      return getBaseUrl();
    },
    registerIssue(issue) {
      const key = String(issue.key || "").toUpperCase();
      if (!key) throw new Error("registerIssue requires key");
      issues.set(key, { ...issue, key });
    },
    registerQaFile(owner, repo, filePath, content) {
      const cleanPath = String(filePath || "").replace(/^\/+/, "");
      qaFiles.set(`${owner}/${repo}/${cleanPath}`, String(content || ""));
    },
    registerFigmaFile(fileKey, spec) {
      const key = String(fileKey || spec?.fileKey || "").trim();
      if (!key) throw new Error("registerFigmaFile requires fileKey");
      figmaFiles.set(key, {
        fileKey: key,
        name: spec?.name || key,
        document: spec?.document || null,
        nodes: spec?.nodes || {},
        components: spec?.components || {},
        componentSets: spec?.componentSets || {},
        pngByNodeId: spec?.pngByNodeId || {},
      });
    },
    registerRepo({ owner, repo, bareRepoPath, trialKey, ciHook = null, ciPolicy = null, initialThreads = [] }) {
      const st = getOrCreateRepoState(owner, repo);
      if (bareRepoPath) st.bareRepoPath = bareRepoPath;
      st.trialKey = trialKey || `${owner}/${repo}`;
      st.ciHook = ciHook;
      st.ciPolicy = ciPolicy;
      st.initialThreads = Array.isArray(initialThreads) ? initialThreads : [];
      trialKeyToRepoKey.set(st.trialKey, st.repoKey);
      return st;
    },
    getState(trialKey) {
      return snapshotState(trialKey);
    },
    close() {
      return new Promise((resolve) => {
        server.closeAllConnections?.();
        server.close(() => resolve());
      });
    },
  };

  return api;
}

if (import.meta.url === pathToFileURL(process.argv[1] || "").href) {
  let remotesRoot = "";
  let port = 0;
  let readyFile = "";
  for (let i = 2; i < process.argv.length; i++) {
    if (process.argv[i] === "--remotes-root" && argvNext(i)) remotesRoot = path.resolve(process.argv[++i]);
    else if (process.argv[i] === "--port" && argvNext(i)) port = Number(process.argv[++i]) || 0;
    else if (process.argv[i] === "--ready-file" && argvNext(i)) readyFile = path.resolve(process.argv[++i]);
  }
  function argvNext(idx) {
    return idx + 1 < process.argv.length;
  }
  if (!remotesRoot) {
    process.stderr.write("Usage: node mock-enterprise-server.mjs --remotes-root <dir> [--port 0] [--ready-file <path>]\n");
    process.exit(1);
  }
  startMockEnterpriseServer({ remotesRoot, port })
    .then((srv) => {
      const info = { ok: true, pid: process.pid, port: srv.port, baseUrl: srv.baseUrl, remotesRoot };
      if (readyFile) {
        fs.mkdirSync(path.dirname(readyFile), { recursive: true });
        fs.writeFileSync(readyFile, JSON.stringify(info, null, 2) + "\n", "utf8");
      }
      process.stdout.write(`${JSON.stringify(info)}\n`);
    })
    .catch((err) => {
      process.stderr.write(`Failed to start mock-enterprise-server: ${err.message}\n`);
      process.exit(1);
    });
}
