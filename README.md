# Private DoH Worker

一个运行在 Cloudflare Workers 上的私人 DNS-over-HTTPS（DoH）转发器。它支持 RFC 8484 POST、可选 GET、随机令牌路径、Google 或 Cloudflare 上游、Google EDNS Client Subnet（ECS）和按客户端 IP 限流。

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/valleyUp/dohServer)

> Deploy Button 使用当前仓库的 `origin`：`https://github.com/valleyUp/dohServer`。Cloudflare Deploy Button 要求源仓库保持公开。

## 能力边界

- DoH 地址格式：`https://<host>/<ACCESS_TOKEN>/dns-query`
- 部署时可选自定义域名；留空则使用 Cloudflare 分配的 `workers.dev`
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

## 一键部署到 Cloudflare

本项目按 [Cloudflare Deploy to Cloudflare buttons 官方文档](https://developers.cloudflare.com/workers/platform/deploy-buttons/) 配置。Deploy Button 不需要在 GitHub Actions 中保存 Cloudflare API Token 或 Account ID。点击按钮后：

1. 登录 Cloudflare，并授权 Cloudflare 连接 GitHub。
2. Cloudflare 会把这个公开源仓库复制到你的 GitHub 账号；按页面提示选择新仓库名和 Worker 名称。
3. 在 `ACCESS_TOKEN` Secret 输入框中粘贴一个新生成的 43 字符令牌。生成命令：

   ```sh
   openssl rand -base64 32 | tr '+/' '-_' | tr -d '=\n'
   ```

4. 在部署设置中按需填写 `CUSTOM_DOMAIN`，例如 `doh.example.com`，并在 Domains & Routes 设置中选择或添加同名 Custom Domain。该域名必须属于当前 Cloudflare 账号内的有效 Zone。
5. 如果没有自有域名，将 `CUSTOM_DOMAIN` 保持为空；`workers_dev=true` 会保留默认入口。
6. 接受自动识别出的部署命令 `npm run deploy`，启动 Workers Builds。
7. 部署完成后按配置选择地址：

   ```text
   # 配置了 CUSTOM_DOMAIN
   https://<CUSTOM_DOMAIN>/<ACCESS_TOKEN>/dns-query

   # 未配置 CUSTOM_DOMAIN
   https://<worker-name>.<account-subdomain>.workers.dev/<ACCESS_TOKEN>/dns-query
   ```

Worker 在 `ACCESS_TOKEN` 缺失或格式错误时返回 `503`，不会退化成公开 DNS。配置 `CUSTOM_DOMAIN` 后，其他 Host 和非精确令牌路径统一返回 `404`。

部署完成后，Cloudflare Workers Builds 会连接复制后的仓库并处理后续部署，不需要 GitHub Actions 中的 Cloudflare 凭据。令牌轮换请在 Cloudflare 控制台的 Worker **Settings → Variables and Secrets** 中更新 `ACCESS_TOKEN`，然后立即更新客户端；旧 URL 会失效。

令牌可能出现在客户端配置和 Cloudflare 账号内的请求元数据中，不要截图、公开分享或写入仓库。

## 发布源仓库与 CI

Deploy Button 的公开源仓库固定为：

```text
https://github.com/valleyUp/dohServer
```

源代码中没有真实令牌，`package.json` 中的 `"private": true` 只负责禁止误发布到 npm，并不要求 GitHub 仓库私有。GitHub Actions 只执行安全配置检查、类型检查、Workers 运行时测试和 Wrangler dry-run；工作流不包含部署 job，也不读取任何 Cloudflare 凭据。

如果不使用 Deploy Button，也可以在本机执行 `npx wrangler login`、`npm run deploy` 和 `npx wrangler secret put ACCESS_TOKEN` 手动部署。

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
| `CUSTOM_DOMAIN` | 空值或完整主机名 | 留空接受 `workers.dev`；填写后只接受该 Host，例如 `doh.example.com` |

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

WAF 是 Cloudflare Zone 级能力，不能配置到属于 Cloudflare 的 `*.workers.dev`。部署设置中未填写 `CUSTOM_DOMAIN` 时，`workers.dev` 只能作为临时入口：秘密路径能阻止别人成功解析，却不能阻止随机请求触发 Worker 并消耗每日请求数。

配置依据：[WAF Custom Rules](https://developers.cloudflare.com/waf/custom-rules/) 和 [Rate Limiting Rules 仪表盘步骤](https://developers.cloudflare.com/waf/rate-limiting-rules/create-zone-dashboard/)。

获得并接入自有域名后，以 `doh.example.com` 为例执行以下操作。

### 1. 绑定域名并关闭旁路

如果部署设置阶段尚未添加，请在 Worker 的 **Settings → Domains & Routes** 中添加 Custom Domain `doh.example.com`，并将普通环境变量 `CUSTOM_DOMAIN` 设为同一个主机名。确认自定义地址可用后，在复制后的仓库中把 Wrangler 路由改为：

```jsonc
"workers_dev": false,
"preview_urls": false,
"routes": [
  { "pattern": "doh.example.com", "custom_domain": true }
]
```

重新部署后确认原 `*.workers.dev` 地址和 Preview URL 都不可访问，否则攻击者可以绕过 Zone WAF。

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
