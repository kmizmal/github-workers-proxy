# Cloudflare Workers GitHub 反向代理

一个零外部依赖的 Cloudflare Workers（JavaScript / ES Module）反向代理，用同一个 Worker 入口代理 GitHub 的：

- 仓库页面（`github.com`）
- Raw 文件（`raw.githubusercontent.com`）
- REST API（`api.github.com`）
- Release / archive 下载（`github.com` + 下载 CDN）
- 静态资源（`github.githubassets.com`）
- `/` 自动兼容入口（无前缀路径回退 `github.com`，并识别完整的 GitHub URL 路径）

同时实现敏感路径与仓库级黑名单、固定上游白名单、请求/响应头清洗、超时、流式转发和结构化日志。

> 这不是 GitHub 官方组件。登录、会话、账号设置等路径有意不支持；需要登录的私有内容请用 API token 或 raw 的签名 `token` 查询参数。

## 文件

| 文件 | 作用 |
| --- | --- |
| [`src/index.js`](./src/index.js) | 完整 Worker 脚本，可直接部署 |
| [`wrangler.toml`](./wrangler.toml) | Wrangler 配置（`compatibility_date = 2026-12-01`） |
| [`test/worker.test.mjs`](./test/worker.test.mjs) | Node 内置测试运行器的单元测试，不需要网络 |
| [`package.json`](./package.json) | 测试 / 本地开发 / 部署脚本 |
| [`.github/workflows/deploy.yml`](./.github/workflows/deploy.yml) | GitHub Actions：自动部署到 Cloudflare Workers |
| [`LICENSE`](./LICENSE) | GNU General Public License v3.0（GPL-3.0-only） |

## 部署

要求 Node.js 22+（仅 Wrangler/测试需要）和 Cloudflare 账号。

```bash
cd github-workers-proxy
npm install
npx wrangler login
npx wrangler deploy
```

部署完成后会得到类似 `https://github-workers-proxy.<你的子域>.workers.dev` 的地址。后续验证使用：

```bash
export WORKER="https://github-workers-proxy.<你的子域>.workers.dev"
```

也可以把 `src/index.js` 直接粘贴到 Cloudflare 控制台的 Worker 在线编辑器；脚本是自包含的，命名导出不影响部署入口。

`wrangler.toml` 已经包含：

```toml
compatibility_date = "2026-12-01"
workers_dev = true
```

`request.signal` 的客户端断开事件需要 compatibility date ≥ 2026-11-17；本项目使用 2026-12-01。若你的账号需要自定义域名，取消 `wrangler.toml` 中 `routes` 的注释并替换域名。

可选环境变量（写在 `[vars]` 或控制台 Settings → Variables）：

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `UPSTREAM_HEADERS_TIMEOUT_MS` | `15000` | 发起上游请求到收到响应头的最长等待时间 |
| `UPSTREAM_BODY_IDLE_TIMEOUT_MS` | `30000` | 响应体相邻数据块之间的最长空闲时间 |
| `MAX_REDIRECTS` | `3` | Worker 内部最多跟随几次下载 CDN 重定向 |

### GitHub Actions 自动部署

