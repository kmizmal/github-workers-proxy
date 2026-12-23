// SPDX-License-Identifier: GPL-3.0-only
// Copyright (C) 2026 kmizmal

import test, { afterEach, beforeEach } from "node:test";
import assert from "node:assert/strict";

import worker, {
  ALLOWED_UPSTREAM_HOSTS,
  BLACKLIST_RULES,
  BLOCKED_REPOSITORIES,
  BLOCKED_REPOSITORY_PATTERNS,
  CONFIG,
  ROUTES,
  ProxyError,
  buildUpstreamUrl,
  fetchUpstreamHop,
  findRoute,
  matchBlacklistPath,
  matchBlockedRepository,
  normalizePathForMatch,
  resolveConfig,
  sanitizeRequestHeaders,
  wrapBodyWithIdleTimeout,
} from "../src/index.js";

const originalFetch = globalThis.fetch;
const originalConsoleWarn = console.warn;
const originalConsoleError = console.error;

beforeEach(() => {
  globalThis.fetch = originalFetch;
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  console.warn = originalConsoleWarn;
  console.error = originalConsoleError;
});

const PROXY = "https://proxy.example";

function proxyRequest(path, init = {}) {
  return new Request(`${PROXY}${path}`, init);
}

function captureConsole(method) {
  const lines = [];
  console[method] = (...args) => {
    lines.push(args.map((value) => String(value)).join(" "));
  };
  return lines;
}

function installFetch(handler) {
  const calls = [];
  globalThis.fetch = async (url, init = {}) => {
    const call = {
      url: String(url),
      method: init.method,
      headers: new Headers(init.headers),
      body: init.body,
      signal: init.signal,
    };
    calls.push(call);
    return handler(call, calls.length);
  };
  return calls;
}

function expectNoFetch() {
  globalThis.fetch = async () => {
    assert.fail("fetch must not be called");
  };
}

