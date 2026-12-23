/**
 * SPDX-License-Identifier: GPL-3.0-only
 * Copyright (C) 2026 kmizmal
 *
 * GitHub reverse proxy for Cloudflare Workers (JavaScript, no dependencies)
 *
 * 入口路径约定（详见下方 ROUTES）：
 *   /raw/*      -> https://raw.githubusercontent.com/*
 *   /api/*      -> https://api.github.com/*
 *   /github/*   -> https://github.com/*
 *   /release/*  -> https://github.com/*（Release/下载专用别名，会跟随 CDN 重定向）
 *   /assets/*   -> https://github.githubassets.com/*
 *   /           -> 自动兼容：显式前缀未命中时保留原路径转发 github.com；
 *                  完整 GitHub URL 路径（/https://...）按允许的主机自动映射。
 *
 * 设计原则：
 *   1. 上游主机只能来自 ROUTES 白名单，请求参数不能指定上游地址。
 *   2. 请求体与响应体都直接使用 ReadableStream，不把大文件读入内存。
 *   3. 黑名单在路由解析前后各检查一次，响应重定向目标也会再次检查。
 *   4. 错误日志为 JSON 行，不记录 URL 查询串，所以 token 不会进入日志。
 *
 * 兼容日期要求：建议 >= 2026-11-17（启用 request.signal 客户端断开通知）；
 * 本项目的 wrangler.toml 使用 2026-12-01。
 */

// ============================================================================
// 1. 配置区
// ============================================================================

export const CONFIG = Object.freeze({
  // 从 Worker 发起上游请求，到收到响应头为止的最长等待时间（毫秒）。
  upstreamHeadersTimeoutMs: 15_000,
  // 响应体在两次数据块之间的最长空闲时间（毫秒）。
  // 仅用于没有 Content-Encoding 的响应；有压缩的响应保持原样透传，避免重复压缩。
  upstreamBodyIdleTimeoutMs: 30_000,
  // 最多跟随多少次上游重定向（只跟随下载 CDN 白名单）。
  maxRedirects: 3,
  // 客户端没有 User-Agent 时，GitHub API 仍需要一个合法 UA。
  userAgentFallback: "github-workers-proxy/1.0",
});

// 允许转发到 GitHub 的 HTTP 方法；其余方法返回 405。
export const ALLOWED_METHODS = Object.freeze([
  "GET",
  "HEAD",
  "POST",
  "PUT",
  "PATCH",
  "DELETE",
  "OPTIONS",
]);

const ALLOWED_METHOD_SET = new Set(ALLOWED_METHODS);

/**
 * 路径前缀路由表（集中配置）。
 *
 * 匹配规则：
 *   - 按 prefix 最长优先；相同长度按本数组顺序；
 *   - 只匹配 `/prefix` 本身或 `/prefix/...`，不会匹配 `/prefix-other`；
 *   - prefix 大小写敏感，Prefix 之后的路径大小写原样保留。
 *
 * 这里每一个对象都描述了：入口前缀、上游域名、重写规则、是否转发鉴权头。
 */
export const ROUTES = Object.freeze([
  Object.freeze({
    id: "raw",
    prefix: "/raw",
    upstreamHost: "raw.githubusercontent.com",
    stripPrefix: true,
    forwardAuthorization: false,
    /**
     * 重写规则：
     *   /raw/{owner}/{repo}/{ref}/{path}
     *   -> https://raw.githubusercontent.com/{owner}/{repo}/{ref}/{path}
     *
     * 查询串（例如 `?token=...`）原样保留。raw.githubusercontent.com 的私有文件
     * 通常使用短时 token 查询参数；本实现不向它转发 Authorization（实测带无效
     * Authorization 反而会把公开 raw 请求变成 404）。
     *
     * 缓存：公开内容可遵循上游 Cache-Control；带 token 查询参数的 URL 会强制 no-store。
     */
  }),
  Object.freeze({
    id: "api",
    prefix: "/api",
    upstreamHost: "api.github.com",
    stripPrefix: true,
    forwardAuthorization: true,
    /**
     * 重写规则：
     *   /api/{path}
     *   -> https://api.github.com/{path}
     *
     * 例如 /api/repos/cloudflare/workers-sdk 会代理到
     * https://api.github.com/repos/cloudflare/workers-sdk。
     * 转发 Authorization 与 X-GitHub-Api-Version；始终移除 Cookie。
     *
     * 缓存：未鉴权 GET/HEAD 可遵循上游公共缓存；带 Authorization 的请求
     * 和响应会强制 `Cache-Control: private, no-store`。
     */
  }),
  Object.freeze({
    id: "github",
    prefix: "/github",
    upstreamHost: "github.com",
    stripPrefix: true,
    forwardAuthorization: false,
    /**
     * 重写规则：
     *   /github/{path}
     *   -> https://github.com/{path}
     *
     * 仓库页面、Release 页面、archive 下载等都在此路径下。
     * 不转发 Authorization；Cookie 永远不转发。
     *
     * 缓存：遵循 GitHub 上游 Cache-Control；Worker 本身不启用 Cache API。
     */
  }),
  Object.freeze({
    id: "release",
    prefix: "/release",
    upstreamHost: "github.com",
    stripPrefix: true,
    forwardAuthorization: false,
    /**
     * 重写规则：
     *   /release/{owner}/{repo}/releases/download/{tag}/{asset}
     *   -> https://github.com/{owner}/{repo}/releases/download/{tag}/{asset}
     *
     * 这是 github.com 的 Release/下载专用别名。GET/HEAD 下载 GitHub 返回的
     * 302/301 时，会跟随 release-assets.githubusercontent.com、
     * objects.githubusercontent.com、codeload.github.com 等白名单 CDN。
     * 私有 Release 资产请走 `/api/repos/{owner}/{repo}/releases/assets/{id}`
     *（带 Authorization 与 Accept: application/octet-stream）。
     *
     * 缓存：公开 Release 资产可长期缓存；本实现仅流式转发，不主动写缓存。
     */
  }),
  Object.freeze({
    id: "assets",
    prefix: "/assets",
    upstreamHost: "github.githubassets.com",
    stripPrefix: true,
    forwardAuthorization: false,
    /**
     * 重写规则：
     *   /assets/{path}
     *   -> https://github.githubassets.com/{path}
     *
     * 注意：GitHub 页面中 GitHub 静态资源的完整上游路径通常以 `/assets/` 开头，
     * 所以这类资源在入口处会呈现为 `/assets/assets/{file}`。
     *
     * 不转发 Authorization；静态资源允许缓存（遵循上游头）。
     */
  }),
  Object.freeze({
    id: "auto",
    prefix: "/",
    upstreamHost: "github.com",
    stripPrefix: false,
    forwardAuthorization: false,
    catchAll: true,
    /**
     * `/` 自动兼容路由（catch-all）。
     *
     * 只有所有显式前缀都不匹配时才使用它，因此 /raw、/api 等优先级不变。
     * 常规情况：
     *   /                          -> https://github.com/
     *   /{owner}/{repo}/...        -> https://github.com/{owner}/{repo}/...
     *   查询串和方法原样保留。
     *
     * 额外自动兼容：路径本身是完整 GitHub URL 时（如
     * `/https://raw.githubusercontent.com/...` 或 `/https://api.github.com/...`），
     * 会按 URL 主机自动映射到 raw/API/assets 等上游；主机必须通过白名单校验，
     * 非白名单主机（如 `/https://evil.example/...`）返回 404，不会发起请求。
     * 完整 API URL 自动识别时会沿用 /api 的鉴权头转发策略；普通自动兼容路径
     * （github.com）不转发 Authorization，Cookie 始终移除。
     *
     * 缓存：普通自动兼容路径遵循 github.com 上游 Cache-Control；完整 API/raw
     * URL 自动识别时分别沿用 /api、/raw 的缓存策略。
     */
  }),
]);

