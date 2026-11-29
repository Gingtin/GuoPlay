# GuoPlay · 果果播放器

基于 Rust、Tauri 2 与 React 的跨平台第三方播放器。客户端本身不内置内容源、真实站点或账号凭据；用户手动导入外部 `source-profile.json` 后才会发起业务请求。

## 主要能力

- 默认空间与私密空间：独立 PIN、收藏、历史、播放进度、跳过规则、搜索记录、线路健康与会话。
- 快速切换空间；切换时清理 React Query、播放状态和媒体缓存，并应用各空间的主题与首页模式。
- `standard-content`：连接一个明确配置的内容服务，仅使用其提供的接口与资源。
- `rest-pool`：使用配置中的固定线路、发布页镜像、健康分层、熔断冷却与故障换线。
- HLS 播放、HTTP Range/206、媒体代理、封面处理、剧集进度与系统媒体控制。
- 严格 SSRF 防护、正文清洗、CSP、会话按来源隔离和代理诊断脱敏。

## 数据源配置

首次启动显示“尚未导入数据源”，不会连接任何内置域名。可在「设置 → 数据源」中选择或粘贴外部配置。

公开示例见 [source-profile.example.json](source-profile.example.json)，其中只使用回环地址与保留示例域名。真实配置可能包含服务地址、访问头或镜像信息，只能保存在本机：

- 应用数据目录中的 `source-profile.json`
- 本地调试文件 `source-profile.local.json`、`source-profile.private.json`

这些本地配置和签名文件均已加入 `.gitignore`，不得提交到公开仓库。配置格式与隐私边界见 [项目政策](docs/PROJECT_POLICY.md)。

## 本地开发

环境要求：Node.js 22、pnpm 10、Rust 1.90 或更高版本，以及目标平台的 Tauri 开发环境。

```bash
pnpm install --frozen-lockfile
pnpm dev             # 前端开发
pnpm app:dev         # 桌面应用开发
pnpm build           # 前端与测试类型检查、生产构建
pnpm test:space-ui   # 双空间浏览器回归
pnpm test:playback   # 本地播放链路回归
pnpm test:api-loading # 接口加载回归
```

浏览器测试默认使用 Playwright 自带的 Chromium。本机已有 Chrome 时可显式指定：

```bash
pnpm test:space-ui --browser-executable "C:/Program Files/Google/Chrome/Application/chrome.exe"
```

Rust 校验：

```bash
cargo check --locked --manifest-path src-tauri/Cargo.toml
cargo test --locked --manifest-path src-tauri/Cargo.toml --lib
cargo clippy --locked --manifest-path src-tauri/Cargo.toml --all-targets -- -D warnings
```

联网测试默认跳过。需要真实联调时，先确认本地配置、账号授权与目标服务可用，再显式运行 `--ignored` 用例。

## 目录

```text
src/                    界面、状态管理与组件
src-tauri/              原生能力、Provider、空间存储与网络安全
scripts/                构建、打包与回归脚本
tests/                  本地测试页面与回归用例
docs/                   技术说明与项目政策
source-profile.example.json  可公开的配置模板
```

## 安全与隐私

- 严格安全模式默认开启；FakeIP `198.18.0.0/15` 的既有兼容放行保持不变。
- 只有用户手动导入的当前 `standard-content.baseUrl` 可享受精确 API origin 的局域网例外；媒体 URL、镜像请求和跨 origin 重定向不享受该例外。
- 私密空间数据与媒体缓存不进入默认空间；PIN 使用 PBKDF2-HMAC-SHA-256 派生后校验。
- 正文不接受脚本、事件属性、SVG/MathML 或危险 URL；没有可信基址时拒绝相对链接与图片。
- 系统代理和 `GUOPLAY_PROXY` 仅作为用户信任的传输层配置，不放宽媒体目标校验。

详见 [客户端内容与网络安全](docs/security.md)。

## 许可证

当前版本适用 [PolyForm Noncommercial License 1.0.0](LICENSE)，禁止商业用途。历史版本 v1.0.1 及更早版本曾以 MIT 发布；自 v1.1.0 起的新版本适用 PolyForm Noncommercial 1.0.0。

项目与任何外部站点、内容提供者及其权利方不存在隶属、代理或背书关系。代码公开不代表取得第三方内容或服务的使用授权。