function withTimeout(promise, ms, message) {
  let timer;
  const timeout = new Promise((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error(message)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

// ---------------------------------------------------------------------------
// 配置、路由、黑名单匹配
// ---------------------------------------------------------------------------

test("路由表覆盖五个显式前缀和 / 自动兼容路由", () => {
  const byPrefix = new Map(ROUTES.map((route) => [route.prefix, route]));
  assert.equal(byPrefix.get("/raw").upstreamHost, "raw.githubusercontent.com");
  assert.equal(byPrefix.get("/api").upstreamHost, "api.github.com");
  assert.equal(byPrefix.get("/github").upstreamHost, "github.com");
  assert.equal(byPrefix.get("/release").upstreamHost, "github.com");
  assert.equal(byPrefix.get("/assets").upstreamHost, "github.githubassets.com");
  assert.equal(byPrefix.get("/").id, "auto");
  assert.equal(byPrefix.get("/").upstreamHost, "github.com");
  assert.equal(byPrefix.get("/").stripPrefix, false);
  assert.equal(byPrefix.get("/").catchAll, true);
  assert.ok(ALLOWED_UPSTREAM_HOSTS.includes("release-assets.githubusercontent.com"));
  assert.ok(ALLOWED_UPSTREAM_HOSTS.includes("codeload.github.com"));
  assert.ok(!ALLOWED_UPSTREAM_HOSTS.includes("evil.example"));
});

test("路径前缀按最长段优先，绝不把 /githubfoo 当作 /github", () => {
  const routes = [
    { prefix: "/a", upstreamHost: "a.example", stripPrefix: true },
    { prefix: "/a/b", upstreamHost: "b.example", stripPrefix: true },
  ];
  assert.equal(findRoute("/a/b/c", routes).prefix, "/a/b");
  assert.equal(findRoute("/a/other", routes).prefix, "/a");
  assert.equal(findRoute("/ab", routes), null);

  assert.equal(findRoute("/githubfoo").id, "auto");
  assert.equal(findRoute("/").id, "auto");
  assert.equal(findRoute("/raw").id, "raw");
  assert.equal(findRoute("/api").id, "api");

  const route = findRoute("/raw");
  assert.equal(route.id, "raw");
  assert.equal(
    buildUpstreamUrl(route, "/raw", "?ref=main").upstreamUrl.toString(),
    "https://raw.githubusercontent.com/?ref=main",
  );
});

test("显式前缀路径里的 //host 也不会改变上游主机", () => {
  const route = findRoute("/raw");
  const { upstreamUrl, upstreamPath } = buildUpstreamUrl(
    route,
    "/raw//evil.example/steal",
    "?url=https%3A%2F%2Fevil.example",
  );
  assert.equal(upstreamUrl.hostname, "raw.githubusercontent.com");
  assert.equal(upstreamPath, "//evil.example/steal");
  assert.equal(upstreamUrl.hostname === "evil.example", false);
});

test("黑名单覆盖精确、前缀、通配符三类规则，并保持固定匹配顺序", () => {
  assert.equal(matchBlacklistPath("/login").id, "auth.login");
  assert.equal(matchBlacklistPath("/settings/security").id, "account.settings");
  assert.equal(matchBlacklistPath("/organizations/acme/settings").id, "org.settings");
  assert.equal(matchBlacklistPath("/organizations/acme/settings/keys").id, "org.settings.children");
  assert.equal(matchBlacklistPath("/repos/acme/demo/keys").id, "repo.api-keys");
  assert.equal(matchBlacklistPath("/repos/acme/demo/hooks/1").id, "repo.api-hooks.children");
  assert.equal(matchBlacklistPath("/acme/demo/settings").id, "repo.web-settings");
  assert.equal(matchBlacklistPath("/acme/demo/settings/keys").id, "repo.web-settings.children");

  // `/.env` 同时满足 exact 与 **/.env，exact 必须先命中。
  assert.equal(matchBlacklistPath("/.env").id, "secret.dotenv");
  assert.equal(matchBlacklistPath("/nested/.env").id, "secret.dotenv.nested");
  assert.equal(matchBlacklistPath("/.ssh/id_rsa").id, "secret.ssh.children");
  assert.equal(matchBlacklistPath("/home/.ssh").id, "secret.ssh.dir");

  // 前缀必须按路径段边界匹配。
  assert.equal(matchBlacklistPath("/accountant"), null);
  assert.equal(matchBlacklistPath("/settingsx"), null);
  assert.equal(matchBlacklistPath("/repos/acme/demo/hooks-extra"), null);
});

test("黑名单匹配解码、大小写、重复斜杠、点段和编码绕过", () => {
  assert.equal(normalizePathForMatch("/A//B/./C/../D/"), "/a/b/d");
  assert.equal(normalizePathForMatch("/%2e%2e/login"), "/login");
  assert.equal(normalizePathForMatch("/%256cogin"), "/login");
  assert.equal(matchBlacklistPath("/LOGIN").id, "auth.login");
  assert.equal(matchBlacklistPath("//settings//keys").id, "account.settings");
  assert.equal(matchBlacklistPath("/repos/acme/demo/%6b%65%79%73").id, "repo.api-keys");
  assert.equal(normalizePathForMatch("/bad%ZZ"), null);
  assert.equal(normalizePathForMatch("no-leading-slash"), null);

  // 配置集中且三类都存在。
  assert.ok(BLACKLIST_RULES.exact.length > 0);
  assert.ok(BLACKLIST_RULES.prefix.length > 0);
  assert.ok(BLACKLIST_RULES.wildcard.length > 0);
});

test("敏感路径补充覆盖认证流程、组织页面、秘密文件和仅 API 端点", () => {
  // 认证/账号流程的顶层入口
  assert.equal(matchBlacklistPath("/sessions").id, "auth.sessions");
  assert.equal(matchBlacklistPath("/sessions/verified-device").id, "auth.sessions");
  assert.equal(matchBlacklistPath("/signup").id, "auth.signup");
  assert.equal(matchBlacklistPath("/password_reset").id, "auth.password-reset");
  assert.equal(matchBlacklistPath("/join").id, "auth.join");
  assert.equal(matchBlacklistPath("/account_verifications").id, "auth.account-verifications");
  assert.equal(matchBlacklistPath("/notifications").id, "account.notifications");
  assert.equal(matchBlacklistPath("/codespaces/foo").id, "account.codespaces");

  // 组织成员、SSO、团队/邀请与管理页
  assert.equal(matchBlacklistPath("/orgs/acme/people").id, "org.people");
  assert.equal(matchBlacklistPath("/orgs/acme/people/alice").id, "org.people.children");
  assert.equal(matchBlacklistPath("/orgs/acme/sso").id, "org.sso");
  assert.equal(matchBlacklistPath("/orgs/acme/sso/configure").id, "org.sso.children");
  assert.equal(matchBlacklistPath("/orgs/acme/teams/core").id, "org.teams.children");
  assert.equal(matchBlacklistPath("/orgs/acme/invitations").id, "org.invitations");
  assert.equal(matchBlacklistPath("/orgs/acme/settings").id, "org.admin-settings");
  assert.equal(matchBlacklistPath("/enterprises/acme/settings").id, "enterprise.settings");

  // Git 元数据目录与常见凭据文件
  assert.equal(matchBlacklistPath("/.git/config").id, "secret.git-config");
  assert.equal(matchBlacklistPath("/.git").id, "secret.git-dir");
  assert.equal(matchBlacklistPath("/.git/HEAD").id, "secret.git-dir.children");
  assert.equal(matchBlacklistPath("/home/.git-credentials").id, "secret.git-credentials");
  assert.equal(matchBlacklistPath("/home/.netrc").id, "secret.netrc");
  assert.equal(matchBlacklistPath("/home/.pypirc").id, "secret.pypirc");
  assert.equal(matchBlacklistPath("/home/.npmrc").id, "secret.npmrc");
  assert.equal(matchBlacklistPath("/home/.aws/credentials").id, "secret.aws-credentials");
  assert.equal(matchBlacklistPath("/home/.kube/config").id, "secret.kube-config");
  assert.equal(matchBlacklistPath("/home/.docker/config.json").id, "secret.docker-config");
  assert.equal(matchBlacklistPath("/home/.gnupg/secring.gpg").id, "secret.gnupg-dir.children");
  assert.equal(matchBlacklistPath("/home/id_rsa").id, "secret.ssh-private-key-rsa");
  assert.equal(matchBlacklistPath("/home/id_ed25519").id, "secret.ssh-private-key-ed25519");
  assert.equal(matchBlacklistPath("/home/wp-config.php").id, "secret.wp-config");
  assert.equal(matchBlacklistPath("/home/.env.local").id, "secret.env-local");
  assert.equal(matchBlacklistPath("/home/.env.production").id, "secret.env-production");
  assert.equal(matchBlacklistPath("/home/.env.production.local").id, "secret.env-production-local");
  assert.equal(matchBlacklistPath("/home/.env.development.local").id, "secret.env-development-local");
  assert.equal(matchBlacklistPath("/home/.envrc").id, "secret.envrc");

  // 不应误伤公开模板/占位文件
  assert.equal(matchBlacklistPath("/home/.env.example"), null);
  assert.equal(matchBlacklistPath("/home/.env.sample"), null);
  assert.equal(matchBlacklistPath("/home/.gitignore"), null);
  assert.equal(matchBlacklistPath("/home/id_rsa.pub"), null);

  // 仅 API 路由的规则必须在解析出 route=api 后生效
  assert.equal(matchBlacklistPath("/user/keys"), null);
  assert.equal(matchBlacklistPath("/user/keys", { id: "api" }).id, "api.user-keys");
  assert.equal(matchBlacklistPath("/user/keys/123", { id: "api" }).id, "api.user-keys.children");
  assert.equal(matchBlacklistPath("/user/keys", { id: "github" }), null);
  assert.equal(matchBlacklistPath("/user/keys", { id: "raw" }), null);
  assert.equal(
    matchBlacklistPath("/repos/acme/demo/actions/secrets", { id: "api" }).id,
    "api.repo-actions-secrets",
  );
  assert.equal(
    matchBlacklistPath("/repos/acme/demo/actions/secrets/1", { id: "api" }).id,
    "api.repo-actions-secrets.children",
  );
  assert.equal(matchBlacklistPath("/repos/acme/demo/actions/secrets"), null);
  assert.equal(
    matchBlacklistPath("/repos/acme/demo/actions/secrets", { id: "raw" }),
    null,
  );
  assert.equal(
    matchBlacklistPath("/orgs/acme/actions/secrets", { id: "api" }).id,
    "api.org-actions-secrets",
  );

  // 宽松模式：账户、GraphQL、数字仓库 ID 和管理命名空间整段拦截。
  assert.equal(matchBlacklistPath("/user", { id: "api" }).id, "api.user-all");
  assert.equal(matchBlacklistPath("/user/repos", { id: "api" }).id, "api.user-all.children");
  assert.equal(matchBlacklistPath("/app", { id: "api" }).id, "api.app-all");
  assert.equal(matchBlacklistPath("/installation/repositories", { id: "api" }).id, "api.installation-all.children");
  assert.equal(matchBlacklistPath("/graphql", { id: "api" }).id, "api.graphql");
  assert.equal(matchBlacklistPath("/repositories/123", { id: "api" }).id, "api.repositories.children");
  assert.equal(matchBlacklistPath("/gists", { id: "api" }).id, "api.gists");
  assert.equal(matchBlacklistPath("/search/code", { id: "api" }).id, "api.search-code");
  assert.equal(
    matchBlacklistPath("/repos/acme/demo/actions/runs", { id: "api" }).id,
    "api.repo-actions.children",
  );
  assert.equal(
    matchBlacklistPath("/repos/acme/demo/dependabot/alerts", { id: "api" }).id,
    "api.repo-dependabot.children",
  );
  assert.equal(
    matchBlacklistPath("/orgs/acme/members", { id: "api" }).id,
    "api.org-members",
  );
  assert.equal(
    matchBlacklistPath("/orgs/acme/actions/runs", { id: "api" }).id,
    "api.org-actions.children",
  );
  assert.equal(matchBlacklistPath("/graphql", { id: "github" }), null);
  assert.equal(matchBlacklistPath("/graphql", { id: "raw" }), null);
  assert.equal(matchBlacklistPath("/repositories/123", { id: "github" }), null);

  // 既有规则保持原行为
  assert.equal(matchBlacklistPath("/repos/acme/demo/keys").id, "repo.api-keys");
});

test("仓库黑名单按 owner/repo 匹配，精确名单优先，宽松关键词可覆盖安全研究仓库", () => {
  assert.ok(BLOCKED_REPOSITORIES.length >= 1);
  assert.ok(BLOCKED_REPOSITORY_PATTERNS.length >= 1);

  assert.equal(matchBlockedRepository("github.com", "/ytisf/theZoo").id, "repo.live-malware-archive");
  assert.equal(matchBlockedRepository("github.com", "/YTISF/THEZOO/tree/master").id, "repo.live-malware-archive");
  assert.equal(matchBlockedRepository("github.com", "/ytisf/theZoo.git").id, "repo.live-malware-archive");
  assert.equal(
    matchBlockedRepository({ upstreamHost: "api.github.com" }, "/repos/ytisf/theZoo/contents").id,
    "repo.live-malware-archive",
  );
  assert.equal(
    matchBlockedRepository("raw.githubusercontent.com", "/0xDanielLopez/phishing_kits/main/README.md").id,
    "repo.phishing-kit-archive",
  );
  assert.equal(
    matchBlockedRepository("codeload.github.com", "/M4cs/BlackEye-Python/tar.gz/refs/heads/main").id,
    "repo.phishing-kit-generator",
  );
  assert.equal(
    matchBlockedRepository("media.githubusercontent.com", "/Endermanch/MalwareDatabase/main/sample.bin").id,
    "repo.malware-collection",
  );

  // 精确名单优先于宽松模式，日志仍能区分具体条目。
  assert.equal(
    matchBlockedRepository("github.com", "/Endermanch/MalwareDatabase").id,
    "repo.malware-collection",
  );

  // 宽松模式：宁错杀不放过，owner 或 repo 任一段含关键词都会命中。
  assert.equal(matchBlockedRepository("github.com", "/attacker/MyMalwareKit").id, "repo-pattern.malware");
  assert.equal(matchBlockedRepository("github.com", "/x/Phishing-Kit").id, "repo-pattern.phish");
  assert.equal(matchBlockedRepository("github.com", "/x/Blazing-DDoS").id, "repo-pattern.ddos");
  assert.equal(matchBlockedRepository("github.com", "/x/cracked-software").id, "repo-pattern.crack");
  assert.equal(matchBlockedRepository("github.com", "/x/keygen").id, "repo-pattern.keygen");
  assert.equal(matchBlockedRepository("github.com", "/x/shellcode").id, "repo-pattern.shellcode");
  assert.equal(matchBlockedRepository("github.com", "/MalwareLab/clean-case").id, "repo-pattern.malware");
  assert.equal(matchBlockedRepository("github.com", "/security/malware-analysis").id, "repo-pattern.malware");

  // 精确名单不会按前缀命中；模式未覆盖的普通仓库继续放行。
  assert.equal(matchBlockedRepository("github.com", "/ytisf/theZoo-extra"), null);
  assert.equal(matchBlockedRepository("github.com", "/ytisf/theZoo-extra/file"), null);
  assert.equal(matchBlockedRepository("github.com", "/octocat/Hello-World"), null);
  assert.equal(matchBlockedRepository("github.com", "/x/awesome-cheatsheets"), null);
  assert.equal(matchBlockedRepository("github.githubassets.com", "/ytisf/theZoo/file"), null);
  assert.equal(matchBlockedRepository("raw.githubusercontent.com", "/user/keys"), null);
  assert.equal(matchBlockedRepository("github.com", "/user/keys"), null);
});

// ---------------------------------------------------------------------------
// 请求头与路径映射
// ---------------------------------------------------------------------------

test("raw 路由保留查询串，过滤代理头，且不向 raw 转发 Authorization", async () => {
  const calls = installFetch(() => new Response("raw-body", {
    status: 200,
    headers: { "content-type": "text/plain" },
  }));

  const response = await worker.fetch(
    proxyRequest(
      "/raw/cloudflare/workers-sdk/main/README.md?token=abc%20def&ref=main",
      {
        headers: {
          Authorization: "Bearer super-secret",
          Cookie: "_gh_sess=session-secret",
          Host: "evil.example",
          "CF-Connecting-IP": "203.0.113.9",
          "CF-RAY": "abc",
          "X-Forwarded-For": "203.0.113.9",
          "X-Forwarded-Proto": "https",
          Connection: "x-remove-me",
          "X-Remove-Me": "must-not-be-forwarded",
          "X-Custom": "keep-me",
          "Accept-Encoding": "gzip",
        },
      },
    ),
    {},
    {},
  );

  assert.equal(calls.length, 1);
  assert.equal(
    calls[0].url,
    "https://raw.githubusercontent.com/cloudflare/workers-sdk/main/README.md?token=abc%20def&ref=main",
  );
  assert.equal(calls[0].method, "GET");
  assert.equal(calls[0].headers.get("authorization"), null);
  assert.equal(calls[0].headers.get("cookie"), null);
  assert.equal(calls[0].headers.get("host"), null);
  assert.equal(calls[0].headers.get("cf-connecting-ip"), null);
  assert.equal(calls[0].headers.get("cf-ray"), null);
  assert.equal(calls[0].headers.get("x-forwarded-for"), null);
  assert.equal(calls[0].headers.get("x-forwarded-proto"), null);
  assert.equal(calls[0].headers.get("x-remove-me"), null);
  assert.equal(calls[0].headers.get("accept-encoding"), null);
  assert.equal(calls[0].headers.get("x-custom"), "keep-me");
  assert.ok(calls[0].headers.get("user-agent"));

  assert.equal(response.status, 200);
  assert.equal(await response.text(), "raw-body");
  // 带 token 的 raw URL 不允许共享缓存。
  assert.equal(response.headers.get("cache-control"), "private, no-store");
});

test("API 路由转发 Authorization、保留方法，不转发 Cookie", async () => {
  const calls = installFetch(() => new Response(JSON.stringify({ ok: true }), {
    status: 200,
    headers: { "content-type": "application/json" },
  }));

  const response = await worker.fetch(
    proxyRequest("/api/repos/cloudflare/workers-sdk?per_page=1", {
      method: "POST",
      headers: {
        Authorization: "Bearer api-token",
        Cookie: "session=must-not-leak",
        "Content-Type": "application/json",
        "X-GitHub-Api-Version": "2022-11-28",
      },
      body: JSON.stringify({ hello: "world" }),
    }),
    {},
    {},
  );

  assert.equal(calls.length, 1);
  assert.equal(
    calls[0].url,
    "https://api.github.com/repos/cloudflare/workers-sdk?per_page=1",
  );
  assert.equal(calls[0].method, "POST");
  assert.equal(calls[0].headers.get("authorization"), "Bearer api-token");
  assert.equal(calls[0].headers.get("cookie"), null);
  assert.equal(calls[0].headers.get("x-github-api-version"), "2022-11-28");
  assert.equal(calls[0].headers.get("content-length"), null);
  assert.equal(await new Response(calls[0].body).text(), JSON.stringify({ hello: "world" }));

  assert.equal(response.status, 200);
  assert.equal(response.headers.get("cache-control"), "private, no-store");
  assert.equal(await response.text(), JSON.stringify({ ok: true }));
});

test("请求头处理函数本身会移除 Host、CF、X-Forwarded、Cookie 和 Connection 指定头", () => {
  const route = ROUTES.find((item) => item.id === "api");
  const request = new Request("https://proxy.example/api/x", {
    headers: {
      Host: "evil.example",
      "CF-Connecting-IP": "203.0.113.9",
      "CF-Visitor": "{}",
      "X-Forwarded-For": "203.0.113.9",
      "X-Forwarded-Host": "evil.example",
      Forwarded: "for=203.0.113.9",
      Cookie: "a=b",
      Authorization: "Bearer token",
      Connection: "x-connection-listed",
      "X-Connection-Listed": "remove",
    },
  });

  const headers = sanitizeRequestHeaders(request, route);
  assert.equal(headers.get("host"), null);
  assert.equal(headers.get("cf-connecting-ip"), null);
  assert.equal(headers.get("cf-visitor"), null);
  assert.equal(headers.get("x-forwarded-for"), null);
  assert.equal(headers.get("x-forwarded-host"), null);
  assert.equal(headers.get("forwarded"), null);
  assert.equal(headers.get("cookie"), null);
  assert.equal(headers.get("x-connection-listed"), null);
  assert.equal(headers.get("authorization"), "Bearer token");
  assert.ok(headers.get("user-agent"));
});

test("/ 自动兼容路由：根路径和未匹配前缀的路径回退到 github.com", async () => {
  const calls = installFetch(() => new Response("ok", { status: 200 }));

  let response = await worker.fetch(proxyRequest("/"), {}, {});
  assert.equal(response.status, 200);
  assert.equal(calls[0].url, "https://github.com/");

  response = await worker.fetch(
    proxyRequest("/cloudflare/workers-sdk/issues?state=open"),
    {},
    {},
  );
  assert.equal(response.status, 200);
  assert.equal(
    calls[1].url,
    "https://github.com/cloudflare/workers-sdk/issues?state=open",
  );

  response = await worker.fetch(
    proxyRequest("/?url=https://evil.example"),
    {},
    {},
  );
  assert.equal(response.status, 200);
  assert.equal(calls[2].url, "https://github.com/?url=https://evil.example");
});

test("完整 GitHub URL 自动映射上游，并沿用对应显式路由的鉴权策略", async () => {
  const calls = installFetch(() => new Response("ok", { status: 200 }));

  let response = await worker.fetch(
    proxyRequest(
      "/https://raw.githubusercontent.com/cloudflare/workers-sdk/main/README.md?token=abc",
      { headers: { Authorization: "Bearer raw-token" } },
    ),
    {},
    {},
  );
  assert.equal(response.status, 200);
  assert.equal(
    calls[0].url,
    "https://raw.githubusercontent.com/cloudflare/workers-sdk/main/README.md?token=abc",
  );
  assert.equal(calls[0].headers.get("authorization"), null);

  response = await worker.fetch(
    proxyRequest("/https://api.github.com/repos/cloudflare/workers-sdk", {
      headers: { Authorization: "Bearer api-token" },
    }),
    {},
    {},
  );
  assert.equal(response.status, 200);
  assert.equal(
    calls[1].url,
    "https://api.github.com/repos/cloudflare/workers-sdk",
  );
  assert.equal(calls[1].headers.get("authorization"), "Bearer api-token");

  response = await worker.fetch(
    proxyRequest("/https://github.githubassets.com/favicons/favicon.svg"),
    {},
    {},
  );
  assert.equal(response.status, 200);
  assert.equal(
    calls[2].url,
    "https://github.githubassets.com/favicons/favicon.svg",
  );

  response = await worker.fetch(
    proxyRequest("/http://github.com/cloudflare/workers-sdk?tab=readme"),
    {},
    {},
  );
  assert.equal(response.status, 200);
  assert.equal(
    calls[3].url,
    "https://github.com/cloudflare/workers-sdk?tab=readme",
  );
});

test("完整 URL 形式的自动兼容只允许 GitHub 主路由主机", async () => {
  expectNoFetch();

  for (const path of [
    "/https://evil.example/steal",
    "/https://github.com@evil.example/steal",
    "/https://github.com.evil.example/steal",
    "/https://github.com:444/steal",
  ]) {
    const response = await worker.fetch(proxyRequest(path), {}, {});
    assert.equal(response.status, 404, path);
    const body = await response.json();
    assert.equal(body.error, "not_found");
  }
});

test("自动兼容路由的上游重定向会改写成无前缀入口路径", async () => {
  installFetch(
    () =>
      new Response(null, {
        status: 302,
        headers: { Location: "https://github.com/other/repo?x=1" },
      }),
  );

  const response = await worker.fetch(
    proxyRequest("/cloudflare/workers-sdk"),
    {},
    {},
  );
  assert.equal(response.status, 302);
  assert.equal(response.headers.get("location"), "/other/repo?x=1");
});

test("请求头里的 X-Upstream 不能改变上游，路径里的 //host 也不能改变主机", async () => {
  const calls = installFetch(() => new Response("ok", { status: 200 }));

  await worker.fetch(
    proxyRequest("/github//evil.example/owner/repo", {
      headers: { "X-Upstream": "https://evil.example" },
    }),
    {},
    {},
  );

  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, "https://github.com//evil.example/owner/repo");
  assert.equal(calls[0].headers.get("x-upstream"), "https://evil.example");
});

// ---------------------------------------------------------------------------
// 黑名单拦截与日志
// ---------------------------------------------------------------------------

test("直接路径和映射后的上游路径都会返回 403，且不泄露规则", async () => {
  expectNoFetch();
  const blacklistLogs = captureConsole("warn");

  const cases = [
    "/login",
    "/login?return_to=https%3A%2F%2Fexample.com",
    "/settings/security",
    "/acme/demo/settings",
    "/github/login",
    "/github/%6cogin",
    "/api/repos/acme/demo/keys",
    "/api/repos/acme/demo/keys?token=TOP_SECRET_QUERY_VALUE",
    "/github/acme/demo/settings",
    "/github/acme/demo/settings/keys",
    "/https://github.com/login",
    "/https://api.github.com/repos/acme/demo/keys",
    "/https://raw.githubusercontent.com/acme/demo/main/.env",
    "/raw/acme/demo/main/.env",
    "/organizations/acme/settings",
    "/repos/acme/demo/hooks/1",
  ];

  for (const path of cases) {
    const response = await worker.fetch(proxyRequest(path), {}, {});
    assert.equal(response.status, 403, path);
    assert.equal(response.headers.get("cache-control"), "no-store");
    const body = await response.json();
    assert.equal(body.error, "forbidden");
    assert.equal(body.message, "Access to this path is not permitted.");
    assert.doesNotMatch(JSON.stringify(body), /auth\.login|secret\.dotenv|repo\.api-keys/);
  }

  const joinedLogs = blacklistLogs.join("\n");
  assert.match(joinedLogs, /github_proxy\.blacklist_hit/);
  assert.match(joinedLogs, /auth\.login/);
  assert.doesNotMatch(joinedLogs, /TOP_SECRET_QUERY_VALUE/);
  assert.doesNotMatch(joinedLogs, /\?token=/);
});

test("GET /api/.../keys 会在上游路径检查阶段命中，而不是回退给 GitHub", async () => {
  expectNoFetch();
  const blacklistLogs = captureConsole("warn");

  const response = await worker.fetch(
    proxyRequest("/api/repos/acme/demo/keys?token=ANOTHER_SECRET"),
    {},
    {},
  );
  assert.equal(response.status, 403);
  assert.equal((await response.json()).message, "Access to this path is not permitted.");
  const joinedLogs = blacklistLogs.join("\n");
  assert.match(joinedLogs, /repo\.api-keys/);
  assert.doesNotMatch(joinedLogs, /ANOTHER_SECRET/);
});

test("补充敏感路径在 Worker 中命中，且不泄露规则", async () => {
  expectNoFetch();
  const blacklistLogs = captureConsole("warn");

  const cases = [
    "/signup",
    "/account_verifications",
    "/notifications",
    "/sessions/verified-device",
    "/orgs/acme/people",
    "/api/user/keys?token={{SECRET_f8ee6144}}",
    "/api/user/repos?token={{SECRET_f8ee6144}}",
    "/api/app",
    "/api/installation/repositories",
    "/api/graphql?query=viewer",
    "/api/repositories/123",
    "/api/gists",
    "/api/search/code?q=repo:ytisf/theZoo",
    "/api/repos/acme/demo/actions/secrets?token={{SECRET_f8ee6144}}",
    "/api/repos/acme/demo/actions/runs?token={{SECRET_f8ee6144}}",
    "/api/orgs/acme/members",
    "/raw/acme/demo/main/.git/HEAD",
    "/raw/acme/demo/main/id_rsa",
  ];

  for (const path of cases) {
    const response = await worker.fetch(proxyRequest(path), {}, {});
    assert.equal(response.status, 403, path);
    const body = await response.json();
    assert.equal(body.error, "forbidden");
    assert.equal(body.message, "Access to this path is not permitted.");
    assert.doesNotMatch(
      JSON.stringify(body),
      /api\.user-keys|api\.repo-actions-secrets|api\.graphql|secret\.ssh-private-key/,
    );
  }

  const joinedLogs = blacklistLogs.join("\n");
  assert.match(joinedLogs, /auth\.signup/);
  assert.match(joinedLogs, /api\.user-keys/);
  assert.match(joinedLogs, /api\.user-all\.children/);
  assert.match(joinedLogs, /api\.graphql/);
  assert.match(joinedLogs, /api\.repositories\.children/);
  assert.match(joinedLogs, /api\.repo-actions-secrets/);
  assert.match(joinedLogs, /api\.repo-actions\.children/);
  assert.match(joinedLogs, /api\.org-members/);
  assert.match(joinedLogs, /secret\.ssh-private-key-rsa/);
  assert.doesNotMatch(joinedLogs, /\?token=/);
  assert.doesNotMatch(joinedLogs, /SECRET_f8ee6144/);
});

test("仓库级黑名单对仓库页、Raw、API、Release 和自动路径统一 403", async () => {
  expectNoFetch();
  const blacklistLogs = captureConsole("warn");

  const cases = [
    "/github/ytisf/theZoo",
    "/github/ytisf/theZoo/tree/master?token={{SECRET_9acbd5cb}}",
    "/raw/ytisf/theZoo/master/README.md",
    "/api/repos/ytisf/theZoo?token={{SECRET_9acbd5cb}}",
    "/release/ytisf/theZoo/releases/download/v1/app.zip",
    "/ytisf/theZoo",
    "/https://github.com/ytisf/theZoo",
    "/https://raw.githubusercontent.com/ytisf/theZoo/master/README.md",
    "/https://api.github.com/repos/ytisf/theZoo",
    "/github/ytisf/theZoo.git",
    "/api/repos/0xDanielLopez/phishing_kits/contents",
    "/github/M4cs/BlackEye-Python",
    "/github/Endermanch/MalwareDatabase",
    "/github/attacker/MyMalwareKit",
    "/api/repos/acme/Phishing-Kit",
    "/github/acme/Blazing-DDoS",
    "/github/MalwareLab/clean-case",
    "/raw/acme/windows-cracked-software/main/README.md",
  ];

  for (const path of cases) {
    const response = await worker.fetch(proxyRequest(path), {}, {});
    assert.equal(response.status, 403, path);
    assert.equal(response.headers.get("cache-control"), "no-store");
    const body = await response.json();
    assert.equal(body.error, "forbidden");
    assert.equal(body.message, "Access to this path is not permitted.");
    assert.doesNotMatch(
      JSON.stringify(body),
      /repo\.live-malware-archive|repo\.phishing|repo\.malware|repo-pattern|BLOCKED_REPOSITORIES/,
    );
  }

  const joinedLogs = blacklistLogs.join("\n");
  assert.match(joinedLogs, /github_proxy\.blacklist_hit/);
  assert.match(joinedLogs, /repo\.live-malware-archive/);
  assert.match(joinedLogs, /repo\.phishing-kit-archive/);
  assert.match(joinedLogs, /repo-pattern\.malware/);
  assert.match(joinedLogs, /repo-pattern\.phish/);
  assert.match(joinedLogs, /repo-pattern\.ddos/);
  assert.match(joinedLogs, /repo-pattern\.crack/);
  assert.doesNotMatch(joinedLogs, /\?token=/);
  assert.doesNotMatch(joinedLogs, /SECRET_9acbd5cb/);
});

test("仓库级黑名单的显式条目不按前缀误伤，未命中模式的普通仓库保持可访问", async () => {
  installFetch(() => new Response("ok", { status: 200 }));

  const cases = [
    "/github/ytisf/theZoo-extra",
    "/raw/ytisf/theZoo-extra/main/README.md",
    "/github/octocat/Hello-World",
    "/api/repos/octocat/Hello-World",
  ];
  for (const path of cases) {
    const response = await worker.fetch(proxyRequest(path), {}, {});
    assert.equal(response.status, 200, path);
    await response.text();
  }
});

test("上游重定向到被封仓库或仅 API 敏感路径时返回 403", async () => {
  const blacklistLogs = captureConsole("warn");
  const locations = [
    ["https://github.com/ytisf/theZoo", /repo\.live-malware-archive/],
    ["https://api.github.com/user/keys", /api\.user-keys/],
  ];

  for (const [location, expectedRule] of locations) {
    installFetch(() => new Response(null, {
      status: 302,
      headers: { location },
    }));

    const response = await worker.fetch(
      proxyRequest("/github/octocat/Hello-World"),
      {},
      {},
    );
    assert.equal(response.status, 403, location);
    assert.match(blacklistLogs.join("\n"), expectedRule);
  }

  const joinedLogs = blacklistLogs.join("\n");
  assert.match(joinedLogs, /github_proxy\.blacklist_hit/);
});

// ---------------------------------------------------------------------------
// 响应头、重定向、Link
// ---------------------------------------------------------------------------

test("响应头会移除 Set-Cookie/CSP/HSTS/Alt-Svc，并重写 Location 与 Link", async () => {
  installFetch(() => new Response(JSON.stringify({ ok: true }), {
    status: 200,
    headers: {
      "content-type": "application/json",
      "set-cookie": "_gh_sess=secret; Path=/; HttpOnly",
      "content-security-policy": "default-src 'none'",
      "content-security-policy-report-only": "script-src 'none'",
      "strict-transport-security": "max-age=31536000",
      "alt-svc": 'h3=":443"; ma=86400',
      "nel": '{"report_to":"default"}',
      "report-to": '{"group":"default"}',
      "x-github-request-id": "REQUEST-ID-123",
      "cache-control": "public, max-age=60",
      "connection": "x-secret-hop",
      "x-secret-hop": "must-go",
      location: "https://api.github.com/repos/cloudflare/workers-sdk/issues?page=2",
      link: '<https://api.github.com/repos/cloudflare/workers-sdk/issues?page=2&per_page=1>; rel="next", <https://api.github.com/repos/cloudflare/workers-sdk/issues?page=5&per_page=1>; rel="last"',
    },
  }));

  const response = await worker.fetch(
    proxyRequest("/api/repos/cloudflare/workers-sdk/issues?per_page=1"),
    {},
    {},
  );

  assert.equal(response.status, 200);
  assert.equal(response.headers.get("set-cookie"), null);
  assert.equal(response.headers.get("content-security-policy"), null);
  assert.equal(response.headers.get("content-security-policy-report-only"), null);
  assert.equal(response.headers.get("strict-transport-security"), null);
  assert.equal(response.headers.get("alt-svc"), null);
  assert.equal(response.headers.get("nel"), null);
  assert.equal(response.headers.get("report-to"), null);
  assert.equal(response.headers.get("x-secret-hop"), null);
  assert.equal(response.headers.get("x-github-request-id"), "REQUEST-ID-123");
  assert.ok(response.headers.get("x-request-id"));
  assert.equal(
    response.headers.get("location"),
    "/api/repos/cloudflare/workers-sdk/issues?page=2",
  );
  assert.match(
    response.headers.get("link"),
    /<\/api\/repos\/cloudflare\/workers-sdk\/issues\?page=2&per_page=1>; rel="next"/,
  );
  assert.match(
    response.headers.get("link"),
    /<\/api\/repos\/cloudflare\/workers-sdk\/issues\?page=5&per_page=1>; rel="last"/,
  );
});

test("未鉴权的 API 公共响应保留上游 Cache-Control", async () => {
  installFetch(() => new Response("{}", {
    status: 200,
    headers: { "content-type": "application/json", "cache-control": "public, max-age=60" },
  }));

  const response = await worker.fetch(
    proxyRequest("/api/repos/cloudflare/workers-sdk"),
    {},
    {},
  );
  assert.equal(response.headers.get("cache-control"), "public, max-age=60");
  assert.equal(await response.text(), "{}");
});

test("302 Location 会改写成入口路径并保留查询串，且不会在 Worker 内跟随", async () => {
  const calls = installFetch(() => new Response(null, {
    status: 302,
    headers: {
      location:
        "https://raw.githubusercontent.com/cloudflare/workers-sdk/main/README.md?token=abc%20def&ref=main",
      "content-security-policy": "default-src 'none'",
      "set-cookie": "must-not-pass=1",
    },
  }));

  const response = await worker.fetch(
    proxyRequest("/github/cloudflare/workers-sdk/raw/main/README.md"),
    {},
    {},
  );

  assert.equal(calls.length, 1);
  assert.equal(response.status, 302);
  assert.equal(
    response.headers.get("location"),
    "/raw/cloudflare/workers-sdk/main/README.md?token=abc%20def&ref=main",
  );
  assert.equal(response.headers.get("set-cookie"), null);
  assert.equal(response.headers.get("content-security-policy"), null);
});

test("Release 下载会跟随白名单 CDN 重定向，跨主机移除 Authorization", async () => {
  const calls = installFetch((call, count) => {
    if (count === 1) {
      return new Response(null, {
        status: 302,
        headers: {
          location:
            "https://release-assets.githubusercontent.com/github-production-release-asset/1?sig=SECRET_SIG",
        },
      });
    }
    return new Response(new Uint8Array([0x01, 0x02, 0x03]), {
      status: 200,
      headers: {
        "content-type": "application/octet-stream",
        "content-disposition": 'attachment; filename="asset.bin"',
      },
    });
  });

  const response = await worker.fetch(
    proxyRequest("/api/repos/acme/demo/releases/assets/123?download=1", {
      headers: { Authorization: "Bearer api-token" },
    }),
    {},
    {},
  );

  assert.equal(calls.length, 2);
  assert.equal(
    calls[0].url,
    "https://api.github.com/repos/acme/demo/releases/assets/123?download=1",
  );
  assert.equal(calls[0].headers.get("authorization"), "Bearer api-token");
  assert.equal(
    calls[1].url,
    "https://release-assets.githubusercontent.com/github-production-release-asset/1?sig=SECRET_SIG",
  );
  assert.equal(calls[1].headers.get("authorization"), null);
  assert.equal(calls[1].headers.get("cookie"), null);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("content-type"), "application/octet-stream");
  assert.equal(
    response.headers.get("content-disposition"),
    'attachment; filename="asset.bin"',
  );
  assert.deepEqual(new Uint8Array(await response.arrayBuffer()), new Uint8Array([1, 2, 3]));
});

test("非白名单重定向目标返回 502，不跟随、不泄露 Location", async () => {
  const logs = captureConsole("error");
  const calls = installFetch(() => new Response(null, {
    status: 302,
    headers: { location: "https://evil.example/steal" },
  }));

  const response = await worker.fetch(
    proxyRequest("/github/acme/demo"),
    {},
    {},
  );

  assert.equal(calls.length, 1);
  assert.equal(response.status, 502);
  assert.equal(response.headers.get("location"), null);
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.deepEqual(await response.json(), {
    error: "bad_gateway",
    message: "Upstream request failed.",
  });
  assert.match(logs.join("\n"), /UPSTREAM_REDIRECT_UNSAFE/);
});

test("上游重定向到登录页时返回 403（不是把用户送去登录）", async () => {
  const calls = installFetch(() => new Response(null, {
    status: 302,
    headers: { location: "https://github.com/login?return_to=https%3A%2F%2Fexample.com" },
  }));
  const logs = captureConsole("warn");

  const response = await worker.fetch(
    proxyRequest("/github/private-owner/private-repo"),
    {},
    {},
  );

  assert.equal(calls.length, 1);
  assert.equal(response.status, 403);
  assert.equal(response.headers.get("location"), null);
  assert.doesNotMatch(await response.text(), /login|return_to/i);
  assert.match(logs.join("\n"), /github_proxy\.blacklist_hit/);
  assert.doesNotMatch(logs.join("\n"), /return_to|example\.com/);
});

test("无 Content-Encoding 的响应体可以流式读取，Worker 不会等完整文件才返回", async () => {
  const encoder = new TextEncoder();
  const decoder = new TextDecoder();
  let releaseSecondChunk;
  let secondChunkReleased = false;
  const secondChunkGate = new Promise((resolve) => {
    releaseSecondChunk = resolve;
  });

  const source = new ReadableStream({
    start(controller) {
      controller.enqueue(encoder.encode("first-chunk"));
    },
    async pull(controller) {
      // 第二个块必须等测试显式放行；如果 Worker 先缓冲完整响应，worker.fetch
      // 就会卡在这里，下面的 Promise.race 会超时失败。
      await secondChunkGate;
      if (!secondChunkReleased) {
        secondChunkReleased = true;
        controller.enqueue(encoder.encode("-second-chunk"));
        controller.close();
      }
    },
  });

  globalThis.fetch = async () => new Response(source, {
    status: 200,
    headers: { "content-type": "application/octet-stream" },
  });

  const response = await withTimeout(
    worker.fetch(proxyRequest("/github/acme/demo/archive.bin"), {}, {}),
    500,
    "Worker returned only after buffering the whole body",
  );

  // 先只读取第一个块，再放行第二个块。
  const reader = response.body.getReader();
  const first = await withTimeout(reader.read(), 500, "No first chunk was streamed");
  assert.equal(decoder.decode(first.value), "first-chunk");

  releaseSecondChunk();
  let rest = "";
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    rest += decoder.decode(value, { stream: true });
  }
  rest += decoder.decode();
  assert.equal(rest, "-second-chunk");
});