/**
 * 仅在 GET/HEAD 重定向时跟随的下载 CDN 白名单。
 * 这些都是 GitHub 文档/实际响应中使用的 GitHub 资产下载域名。
 */
export const FOLLOW_REDIRECT_HOSTS = Object.freeze([
  "codeload.github.com",
  "objects.githubusercontent.com",
  "release-assets.githubusercontent.com",
  "media.githubusercontent.com",
]);

const FOLLOW_REDIRECT_HOST_SET = new Set(FOLLOW_REDIRECT_HOSTS);

const AUTO_ROUTE = ROUTES.find((route) => route.catchAll);

// 显式前缀路由的主机映射（用于完整 GitHub URL 的自动兼容）。
// github.com 在自动兼容场景下优先走 AUTO_ROUTE，这样重定向仍保持无前缀路径。
const PRIMARY_ROUTE_BY_HOST = new Map();
for (const route of ROUTES) {
  if (route.catchAll) continue;
  if (!PRIMARY_ROUTE_BY_HOST.has(route.upstreamHost)) {
    PRIMARY_ROUTE_BY_HOST.set(route.upstreamHost, route);
  }
}

/**
 * 所有允许发起上游请求的主机名。
 * 入口路由主机 + 允许跟随的下载 CDN 主机，除此之外一律拒绝。
 */
export const ALLOWED_UPSTREAM_HOSTS = Object.freeze([
  ...new Set([...ROUTES.map((route) => route.upstreamHost), ...FOLLOW_REDIRECT_HOSTS]),
]);

const ALLOWED_UPSTREAM_HOST_SET = new Set(ALLOWED_UPSTREAM_HOSTS);

// 最长前缀优先；JS 的 sort 在现代 V8 中是稳定排序。
const ROUTES_LONGEST_FIRST = Object.freeze(
  [...ROUTES].sort((a, b) => b.prefix.length - a.prefix.length),
);

// 将上游主机映射回入口前缀；同一个主机有多个别名时取 ROUTES 中靠前的那个。
const DEFAULT_PREFIX_BY_HOST = new Map();
for (const route of ROUTES) {
  if (!DEFAULT_PREFIX_BY_HOST.has(route.upstreamHost)) {
    DEFAULT_PREFIX_BY_HOST.set(route.upstreamHost, route.prefix);
  }
}

const REDIRECT_STATUS_CODES = new Set([301, 302, 303, 307, 308]);

// ============================================================================
// 2. 敏感路径黑名单
// ============================================================================

/**
 * 黑名单规则（集中配置，不要在请求处理逻辑里散落路径判断）。
 *
 * 路径在比较前会经过 normalizePathForMatch：
 *   - 最多进行 3 次百分号解码（防编码绕过）
 *   - 反斜杠转成正斜杠、合并重复斜杠、解析 `.`/`..`
 *   - 去掉末尾斜杠（根路径除外）
 *   - 转小写
 *
 * 匹配顺序固定为：exact -> prefix -> wildcard。
 * 同一类内使用配置顺序。先命中者即返回。
 *
 * 通配符语义：
 *   - `*`   匹配一个路径段（不含 `/`）
 *   - `**`  匹配零个或多个路径段（可以跨 `/`）
 *
 * 规则同时检查：
 *   1. 客户端看到的完整路径；
 *   2. 去掉前缀后、真正发往 GitHub 的上游路径。
 * 因此 `/github/login`、`/api/repos/o/r/keys`、`/raw/o/r/main/.env` 都会命中。
 */