[`.github/workflows/deploy.yml`](./.github/workflows/deploy.yml) 在 `push` 到 `main` 或手动触发时，使用 [`cloudflare/wrangler-action@v4`](https://github.com/cloudflare/wrangler-action) 执行 `wrangler deploy`。

需要在 GitHub 仓库的 **Settings → Secrets and variables → Actions** 添加两个 Repository secrets：

| Secret | 说明 |
| --- | --- |
| `CLOUDFLARE_API_TOKEN` | Cloudflare API Token；至少需要 Workers 产品范围 **Editor** 权限（旧称 Workers Scripts:Edit）；自定义域名/路由另需 Zone 的 **Workers Routes:Write** 权限 |
| `CLOUDFLARE_ACCOUNT_ID` | Cloudflare 账号的 Account ID |

可直接使用 Cloudflare 的 **Edit Cloudflare Workers** Token 模板。权限说明见 [Cloudflare Workers CI/CD 文档](https://developers.cloudflare.com/workers/ci-cd/external-cicd/github-actions/)。

也可以用 `gh` 设置（命令会交互式提示输入值，不要把值写进命令行历史）：

```bash
gh secret set CLOUDFLARE_API_TOKEN --repo kmizmal/github-workers-proxy
gh secret set CLOUDFLARE_ACCOUNT_ID --repo kmizmal/github-workers-proxy
```

配置完成后推送 `main` 即会自动部署；也可以在仓库 **Actions → Deploy to Cloudflare Workers → Run workflow** 手动执行。Token 只通过 GitHub Secret 注入，不会进入仓库文件或日志。

## 路由与重写

路由表集中在 `src/index.js` 的 `ROUTES`：

| 入口前缀 | 上游域名 | 路径重写 | 鉴权头 | 缓存策略 |
| --- | --- | --- | --- | --- |
| `/raw/*` | `raw.githubusercontent.com` | 去掉 `/raw` 前缀：`/raw/{owner}/{repo}/{ref}/{path}` → `/{owner}/{repo}/{ref}/{path}` | **不转发** `Authorization`；`?token=...` 原样保留 | 公开内容可遵循上游缓存；出现 `token` 查询参数时强制 `private, no-store` |
| `/api/*` | `api.github.com` | 去掉 `/api` 前缀：`/api/repos/...` → `/repos/...` | **转发** `Authorization`；转发 `X-GitHub-Api-Version`、`Accept` 等 | 未鉴权公共响应可按上游缓存；请求带 `Authorization` 时强制 `private, no-store` |
| `/github/*` | `github.com` | 去掉 `/github` 前缀 | **不转发** | 按 GitHub 上游 `Cache-Control`；Worker 不主动写缓存 |
| `/release/*` | `github.com` | 去掉 `/release` 前缀：`/release/{owner}/{repo}/releases/download/...` → `/{owner}/{repo}/releases/download/...` | **不转发** | 公开 Release 资产允许缓存；本实现只做流式转发，不调用 Cache API |
| `/assets/*` | `github.githubassets.com` | 去掉 `/assets` 前缀 | **不转发** | 静态资源允许缓存，遵循上游头 |
| `/`（自动兼容） | 默认 `github.com`；完整 GitHub URL 路径可自动识别 `raw` / `api` / `assets` 对应主机 | 显式前缀未命中时保留原路径；完整 GitHub URL 形式取 URL 中的路径 | 普通回退不转发；完整 API URL 沿用 `/api` 策略 | 跟随所选上游；完整 API/raw 沿用对应策略 |

说明：

- `/assets/...` 是统一入口前缀；GitHub 上游的静态资源路径本身通常也以 `/assets/` 开头，所以实际请求会呈现为 `/assets/assets/{file}`。例如入口 `/assets/favicons/favicon.svg` 对应 `github.githubassets.com/favicons/favicon.svg`。
- `/release` 是 `github.com` 的语义别名。它和 `/github` 的区别在于专门面向 Release/下载路径，并对 `codeload.github.com`、`release-assets.githubusercontent.com`、`objects.githubusercontent.com`、`media.githubusercontent.com` 的 3xx 下载重定向在 Worker 内跟随。
- 下载路径也可以直接走 `/github/{owner}/{repo}/releases/download/...` 或 `/github/{owner}/{repo}/archive/...`；Worker 同样会跟随上述白名单 CDN 重定向。
- 私有 Release 资产：使用 `/api/repos/{owner}/{repo}/releases/assets/{asset_id}`，带 `Authorization` 和 `Accept: application/octet-stream`。从 API 302 到下载 CDN 时，Worker 会移除 `Authorization` 后继续流式下载（[GitHub release assets 文档](https://docs.github.com/en/rest/releases/assets)）。
- 私有仓库的 raw：优先使用 GitHub 支持的短时 `?token=...` raw URL；也可以走 `/api/repos/{owner}/{repo}/contents/{path}` 并带 API token（[GitHub contents API](https://docs.github.com/en/rest/repos/contents)）。
- **自动兼容**：
  - 根路径 `/` → `https://github.com/`。
  - 未匹配任何显式前缀的路径（例如 `/cloudflare/workers-sdk`）保留原路径转发到 `github.com`，因此原 GitHub 页面 URL 可以直接把域名换成 Worker 地址。
  - 入口路径本身是完整 GitHub URL 时（例如 `/https://raw.githubusercontent.com/...`、`/https://api.github.com/...`、`/https://github.githubassets.com/...`、`/https://github.com/...`）会按主机自动映射到对应策略；完整 API URL 沿用 `/api` 的 `Authorization` 转发，完整 raw URL 沿用 `/raw` 的 token/不转发 Authorization 策略。
  - 完整 URL 形式只接受 `ROUTES` 中显式主路由的主机（`github.com`、`raw.githubusercontent.com`、`api.github.com`、`github.githubassets.com`）；其他主机（包括 `evil.example`）返回 `404`，不会发起上游请求。
  - 自动兼容路由不会覆盖显式前缀；`/raw`、`/api`、`/github`、`/release`、`/assets` 始终优先。

### 路径优先级与回退规则

1. **黑名单优先**：先检查入口完整路径，再在路由解析后检查去掉前缀的真实上游路径。命中立即 `403`，不发起上游请求。
2. **最长显式前缀优先**：以路径段边界匹配，`/github` 匹配 `/github` 和 `/github/...`，不匹配 `/githubfoo`。即使路由数组顺序变化，也是最长前缀胜出；`/githubfoo` 会落到自动兼容路由，而不是 `/github`。
3. **自动兼容回退**：显式前缀全部不匹配时使用 `/` 的 catch-all 路由。普通路径保留原路径转发到 `github.com`；根路径 `/` → `github.com/`。
4. **完整 URL 自动兼容**：入口路径以 `http(s)://` 开头时，按 URL 主机映射到主路由；非白名单主机直接 `404`。完整 API/raw URL 分别沿用 `/api`、`/raw` 的策略。
5. 不存在 `?url=`、`?upstream=` 之类的上游选择参数；上游主机只来自 `ROUTES` 白名单。
6. `github.com` 同时出现在 `/github` 与 `/release` 两个入口时，重定向重写会优先沿用当前入口的前缀；自动兼容路径则保持无前缀路径。

### 方法与查询串

- 允许：`GET`、`HEAD`、`POST`、`PUT`、`PATCH`、`DELETE`、`OPTIONS`；其他方法返回 `405` 并带 `Allow`。
- 请求体直接以 `request.body` 流式转发，不读取完整 body。
- `url.search` 原样追加到上游 URL，不经过 `URLSearchParams` 重新排序或重编码；`?token=...`、`?ref=...`、`?per_page=1` 都会保留。
- 查询串**从不写入日志**。唯一读取查询参数名的地方是：raw 路径存在 `token` 时禁止缓存。

## 敏感路径与仓库黑名单

### 路径规则

规则集中在 `src/index.js` 的 `BLACKLIST_RULES`，支持三类：

| 类型 | 配置位置 | 语义 | 示例 |
| --- | --- | --- | --- |
| 精确 | `exact` | 规范化后完整相等 | `/login`、`/logout`、`/session`、`/.git/config`、`/.env` |
| 前缀 | `prefix` | 等于规则或后面接 `/` | `/settings`、`/account`、`/signup`、`/password_reset` |
| 通配符 | `wildcard` | `*` 匹配一个路径段，`**` 匹配零个或多个路径段 | `/organizations/*/settings`、`/repos/*/*/keys`、`/**/id_rsa` |

匹配顺序固定为 **exact → prefix → wildcard**；同类内按配置顺序，先命中者为最终规则。

规则可以带 `routes: ["api"]`。这类规则只会在解析出 `/api` 路由后的上游路径检查阶段生效，用于只存在于 `api.github.com` 的账户/凭证端点；入口路径检查时会跳过。对当前路由不适用的规则会被跳过，不改变适用规则的匹配顺序。

**对初始要求的审计结果**：`/login`、`/logout`、`/session`、`/settings`、`/account`、`/organizations/*/settings`、`/repos/*/*/settings`、`/repos/*/*/keys`、`/repos/*/*/hooks`、`/.git/config`、`/.env`、`/.ssh/*` 均已覆盖。本次又补齐了：

- 认证/注册流程：`/sessions`、`/signup`、`/password_reset`、`/join`、`/account_verifications`；账号页 `/notifications`、`/codespaces`
- 组织/企业：`/orgs/*/people`、`/orgs/*/sso`、`/orgs/*/teams`、`/orgs/*/invitations`、`/orgs/*/settings`、`/enterprises/*/settings` 及其子路径
- 仓库/组织管理 API（仅 `/api` 路由）：Actions secrets/runners/permissions、Environment secrets、Collaborators、Invitations、Teams、Branch protection、Rulesets、Transfer、Org hooks/installations
- 账户/凭证 API（仅 `/api` 路由）：`/user/keys`、`/user/emails`、`/user/ssh_signing_keys`、`/user/gpg_keys`、`/user/installations`、`/user/migrations`、`/user/social_accounts`、`/user/docker/credentials`、`/user/codespaces/secrets`、`/app/installations`、`/authorizations`、`/applications/grants`
- 宽松命名空间（仅 `/api` 路由，按“宁错杀不放过”整段拦截）：`/user`、`/app`、`/installation`、`/applications`、`/authorizations`、`/graphql`、`/repositories`、`/gists`、`/enterprises`、`/scim`、`/staff`、`/admin`、`/search/code`；仓库/组织的 `actions`、`dependabot`、`codespaces`、`environments`、`pages`、`members`、`teams`、`invitations`、`personal-access-token-grants`、`audit-log`、`credential-authorizations` 等命名空间。`/api/graphql` 与数字 ID 的 `/api/repositories/*` 是仓库黑名单的已知绕过面，因此整段关闭。
- 任意层级的敏感目录/文件：`/**/.git`、`/**/.git/**`、`/**/.gnupg`、`/**/.gnupg/**`、`/**/.git-credentials`、`/**/.netrc`、`/**/.pypirc`、`/**/.npmrc`、`/**/.aws/credentials`、`/**/.aws/config`、`/**/.kube/config`、`/**/.docker/config.json`、`/**/id_rsa`、`/**/id_dsa`、`/**/id_ecdsa`、`/**/id_ed25519`、`/**/wp-config.php`、`/**/.env.local`、`/**/.env.production`、`/**/.env.production.local`、`/**/.env.development.local`、`/**/.env.staging.local`、`/**/.env.test.local`、`/**/.envrc`。`.env.example`、`.env.sample`、`.gitignore`、`id_rsa.pub` 不会被拦截。

实现细节：

- 匹配前会做路径规范化：最多 3 次百分号解码、反斜杠转斜杠、合并重复 `/`、移除 `.`/`..`、去尾斜杠、转小写。`/github/%6cogin`、`/LOGIN`、`//settings//keys` 也会命中。
- 黑名单检查的是**路径**，不是查询串；`/login?return_to=...` 同样 `403`。
- 命中响应为：

```json
{"error":"forbidden","message":"Access to this path is not permitted."}
```

状态码 `403`，`Cache-Control: no-store`，不包含规则 id/pattern 或任何内部细节。规则 id 只写内部结构化日志。

- 上游重定向落到黑名单时同样返回 `403`（例如 GitHub 把私有页面 302 到 `/login`）。
- 增加/删除路径规则只改 `BLACKLIST_RULES`，不需要碰请求处理逻辑。完整名单以 `src/index.js` 为准。

### 仓库级黑名单

仓库级名单由 `src/index.js` 的两部分组成，均按“宁错杀不放过”配置：

- `BLOCKED_REPOSITORIES`：15 个精确 `owner/repo`，包括 `ytisf/theZoo`、`Endermanch/MalwareDatabase`、`0xDanielLopez/phishing_kits`、`M4cs/BlackEye-Python`、`RamadhanAmizudin/malware`、`fabrimagic72/malware-samples`、`jstrosch/malware-samples`、`ashishb/android-malware`、`Da2dalus/The-MALWARE-Repo`、`InQuest/malware-samples`、`HynekPetrak/javascript-malware-collection`、`cryptwareapps/Malware-Database`、`funtimes-ninja/malware`、`inc0d3/malware`、`gentilkiwi/mimikatz`。
- `BLOCKED_REPOSITORY_PATTERNS`：宽松关键词，匹配完整 `owner/repo`（含 owner 或 repo 任一段的任意位置），当前包含 `malware`、`phish`、`stealer`、`ransom`、`botnet`、`ddos`、`keylogger`、`rootkit`、`trojan`、`spyware`、`backdoor`、`dropper`、`grabber`、`wiper`、`cryptominer`、`xmrig`、`crack`、`keygen`、`warez`、`piracy`、`pirated`、`nulled`、`combolist`、`credential-dump`、`password-dump`、`exploit`、`shellcode`、`hacktool`、`bruteforce`、`brute-force`、`mailbomb`、`stresser`、`booter`、`csam`、`doxx`、`0day`、`mimikatz`、`carding`。

这会故意命中安全研究、攻防工具和带关键词的示例仓库（例如 `security/malware-analysis`、`x/Phishing-Kit`），不是对仓库作者的法律认定；如果只想用精确名单，清空 `BLOCKED_REPOSITORY_PATTERNS` 即可。实际收到 abuse 报告后，在两个数组里增删即可。

- 精确列表先于关键词模式；同一仓库命中多条规则时日志记录第一个命中的 `ruleId`。
- 匹配大小写不敏感，`.git` 后缀归一到同一仓库；精确条目不会按前缀命中，所以 `ytisf/theZoo-extra` 不会被精确条目拦截。
- 仓库页、Raw、API、Release 与 `/` 自动兼容路径都会检查；重定向目标也会再次检查。
- 命中后同样返回通用 `403`、不泄露名单；内部日志使用 `github_proxy.blacklist_hit`，`ruleId` 以 `repo.` 或 `repo-pattern.` 开头，查询串仍不写入日志。
- 仓库提取规则：`api.github.com` 使用 `/repos/{owner}/{repo}`；`github.com`、`raw.githubusercontent.com`、`codeload.github.com`、`media.githubusercontent.com` 使用路径前两段 `/{owner}/{repo}`。
- 为防绕过，`/api/graphql`、`/api/repositories/*`、`/api/search/code` 已整段拦截；因此响应头 `Link` 若指向 `/repositories/{id}` 会被移除，这类数字 ID 的 API 不再代理。

## 请求头与响应头

### 发往上游前

以下请求头会被移除（`Connection` 头中动态列出的 header 也会被移除）：

- `Host`：由 Worker 运行时按上游 URL 重新生成。
- `CF-*`：例如 `CF-Connecting-IP`、`CF-RAY`、`CF-Visitor`、`CF-IPCountry`。
- `X-Forwarded-*`、`Forwarded`、`Via`、`CDN-Loop`、`X-Real-IP`、`True-Client-IP`、`Client-IP`、`X-Client-IP`、`X-Cluster-Client-IP`、`X-Original-Forwarded-For`。
- Hop-by-hop：`Connection`、`Keep-Alive`、`Proxy-Authenticate`、`Proxy-Authorization`、`Proxy-Connection`、`TE`、`Trailer`、`Transfer-Encoding`、`Upgrade`。
- `Cookie`、`Cookie2`：本代理不支持登录态，永远不转发。
- `Content-Length`：转发流式 body 时由运行时重新计算。
- `Accept-Encoding`：由 Workers 运行时自动协商压缩，避免 Content-Encoding 语义错配。
- `Expect`、`X-HTTP-Method-Override`、`X-Method-Override`、`X-Original-URL`、`X-Rewrite-URL`：避免绕过方法限制或改变目标 URL。
- `Sec-WebSocket-*`：本代理不代理 WebSocket。

`Authorization`：

- `/api/*`：保留并转发。
- `/raw/*`、`/github/*`、`/release/*`、`/assets/*`：删除。

其他常用头（`Accept`、`Content-Type`、`Range`、`If-None-Match`、`X-GitHub-Api-Version` 等）保留。`User-Agent` 原样转发；缺失时补 `github-workers-proxy/1.0`（GitHub API 要求 User-Agent）。跟随跨主机重定向时还会额外删除 `Authorization` 和 `X-GitHub-OTP`。

### 上游响应返回前

会移除：

- `Set-Cookie`、`Set-Cookie2`、`Clear-Site-Data`
- `Content-Security-Policy`、`Content-Security-Policy-Report-Only`
- `Strict-Transport-Security`、`Public-Key-Pins`、`Public-Key-Pins-Report-Only`
- `Alt-Svc`、`NEL`、`Report-To`、`Refresh`
- Hop-by-hop 及 `Connection` 中命名的 header

会重写：

- `Location`：如果目标主机在白名单且有入口映射，则改写为入口路径（保留查询串和 `#fragment`），例如：
  - `https://raw.githubusercontent.com/owner/repo/main/README.md?x=1` → `/raw/owner/repo/main/README.md?x=1`
  - `https://github.com/owner/repo` → `/github/owner/repo`
- `Link`：逐个重写 `<...>` 中的 URL，使 API 分页等仍走本 Worker；只要有一个 URL 无法安全映射，就删除整个 `Link` 头（避免把客户端送回未代理的上游）。

安全拒绝：

- 重定向目标主机不在白名单、含用户信息、非 HTTPS 或带非默认端口 → `502`，不返回原始 `Location`。
- 重定向目标是敏感路径 → `403`。
- 响应 `Content-Security-Policy` 被移除是为了不把 GitHub 的源策略错误地套到代理域名；`Set-Cookie` 被移除是为了不让 GitHub 会话落到代理域名。

保留的头包括 `Content-Type`、`Content-Encoding`、`Content-Length`、`Content-Range`、`Content-Disposition`、`ETag`、`Last-Modified`、`Accept-Ranges`、CORS 头、GitHub 限流头、`X-GitHub-Request-Id` 等。

> 注意：本代理**不改写 HTML 正文**。返回的仓库页面内仍可能有指向 `https://github.com/...` / `https://github.githubassets.com/...` 的绝对链接；浏览器从返回 HTML 继续点击会直接去 GitHub。要完整在代理域名内浏览页面，需要额外的 HTML 重写，这不在本实现范围内。

## 安全与稳定性设计

### 开放代理防护

- 上游只可能是 `ALLOWED_UPSTREAM_HOSTS`：
  - 主路由：`raw.githubusercontent.com`、`api.github.com`、`github.com`、`github.githubassets.com`
  - 下载 CDN：`codeload.github.com`、`objects.githubusercontent.com`、`release-assets.githubusercontent.com`、`media.githubusercontent.com`
- 上游 URL 只用 `route.upstreamHost` 拼接，绝不使用 `?url=`、`Host` 或任何用户参数。
- 路径以 `//host` 开头时也仍然使用固定上游；`new URL(...)` 拼接后会再次断言 `upstreamUrl.hostname === route.upstreamHost`。
- 重定向会验证协议、主机、端口、凭据，只跟随下载 CDN；下载 CDN 也必须在白名单中。
- 本实现自身不提供调用方认证。部署在公网时，建议再加 Cloudflare Access、WAF Rate Limiting 或自己的鉴权层，避免被匿名滥用 GitHub 配额。

### 超时

- **上游响应头超时**：`UPSTREAM_HEADERS_TIMEOUT_MS` 默认 15 秒。使用 `AbortController`；超时返回 `504` 并记录结构化错误日志。
- **上游响应体空闲超时**：`UPSTREAM_BODY_IDLE_TIMEOUT_MS` 默认 30 秒。对没有 `Content-Encoding` 的响应逐块 `pull` 时计时；上游卡住会中止流并记录日志。响应头已发出后无法再改 HTTP 状态码，客户端会看到截断的流。
- **压缩响应**：带 `Content-Encoding` 的响应不被拆包，以保留 Workers 原生透传/重压缩行为，因此不做 body idle 包装；仍受响应头超时和客户端断开信号约束。
- **客户端断开**：通过 `request.signal` 传播 Abort；需要 compatibility date ≥ 2026-11-17。
- **不设下载总时长**：大文件允许持续流式传输，只限制响应头等待和块间空闲，避免正常大文件被总时长误杀。
- 内部最多跟随 `MAX_REDIRECTS`（默认 3）次下载 CDN 重定向；超限返回 `502`。

### 流式转发

- 请求体：直接传 `request.body` 给 `fetch`，不调用 `.text()`/`.arrayBuffer()`。
- 响应体：有压缩编码时直接返回上游 `response.body`；无压缩时通过逐块 `ReadableStream` 包装以具备空闲超时，仍不缓存完整文件。
- 大文件下载不写入 Cache API、不拼接字符串、不整体读取。
- `HEAD`、`204`、`205`、`304` 不返回 body。

### 结构化日志

黑名单命中（`warn`）：

```json
{"level":"warn","event":"github_proxy.blacklist_hit","timestamp":"...","requestId":"...","method":"GET","route":"github","path":"/github/login","ruleId":"auth.login"}
```

上游 4xx（`warn`）以及 5xx、网络错误、超时、流错误（`error`）：

```json
{"level":"error","event":"github_proxy.upstream_error","timestamp":"...","requestId":"...","method":"GET","route":"api","upstreamHost":"api.github.com","upstreamStatus":503,"code":"HTTP_503","durationMs":123}
```

规则：

- 从不在日志里写 `request.url`、查询串、`token`、header 值或 body。
- `path` 是解析后的 `pathname`，不含 `?query`。
- 不把底层异常 `message` 写进日志（可能内含 URL）；只写经过白名单校验的错误码/错误名。
- 规则 id 只出现在内部日志，不返回给客户端。

## 配置入口

所有可调项都在 `src/index.js`：

- `CONFIG`：默认超时、重定向次数、默认 User-Agent。
- `ROUTES`：新增服务前缀时只需在这里加一项，并从 `findRoute`/`buildUpstreamUrl` 自动生效；主机白名单由 `ROUTES` + `FOLLOW_REDIRECT_HOSTS` 派生。
- `FOLLOW_REDIRECT_HOSTS`：仅 GET/HEAD 下载重定向跟随白名单。
- `BLACKLIST_RULES`：exact / prefix / wildcard 三类路径黑名单规则；部分规则带 `routes: ["api"]`，只在 `/api` 的上游路径检查阶段生效。
- `API_ROUTE_SCOPE`、`API_SENSITIVE_PATH_RULES`：仅 `/api` 生效的更细规则清单。
- `BLOCKED_REPOSITORIES`、`BLOCKED_REPOSITORY_PATTERNS`：仓库级精确名单与宽松关键词模式。
- `REQUEST_HEADER_DENYLIST`、`RESPONSE_HEADER_DENYLIST`：头清洗列表。

测试：

```bash
npm test
npm run check
```

### 已知边界

- 登录、Cookie 会话、账号/仓库设置、Deploy keys、Webhooks 等路径被黑名单拦截或有意识地不转发登录态。
- 按“宁错杀不放过”的宽松策略，`/api/user/**`、`/api/graphql`、`/api/repositories/**`、`/api/gists`、仓库/组织 Actions 与 Dependabot 等命名空间整段不可用；依赖这些 API 的客户端会收到 `403`。仓库关键词模式也会拦截安全研究和攻防工具仓库。
- 仓库黑名单按路径中的 `owner/repo` 判断；`/api/graphql` 和数字仓库 ID 的 `/api/repositories/*` 可绕过该判断，所以已被整段拦截。正常 API 响应若带 `/repositories/{id}` 的 `Link` 头，该 `Link` 会被移除。
- 不支持 GitHub uploads host（`uploads.github.com`）；需要发布 Release 资产时可在本地用 API token 直接走 `api.github.com`。
- 不代理 WebSocket。
- 不主动写 Cloudflare Cache API；缓存栏表示“是否允许上游/外层缓存遵循缓存头”。
- HTML 不做正文重写；见上面的链接说明。
- 自动兼容的完整 URL 只识别带 `http(s)://` 且主机为四个显式主路由之一的路径；不带协议的主机形式（如 `/api.github.com/...`）会按 `github.com` 普通路径处理，CDN 下载主机也不会作为完整 URL 自动入口。
- 下载重定向主机如 GitHub 后续更改，需要维护 `FOLLOW_REDIRECT_HOSTS`。

## curl 验证

下面每条命令都假设：

```bash
export WORKER="https://github-workers-proxy.<你的子域>.workers.dev"
```

### 1. 正常仓库页面 + 响应头清洗

```bash
curl -sS -D /tmp/gh-repo.headers -o /tmp/gh-repo.html \
  -w 'HTTP %{http_code} %{content_type}\n' \
  "$WORKER/github/cloudflare/workers-sdk"
grep -q 'cloudflare/workers-sdk' /tmp/gh-repo.html && echo 'body: contains repo path'
grep -Ei '^(set-cookie|content-security-policy):' /tmp/gh-repo.headers \
  && echo 'unexpected Set-Cookie/CSP found' || echo 'Set-Cookie/CSP: absent'
```

预期：`HTTP 200 text/html; charset=utf-8`；body 含 `cloudflare/workers-sdk`；`Set-Cookie` 与 `Content-Security-Policy` 均不出现。

### 2. Raw 文件代理

```bash
curl -sS -o /tmp/gh-readme.md -w 'HTTP %{http_code} %{content_type}\n' \
  "$WORKER/raw/cloudflare/workers-sdk/main/README.md?ref=main"
head -c 120 /tmp/gh-readme.md; echo
```

预期：`HTTP 200 text/plain; charset=utf-8`；upstream 为 `raw.githubusercontent.com`；`?ref=main` 保留。

### 3. API 代理

```bash
curl -sS -o /tmp/gh-api.json -w 'HTTP %{http_code} %{content_type}\n' \
  -H 'Accept: application/vnd.github+json' \
  "$WORKER/api/repos/cloudflare/workers-sdk"
python3 -c 'import json; d=json.load(open("/tmp/gh-api.json")); print(d["full_name"])'
```

预期：`HTTP 200 application/json; charset=utf-8`；输出 `cloudflare/workers-sdk`。仓库元数据来自 `api.github.com`。

### 4. 查询参数保留

```bash
curl -sS -o /tmp/gh-commits.json -w 'HTTP %{http_code}\n' \
  "$WORKER/api/repos/cloudflare/workers-sdk/commits?per_page=1"
python3 -c 'import json; d=json.load(open("/tmp/gh-commits.json")); assert isinstance(d, list) and len(d) == 1; print("commits:", len(d))'
```

预期：`HTTP 200`；输出 `commits: 1`。如果代理丢弃了 `per_page=1`，GitHub 默认返回大量提交，断言会失败。

### 5. POST 方法转发

```bash
curl -sS -o /tmp/gh-markdown.html -w 'HTTP %{http_code} %{content_type}\n' \
  -X POST \
  -H 'Accept: application/vnd.github+json' \
  -H 'Content-Type: application/json' \
  -d '{"text":"# hello from worker"}' \
  "$WORKER/api/markdown"
grep -q 'hello from worker' /tmp/gh-markdown.html && echo 'POST body forwarded'
```

预期：`HTTP 200 text/html; charset=utf-8`；body 含 `# hello from worker` 对应的渲染结果，输出 `POST body forwarded`。该方法不需要 token。

### 6. 黑名单拦截：登录路径

```bash
curl -sS -i "$WORKER/github/login?return_to=https%3A%2F%2Fexample.com"
```

预期：`403`；`Content-Type: application/json`；body 为 `{"error":"forbidden","message":"Access to this path is not permitted."}`；没有 `Location`，不泄露规则。

再验证 API 的敏感子路径：

```bash
curl -sS -o /dev/null -w 'HTTP %{http_code}\n' \
  "$WORKER/api/repos/octocat/Hello-World/keys"
```

预期：`HTTP 403`。上游路径 `/repos/octocat/Hello-World/keys` 命中黑名单，请求不会到达 `api.github.com`。

### 7. 非白名单上游拒绝

```bash
curl -sS -i "$WORKER/https://evil.example/steal?url=https%3A%2F%2Fevil.example"
```

预期：`404`；body 为 `{"error":"not_found","message":"No proxy route matches this path."}`；不会向 `evil.example` 发起请求。只有显式主路由允许的 GitHub 主机能被完整 URL 自动兼容识别。

`/?url=https://evil.example` 不会选择上游，查询串只会原样转给 `github.com` 根页面（返回 GitHub 首页），因此不会请求 `evil.example`。本实现没有用查询参数选择上游的机制。

### 8. 大文件流式下载

```bash
curl -sS -N --limit-rate 1m --max-time 120 -o /dev/null \
  -w 'HTTP %{http_code} type=%{content_type} bytes=%{size_download} ttfb=%{time_starttransfer}s total=%{time_total}s\n' \
  "$WORKER/release/cli/cli/releases/download/v2.63.2/gh_2.63.2_linux_amd64.tar.gz"
```

预期：`HTTP 200`、`application/octet-stream`、`bytes=13069957`（当前文件大小）；由于 `--limit-rate 1m` 故意压慢客户端，`ttfb` 明显小于 `total`，说明响应头先到、body 流式传输。该路径会先在 Worker 内跟随 GitHub 到 `release-assets.githubusercontent.com` 的 302，再转发最终文件。

### 9. HEAD 转发

```bash
curl -sSI "$WORKER/github/cloudflare/workers-sdk" | sed -n '1,8p'
```

预期：`HTTP 200`；`content-type: text/html`；无响应体；`X-Request-Id` 存在。

### 10. Location 重写

```bash
curl -sS -D - -o /dev/null \
  "$WORKER/github/cloudflare/workers-sdk/raw/main/README.md" \
  | sed -n '1p;/^location:/Ip'
```

预期：`302`，且 `location: /raw/cloudflare/workers-sdk/main/README.md`。如果直接把 GitHub 的原始 `Location` 透传，会看到 `https://raw.githubusercontent.com/...`，那不是预期结果。

### 11. token 查询参数保留（负向验证）

```bash
curl -sS -o /dev/null -w 'HTTP %{http_code}\n' \
  "$WORKER/raw/cloudflare/workers-sdk/main/README.md?token=invalid"
```

预期：`HTTP 404`。GitHub 的 raw 服务会验证 `token` 参数；无效 token 返回 404，而同一 URL 去掉 `?token=` 返回 200。这证明 `?token=invalid` 没有被代理丢弃。不要把真实 token 写进 shell 历史。

### 12. 静态资源代理

```bash
curl -sS -o /dev/null -w 'HTTP %{http_code} %{content_type}\n' \
  "$WORKER/assets/favicons/favicon.svg"
```

预期：`HTTP 200 image/svg+xml`。该入口映射到 `https://github.githubassets.com/favicons/favicon.svg`。

### 13. `/` 自动兼容路由

```bash
curl -sS -o /dev/null -w 'root: HTTP %{http_code} %{content_type}\n' \
  "$WORKER/"
curl -sS -o /dev/null -w 'web:  HTTP %{http_code} %{content_type}\n' \
  "$WORKER/cloudflare/workers-sdk"
curl -sS -o /dev/null -w 'raw:  HTTP %{http_code} %{content_type}\n' \
  "$WORKER/https://raw.githubusercontent.com/cloudflare/workers-sdk/main/README.md?ref=main"
curl -sS -o /dev/null -w 'api:  HTTP %{http_code} %{content_type}\n' \
  -H 'Accept: application/vnd.github+json' \
  "$WORKER/https://api.github.com/repos/cloudflare/workers-sdk"
```

预期：

- `root:` 为 `HTTP 200 text/html`（GitHub 首页）；
- `web:` 为 `HTTP 200 text/html`（未加 `/github` 前缀的仓库页）；
- `raw:` 为 `HTTP 200 text/plain`（完整 raw URL 自动识别，`?ref=main` 保留）；
- `api:` 为 `HTTP 200 application/json`（完整 API URL 自动识别）。

显式前缀仍然优先，例如 `/raw/...` 不会因为新增自动兼容而变成 `github.com/raw/...`。

### 14. 补齐的敏感路径

```bash
curl -sS -o /dev/null -w 'signup:         HTTP %{http_code}\n' "$WORKER/signup"
curl -sS -o /dev/null -w 'api user keys:  HTTP %{http_code}\n' "$WORKER/api/user/keys"
curl -sS -o /dev/null -w 'api user repos: HTTP %{http_code}\n' "$WORKER/api/user/repos"
curl -sS -o /dev/null -w 'graphql:        HTTP %{http_code}\n' \
  -H 'Content-Type: application/json' \
  --data '{"query":"{viewer{login}}"}' \
  "$WORKER/api/graphql"
curl -sS -o /dev/null -w 'private ssh key: HTTP %{http_code}\n' \
  "$WORKER/raw/acme/demo/main/id_rsa"
```

预期：全部为 `403`。仅 API 规则只会在 `/api` 路由解析后的上游路径阶段生效；仓库页、Raw 上同名路径不会被误判。

### 15. 仓库级黑名单

```bash
curl -sS -i "$WORKER/github/ytisf/theZoo"
curl -sS -o /dev/null -w 'raw blocked: HTTP %{http_code}\n' \
  "$WORKER/raw/ytisf/theZoo/master/README.md"
curl -sS -o /dev/null -w 'api blocked: HTTP %{http_code}\n' \
  "$WORKER/api/repos/0xDanielLopez/phishing_kits"
curl -sS -o /dev/null -w 'pattern blocked: HTTP %{http_code}\n' \
  "$WORKER/github/attacker/MyMalwareKit"
```

预期：均为 `403`；响应 body 是通用 `forbidden` 信息，不包含仓库名或规则 id；不同的入口前缀与完整 URL 自动路径都会命中同一个仓库级条目。最后一条演示的是宽松关键词规则（`*malware*`），精确名单会先于模式匹配。

> 未登录访问 GitHub API 有每 IP 60 次/小时的限制。验证 API 命令时可以加 `-H "Authorization: Bearer $GITHUB_TOKEN"`；本代理会把它转发给 `api.github.com`，不会把 token 写进日志。

## 实现验证记录

在 2026-12-18 的验证中（直接请求 GitHub 与在 Node 中调用本 Worker 的 `fetch` handler）：

- 仓库页面：`200 text/html`；`set-cookie`、`content-security-policy` 被移除。
- Raw：`200 text/plain`；带无效 `?token=invalid` 时 GitHub 返回 `404`，去掉参数返回 `200`。
- API：仓库元数据与 `commits?per_page=1` 均 `200`，后者只返回 1 项。
- GitHub Release：`302` 到 `release-assets.githubusercontent.com`，最终文件 `200 application/octet-stream`，约 13.1 MB，首块可读取后取消。
- 302 到 raw 的 `Location` 被改写为 `/raw/...`；`/github/login`、`/api/repos/.../keys` 返回 `403`。
- `POST /api/markdown` 在真实 GitHub 上返回 `200` 并正确渲染 POST body。

在 2026-12-19 追加 `/` 自动兼容路由后：

- 根路径 `/` 与无前缀路径 `/cloudflare/workers-sdk` 均映射到 `github.com`；完整 `raw`/`api`/`assets` URL 路径按主机自动映射，非白名单完整 URL 主机返回 `404`。
- 自动兼容路由的上游重定向改写成无前缀入口路径（避免 `//host` 形式的协议相对 Location）。
- 当时 `npm test` 34/34 通过，`npm run check` 通过；测试覆盖根路径、未前缀路径、完整 URL 自动映射、完整 API URL 鉴权转发和非白名单主机拒绝。

在 2026-12-23 的敏感路径与仓库黑名单加固后：

- 初始要求中的敏感路径全部覆盖；新增认证流程、组织/企业管理、整个账户与授权 API 命名空间、GraphQL/数字仓库 ID 绕过面、账户页与 Git 元数据/凭据文件规则。
- 新增仓库级精确名单 + 宽松关键词模式；仓库页、Raw、API、Release、自动兼容路径和重定向目标都会检查。按“宁错杀不放过”，`security/malware-analysis` 等安全研究仓库也会命中；`ytisf/theZoo-extra` 这类不含关键词的相似名仍不会被精确条目误伤。
- Node 直接调用 Worker handler 的联网冒烟：`/github/octocat/Hello-World`、`/api/repos/octocat/Hello-World`、`/raw/octocat/Hello-World/master/README` 均 `200`；`/signup`、`/api/user/keys`、`/api/user/repos`、`/api/graphql`、`/https://api.github.com/user/keys` 以及被封仓库/关键词仓库的仓库页、Raw、API 路径均 `403`。
- `npm test` 40/40 通过，`npm run check` 通过。

> Node 的真实联网冒烟测试中，POST body 需要给 Node 的 `fetch` 临时加 `duplex: "half"`；这是 Node/undici 的要求，Cloudflare Workers 的 `fetch` 不需要该参数。部署到 Workers 后以 README 的 curl 命令验证即可。

## 调研依据

以下结论按当前官方文档与 2026-12-18 的实际端点行为编写：

- Workers Fetch、压缩与重定向行为：[Cloudflare Workers Fetch](https://developers.cloudflare.com/workers/runtime-apis/fetch/)
- Request、`request.signal`、重定向时敏感头处理：[Cloudflare Workers Request](https://developers.cloudflare.com/workers/runtime-apis/request/)
- GitHub 可接受使用政策（恶意软件、钓鱼等滥用类别）：[GitHub Acceptable Use Policies](https://docs.github.com/en/site-policy/acceptable-use-policies/github-acceptable-use-policies)
- Response 构造函数、`Content-Length` 与 `encodeBody`：[Cloudflare Workers Response](https://developers.cloudflare.com/workers/runtime-apis/response/)
- Streams 与 128 MB 内存限制下的流式处理：[Cloudflare Workers Streams](https://developers.cloudflare.com/workers/runtime-apis/streams/)
- Workers 配置与 Wrangler：[Wrangler install/update](https://developers.cloudflare.com/workers/wrangler/install-and-update/)；`package.json` 要求 `wrangler ^4.173.1`
- GitHub Release 资产与 `Accept: application/octet-stream`：[GitHub REST release assets](https://docs.github.com/en/rest/releases/assets)
- GitHub 私有文件内容的 API 方式：[GitHub REST repository contents](https://docs.github.com/en/rest/repos/contents)
- GitHub API 鉴权头：[GitHub REST authentication](https://docs.github.com/en/rest/authentication/authenticating-to-the-rest-api)

关键实现取舍：

- **用 `redirect: "manual"`**：Cloudflare 文档明确提醒 `follow` 会把 Cookie/Authorization 等敏感头带到重定向目标；手动处理更适合白名单和黑名单。
- **删除 `Cookie`**：本代理不允许登录态；删除上游 `Set-Cookie` 也避免把 GitHub 会话落到代理域名。
- **不转发 raw 的 Authorization**：raw 文件通常通过短时 `token` 查询串访问；实测带无效 Authorization 可能让公开 raw URL 返回 404，因此 raw 路由只保留查询串鉴权。
- **去掉 CSP**：GitHub 的 CSP 属于 `github.com` 源，直接透传会约束代理域名和后续页面资源；它不参与本项目请求转发逻辑。
- **流式**：不读取完整 upstream body；大文件在逐块传输下工作，客户端断开由 AbortSignal 传播。

## License

本项目采用 **GNU General Public License v3.0 only**（`GPL-3.0-only`）。完整条款见 [`LICENSE`](./LICENSE)。

Copyright (C) 2026 kmizmal