test("HEAD 不返回 body，204/205/304 也不返回 body", async () => {
  installFetch(() => new Response(null, {
    status: 200,
    headers: { "content-type": "text/html" },
  }));

  const head = await worker.fetch(
    proxyRequest("/github/acme/demo", { method: "HEAD" }),
    {},
    {},
  );
  assert.equal(head.status, 200);
  assert.equal(await head.text(), "");

  installFetch(() => new Response(null, { status: 204 }));
  const noContent = await worker.fetch(proxyRequest("/github/acme/demo"), {}, {});
  assert.equal(noContent.status, 204);
  assert.equal(await noContent.text(), "");
});

// ---------------------------------------------------------------------------
// 方法、超时、错误、日志
// ---------------------------------------------------------------------------

test("GET/HEAD/POST/PUT/PATCH/DELETE/OPTIONS 方法都会转发", async () => {
  for (const method of ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"]) {
    let seenMethod = null;
    const calls = installFetch((call) => {
      seenMethod = call.method;
      return new Response(method === "HEAD" ? null : "ok", { status: 200 });
    });

    const init = { method };
    if (!["GET", "HEAD"].includes(method)) init.body = "x";
    const response = await worker.fetch(proxyRequest("/api/repos/acme/demo", init), {}, {});
    assert.equal(calls.length, 1, method);
    assert.equal(seenMethod, method);
    assert.equal(response.status, 200);
  }
});

