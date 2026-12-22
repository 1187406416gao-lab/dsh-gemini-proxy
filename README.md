# dsh-gemini-proxy

让 DSH 里的 Gemini API 请求走本地可用的 HTTP 代理/VPN 网络通道。

DSH 的 Gemini 请求由 `billion-context`（bili）在 `globalThis.fetch` 拦截后转发；bili 路由表里为 provider origin 配置 `proxy` 才是真正生效的出口开关。本插件在启动时和通过工具调用时，把配置的 Gemini 上游 origin 写入 bili 路由表（保留其他已有字段），再触发热重载。

## 依赖

- DSH NEXT（0.2.x，Host 插件）
- `billion-context` 插件已安装并运行，管理接口默认 `http://127.0.0.1:18787`
- 本地代理（Clash/mihomo 混合端口等）提供 **HTTP/HTTPS** 代理入口，默认 `http://127.0.0.1:7897`。不支持 SOCKS 与 PAC。

## 配置项

配置保存在 profile 的 `cordis.patch.yml` 中本插件对应的 `config` 行（由 `configEditor` 写入；若值等于 bundle 默认值，DSH 会删除该覆盖行，因此默认配置下可能看不到这一行）。

| 字段 | 默认值 | 说明 |
| --- | --- | --- |
| `enabled` | `true` | 是否保持 bili 路由表同步 |
| `proxyUrl` | `http://127.0.0.1:7897` | 本地 HTTP/HTTPS 代理地址 |
| `hosts` | `["https://generativelanguage.googleapis.com"]` | 要路由到代理的上游 origin |
| `biliAdminUrl` | `http://127.0.0.1:18787` | bili 管理接口 |
| `timeoutMs` | `8000` | 管理接口与连通性探测超时 |

## 工具

- `gemini_proxy_status`：只读报告插件配置、bili 是否可达、路由是否漂移、代理端口 TCP 是否可连。
- `gemini_proxy_verify`：经代理做 CONNECT 隧道、TLS 握手和 HTTPS GET，并检查 bili 路由一致性；不需要 API Key。
- `gemini_proxy_configure`：通过 profile 的 configEditor 保存 `proxyUrl` / `hosts` / `enabled` / `biliAdminUrl` / `timeoutMs` 并重新同步；不传字段时仅重新同步。从 `hosts` 中移除的 origin 若原本只有插件写入的 `proxy` 字段，会被清理掉。

## 安装

在 DSH 中通过 `plugin_manager` 的 `install_bundle` 安装本目录（绝对路径），启用后即为当前 profile 的 bundle。

## 注意

- 400 `API_KEY_INVALID` / 401 / 403 属于 Google 侧密钥或权限问题，不是代理通道问题；插件会在 `gemini_proxy_verify` 中明确区分传输层与上游返回。
- Google Gemini API 密钥必须按 API Key 形式发送（`x-goog-api-key` 请求头或 `?key=` 查询参数）；若把 `Authorization: Bearer <key>` 当作 API Key 使用，会收到 401 `ACCESS_TOKEN_TYPE_UNSUPPORTED` 或 400 `API_KEY_INVALID`。
- 禁用插件只是不再同步，不会删除已有路由；如需恢复直连，请把对应 provider 的 `proxy` 字段清掉。
