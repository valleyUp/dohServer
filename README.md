# Private DoH Worker

一个运行在 Cloudflare Workers 上的私人 DNS-over-HTTPS（DoH）转发器。它支持 RFC 8484 GET/POST、随机令牌路径、Google 或 Cloudflare 上游、Google EDNS Client Subnet（ECS）和按客户端 IP 限流。

## 能力边界

- DoH 地址格式：`https://<worker>.<account>.workers.dev/<ACCESS_TOKEN>/dns-query`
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

`.dev.vars` 已被 Git 忽略，不能提交真实令牌。

## Cloudflare 首次部署

1. 创建或登录 Cloudflare 账号，启用 Workers Free 计划和 `workers.dev` 子域名。
2. 执行 `npx wrangler login`，然后执行 `npm run deploy` 完成首次部署。
3. 执行 `npx wrangler secret put ACCESS_TOKEN`，在交互提示中粘贴新生成的 43 字符令牌。
4. 最终地址为：

   ```text
   https://doh-server.<account-subdomain>.workers.dev/<ACCESS_TOKEN>/dns-query
   ```

Worker 在 `ACCESS_TOKEN` 缺失或格式错误时返回 `503`，不会退化成公开 DNS。除精确令牌路径外，其他路径统一返回 `404`。

令牌轮换时重新执行 `npx wrangler secret put ACCESS_TOKEN`，然后立即更新客户端；旧 URL 会立刻失效。令牌可能出现在客户端配置和 Cloudflare 账号内的请求元数据中，不要截图、公开分享或写入仓库。

## GitHub 自动部署

仓库默认按私有仓库使用。初始化并推送到当前登录的 GitHub 账号：

```sh
git init -b main
git add .
git commit -m "Initial private DoH Worker"
gh repo create doh-server --private --source=. --remote=origin --push
```

在 GitHub 仓库的 **Settings → Secrets and variables → Actions** 中配置：

- `CLOUDFLARE_ACCOUNT_ID`：Cloudflare Account ID
- `CLOUDFLARE_API_TOKEN`：使用 Workers 编辑模板或等价最小权限创建的 API Token

Pull Request 会执行类型检查、Workers 运行时测试和 Wrangler dry-run；`main` 分支通过检查后自动部署。`ACCESS_TOKEN` 只保存在 Cloudflare Worker Secret 中，不需要放入 GitHub Actions。

## 上游与 ECS

修改 [`wrangler.jsonc`](./wrangler.jsonc) 中的普通变量后重新部署：

```jsonc
"vars": {
  "UPSTREAM_PROVIDER": "google",
  "ECS_MODE": "auto"
}
```

支持的组合：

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
- Cloudflare 控制台中的请求量和错误率符合预期
- Android DoH 客户端在实际境外或漫游网络下可以持续解析

`workers.dev` 在中国大陆网络可能不可达或不稳定。如果未来需要大陆网络稳定使用，应绑定自有域名并进行多运营商实测，或改用能在目标网络稳定接入的承载平台。

## 安全说明

- 令牌是一个不可猜测的 URL 路径，不是客户端证书认证；HTTPS 会在传输中保护路径，但 Cloudflare 作为 TLS 终止方仍能看到它。
- 内置限流是按 Cloudflare 数据中心近似执行的，不能视为严格的全局计数器；真正的费用保护来自保持 Workers Free 计划及其每日硬上限。
- 代码不调用 `console.log`，也不记录查询域名、DNS 报文或完整客户端 IP。
- 首版不缓存 DNS 响应，避免错误复用事务 ID、TTL 或不同 ECS 网段的结果。