test("不支持的 HTTP 方法返回 405，并设置 Allow", async () => {
  expectNoFetch();
  const response = await worker.fetch(
    proxyRequest("/api/repos/acme/demo", { method: "FOO" }),
    {},
    {},
  );
  assert.equal(response.status, 405);
  assert.match(response.headers.get("allow"), /GET/);
  assert.equal((await response.json()).error, "method_not_allowed");
});

test("响应头有 Content-Encoding 时保留它并跳过 body idle 包装", async () => {
  installFetch(() => new Response("compressed-bytes", {
    status: 200,
    headers: { "content-encoding": "gzip", "content-type": "text/plain" },
  }));

  const response = await worker.fetch(proxyRequest("/github/acme/demo"), {}, {});
  assert.equal(response.headers.get("content-encoding"), "gzip");
  assert.equal(await response.text(), "compressed-bytes");
});

test("上游连接/响应头超时返回 504，日志不包含查询串", async () => {
  const logs = captureConsole("error");
  globalThis.fetch = (_url, init) => new Promise((_resolve, reject) => {
    init.signal.addEventListener(
      "abort",
      () => reject(new DOMException("aborted", "AbortError")),
      { once: true },
    );
  });

  const response = await worker.fetch(
    proxyRequest("/api/repos/acme/demo?token=MUST_NOT_APPEAR_IN_LOG", {}),
    { UPSTREAM_HEADERS_TIMEOUT_MS: "25" },
    {},
  );

  assert.equal(response.status, 504);
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.deepEqual(await response.json(), {
    error: "upstream_timeout",
    message: "Upstream request timed out.",
  });

  const joinedLogs = logs.join("\n");
  assert.match(joinedLogs, /github_proxy\.upstream_error/);
  assert.match(joinedLogs, /UPSTREAM_TIMEOUT/);
  assert.doesNotMatch(joinedLogs, /MUST_NOT_APPEAR_IN_LOG/);
  assert.doesNotMatch(joinedLogs, /\?token=/);
});