export const BLACKLIST_RULES = Object.freeze({
  exact: Object.freeze([
    Object.freeze({ id: "auth.login", pattern: "/login" }),
    Object.freeze({ id: "auth.logout", pattern: "/logout" }),
    Object.freeze({ id: "auth.session", pattern: "/session" }),
    Object.freeze({ id: "secret.git-config", pattern: "/.git/config" }),
    Object.freeze({ id: "secret.dotenv", pattern: "/.env" }),
  ]),
  prefix: Object.freeze([
    // 前缀匹配按路径段边界判断：/settings 命中 /settings 和 /settings/...，
    // 不命中 /settings-other。
    Object.freeze({ id: "account.settings", pattern: "/settings" }),
    Object.freeze({ id: "account.home", pattern: "/account" }),
  ]),
  wildcard: Object.freeze([
    // 登录/会话的子路径（如 /login/oauth/authorize）
    Object.freeze({ id: "auth.login.children", pattern: "/login/**" }),
    Object.freeze({ id: "auth.logout.children", pattern: "/logout/**" }),
    Object.freeze({ id: "auth.session.children", pattern: "/session/**" }),

    // GitHub 组织设置
    Object.freeze({ id: "org.settings", pattern: "/organizations/*/settings" }),
    Object.freeze({ id: "org.settings.children", pattern: "/organizations/*/settings/**" }),

    // github.com 的仓库设置页面：/{owner}/{repo}/settings
    Object.freeze({ id: "repo.web-settings", pattern: "/*/*/settings" }),
    Object.freeze({ id: "repo.web-settings.children", pattern: "/*/*/settings/**" }),

    // GitHub REST API 的仓库设置、Deploy keys、Webhooks
    Object.freeze({ id: "repo.api-settings", pattern: "/repos/*/*/settings" }),
    Object.freeze({ id: "repo.api-settings.children", pattern: "/repos/*/*/settings/**" }),
    Object.freeze({ id: "repo.api-keys", pattern: "/repos/*/*/keys" }),
    Object.freeze({ id: "repo.api-keys.children", pattern: "/repos/*/*/keys/**" }),
    Object.freeze({ id: "repo.api-hooks", pattern: "/repos/*/*/hooks" }),
    Object.freeze({ id: "repo.api-hooks.children", pattern: "/repos/*/*/hooks/**" }),

    // 常见敏感文件：无论出现在仓库的哪一层都拦截
    Object.freeze({ id: "secret.git-config.nested", pattern: "/**/.git/config" }),
    Object.freeze({ id: "secret.dotenv.nested", pattern: "/**/.env" }),
    Object.freeze({ id: "secret.ssh.dir", pattern: "/**/.ssh" }),
    Object.freeze({ id: "secret.ssh.children", pattern: "/**/.ssh/**" }),
  ]),
});

const MAX_DECODE_PASSES = 3;

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * 将路径规范化为小写、解码、无重复斜杠、无点段的匹配形式。
 * 返回 null 表示路径无法安全解析（例如非法百分号编码或控制字符）。
 */
export function normalizePathForMatch(pathname) {
  if (typeof pathname !== "string" || !pathname.startsWith("/")) return null;

  let decoded = pathname;
  for (let pass = 0; pass < MAX_DECODE_PASSES; pass += 1) {
    let next;
    try {
      next = decodeURIComponent(decoded);
    } catch {
      return null;
    }
    if (next === decoded) break;
    decoded = next;
  }

  // NUL / 控制字符可能被上游以不同方式解释，直接拒绝。
  if (/[\u0000-\u001f\u007f]/.test(decoded)) return null;

  const slashNormalized = decoded.replaceAll("\\", "/").replace(/\/{2,}/g, "/");
  const segments = [];
  for (const segment of slashNormalized.split("/")) {
    if (segment === "" || segment === ".") continue;
    if (segment === "..") {
      segments.pop();
      continue;
    }
    segments.push(segment);
  }

  return `/${segments.join("/")}`.toLowerCase();
}

function compileWildcardPattern(pattern) {
  const segments = pattern.split("/").filter(Boolean);
  let source = "^/";

  segments.forEach((segment, index) => {
    const isLast = index === segments.length - 1;

    if (segment === "**") {
      source += isLast ? "(?:[^/]+(?:/[^/]+)*)?" : "(?:[^/]+/)*";
      return;
    }

    source += segment.split("*").map(escapeRegExp).join("[^/]+");
    if (!isLast) source += "/";
  });

  source += "$";
  return new RegExp(source);
}

function compileRuleList(rules) {
  return Object.freeze(
    rules.map((rule) => {
      const pattern = normalizePathForMatch(rule.pattern);
      if (!pattern) {
        throw new Error(`Invalid blacklist pattern: ${rule.id}`);
      }
      return Object.freeze({ ...rule, pattern });
    }),
  );
}

// exact / prefix 用规范化字符串；wildcard 用编译后的正则。
const BLACKLIST_EXACT = compileRuleList(BLACKLIST_RULES.exact);
const BLACKLIST_PREFIX = compileRuleList(BLACKLIST_RULES.prefix);
const BLACKLIST_WILDCARD = Object.freeze(
  BLACKLIST_RULES.wildcard.map((rule) => {
    const pattern = normalizePathForMatch(rule.pattern);
    if (!pattern) throw new Error(`Invalid blacklist pattern: ${rule.id}`);
    return Object.freeze({ ...rule, pattern, regex: compileWildcardPattern(pattern) });
  }),
);

