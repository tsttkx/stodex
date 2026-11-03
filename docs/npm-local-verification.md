# 验证本地 npm 安装包

日常使用建议安装原生包。原生程序随版本更新；模型、插件和权限从当前机器的用户目录和项目目录读取，不写进安装包。开发时直接运行源码，以便验证尚未打包的修改。

在已经安装仓库依赖的机器上，从 `packages/stodex` 构建当前平台的包：

```sh
bun run script/build.ts --single --skip-install
bun run pack:npm
```

`dist/npm` 中会出现同一版本的两个压缩包：命令行入口 `stodex-ai-<version>.tgz` 和当前平台的原生包。下面的测试仅需要 Node 和 npm；第二个路径在 Windows x64 上使用 `stodex-windows-x64`，在 Apple Silicon 上使用 `stodex-darwin-arm64`，在 Intel Mac 上使用 `stodex-darwin-x64`。

```sh
node script/smoke-npm.mjs "dist/npm/stodex-ai-<version>.tgz" "dist/npm/<platform-package>-<version>.tgz"
```

测试在含空格的临时目录离线执行 npm 安装和 postinstall，核对版本，确认安装没有写入模型配置。接着它启动安装后的程序，读取迁入的 `stodex.json`、通过 HTTP 更新权限、确认原来的空 `stodex.jsonc` 仍为空，并创建和读回一个会话。测试结束后关闭服务，删除它创建的临时目录。需在各目标系统上分别运行；这个测试不测终端交互延迟。

若要在另一台同平台机器上试用这次构建，可复制这两个压缩包，用 `npm install -g "<入口包路径>" "<平台包路径>"` 安装，再运行 `stodex --version`。如果已有同名的开发命令，先用 Windows PowerShell 的 `Get-Command stodex -All` 或 macOS 的 `type -a stodex` 检查实际会运行哪个程序。只构建了一个平台的包不能当作多平台正式版本发布。

会话默认保存在 `stodex.db` 或对应渠道的 `stodex-<渠道>.db`。默认启动不会查找、导入或改动同目录的 `opencode.db` 或 `opencode-*.db`；只在那些文件里的会话不会出现在新版的 `resume` 列表。升级后重新打开 Stodex，运行 `stodex db path` 可确认当前构建实际使用的库。安装测试会放入带标记的旧库，并用同一个真实会话验证：它保存在 Stodex 库时可列出，只有旧名备份时不列出，旧文件内容保持不变。