test("上游网络错误返回 502，错误日志不记录底层 URL 或查询串", async () => {
  const logs = captureConsole("error");
  globalThis.fetch = async () => {
    throw new Error("connect failed: https://api.github.com/x?token=LEAKED_VALUE");
  };

  const response = await worker.fetch(
    proxyRequest("/api/repos/acme/demo?token=LEAKED_VALUE"),
    {},
    {},
  );

  assert.equal(response.status, 502);
  assert.equal((await response.json()).error, "bad_gateway");
  const joinedLogs = logs.join("\n");
  assert.match(joinedLogs, /UPSTREAM_NETWORK_ERROR/);
  assert.doesNotMatch(joinedLogs, /LEAKED_VALUE/);
  assert.doesNotMatch(joinedLogs, /token=/);
});

test("上游 5xx 会透传状态码并输出结构化错误日志", async () => {
  const logs = captureConsole("error");
  installFetch(() => new Response("upstream failed", {
    status: 503,
    headers: { "content-type": "text/plain", "cache-control": "no-store" },
  }));

  const response = await worker.fetch(
    proxyRequest("/api/repos/acme/demo?token=SECRET_5XX"),
    {},
    {},
  );

  assert.equal(response.status, 503);
  assert.equal(await response.text(), "upstream failed");
  const joinedLogs = logs.join("\n");
  assert.match(joinedLogs, /github_proxy\.upstream_error/);
  assert.match(joinedLogs, /HTTP_503/);
  assert.doesNotMatch(joinedLogs, /SECRET_5XX/);
});

