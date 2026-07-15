# Private DoH Worker

一个运行在 Cloudflare Workers 上的私人 DNS-over-HTTPS（DoH）转发器。它支持 RFC 8484 POST、可选 GET、随机令牌路径、Google 或 Cloudflare 上游、Google EDNS Client Subnet（ECS）和按客户端 IP 限流。

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/valleyUp/dohServer)

> Deploy Button 的 `?url=` **固定为当前仓库 origin**：[`https://github.com/valleyUp/dohServer`](https://github.com/valleyUp/dohServer)（与 `package.json` → `repository.url`、`git remote origin` 一致）。  
> **重要限制**：Cloudflare Deploy Button [设计上会把源仓克隆到点击者的 GitHub/GitLab 账号](https://developers.cloudflare.com/workers/platform/deploy-buttons/)，**不能**把已有 Worker 挂回“同一个仓库地址”。若你要**复用本仓库**（推荐），请用下方「复用本仓库部署」，不要点按钮再 fork 一份。

## 能力边界

- DoH 地址格式：`https://<host>/<ACCESS_TOKEN>/dns-query`
- **自定义域名不必提前写进代码**：默认 `CUSTOM_DOMAIN=""`，接受任何到达本 Worker 的 Host；可在同账户 Zone 里事后挂二级域名/Route
- 默认只允许 POST；需要兼容只会发送 GET 的客户端时可显式开启
- 默认上游：Google Public DNS
- 默认 ECS：IPv4 `/24`、IPv6 `/56`
- 免费计划保护：每个客户端 IP 每 60 秒最多 300 个请求；Cloudflare Workers Free 计划本身还有每日 100,000 次请求的硬上限
- 不提供公开健康检查、JSON DNS API、CORS、查询日志或自动上游故障转移

DoH 使用 HTTPS，因此传输已经由 TLS 加密，但它不是 DNS-over-TLS（DoT）。Cloudflare Worker 不能接收入站 TCP 853，所以 Android 系统设置中的“私人 DNS”不能直接连接本项目。Android 端需要使用支持自定义 DoH URL 的客户端，例如 Intra、Nebulo 或 RethinkDNS；这类客户端通常会占用 Android 的本地 VPN 插槽。

## 本地开发

需要 Node.js 22 或更高版本。

```sh
npm install
cp .dev.vars.example .dev.vars
openssl rand -base64 32 | tr '+/' '-_' | tr -d '=\n'
```

把最后一条命令生成的 43 字符值填入 `.dev.vars`：

```dotenv
ACCESS_TOKEN=<43-character-base64url-token>
```

启动和检查：

```sh
npm run dev
npm run typecheck
npm test
npm run deploy:dry-run
```

`.dev.vars*` 和 `.env*` 已被 Git 忽略，只有不含真实密钥的示例文件允许提交。`npm run security:config` 会验证示例令牌无效并检查忽略规则。

## 复用本仓库部署（推荐）

目标：Worker 继续从 **当前 origin** `https://github.com/valleyUp/dohServer` 构建/发布，**不要**再克隆出第二个 GitHub 仓库。

### 方式 A：本机 Wrangler（最快）

```sh
npx wrangler login
npm run deploy
npx wrangler secret put ACCESS_TOKEN
```

`ACCESS_TOKEN` 生成：

```sh
openssl rand -base64 32 | tr '+/' '-_' | tr -d '=\n'
```

### 方式 B：Workers Builds 连接**已有**仓库

1. Cloudflare Dashboard → **Workers & Pages** → Create / 选择已有 Worker。
2. 连接 Git，选中 **已有** 仓库 `valleyUp/dohServer`（不要 “Create a new repository” / 不要点 README 里的 Deploy Button）。
3. 构建/部署命令使用仓库默认：`npm run deploy`（或留空由系统识别）。
4. 在 Variables and Secrets 中配置 `ACCESS_TOKEN`（Secret）。`CUSTOM_DOMAIN` **保持空字符串即可**，不必在首次部署时填写。

### 自定义二级域名：不必提前配置 `CUSTOM_DOMAIN`

**结论：不需要提前知道或写入 custom domain。** 在同 Cloudflare 账户、域名已接入该账户的前提下，部署完成后在 Dashboard 手动挂域名即可。

| 配置 | 行为 |
| --- | --- |
| `CUSTOM_DOMAIN=""`（默认） | **不校验 Host**。`*.workers.dev` 以及你在 **Settings → Domains & Routes** 里绑定的任意 Custom Domain / Route 都会进入同一套路径鉴权逻辑 |
| `CUSTOM_DOMAIN="doh.example.com"` | **应用层 Host 白名单**：只有该主机名可访问；其它 Host（含 `workers.dev`）对正确 token 路径也返回 `404` |

推荐流程：

1. 先部署 Worker，`CUSTOM_DOMAIN` 留空。
2. 在 Worker **Settings → Domains & Routes** 添加 Custom Domain，例如 `doh.yourzone.com`（域名 Zone 必须在同一账户）。  
   - 使用 **Custom Domain** 时 Cloudflare 会自动签发证书并完成 DNS；一般不必手写 A/AAAA。  
   - 若用传统 **Route**（如 `doh.yourzone.com/*`），需自行保证 DNS 指向 Cloudflare 且 SSL 模式正确。
3. 用 `https://doh.yourzone.com/<ACCESS_TOKEN>/dns-query` 验证。此时**不必**改代码、也不必填 `CUSTOM_DOMAIN`。
4. （可选加固）确认二级域名可用后，再把环境变量 `CUSTOM_DOMAIN` 设为同一主机名，并把 `wrangler.jsonc` 中 `workers_dev` 改为 `false`，避免旁路消耗 Free 配额；详见下方 WAF 章节。

Worker 在 `ACCESS_TOKEN` 缺失或格式错误时返回 `503`，不会退化成公开 DNS。错误令牌路径统一 `404`。

令牌轮换：在 **Settings → Variables and Secrets** 更新 `ACCESS_TOKEN`，并立刻更新客户端。令牌不要截图、公开分享或写入仓库。

## Deploy Button（给别人一键体验；会新建仓库）

README 顶部按钮指向 **本仓库 origin**，按 [Deploy to Cloudflare buttons](https://developers.cloudflare.com/workers/platform/deploy-buttons/) 配置，无需在 GitHub Actions 里放 Cloudflare 凭据。

```text
https://deploy.workers.cloudflare.com/?url=https://github.com/valleyUp/dohServer
```

点击后 Cloudflare 会：

1. 把上述公开源仓**克隆**到点击者账号下的**新仓库**；
2. 用 Workers Builds 部署到点击者的 Cloudflare 账户；
3. 提示填写 `ACCESS_TOKEN` 等绑定。

因此它适合分享模板，**不适合**“就在这个 origin 上继续迭代”。自己用请走上一节。源仓库必须保持 **public**，Deploy Button 才能被他人使用。

## 发布源仓库与 CI

源仓库与 Deploy Button / `package.json.repository` 一致：

```text
https://github.com/valleyUp/dohServer
```

`"private": true` 只禁止误发 npm，**不**要求 GitHub 私有。GitHub Actions 只做安全配置检查、类型检查、Workers 测试和 Wrangler dry-run；**没有**部署 job，也不读 Cloudflare 凭据。

## 运行时配置

修改 [`wrangler.jsonc`](./wrangler.jsonc) 中的普通变量后重新部署：

```jsonc
"vars": {
  "UPSTREAM_PROVIDER": "google",
  "ECS_MODE": "auto",
  "ALLOW_DOH_GET": "false",
  "CUSTOM_DOMAIN": ""
}
```

变量说明：

| 变量 | 值 | 行为 |
| --- | --- | --- |
| `UPSTREAM_PROVIDER` | `google` / `cloudflare` | 选择固定的 DoH 上游 |
| `ECS_MODE` | `auto` / `off` | Google 模式下注入匿名 ECS，或完全关闭 ECS |
| `ALLOW_DOH_GET` | `false` / `true` | 默认仅 POST；设为 `true` 才接受 GET |
| `CUSTOM_DOMAIN` | 空值或完整主机名 | **默认留空**：不限制 Host，Dashboard 事后挂的二级域名即可用；填写后仅允许该 Host（可选加固） |

上游与 ECS 组合：

| 上游 | `ECS_MODE` | 行为 |
| --- | --- | --- |
| `google` | `auto` | 使用可信的 `CF-Connecting-IP` 注入 IPv4 `/24` 或 IPv6 `/56` |
| `google` | `off` | 删除客户端自带 ECS，不向上游发送 ECS |
| `cloudflare` | 任意值 | 删除客户端自带 ECS，不注入 ECS |

客户端提交的 ECS 永远不会原样转发：Google 模式会用 Cloudflare 观察到的来源网段替换它，其他模式会移除它，避免伪造网段。ECS 能改善部分 CDN 的就近解析，但会向 Google 暴露客户端所属的 `/24` 或 `/56` 网段。

上游端点固定为：

- Google：`https://dns.google/dns-query`
- Cloudflare：`https://cloudflare-dns.com/dns-query`

上游请求 5 秒超时。失败时返回 `502` 或 `504`，不会自动切换到另一家解析器。

`ALLOW_DOH_GET=true` 会让 DNS 查询以 `?dns=` 出现在 URL 中，可能被客户端、Cloudflare 调试工具或请求日志记录。项目明确关闭 Workers Observability，仍无法阻止 Cloudflare 作为 TLS 终止方看到请求 URL，因此只应为确实需要 GET 的客户端开启。

## 免费账户 WAF 加固

WAF 是 Cloudflare Zone 级能力，不能配置到属于 Cloudflare 的 `*.workers.dev`。`CUSTOM_DOMAIN` 留空时，应用层仍接受 `workers.dev`：秘密路径能阻止别人成功解析，却不能阻止随机请求触发 Worker 并消耗每日请求数。

配置依据：[WAF Custom Rules](https://developers.cloudflare.com/waf/custom-rules/) 和 [Rate Limiting Rules 仪表盘步骤](https://developers.cloudflare.com/waf/rate-limiting-rules/create-zone-dashboard/)。

域名已在同账户 Zone 后，以 `doh.example.com` 为例：

### 1. 绑定域名并关闭旁路

1. 在 Worker **Settings → Domains & Routes** 添加 Custom Domain `doh.example.com`（**这一步不必改代码，也不必事先填 `CUSTOM_DOMAIN`**）。
2. 确认 `https://doh.example.com/<ACCESS_TOKEN>/dns-query` 可用。
3. （可选）将环境变量 `CUSTOM_DOMAIN` 设为 `doh.example.com`，应用层拒绝其它 Host。
4. （可选）在本仓库 `wrangler.jsonc` 中关闭 workers.dev 旁路并写死路由后重新 `npm run deploy`：

```jsonc
"workers_dev": false,
"preview_urls": false,
"routes": [
  { "pattern": "doh.example.com", "custom_domain": true }
]
```

确认原 `*.workers.dev` 与 Preview URL 均不可访问，否则攻击者可绕过 Zone WAF。

### 2. 阻止所有非私有 DoH 路径

免费套餐目前可创建 5 条 WAF Custom Rules。进入域名 Zone 的 **Security → Security rules → Create rule → Custom rules**：

- Rule name：`Block non-private DoH routes`
- Action：`Block`
- Expression（把域名和令牌替换为真实值）：

```text
(http.host eq "doh.example.com" and not (
  http.request.uri.path eq "/<ACCESS_TOKEN>/dns-query" and
  http.request.method eq "POST"
))
```

如果设置了 `ALLOW_DOH_GET=true`，将方法条件改为：

```text
http.request.method in {"GET" "POST"}
```

该规则在 Worker 前阻止错误路径，使不知道令牌的扫描请求不会调用 Worker。WAF 规则本身会保存精确秘密路径，只有 Cloudflare 账号管理员应拥有编辑权限。

### 3. 配置免费 Rate Limiting Rule

免费套餐提供 1 条 Rate Limiting Rule。进入 **Security → Security rules → Create rule → Rate limiting rules**：

- Rule name：`Rate limit private DoH`
- Matching expression：

  ```text
  (http.host eq "doh.example.com" and
   http.request.uri.path eq "/<ACCESS_TOKEN>/dns-query" and
   http.request.method eq "POST")
  ```

- With the same characteristics：`IP source address`
- When rate exceeds：`60 requests`、`10 seconds`
- Action：`Block`
- Duration：`10 seconds`

启用 GET 时同样把方法条件替换为 `http.request.method in {"GET" "POST"}`。Worker 内部的 300 次/60秒限流继续作为第二层保护。

部署后测试错误路径应由 WAF 返回 `403`，且 Worker 请求指标不增加；同一 IP 在 10 秒内超过 60 次后应在边缘被限流。免费规则无法防住知道令牌的分布式攻击，也不提供严格的全球每日总量计数。

轮换令牌时必须同步修改 Worker Secret、两条 WAF 表达式和客户端配置，否则新旧地址会在切换期间短暂不可用。

## 客户端验证

支持 DoH 的 `kdig` 可以直接验证完整私有路径：

```sh
kdig @doh-server.<account-subdomain>.workers.dev +https=/<ACCESS_TOKEN>/dns-query example.com A
kdig @doh-server.<account-subdomain>.workers.dev +https=/<ACCESS_TOKEN>/dns-query cloudflare.com AAAA +dnssec
```

至少验证以下场景：

- A、AAAA 和 DNSSEC 查询成功
- NXDOMAIN 正常返回
- 错误令牌返回 `404`
- 默认 GET 返回 `405`；启用 `ALLOW_DOH_GET=true` 后 GET 才能解析
- Cloudflare 控制台中的请求量和错误率符合预期
- Android DoH 客户端在实际境外或漫游网络下可以持续解析

`workers.dev` 在中国大陆网络可能不可达或不稳定。如果未来需要大陆网络稳定使用，应绑定自有域名并进行多运营商实测，或改用能在目标网络稳定接入的承载平台。

## 安全说明

- 令牌是一个不可猜测的 URL 路径，不是客户端证书认证；HTTPS 会在传输中保护路径，但 Cloudflare 作为 TLS 终止方仍能看到它。
- 内置限流是按 Cloudflare 数据中心近似执行的，不能视为严格的全局计数器；真正的费用保护来自保持 Workers Free 计划及其每日硬上限。
- 代码不调用 `console.log`，Wrangler 显式关闭 Observability，也不主动记录查询域名、DNS 报文或完整客户端 IP。
- 首版不缓存 DNS 响应，避免错误复用事务 ID、TTL 或不同 ECS 网段的结果。
