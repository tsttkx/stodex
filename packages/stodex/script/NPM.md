# 本地 npm 打包

安装包默认不携带用户配置、凭据或会话。安装后由用户添加模型、凭据、MCP、Agent 和插件；已有配置仍从用户目录加载。CLI 安装依赖 lifecycle scripts，禁用后需运行 `npm rebuild stodex-ai`，或在安装目录运行 `node postinstall.mjs`。

在仓库根目录操作，先确保仓库依赖、Bun 1.3.14 和 Node/npm 可用。设置本次统一版本，并清空发布开关。PowerShell：

```powershell
$env:STODEX_VERSION = "1.17.15"
$env:STODEX_CHANNEL = "latest"
Remove-Item Env:STODEX_RELEASE -ErrorAction SilentlyContinue
```

macOS shell 使用：

```sh
export STODEX_VERSION=1.17.15 STODEX_CHANNEL=latest
unset STODEX_RELEASE
```

按 SDK → Plugin → CLI 顺序独立构建和本地打包；以下命令不会发布：

```sh
bun run --cwd packages/sdk/js build:dist
bun run --cwd packages/sdk/js pack:npm --skip-build
bun run --cwd packages/plugin build
bun run --cwd packages/plugin pack:npm --skip-build
bun run --cwd packages/stodex build --single
bun run --cwd packages/stodex pack:npm
```

SDK 的 `build:dist` 只编译当前源码及声明，不重新生成 SDK。SDK/Plugin 的 tarball 分别位于各包的 `dist/`，CLI 和平台 tarball 位于 `packages/stodex/dist/npm/`。SDK/Plugin 的 staging 位于各包 `dist/npm/`，不会改写源码 manifest。

`--single` 只构建执行机当前 OS/架构。wrapper 的 `os`、`cpu` 和平台依赖根据 `dist` 中实际存在的产物生成；本地单平台打包不代表全平台可用。macOS arm64、x64 及 baseline 的安装选择、执行权限与 SDK exports 已做代码审查，仍须在对应 macOS runner 实机验证安装、配置、插件、PTY 和启动。

真实发布须先发布同版本 `@stodex-ai/sdk`，再发布 `@stodex-ai/plugin` 并确认二者可安装。CLI 发布入口会在这两个包不可查询，或 Windows 和 macOS 的 6 个平台变体不齐全时拒绝继续。本地 tarball 验证不能替代正式 registry 依赖与各平台实机验收；此说明不执行发布。