test("上游 4xx 也会输出结构化 warn 日志，不包含查询串", async () => {
  const logs = captureConsole("warn");
  installFetch(() => new Response("not found", {
    status: 404,
    headers: { "content-type": "text/plain" },
  }));

  const response = await worker.fetch(
    proxyRequest("/api/repos/acme/demo?token=SECRET_4XX"),
    {},
    {},
  );

  assert.equal(response.status, 404);
  assert.equal(await response.text(), "not found");
  const joinedLogs = logs.join("\n");
  assert.match(joinedLogs, /github_proxy\.upstream_error/);
  assert.match(joinedLogs, /HTTP_404/);
  assert.match(joinedLogs, /"level":"warn"/);
  assert.doesNotMatch(joinedLogs, /SECRET_4XX/);
});

test("fetchUpstreamHop 会把 AbortController 超时映射成 ProxyError", async () => {
  globalThis.fetch = (_url, init) => new Promise((_resolve, reject) => {
    init.signal.addEventListener(
      "abort",
      () => reject(new DOMException("aborted", "AbortError")),
      { once: true },
    );
  });

  await assert.rejects(
    fetchUpstreamHop(new URL("https://api.github.com/x?token=SECRET"), { method: "GET" }, 20),
    (error) => error instanceof ProxyError && error.code === "UPSTREAM_TIMEOUT" && error.status === 504,
  );
});

