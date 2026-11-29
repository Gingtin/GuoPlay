# 客户端内容与网络安全

## 默认策略

GuoPlay 默认启用严格安全模式。应用不内置上游；只有用户手动导入当前空间的 `source-profile.json` 后，业务请求才会开始。

- 业务线路必须是不带路径、查询串、片段或认证信息的 HTTPS origin。
- `standard-content` 可使用当前配置中的 HTTP(S) 服务地址；账号信任来源仍必须显式配置。
- `rest-pool` 的固定线路、发布页和账号信任来源均来自外部配置，镜像不能自动获得账号凭据。
- token 与来源 origin 绑定，跨来源切换清除会话；在途请求使用自己的来源快照，不把旧 token 带到新线路。
- 包含账号信息的 POST 不跟随重定向，避免 307/308 重发密码。

## 正文与链接

正文使用 DOMPurify 清洗，并在进入 `dangerouslySetInnerHTML` 前再次清洗：

- 严格模式只保留必要排版、链接、图片和表格，拒绝 SVG、MathML、脚本、事件属性、内联样式及危险 URL。
- 图片只接受绝对 HTTP(S) 地址，去掉懒加载属性后统一走本地媒体代理。
- 没有内置站点基址；相对链接和图片直接拒绝，不会补全到任何真实域名。
- 链接点击由应用拦截，校验后交给外部打开或复制，避免 WebView 原地跳转。
- 不支持 DOMPurify 的旧 WebView 返回空正文，不回退为原始 HTML。

兼容模式保留基础 DOMPurify 清洗和内部协议隔离，但放宽部分标签、样式和普通内网链接限制。严格状态由 Rust 的 `security.json` 持久化，前端只在收到后端确认后切换。

## 网络目标与重定向

图片、HLS、分片、线路探测、镜像发布页和更新元数据经过统一目标检查：

- 只允许 HTTP(S)，拒绝 URL 用户名和密码。
- DNS 结果校验后固定使用，缓存 30 秒；到期重新检查，混合公私网答案整体拒绝。
- GET 最多跟随 5 次重定向，每跳重新校验，禁止 HTTPS 降级到 HTTP。
- HLS 子清单、备用音轨、密钥和分片 URI 经媒体代理改写，不能绕过校验。
- 媒体协议仅向应用来源返回 CORS 授权，前端和重定向不能直接访问自身代理。

## 精确配置的局域网 API 例外

只有用户手动导入的当前 `standard-content.baseUrl` 可例外访问私网 API。协议、主机和端口必须与该 origin 完全一致；仍拒绝未指定地址、链路本地、组播和云元数据地址。

该例外不适用于：

- 图片、视频、HLS、分片或封面；
- 镜像发布页和 `rest-pool` 探测；
- 离开配置 origin 的重定向；
- 任意其他内网主机或端口。

因此可通过当前空间配置连接局域网自建桥接服务，而不会把媒体或重定向变成任意 SSRF 入口。

## FakeIP 与内网策略

保留 `198.18.0.0/15`（`198.18.0.0` 至 `198.19.255.255`）的 FakeIP 兼容放行，适用于 DNS、重定向及 IPv4 映射 IPv6 地址。

其他私网、回环、链路本地、共享地址、组播和保留地址默认拒绝，包括 `10/8`、`172.16/12`、`192.168/16`、`127/8`、`169.254/16`、`100.64/10`、IPv6 ULA/链路本地/回环，以及可封装私网 IPv4 的 NAT64、6to4、Teredo 地址。拒绝 `localhost`、`.localhost`、`.local`、`.internal` 和 `home.arpa` 主机名；其他自定义 FakeIP 网段不会自动放行。

已知限制：严格模式拒绝 NAT64/DNS64 合成地址（包括 `64:ff9b::/96`）。依赖 DNS64 的网络需要使用可信代理或正常公网 DNS；关闭严格模式不会放行其他自定义 FakeIP 网段。

## 严格模式与代理

可通过以下方式显式切换兼容模式：

1. 启动参数 `--no-strict`、`--no-strict-security` 或 `--relaxed`；`--strict` 可强制开启。
2. 环境变量 `GUOPLAY_STRICT=0`。
3. 「设置 → 网络 → 严格安全模式」。

系统代理和 `GUOPLAY_PROXY` 是用户信任的传输层，可指向 `127.0.0.1` 本地代理；这不代表媒体 URL 可以访问回环服务。HTTP(S) 代理和 TUN 会自行解析或重映射目标，应用无法独立验证最终连接地址，需要同时信任代理侧的内网访问控制。

诊断输出只保留代理协议、主机和端口，隐藏用户名、密码、路径、查询串、片段和 NO_PROXY。脱敏在 Rust 返回前完成；此前生成的日志或已复制内容不会自动重写。

## 验证入口

```bash
pnpm build
pnpm test:space-ui
pnpm test:playback
cargo check --locked --manifest-path src-tauri/Cargo.toml
cargo test --locked --manifest-path src-tauri/Cargo.toml --lib
cargo clippy --locked --manifest-path src-tauri/Cargo.toml --all-targets -- -D warnings
```

正文安全页面为 `tests/html-security.html`。启动 `pnpm dev --host 127.0.0.1` 后访问 `http://127.0.0.1:1420/tests/html-security.html`。

Rust 联网测试默认跳过。显式运行 `--ignored` 前应确认本地配置、授权和目标服务可用；封面解密测试可用 `GUOPLAY_TEST_COVER_URL` 提供当次有效地址。测试夹具不得写回真实站点或账号信息。

## 参考

- [DOMPurify](https://github.com/cure53/DOMPurify)
- [Tauri CSP](https://v2.tauri.app/security/csp/)
- [reqwest DNS 地址固定](https://docs.rs/reqwest/latest/reqwest/struct.ClientBuilder.html#method.resolve_to_addrs)