/**
 * 返回第一个命中的黑名单规则对象（包含 id 与 pattern），未命中返回 null。
 * 调用方只应把 rule.id 写入内部日志，不要把规则返回给客户端。
 */
export function matchBlacklistPath(path) {
  const normalized = normalizePathForMatch(path);
  if (!normalized) return null;

  // 固定顺序：精确 -> 前缀 -> 通配符。
  for (const rule of BLACKLIST_EXACT) {
    if (normalized === rule.pattern) return rule;
  }
  for (const rule of BLACKLIST_PREFIX) {
    if (normalized === rule.pattern || normalized.startsWith(`${rule.pattern}/`)) {
      return rule;
    }
  }
  for (const rule of BLACKLIST_WILDCARD) {
    if (rule.regex.test(normalized)) return rule;
  }
  return null;
}

// ============================================================================
// 3. 路径解析与上游映射
// ============================================================================

/**
 * 在路由表中查找入口路径。
 *
 * 显式前缀仍然最长优先；`catchAll` 路由（当前为 `/`）只在没有显式前缀
 * 命中时兜底。传入测试用的路由数组时也遵循同样规则。
 */
export function findRoute(pathname, routes = ROUTES_LONGEST_FIRST) {
  let best = null;
  for (const route of routes) {
    const matched =
      route.catchAll === true ||
      pathname === route.prefix ||
      pathname.startsWith(`${route.prefix}/`);
    if (matched && (!best || route.prefix.length > best.prefix.length)) {
      best = route;
    }
  }
  return best;
}

/**
 * 计算去掉入口前缀后的上游路径。
 * 保留原始编码、大小写与多余的后继斜杠；查询串由调用方单独拼接。
 */
export function getUpstreamPath(route, pathname) {
  if (!route.stripPrefix) return pathname;
  if (pathname === route.prefix) return "/";
  const upstreamPath = pathname.slice(route.prefix.length);
  return upstreamPath.startsWith("/") ? upstreamPath : `/${upstreamPath}`;
}

/**
 * 构造上游 URL。主机只来自 route.upstreamHost，绝不读取查询参数或请求头。
 * 拼接时使用字符串形式而不是 new URL(path, base)，避免以 // 开头的路径
 * 被解释为协议相对 URL（这是避免开放代理的关键细节）。
 */
export function buildUpstreamUrl(route, pathname, search = "") {
  const upstreamPath = getUpstreamPath(route, pathname);
  const upstreamUrl = new URL(
    `https://${route.upstreamHost}${upstreamPath}${search}`,
  );

  if (
    upstreamUrl.protocol !== "https:" ||
    upstreamUrl.hostname !== route.upstreamHost
  ) {
    throw new Error("Upstream URL left the configured host");
  }

  return { upstreamUrl, upstreamPath };
}