test("body idle 包装器在流式读取时超时，并通知回调", async () => {
  let reportedCode = null;
  const stalled = new ReadableStream({
    start() {
      // 永不 enqueue / close：模拟上游在响应头之后卡住。
    },
  });
  const wrapped = wrapBodyWithIdleTimeout(stalled, 25, (error) => {
    reportedCode = error.code;
  });

  await assert.rejects(
    new Response(wrapped).text(),
    (error) => error instanceof ProxyError && error.code === "UPSTREAM_BODY_IDLE_TIMEOUT",
  );
  assert.equal(reportedCode, "UPSTREAM_BODY_IDLE_TIMEOUT");
});

test("body idle 包装器正常透传多个数据块", async () => {
  const encoder = new TextEncoder();
  const source = new ReadableStream({
    start(controller) {
      controller.enqueue(encoder.encode("a"));
      controller.enqueue(encoder.encode("b"));
      controller.close();
    },
  });

  let errorCode = null;
  const wrapped = wrapBodyWithIdleTimeout(source, 1000, (error) => {
    errorCode = error.code;
  });
  assert.equal(await new Response(wrapped).text(), "ab");
  assert.equal(errorCode, null);
});

test("resolveConfig 支持环境变量覆盖，非法值回退默认", () => {
  assert.deepEqual(resolveConfig({}), {
    upstreamHeadersTimeoutMs: CONFIG.upstreamHeadersTimeoutMs,
    upstreamBodyIdleTimeoutMs: CONFIG.upstreamBodyIdleTimeoutMs,
    maxRedirects: CONFIG.maxRedirects,
  });
  assert.deepEqual(
    resolveConfig({
      UPSTREAM_HEADERS_TIMEOUT_MS: "1200",
      UPSTREAM_BODY_IDLE_TIMEOUT_MS: "2300",
      MAX_REDIRECTS: "0",
    }),
    {
      upstreamHeadersTimeoutMs: 1200,
      upstreamBodyIdleTimeoutMs: 2300,
      maxRedirects: 0,
    },
  );
  assert.equal(resolveConfig({ UPSTREAM_HEADERS_TIMEOUT_MS: "nope" }).upstreamHeadersTimeoutMs, CONFIG.upstreamHeadersTimeoutMs);
  assert.equal(resolveConfig({ UPSTREAM_HEADERS_TIMEOUT_MS: "-1" }).upstreamHeadersTimeoutMs, CONFIG.upstreamHeadersTimeoutMs);
});