const ABSOLUTE_URL_PATH_RE = /^\/(https?):\/\/([^/?#]+)(\/[^?#]*)?$/i;

/**
 * `/` 自动兼容路由的完整 URL 支持。
 *
 * 入口形如：
 *   /https://raw.githubusercontent.com/{owner}/{repo}/{ref}/{path}
 *   /https://api.github.com/repos/{owner}/{repo}
 *
 * 只会识别带 http(s):// 的路径；主机严格限制在显式主路由白名单。
 * 返回 null 表示“不是完整 URL 路径”，调用方继续走普通 github.com 回退；
 * 返回 { invalid: true } 表示“看起来是完整 URL，但主机/形式不被允许”，
 * 调用方应直接拒绝，而不是把它当作 github.com 的普通路径。
 */
function resolveAbsoluteUrlAuto(pathname, search) {
  const match = ABSOLUTE_URL_PATH_RE.exec(pathname);
  if (!match) return null;

  let target;
  try {
    target = new URL(`${match[1]}://${match[2]}${match[3] ?? "/"}`);
  } catch {
    return { invalid: true };
  }

  if (
    (target.protocol !== "http:" && target.protocol !== "https:") ||
    target.username !== "" ||
    target.password !== "" ||
    target.port !== "" ||
    !ALLOWED_UPSTREAM_HOST_SET.has(target.hostname)
  ) {
    return { invalid: true };
  }

  // github.com 走自动兼容路由，其余三条主路由沿用显式 route（保留鉴权/缓存策略）。
  const route =
    target.hostname === "github.com"
      ? AUTO_ROUTE
      : PRIMARY_ROUTE_BY_HOST.get(target.hostname);
  if (!route) return { invalid: true };

  const upstreamPath = target.pathname.startsWith("/")
    ? target.pathname
    : `/${target.pathname}`;
  const upstreamUrl = new URL(`https://${target.hostname}${upstreamPath}${search}`);
  if (upstreamUrl.hostname !== target.hostname) return { invalid: true };

  return { route, upstreamUrl, upstreamPath };
}

function isAllowedUpstreamUrl(url) {
  return (
    url.protocol === "https:" &&
    url.username === "" &&
    url.password === "" &&
    url.port === "" &&
    ALLOWED_UPSTREAM_HOST_SET.has(url.hostname)
  );
}

/**
 * 将一个上游 URL（来自 Location/Link）映射回代理入口路径。
 * 返回：
 *   null                          -> 主机不在白名单或没有可映射的入口
 *   { rule }                      -> 路径命中黑名单
 *   { value: "/prefix/..." }      -> 安全的入口路径（查询串和片段保留）
 */
function mapUpstreamUrlToProxy(target, route) {
  if (!isAllowedUpstreamUrl(target)) return null;

  const prefix =
    target.hostname === route.upstreamHost
      ? route.prefix
      : DEFAULT_PREFIX_BY_HOST.get(target.hostname);
  if (!prefix) return null;

  const targetRule = matchBlacklistPath(target.pathname);
  if (targetRule) return { rule: targetRule };

  const targetPath = target.pathname.startsWith("/")
    ? target.pathname
    : `/${target.pathname}`;
  const mappedPath = prefix === "/" ? targetPath : `${prefix}${targetPath}`;
  return { value: `${mappedPath}${target.search}${target.hash}` };
}

// ============================================================================
// 4. 请求头处理
// ============================================================================

const HOP_BY_HOP_HEADERS = [
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "proxy-connection",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
  "via",
];

const REQUEST_HEADER_DENYLIST = new Set([
  ...HOP_BY_HOP_HEADERS,
  // Host 由 Workers 运行时根据上游 URL 重新生成。
  "host",
  // 代理链路标识与客户端 IP 信息，不向上游透传。
  "forwarded",
  "x-real-ip",
  "x-client-ip",
  "client-ip",
  "true-client-ip",
  "x-cluster-client-ip",
  "x-original-forwarded-for",
  "cdn-loop",
  // 中间件常用的方法/URL 覆盖头，避免绕过方法限制。
  "x-http-method-override",
  "x-method-override",
  "x-original-url",
  "x-rewrite-url",
  // 请求体长度由运行时根据流重新计算。
  "content-length",
  // 不让客户端的 Expect/Upgrade 影响代理行为。
  "expect",
  "sec-websocket-key",
  "sec-websocket-version",
  "sec-websocket-extensions",
  "sec-websocket-protocol",
  "sec-websocket-accept",
  // 压缩协商由 Workers 运行时处理，避免 Content-Encoding 语义错配。
  "accept-encoding",
  // Cookie 认证不属于本代理的能力范围，永远不转发。
  "cookie",
  "cookie2",
]);

/**
 * 删除 Connection 头中列出的 header（RFC 9110 的 hop-by-hop 语义）。
 * 必须在删除 connection 本身之前读取其值。
 */
function deleteConnectionNamedHeaders(headers) {
  const connection = headers.get("connection");
  if (!connection) return;
  for (const token of connection.split(",")) {
    const name = token.trim().toLowerCase();
    if (name) headers.delete(name);
  }
}

/**
 * 清理发往上游的请求头。
 *  - Host / CF-Connecting-IP / X-Forwarded-* / Cookie / hop-by-hop 全部删除；
 *  - Authorization 仅按路由决定是否保留（当前仅 /api 保留）；
 *  - 连接头中动态列出的 header 也删除；
 *  - 没有 User-Agent 时补一个合法 UA（GitHub API 要求）。
 */
export function sanitizeRequestHeaders(request, route) {
  const headers = new Headers(request.headers);

  deleteConnectionNamedHeaders(headers);

  for (const name of REQUEST_HEADER_DENYLIST) {
    headers.delete(name);
  }

  // 运行时注入的 Cloudflare / 反向代理链路头不向上游透传。
  const prefixedHeaders = [];
  for (const [name] of headers) {
    if (name.startsWith("cf-") || name.startsWith("x-forwarded-")) {
      prefixedHeaders.push(name);
    }
  }
  for (const name of prefixedHeaders) headers.delete(name);

  if (!route.forwardAuthorization) {
    headers.delete("authorization");
  }

  if (!headers.has("user-agent")) {
    headers.set("user-agent", CONFIG.userAgentFallback);
  }

  return headers;
}

// ============================================================================
// 5. 响应头处理
// ============================================================================

const RESPONSE_HEADER_DENYLIST = new Set([
  ...HOP_BY_HOP_HEADERS,
  // 防止把上游会话写到代理域名；本代理也不支持登录态。
  "set-cookie",
  "set-cookie2",
  "clear-site-data",
  // 这些策略属于 GitHub 的源，不应该约束或影响代理域名/代理嵌入。
  "content-security-policy",
  "content-security-policy-report-only",
  "strict-transport-security",
  "public-key-pins",
  "public-key-pins-report-only",
  "alt-svc",
  "nel",
  "report-to",
  // 防止浏览器通过 Refresh 跳到非白名单地址。
  "refresh",
]);

/**
 * 清理并重写响应头：
 *  - 删除 hop-by-hop、Set-Cookie、CSP/HSTS/Alt-Svc 等；
 *  - Location 重写成入口路径；非白名单目标返回 502，敏感目标返回 403；
 *  - Link 中的每个 URL 只有在能安全映射时才保留，否则删除整个 Link 头。
 *
 * 抛出的 ProxyError 由主入口统一转成短错误响应并记录日志。
 */
export function sanitizeResponseHeaders(upstreamResponse, finalUrl, route) {
  const headers = new Headers(upstreamResponse.headers);

  deleteConnectionNamedHeaders(headers);
  for (const name of RESPONSE_HEADER_DENYLIST) {
    headers.delete(name);
  }

  const location = headers.get("location");
  if (location !== null) {
    let target;
    try {
      target = new URL(location, finalUrl);
    } catch {
      throw new ProxyError("UPSTREAM_REDIRECT_UNSAFE", 502);
    }

    const mapped = mapUpstreamUrlToProxy(target, route);
    if (!mapped) throw new ProxyError("UPSTREAM_REDIRECT_UNSAFE", 502);
    if (mapped.rule) {
      throw new ProxyError("BLACKLISTED", 403, { ruleId: mapped.rule.id });
    }
    headers.set("location", mapped.value);
  }

  const link = headers.get("link");
  if (link !== null) {
    let safe = true;
    const rewritten = link.replace(/<([^>]*)>/g, (match, rawTarget) => {
      if (!safe) return match;
      let target;
      try {
        target = new URL(rawTarget, finalUrl);
      } catch {
        safe = false;
        return match;
      }

      const mapped = mapUpstreamUrlToProxy(target, route);
      if (!mapped || mapped.rule) {
        safe = false;
        return match;
      }
      return `<${mapped.value}>`;
    });

    if (safe) headers.set("link", rewritten);
    else headers.delete("link");
  }

  return headers;
}

/**
 * 带鉴权的 API 响应、带 token 的 raw URL 不能被共享缓存。
 * 当前 Worker 不调用 Cache API；这里改写 Cache-Control 是为了防止
 * 外层 Cache Rules/浏览器错误地长期缓存私有响应。
 */
function applyCacheSafety(headers, request, route, parsedUrl) {
  if (route.forwardAuthorization && request.headers.has("authorization")) {
    headers.set("cache-control", "private, no-store");
  }
  if (route.id === "raw" && parsedUrl.searchParams.has("token")) {
    headers.set("cache-control", "private, no-store");
  }
}

// ============================================================================
// 6. 上游请求、超时与流式响应
// ============================================================================

/** 统一的代理内部错误；response 里只返回通用文案，不返回 message/details。 */
export class ProxyError extends Error {
  constructor(code, status, details = {}) {
    super(code);
    this.name = "ProxyError";
    this.code = code;
    this.status = status;
    this.details = details;
  }
}

function resolveConfig(env) {
  const readInt = (value, fallback, min) => {
    if (value === undefined || value === null || value === "") return fallback;
    const parsed = Number(value);
    if (!Number.isFinite(parsed) || parsed < min) return fallback;
    return Math.floor(parsed);
  };

  return {
    upstreamHeadersTimeoutMs: readInt(
      env?.UPSTREAM_HEADERS_TIMEOUT_MS,
      CONFIG.upstreamHeadersTimeoutMs,
      1,
    ),
    upstreamBodyIdleTimeoutMs: readInt(
      env?.UPSTREAM_BODY_IDLE_TIMEOUT_MS,
      CONFIG.upstreamBodyIdleTimeoutMs,
      1,
    ),
    maxRedirects: readInt(
      env?.MAX_REDIRECTS,
      CONFIG.maxRedirects,
      0,
    ),
  };
}

/**
 * 发一次上游请求，只等待到响应头（不读取响应体）。
 * 超时只覆盖“连接 + 响应头”，不设下载总时长；响应体由流式转发和空闲超时处理。
 */
export async function fetchUpstreamHop(url, init, timeoutMs, requestSignal) {
  const controller = new AbortController();
  let timedOut = false;
  let clientAborted = false;

  const onClientAbort = () => {
    clientAborted = true;
    controller.abort();
  };

  if (requestSignal) {
    if (requestSignal.aborted) {
      clientAborted = true;
      controller.abort();
    } else {
      requestSignal.addEventListener("abort", onClientAbort, { once: true });
    }
  }

  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);

  try {
    return await fetch(url, {
      ...init,
      signal: controller.signal,
      redirect: "manual",
    });
  } catch (error) {
    if (timedOut) {
      throw new ProxyError("UPSTREAM_TIMEOUT", 504, { cause: error });
    }
    if (clientAborted || requestSignal?.aborted) {
      throw new ProxyError("CLIENT_ABORTED", 499, { cause: error });
    }
    throw new ProxyError("UPSTREAM_NETWORK_ERROR", 502, { cause: error });
  } finally {
    clearTimeout(timer);
  }
}

async function cancelResponseBody(response) {
  if (!response.body) return;
  try {
    await response.body.cancel();
  } catch {
    // 已经关闭/已消费的流不需要再次取消。
  }
}

/**
 * 发请求并处理“下载 CDN”重定向。
 *
 * 只有 GET/HEAD 且目标主机在 FOLLOW_REDIRECT_HOSTS 中才在 Worker 内部跟随。
 * 其它重定向原样返回给主入口，由主入口把 Location 改写成入口路径。
 * 跟随跨主机重定向时会移除 Authorization / X-GitHub-OTP，避免泄露令牌。
 */
export async function fetchUpstream(initialUrl, init, options) {
  let currentUrl = initialUrl;
  const headers = new Headers(init.headers);
  let redirects = 0;

  for (;;) {
    const response = await fetchUpstreamHop(
      currentUrl,
      { ...init, headers },
      options.headersTimeoutMs,
      options.requestSignal,
    );

    if (!REDIRECT_STATUS_CODES.has(response.status)) {
      return { response, finalUrl: currentUrl };
    }

    const location = response.headers.get("location");
    if (!location) return { response, finalUrl: currentUrl };

    let target;
    try {
      target = new URL(location, currentUrl);
    } catch {
      return { response, finalUrl: currentUrl };
    }

    const shouldFollow =
      (options.method === "GET" || options.method === "HEAD") &&
      FOLLOW_REDIRECT_HOST_SET.has(target.hostname) &&
      isAllowedUpstreamUrl(target);

    if (!shouldFollow) {
      return { response, finalUrl: currentUrl };
    }

    if (redirects >= options.maxRedirects) {
      await cancelResponseBody(response);
      throw new ProxyError("TOO_MANY_REDIRECTS", 502);
    }

    // 重定向目标也要过黑名单，防止 GitHub 把代理引导到敏感路径。
    const targetRule = matchBlacklistPath(target.pathname);
    if (targetRule) {
      await cancelResponseBody(response);
      throw new ProxyError("BLACKLISTED", 403, { ruleId: targetRule.id });
    }

    await cancelResponseBody(response);

    if (target.hostname !== currentUrl.hostname) {
      headers.delete("authorization");
      headers.delete("x-github-otp");
    }

    currentUrl = target;
    redirects += 1;
  }
}

/**
 * 给响应体加“两次数据块之间的空闲超时”，仍然逐块读取，不缓存完整响应。
 * 调用方只在没有 Content-Encoding 的响应上启用它。
 */
export function wrapBodyWithIdleTimeout(body, idleTimeoutMs, onError) {
  const reader = body.getReader();
  let timer = null;

  return new ReadableStream({
    async pull(controller) {
      let timedOut = false;
      const timeoutPromise = new Promise((_, reject) => {
        timer = setTimeout(() => {
          timedOut = true;
          reject(new ProxyError("UPSTREAM_BODY_IDLE_TIMEOUT", 504));
        }, idleTimeoutMs);
      });

      try {
        const { value, done } = await Promise.race([reader.read(), timeoutPromise]);
        if (timer !== null) {
          clearTimeout(timer);
          timer = null;
        }
        if (done) controller.close();
        else controller.enqueue(value);
      } catch (error) {
        if (timer !== null) {
          clearTimeout(timer);
          timer = null;
        }

        if (timedOut) {
          try {
            await reader.cancel(error);
          } catch {
            // 源流可能已经关闭。
          }
        }

        try {
          onError?.(error);
        } catch {
          // 日志回调失败不能影响流关闭。
        }
        controller.error(error);
      }
    },
    cancel(reason) {
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
      return reader.cancel(reason);
    },
  });
}

// ============================================================================
// 7. 结构化日志与错误响应
// ============================================================================

function createRequestId() {
  try {
    if (globalThis.crypto?.randomUUID) return globalThis.crypto.randomUUID();
  } catch {
    // 继续使用降级实现。
  }
  return `req-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

function truncateForLog(value, max = 512) {
  const text = typeof value === "string" ? value : String(value ?? "");
  return text.slice(0, max);
}

function safeErrorCode(error) {
  const code = error?.code;
  if (typeof code === "string" && /^[A-Z0-9_]{1,64}$/.test(code)) return code;
  const name = error?.name;
  if (typeof name === "string" && /^[A-Za-z0-9_]{1,64}$/.test(name)) return name;
  return "UNKNOWN";
}

/**
 * 注意：这里绝不读取 request.url 或 parsedUrl.search，也不记录 header/body。
 * path 是解析后的 pathname（不含查询串）。因此 ?token=... 不会进入日志。
 */
function logBlacklistHit({ requestId, method, route, path, ruleId }) {
  console.warn(
    JSON.stringify({
      level: "warn",
      event: "github_proxy.blacklist_hit",
      timestamp: new Date().toISOString(),
      requestId,
      method,
      route: route ?? null,
      path: truncateForLog(path),
      ruleId,
    }),
  );
}

function logUpstreamError({
  requestId,
  method,
  route,
  upstreamHost,
  upstreamStatus,
  code,
  durationMs,
  level = "error",
}) {
  const write = level === "warn" ? console.warn : console.error;
  write(
    JSON.stringify({
      level,
      event: "github_proxy.upstream_error",
      timestamp: new Date().toISOString(),
      requestId,
      method,
      route: route ?? null,
      upstreamHost: upstreamHost ?? null,
      upstreamStatus: upstreamStatus ?? null,
      code,
      durationMs,
    }),
  );
}

function errorResponse(status, code, message, requestId, method, extraHeaders = {}) {
  const headers = {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    "x-request-id": requestId,
    ...extraHeaders,
  };

  // HEAD 响应不能带 body。
  const body = method === "HEAD" ? null : JSON.stringify({ error: code, message });
  return new Response(body, { status, headers });
}

// ============================================================================
// 8. 主入口
// ============================================================================

export default {
  async fetch(request, env = {}) {
    const startedAt = Date.now();
    const requestId = createRequestId();
    const method = String(request.method || "GET").toUpperCase();
    let parsedUrl;
    let route = null;
    let logPath = "";

    try {
      try {
        parsedUrl = new URL(request.url);
      } catch {
        return errorResponse(400, "bad_request", "Malformed request URL.", requestId, method);
      }
      logPath = truncateForLog(parsedUrl.pathname);

      const requestPath = normalizePathForMatch(parsedUrl.pathname);
      if (!requestPath) {
        return errorResponse(400, "bad_request", "Malformed request path.", requestId, method);
      }

      // 入口路径先检查一次，保证直接访问 /login、/settings 等路径也返回 403。
      const requestRule = matchBlacklistPath(requestPath);
      if (requestRule) {
        logBlacklistHit({
          requestId,
          method,
          route: null,
          path: logPath,
          ruleId: requestRule.id,
        });
        return errorResponse(
          403,
          "forbidden",
          "Access to this path is not permitted.",
          requestId,
          method,
        );
      }

      if (!ALLOWED_METHOD_SET.has(method)) {
        return errorResponse(
          405,
          "method_not_allowed",
          "Method not allowed.",
          requestId,
          method,
          { allow: ALLOWED_METHODS.join(", ") },
        );
      }

      route = findRoute(parsedUrl.pathname);
      if (!route) {
        return errorResponse(
          404,
          "not_found",
          "No proxy route matches this path.",
          requestId,
          method,
        );
      }

      let upstreamUrl;
      let upstreamPath;

      if (route.catchAll) {
        // `/` 自动兼容：支持直接粘贴完整 GitHub URL，也支持普通无前缀路径。
        const absoluteUrlAuto = resolveAbsoluteUrlAuto(
          parsedUrl.pathname,
          parsedUrl.search,
        );
        if (absoluteUrlAuto?.invalid) {
          return errorResponse(
            404,
            "not_found",
            "No proxy route matches this path.",
            requestId,
            method,
          );
        }
        if (absoluteUrlAuto) {
          route = absoluteUrlAuto.route;
          upstreamUrl = absoluteUrlAuto.upstreamUrl;
          upstreamPath = absoluteUrlAuto.upstreamPath;
        } else {
          ({ upstreamUrl, upstreamPath } = buildUpstreamUrl(
            route,
            parsedUrl.pathname,
            parsedUrl.search,
          ));
        }
      } else {
        ({ upstreamUrl, upstreamPath } = buildUpstreamUrl(
          route,
          parsedUrl.pathname,
          parsedUrl.search,
        ));
      }

      // 去掉入口前缀后，再按上游真实路径检查一次。
      const upstreamPathNormalized = normalizePathForMatch(upstreamPath);
      if (!upstreamPathNormalized) {
        return errorResponse(400, "bad_request", "Malformed request path.", requestId, method);
      }
      const upstreamRule = matchBlacklistPath(upstreamPathNormalized);
      if (upstreamRule) {
        logBlacklistHit({
          requestId,
          method,
          route: route.id,
          path: logPath,
          ruleId: upstreamRule.id,
        });
        return errorResponse(
          403,
          "forbidden",
          "Access to this path is not permitted.",
          requestId,
          method,
        );
      }

      const runtimeConfig = resolveConfig(env);
      const requestHeaders = sanitizeRequestHeaders(request, route);
      const sendsBody = method !== "GET" && method !== "HEAD";
      const upstreamInit = {
        method,
        headers: requestHeaders,
        redirect: "manual",
        body: sendsBody ? request.body : null,
      };

      const { response: upstreamResponse, finalUrl } = await fetchUpstream(
        upstreamUrl,
        upstreamInit,
        {
          method,
          headersTimeoutMs: runtimeConfig.upstreamHeadersTimeoutMs,
          maxRedirects: runtimeConfig.maxRedirects,
          requestSignal: request.signal,
        },
      );

      let responseHeaders;
      try {
        responseHeaders = sanitizeResponseHeaders(upstreamResponse, finalUrl, route);
        applyCacheSafety(responseHeaders, request, route, parsedUrl);
        responseHeaders.set("x-request-id", requestId);
      } catch (error) {
        await cancelResponseBody(upstreamResponse);
        throw error;
      }

      if (upstreamResponse.status >= 400) {
        logUpstreamError({
          requestId,
          method,
          route: route.id,
          upstreamHost: route.upstreamHost,
          upstreamStatus: upstreamResponse.status,
          code: `HTTP_${upstreamResponse.status}`,
          durationMs: Date.now() - startedAt,
          level: upstreamResponse.status >= 500 ? "error" : "warn",
        });
      }

      const noBodyStatus =
        upstreamResponse.status === 204 ||
        upstreamResponse.status === 205 ||
        upstreamResponse.status === 304;

      let body = null;
      if (method === "HEAD" || noBodyStatus) {
        // HEAD/204/205/304 不能携带响应体；如果上游仍给了流，主动释放。
        await cancelResponseBody(upstreamResponse);
      } else if (upstreamResponse.body) {
        if (upstreamResponse.headers.has("content-encoding")) {
          // 有压缩编码时让 Workers 做原生透传/重压缩，避免二次编码。
          body = upstreamResponse.body;
        } else {
          body = wrapBodyWithIdleTimeout(
            upstreamResponse.body,
            runtimeConfig.upstreamBodyIdleTimeoutMs,
            (error) => {
              if (request.signal?.aborted) return;
              logUpstreamError({
                requestId,
                method,
                route: route.id,
                upstreamHost: route.upstreamHost,
                upstreamStatus: upstreamResponse.status,
                code: safeErrorCode(error),
                durationMs: Date.now() - startedAt,
              });
            },
          );
        }
      }

      return new Response(body, {
        status: upstreamResponse.status,
        statusText: upstreamResponse.statusText,
        headers: responseHeaders,
      });
    } catch (error) {
      if (error instanceof ProxyError) {
        if (error.code === "CLIENT_ABORTED") {
          return errorResponse(499, "client_closed", "Client closed request.", requestId, method);
        }

        if (error.code === "BLACKLISTED") {
          logBlacklistHit({
            requestId,
            method,
            route: route?.id ?? null,
            path: logPath,
            ruleId: error.details?.ruleId ?? "unknown",
          });
          return errorResponse(
            403,
            "forbidden",
            "Access to this path is not permitted.",
            requestId,
            method,
          );
        }

        logUpstreamError({
          requestId,
          method,
          route: route?.id ?? null,
          upstreamHost: route?.upstreamHost ?? null,
          upstreamStatus: error.details?.upstreamStatus ?? null,
          code: error.code,
          durationMs: Date.now() - startedAt,
        });

        if (error.status === 504) {
          return errorResponse(
            504,
            "upstream_timeout",
            "Upstream request timed out.",
            requestId,
            method,
          );
        }
        return errorResponse(
          502,
          "bad_gateway",
          "Upstream request failed.",
          requestId,
          method,
        );
      }

      console.error(
        JSON.stringify({
          level: "error",
          event: "github_proxy.internal_error",
          timestamp: new Date().toISOString(),
          requestId,
          method,
          route: route?.id ?? null,
          code: safeErrorCode(error),
          durationMs: Date.now() - startedAt,
        }),
      );

      return errorResponse(
        500,
        "internal_error",
        "Internal proxy error.",
        requestId,
        method,
      );
    }
  },
};

// 导出工厂/辅助函数方便单元测试与二次开发；这些命名导出不影响 Worker 入口。
export { resolveConfig };
