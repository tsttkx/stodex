# Stodex 全量代码 Review 进度

开始日期：2026-09-17。用户要求：“解决之后，全部 review，所有的 Stodex 代码，然后将问题修复。”

状态：进行中，不能声明全仓库 review 已完成。

最新优先范围：用户要求先完成 `claude-code-agent-collaboration.md`。协作专项按 8 组核对，修复停止后续跑显示、`/teams` 历史内部成员污染、子 Workflow 目录链接越界，并补齐最后一项 R6 Dynamic Workflow Agent Worktree 隔离；详情和验证结果见 [协作 review 报告](./agent-collaboration-review.md)。该文档当前约定实施范围已完成，分屏 Teams、远程／云端通信仍暂缓；其余全仓源码 review 仍未完成。

## 范围与执行方式

- 覆盖当前工作区 Stodex 各包、运行入口、应用／桌面／TUI、协议与 SDK、数据与模型执行、工具／插件、构建脚本及仓库内服务。保留用户和此前任务的所有改动，不批量清理或重构。
- 已盘点 `packages` 下 39 个包。代码审查和测试分开记录：测试通过不等于源代码已经审完；只标记实际完成的范围。
- CCB 等参考副本不作为正确性规范；实际被 Stodex 使用的代码仍在审查范围内。生成代码通过生成入口修复；不手改生成文件。第三方依赖本体不冒称经过全量人工审查。
- 分屏 Teams、远程／云端协作继续按原指令暂缓，不借 review 引入新功能。现有服务代码仍可做静态审查及本地验证，不发布、不访问实际外部账号、不发送消息。
- 先核对正确性、权限／隔离、数据持久化与恢复、取消／并发，再核对 UI 行为和性能边界。每个确认缺陷记录复现、修复文件和相关回归。
- 包目录执行测试和 `bun typecheck`；内存较大的类型检查串行。未知问题不直接套用“已有实现就是正确”的假设。

## 批次

| 批次 | 范围 | 状态 |
|---|---|---|
| 0 | 已确认的 Workflow 两项 P1、本机 Team 启用 | 已完成，见下方 |
| 1 | Schema、Protocol、Client、Server、SDK Next、legacy SDK、API 生成 | 已完成基线；已修复下述问题，源码审查仍进行中 |
| 2 | SQLite／Drizzle、LLM、OMP、HTTP recorder、Code Mode | 基线已完成，SQLite 修复已验证，源码审查进行中 |
| 3 | Core 会话／runner／事件／历史／压缩／持久化／权限／配置 | 审查进行中，已修复并专项验证；其余源码与最终完整回归待完成 |
| 4 | Core 工具／文件系统／Shell／MCP／插件／协作／工作树 | 审查进行中，已修复并专项验证，尚未全量完成 |
| 5 | OpenCode 服务／HTTP API／CLI／宿主／兼容层 | 审查进行中，已完成多组独立回归，尚未全量完成 |
| 6 | TUI、Ink、实际引用的移植 UI | 源码审查进行中；协作专项修复后最新完整回归 1627 pass / 0 fail，类型检查通过 |
| 7 | App、Session UI、UI、Desktop、VS Code 扩展 | 已完成基线及部分源码审查／修复，剩余源码待审 |
| 8 | Console、Enterprise、Web、Stats、Function、Slack、GitHub、构建／发布脚本和其他入口 | 部分静态审查及本地验证完成，其他范围待审 |

## 批次 0：前置修复（完成）

- Workflow 恢复归属竞态：启动期控制只记录状态，运行开始后再发布进度；已有记录不能在校验前被改写。含六种内存／磁盘与控制动作组合的运行时测试 **27 pass / 0 fail**。
- 累计预算：journal 截断原子保留历史消费，追加／截断串行；连续分歧和脚本改变不重置同一 run 的预算。Workflow 引擎完整 **224 pass / 0 fail、604 断言／21 文件**。
- 宿主七文件 **58 pass / 0 fail、248 断言**；Workflow Engine、OpenCode 类型检查通过；worker 构建通过 **3691 verified files**。
- 本机 Team 已按用户要求启用，真实策略检查 `teamsEnabled=true`、`teammate=true`。当前已运行进程需重启读取新环境。
- 详细文件、原始失败与修复后的日志见 [协作 review 报告](./agent-collaboration-review.md)。以上不是全仓库完成声明。

## 全仓库 review：已确认并修复

1. **SDK Next 冷启动循环依赖**：`ApplicationTools -> Tool -> Permission -> Session runner -> ToolRegistry -> ApplicationTools.node` 在节点初始化前访问它。应用工具注册时才加载真实工具校验模块，不改变工具执行或权限策略。原始 SDK Next 4 项失败；修复后真实路由、模型输入提升、事件与宿主隔离共 **5 pass / 0 fail**。冷启动集成测试包含完整数据库与 Location 初始化，显式设置 30 秒测试期限（原测试自身已允许内部等待 10 秒，外层默认只有 5 秒）。
2. **Client 接口组缺少映射**：新增本机协作组暴露为 `server.agentView` / `server.localMessage`。在 `src/contract.ts` 补齐 `agentViews` / `localMessages`，通过 `bun run generate` 生成 Promise / Effect 客户端；没有手改生成文件。Client **16 pass / 0 fail**，类型检查通过。
3. **事件清单回归漏更新**：新增的 7 个 durable 事件分别为消息复制、输入决策、AgentTask 的 reserved/claimed/settled/delivery-failed、compaction.failed。修正旧数量并验证这些事件的 canonical identity 和 durable 登记；Schema **23 pass / 0 fail**。这不是修改事件行为。
4. **旧 SDK 消息 ID 冲突**：`data.message.user` 将全部消息和片段 ID 写成固定 `asdasd`。改为与服务端格式一致的浏览器可用 ascending ID，验证消息顺序、各片段唯一性、归属和输入不被改写；SDK JS **14 pass / 0 fail**，类型检查通过。
5. **生成器测试不兼容 Windows**：file URL 的 pathname 被误作本机路径，断言固定 POSIX 分隔符，并受 Git CRLF checkout 影响。使用 `fileURLToPath`、平台路径和仅换行归一化的内容比较；代码生成器 **66 pass / 0 fail**。没有降低契约或内容断言。
6. **Node SQLite 准备错误绕过 typed error 通道**：`db.prepare` 和配置语句发生在 try 外，缺表／语法错误成为 Effect defect。移入现有 SqlError 映射边界；真实 Node 24 SQLite 的 rows/values 和失败事务回滚／后续连接可用测试，从 **2 fail** 转为 **2 pass**。Bun 不提供 node:sqlite，测试先用 Bun 编译本包测试，再以 Node 执行；包内 `bun run test` 可复现。
7. **App 菜单缺少翻译**：为 17 个语言文件补齐 Finder、文件资源管理器、所在文件夹三个现有菜单项。App 单元 **576 pass**、browser mode **27 pass**，未修改 session/timeline 实现。
8. **Desktop 附件并发绕过累计限额**：同一次选择内串行结算剩余额度。真实文件用例预算 10 字节、并发读取 6/6/2 字节，从全部成功修正为成功／拒绝／成功，拒绝大文件后仍允许读取小文件。
9. **SSE 首条事件丢失与内部事件编码失败**：原服务端发送 connected 后才安装订阅；真实 HTTP 测试在收到 connected 后立即发布事件会超时。改为订阅安装后发送 connected，只转发公开清单事件。当前协议移除 4 个 V1-only message/part 事件，兼容清单保持不变；通过 Client generate 更新契约。Schema **24 pass**、Protocol **2 pass**、Client **16 pass**、Server **3 pass**、SDK Next **5 pass**，相关类型检查通过。
10. **App 现有契约适配遗漏**：路径默认值缺少 data/plans，SlashCommand 类型缺少已存在的 workflow 来源。补齐默认值、类型和夹具，App／Desktop 类型检查通过。
11. **SDK 启动 URL 被日志分块截断**：V1/V2 等完整 stdout 行再解析，stderr 仅保留为诊断，不能污染 stdout 行。真实子进程交错写 stdout/stderr、在监听前缀或端口中间断开；SDK JS **18 pass**。
12. **普通子代理重复运行 Stop 生命周期**：普通子代理结束曾先运行主会话 Stop 再运行 SubagentStop。SessionFork 对普通代理关闭前者，保留后者及内部查询的原策略。Hook、fresh/fork 恢复与压缩、显式压缩重试专项 **13 pass / 0 fail**。
13. **普通工具错误误报为隔离工作树错误**：同 Location 的未知工具恢复为 Unknown tool，真正迁移后的不可用工具仍返回隔离目录错误。会话工具失败持久化回归通过。
14. **Location 兼容入口缺失执行器**：没有显式替换 SessionExecution 的入口无法初始化完整 Location。兼容构建器延迟加载本机执行器，并让多个目录共享同一个路由 map；显式宿主替换仍优先。新增真实双目录执行器身份测试通过。
15. **旧配置迁移重复解码嵌套结构**：Agent 转换目标重复执行 MCP 等子结构解码；迁移直接写入已解码的 optional 字段，且部分 model capabilities 的 reasoning 错误必填。修复解码目标、按 schema 编码嵌套 MCP/thinking、允许 reasoning 部分覆盖。配置／provider 专项 **30 pass / 0 fail**，包含原有 100 轮属性测试及新增 inline SSE／partial capabilities 回归。
16. **CLI API 路径可跨主机携带 daemon 认证头**：拒绝协议相对路径及反斜线、控制字符等 URL authority 绕过；保留正常相对 API 路径。首轮原始四种恶意路径均失败，修复后通过；后续补充与校验基址同名主机的绕过回归。
17. **daemon 首次并发生成密码互相覆盖**：原共用 password.tmp，20 并发真实复现 rename 失败。复用 Flock 跨进程锁覆盖读取／生成／显式改密，独立临时文件及 scope 清理；读权限错误不当作文件缺失。20 并发与 4 个独立进程均返回同一磁盘凭据，改密和临时文件清理通过；CLI 此阶段 **9 pass / 0 fail**（追加路径用例后的最终数字待更新）。
18. **依赖替换新引入的 Location 服务未绑定**：AppNodeBuilder 只扫描原始树，替换 bootstrap 后引入的依赖在构建时成为 unbound。hasUnbound 与 compile 使用相同替换解析规则。新增回归先失败后通过，节点构建 **20 pass / 0 fail**；工作区迁移专项 **4 pass / 1 skip / 0 fail**。只修现有依赖构建，不新增远程能力。
19. **内部维护 fork 递归触发 Subagent 生命周期**：内部 Hook、memory extraction、Session Memory 和 auto-dream 的 `runStopHooks: false` fork 仍触发 SubagentStart/Stop，导致递归或重复通知。关闭这类内部 fork 的生命周期入口，普通子代理和 Workflow 保持原生命周期；内部维护专项 **13 pass / 74 断言**，Agent Hook 多轮及精确 50 轮中止 **2 pass / 28 断言**。
20. **Desktop 存储名称允许目录越界**：IPC 存储名称未限制为单个文件名；两条真实路径穿越用例可删除 userData 之外的空文件。读写／删除及清理边界统一拒绝分隔符、盘符、空名、点目录和 NUL，越界文件现在保留。
21. **Desktop 清空后异步删除覆盖后续写入**：清空 store 后异步读取／删除文件，后续 IPC 写入可能在删除前插入并丢失。按现有 electron-store 同步写入方式，将小文件检查、删除和缓存失效放在同一事件轮，IPC 同步接收错误。真实清理后立即重写用例验证新输入保留；Desktop 最新 **66 pass / 0 fail / 154 断言**，类型检查通过。
22. **Desktop 剪贴板 PNG 返回了整个 Buffer 底层内存**：`toPNG().buffer` 忽略有效字节偏移和长度；Node 真实复现 4 字节 Buffer 返回 8192 字节。现在复制有效字节生成独立 ArrayBuffer，复现只返回准确的 4 字节；Electron GUI 尚未实机验证。
23. **OpenCode 后台任务适配层丢弃取消来源**：Core `cancel(id, source)` 的 source 在 InstanceState 适配时被丢弃，Agent 的 TaskStop 误记为用户取消，影响后续恢复判断。真实注册表回归先得到错误的 `user`，修复后保留 `agent`／`user`；后台任务完整 **14 pass / 50 断言**。
24. **Desktop 本地服务退出后健康请求不停**：服务退出导致 Promise.race 拒绝，但轮询循环继续发出请求。循环现在观察真实退出状态，包括等待间隔内退出；真实 HTTP 复现原退出后仍请求 3 次，修复后只 1 次。另验证正常健康响应与认证头，Desktop **68 pass / 0 fail / 157 断言**。
25. **Desktop 共享 session 权限只认可最后创建的窗口**：每次创建窗口重装 session 回调，并捕获单个 webContents ID，导致之前窗口的通知／剪贴板权限失败。回调现在识别所有已登记且存活的主窗口；拒绝外部页面、未登记和已关闭窗口、无归属请求。明确请求 URL 优先于 origin，避免外部子帧借主页面 origin 通过。回调边界专项通过，Desktop 最新类型检查通过；Electron GUI 尚未实机验证。
26. **CLI 将所有监听失败当作端口占用重试**：自动端口仅对 EADDRINUSE 重试，其他错误立即返回，显式端口仍不重试。原实现注入 EACCES 后错误重试；修复后独立 Bun 进程中的权限错误、真实 HTTP 端口占用重试和显式端口三种场景通过。CLI 最新 **14 pass / 0 fail / 19 断言**，类型检查通过。
27. **Server CORS 本机来源前缀匹配过宽**：严格校验 localhost／127.0.0.1 的 HTTP origin 及完整 oc://renderer，拒绝伪造后缀、用户信息、路径、非法端口，支持默认本机 HTTP 端口。回归修前 **8 fail**；Server 完整 **21 pass / 0 fail / 52 断言**，最新类型检查通过。
28. **Desktop 旧配置结构错误阻断启动**：合法 JSON 的 null 在 Object.entries 抛错；数组和字符串也会被误当作配置导入。解析结果改为 unknown 并检查非空对象，坏文件跳过后继续其余迁移。独立进程、真实临时文件复现修前崩溃，修后验证六种坏数据、保留已有值、正常文件导入和重复启动不重迁；Desktop 完整 **70 pass / 0 fail / 179 断言**。
29. **Desktop 主窗口未限制外部导航和新窗口**：已有外链点击通过显式 IPC 打开系统浏览器，但未阻止外部页面导航到带本机 preload 的主窗口。现在拦截非可信 renderer 导航与重定向，禁止新窗口继承 preload；回调测试覆盖正常本地路径、外部来源、伪造来源、file/data/javascript 和弹窗。Desktop 完整 **71 pass / 0 fail / 196 断言**，类型检查通过；尚未 Electron GUI 实机验证。
30. **Location 文件系统搜索遗漏路径边界**：read/list 已校验当前 Location，glob/grep 却直接委派搜索器，真实临时目录复现 ../outside 能返回目录外文件。复用已有 lexical／realpath 校验覆盖搜索入口，拒绝父目录、绝对外部路径和越界 junction，保留内部目录及内部 junction。修前 **2 fail**；文件系统与读取边界三文件最新 **40 pass / 0 fail / 71 断言**。
31. **旧版 Skill 索引允许文件路径越界和跨来源下载**：旧入口未复用 Core 已有的路径限制。现在在下载前校验完整 Skill 条目，拒绝非法名称、父目录、百分号编码越界、反斜线、绝对路径、URL 及 Windows 尾点／空格路径；来源名称按 URL segment 编码。全部由本机 HTTP 服务验证，原六项均失败，修后通过，没有启用远程／云端协作。
32. **旧版 Skill 同名缓存跨来源混用**：缓存仅按 name 存储，第二来源实际读到第一来源的内容。按 Core 已有方式将来源 URL 的 hash 纳入缓存目录；两个本机地址、同名 Skill 的真实文件回归先失败后通过。Discovery 完整 **14 pass / 0 fail / 40 断言**，含版本发布与缓存复用。
33. **Desktop 产物收集脚本在 Windows 失败且包含输出目录自身**：Bun cp -r 实测报 illegal option，源 glob 也包含刚建立的 dist/bundles。改为原生文件 API，并从来源条目中排除输出目录；真实临时目录与两次独立脚本运行验证嵌套产物及可重复执行。Desktop 完整 **72 pass / 0 fail / 204 断言**，不执行发布脚本。
34. **插件宿主漏注册 15 类已声明 Hook**：SDK 与 Core 已定义这些事件，宿主却维护不完整的 12 项清单。改用 Hook.Events；真实插件注册、调用 Notification／Setup／子代理／SessionEnd／配置／文件／工作树等 15 类回调，修前全部未触发，修后全部触发且卸载后全部消失。插件及 Promise 适配三文件 **9 pass / 0 fail / 24 断言**。

35. **Desktop ready 后立即退出被误报为健康成功**：在 ready 消息之后、健康检查创建之前退出时，轮询直接 resolve 抢赢退出拒绝。回归修前明确得到错误的 resolved promise；所有退出分支现在等待同一个退出失败，包括 HTTP 响应途中退出。Desktop 完整 **73 pass / 0 fail / 205 断言**，未启动 Electron GUI。
36. **Core Skill 下载遗漏 Windows 路径别名校验**：名称和文件段的尾点、尾空格、冒号被接受并进入真实缓存下载流程。统一使用 segment 校验拒绝这些输入；修前六条回归失败，修后 Skill discovery／加载／内置插件三文件 **17 pass / 0 fail / 51 断言**，保留正常嵌套文件、缓存复用及原子版本更新。HTTP 为本地内存边界，不访问外部服务。

37. **快照回退可沿目录链接删除项目外文件**：真实 Windows junction 指向临时项目外目录，回退历史中不存在的路径会删除外部 victim.txt。回退／预览现在先解析最近存在的父目录并验证实际边界；只解析父目录，保留链接本身作为文件回退的语义。另保护经内部目录链接访问的运行时数据库；校验完整文件列表后才修改文件，失败时保留列表前面的正常文件。
38. **合法双点前缀目录无法创建快照**：原 startsWith("..") 将项目内 ..scope 误作越界，真实 Git 回归修前 capture 返回 undefined。改用现有完整目录包含判断，验证该目录的 capture／diff／preview／restore。快照两文件及插件 Hook 三文件合计 **12 pass / 1 skip / 0 fail / 89 断言**；跳过的是 Windows 不支持普通目录 symlink 的用例，真实 junction 用例已执行。

39. **daemon 旧健康检查会删除新服务的注册文件**：旧服务响应失败前，新服务写入 server.json，原 status／stop 都会无条件删除新登记。两条真实本机 HTTP、独立进程回归修前均失败；清理现在比较检查前的原始内容，并与注册写入共用跨进程锁。注册 finalizer 也只清理自己的内容并回收临时文件。CLI 完整 **16 pass / 0 fail / 21 断言**；补充旧登记／坏 JSON 清理和 register 作用域退出回归 **4 pass / 8 断言**，最终类型检查通过。

40. **EventV2 回调取消订阅导致漏通知，重复取消可移除其他登记**：通知直接遍历可变数组，前一个回调退订会跳过后一个；同一回调多次登记时，重复运行旧 unsubscribe 会删除另一份登记。两条回归修前分别失败，通知改为每次取列表快照，取消句柄只生效一次。EventV2 完整 **46 pass / 0 fail / 77 断言**，含持久化提交、回放、监听错误和有界队列原有覆盖。
41. **卸载插件误删同回调的其他会话 Hook 登记**：SessionPlugin 按 callback 引用 filter，会一次删掉同函数的所有登记。真实注册两个插件、卸载其中一个后，原回归调用数仍为 2 而非 3；每次注册现在有独立回调身份。插件 session／promise／hook 三文件 **10 pass / 0 fail / 37 断言**。

42. **文件搜索的 Unicode 小写转换导致高亮错位或异常**：İ 小写展开后长度增加，原实现把转换后的索引直接用于原始 DOM Range；修前三条回归出现 IndexSizeError 或选中错误文字。仅在长度变化时建立原文 UTF-16 偏移映射，保留普通文本快速路径和希腊文上下文小写语义。真实 Range 覆盖跨文本节点、emoji、连续 İ、普通英文和无匹配；App HappyDOM browser harness **36 pass / 76 断言**，SessionUI **59 pass / 131 断言**，两包最新类型检查通过。尚未实际 Chromium／Electron GUI 验证。

43. **文件查看器销毁后仍触发异步就绪通知，首次加载遗留观察器**：clearReadyWatcher 仅断开 MutationObserver，未取消已排入动画帧的回调；初次找到已就绪 ShadowRoot 的路径也未释放容器观察器。真实 DOM／动画帧回归修前 **3 fail / 1 pass**。清理现在取消帧并使旧 token 失效，就绪时释放观察器；替换渲染和等待内容的路径保持正常。App browser harness 修后 **40 pass / 83 断言**，SessionUI 最新类型检查通过。
44. **模型等选择列表加载后丢失当前选择，空结果保留失效选中键**：useFilteredList 的异步资源就绪总是重置第一项，忽略 current。修前三条实际 Hook 回归失败；空查询优先有效 current，搜索时仍选择排序后的首项，无结果和 noInitialSelection 均清空选中。覆盖同步／异步来源、Enter 选择、搜索及清空搜索。App browser harness 最新 **44 pass / 97 断言**，UI 类型检查通过。

45. **文件树与内容加载的旧请求可覆盖重置后的同目录状态**：仅比较目录字符串无法区分 A→B→A 或同目录重置；旧请求还会无条件删除新请求登记。树加载的成功／失败两条回归修前失败，现同时核对 inflight Promise 身份，finally 也只删除自身；FileProvider 内容读取应用同一身份约束。树回归验证旧内容／旧错误不进入当前状态、新请求仍去重且结果正常显示。
46. **删除或替换目录后保留旧加载状态与子节点**：目录重建后沿用 loaded=true 而不读取新内容，同名目录改为文件时还保留旧后代。两条回归修前失败；父列表刷新现在清理消失／变成文件的目录的后代、目录状态和进行中请求。增加删除中途子列表返回的用例，确认不会复活已删目录。App browser harness 最新 **49 pass / 122 断言**；FileProvider 本批通过类型检查，目录清理追加后的检查进行中。

47. **发布脚本向外部安装包 URL 附带 GitHub 令牌**：下载请求构建边界从原 sign 提取后，回归确认无匹配 release asset 时仍发送 Authorization。现只有已校验为 https://api.github.com 的 asset API 下载携带令牌，外部 fallback 不携带；保留 API 下载的 octet-stream Accept。测试只用 fixture-token，不访问真实 GitHub。
48. **发布下载文件名解码后可成为越界临时路径**：URL 尾段解码后直接 path.join，可包含编码斜线、反斜线、冒号或 NUL。请求构建时拒绝非法名称、空名及 Windows 尾点／空格；正常带空格安装包仍可用。下载请求边界修前 **11 fail / 1 pass**，修后全部通过；未执行签名程序。
49. **发布清单只校验第一个平台版本**：其他五个平台的旧版本会进入安装包下载／签名流程。实际脚本在隔离子进程、临时 YAML、模拟 HTTP／禁用 shell 的回归修前 **5 fail / 1 pass**；现逐份校验所有存在的清单，缺失版本也拒绝。Desktop 全部 **91 pass / 228 断言**，未进行实际下载／签名／上传。Desktop 类型检查通过（包 tsconfig 不包含 scripts；脚本由上述运行测试验证）。

50. **EffectFlock 心跳一直写入获取锁时的旧时间戳**：utimes 参数在创建重复 Effect 时求值，20 秒心跳周期不会刷新时间，长任务可能被当成过期锁。真实临时文件持锁 21 秒的回归修前失败；每次执行心跳时现在重新取时间。Effect／Promise 两套锁测试 **22 pass / 45 断言**，含真实多进程互斥、崩溃恢复、token 冲突与过期锁，Core 最新类型检查通过。影响现有依赖安装、仓库缓存、Team／Task 等共用锁；未修改权限或调度策略。

51. **仓库引用主机名可使缓存路径越出根目录**：..:owner/repo、git@..:owner/repo 和带端口的点主机名会被接受，cachePath 将其组合为父目录路径；缓存替换逻辑会使用该路径。纯解析回归修前六条失败，现拒绝点目录主机名、控制字符和尾点仓库段；保留合法域名端口、IPv6、普通仓库及本地文件引用。解析与真实临时 Git 缓存测试 **17 pass / 39 断言**，Core 类型检查通过。未执行外部仓库请求，也未用真实用户文件复现删除。
52. **持久化工具输出把 UTF-16 字符数误报为字节数，预览超过字节预算**：2000 个汉字实为 6000 UTF-8 字节，原结果报告 2000 且错误标记没有剩余内容。现在按 UTF-8 字节计量，预览限 2000 字节并丢弃边界处不完整编码，原始文件保留全文。汉字、emoji 及 ASCII／emoji 边界的真实文件回归通过；ToolOutputStore 完整 **13 pass / 48 断言**，相关预算／TaskOutput 与最新类型检查继续验证。

53. **弹窗独立 Solid root 在页面销毁及关闭中途 push 时泄漏**：实际 DialogProvider 经项目 Solid 编译器转换后，在 HappyDOM 渲染复现两条失败：provider dispose 没释放任何弹窗 root，close 后 push 取消计时器却留下旧弹窗。现在 provider 清理所有 root，push／show 先完成待关闭项的销毁。补充正常嵌套返回、show 替换、重复 close 及动画期间卸载，App browser harness **53 pass / 134 断言**，UI 类型检查通过。未重启应用，也未宣称 Electron GUI 实机验证。

54. **cron 把非星期字段的 7 误当作星期日**：分钟、小时、日期、月份的单值和范围中的 7 都被映射为 0。现仅星期字段启用该别名；回归验证 7 月 7 日 7:07 与字段范围，保留星期 7→0 语义。
55. **持久定时任务的并发删除／触发互相覆盖**：四个任务并发删除后实测剩余三个。删除和 tick 现在与 create 共用现有 scheduled-tasks 锁，同 tick 顺序结算，使用临时文件 rename 原子替换。真实数据库验证三个同时到期任务全部 queue 入队、全部保留 lastFiredAt；此阶段 Schedule **6 pass / 21 断言**，Core 类型检查通过。继续核查失效会话的任务边界。
56. **文件页面销毁后旧请求仍回写或弹错**：真实 Solid root dispose 后，pending 成功和失败两条回归均失败。树 owner 清理时使请求登记失效，FileProvider 同时清除内容请求登记；已有 Promise 身份检查会忽略迟到结果。App browser harness **55 pass / 138 断言**；App 类型检查通过。未重启应用服务，未宣称 GUI 实机验证。

57. **失效会话的定时任务终止整个调度循环，错过任务先删后通知**：真实数据库外键失败复现其余到期任务不再入队。每个任务隔离失败并记录诊断，错过任务在成功通知后才删除。回归验证失败任务保留、三个正常任务继续、目标会话恢复后下一轮成功入队并删除；Schedule **7 pass / 28 断言**，Core 类型检查通过。
58. **终端查询的早期批次响应被后续 DA1 查询抢走**：同队列中 sentinel 之前的查询应先结束，但全队列优先匹配显式 DA1，造成能力响应跨批次错配。修前顺序回归失败；查询与 sentinel 现在统一按发送顺序匹配，保留显式 DA1 在前的合法情况。Ink 此阶段完整 **56 pass / 462 断言**，类型检查通过。
59. **终端动画在频繁订阅变化时停滞**：每次增删普通订阅都会重置共用 interval；真实计时回归在约 500ms 中一次 tick 都没有。存在运行 interval 时保留它，只在周期实际变化时重设；继续验证没有 keepAlive 时停止。
60. **暂停后恢复的终端时钟倒退**：恢复后 now 返回暂停前 tickTime，实测从 42ms 退回 12ms。启动 interval 时重新取当前时间；真实恢复、订阅变化、改频率及停止回归通过；完整 Ink **59 pass / 466 断言**，类型检查通过。

61. **终端设置覆盖 Zed JSONC 的已有快捷键，并替换格式错误配置**：JSON.parse 遇到注释／尾逗号即回退空数组；VS Code JSONC helper 也把非数组重写为空配置。三条真实临时文件回归修前失败；Zed 复用现有 JSONC 编辑器，统一拒绝解析错误和非数组，原内容及备份保留。终端设置 **6 pass / 27 断言**。
62. **单个格式错误 IDE 登记隐藏所有正常 IDE**：workspaceFolders 是字符串或含非字符串时，整个 detectIDEs 被异常清空。登记读取边界现在校验实际字段，坏文件单独忽略，真实临时文件回归确认正常 IDE 保留。
63. **IDE 登记文件名接受非数字／越界端口**：parseInt 接受 123extra.lock，0、65536 和 NaN 也进入连接配置。读取边界现要求完整数字端口 1–65535；修前四条失败。IDE／终端设置合计 **15 pass / 46 断言**，TUI 类型检查通过；未操作真实用户编辑器配置或连接外部 IDE。
64. **Insights 坏缓存中断报告，失败的会话分析永久不再重试**：缓存 JSON 解析抛错未进入读取失败处理；已有 meta 时没有载入消息，缺失 facets 永远不提取。两条实际报告生成回归修前失败；解析异常视作缓存缺失，缺少 facets 时按需载入对应会话，在原 50 项限额内重试。两条修复后通过，完整专项结果见后续验证。

65. **Insights 模型返回值绕过类型边界，可将 HTML 标签插入报告**：session_count 的 TS number 约束运行时无效，模型字符串直接插值；错误数组／对象结构也会在摘要阶段崩溃。两条真实生成路径回归修前失败，现用 Effect Schema 逐段校验，坏段丢弃而正常段保留，数字必须为非负整数。
66. **报告 JavaScript 换行转义错误导致交互脚本无法解析**：模板中的 join 换行生成了 JS 单引号内的真实换行；直接编译实际脚本复现 SyntaxError。修正一层转义；后续 Chromium 真实点击 Copy All 验证两条建议、段间换行和内容都正确。
67. **空报告切换时区抛异常**：没有数据时不渲染 histogram 元素，脚本仍写入 null.textContent，真实 Chromium 复现。无图表时直接返回；独立 Chromium 两场景通过，覆盖无模型标签执行、复制、正常时区切换和空报告。全部页面请求本地拦截，没有启动或重启产品服务。

68. **Insights 元数据缓存只检查少数字段，合法 JSON 的缺字段缓存使报告崩溃**：缺失 user_response_times 等字段仍被当作完整数据，真实报告在 spread undefined 报错。补齐字符串、有限数值、布尔、计数映射、小时和时间戳数组校验；无效缓存从实际消息重建。
69. **会话更新后报告永久沿用旧统计和旧分析**：新增第三条用户消息后报告仍计两条。缓存现记录并比对会话 ID／更新时间，更新时重算统计并刷新对应分析；旧格式缓存重新生成。Insights 最新 **14 pass / 49 断言**，相关类型检查进行中；模型调用全部为测试 fixture。

70. **TUI 退出后迟到的事件订阅没有释放**：订阅 Promise 在卸载之后返回，cleanup 已执行而 unsubscribe 尚不存在。真实 AppStateProvider／Ink 回归修前等待退订超时；现在迟到订阅立即释放，卸载后事件和 reconnect 回调也停止处理。订阅与相邻重连／上下文恢复／压缩回归 **13 pass / 71 断言**。
71. **TUI Store 回调重订阅导致同轮重复通知，旧退订删除新登记**：直接遍历可变 Set 会重新访问回调内新增的同一监听；旧取消句柄按原函数身份删除新订阅。两条回归修前失败，现在每次登记保留独立身份，通知遍历固定快照。Store／State 渲染 **10 pass / 38 断言**，包含不相关状态变化不触发组件重绘。

72. **惰性缓存的同步初始化失败后返回 undefined**：loaded 在初始化前设为 true，首次抛错后后续读取返回未初始化值。回归修前失败；仅在初始化成功后标记已加载，保留合法 undefined 结果缓存。共用 lazy 单元 **2 pass / 7 断言**；异步 Promise 拒绝语义未改。
73. **坏定时任务文件被当作空列表，新建会覆盖原始数据**：损坏 JSON 与合法但缺字段 JSON 两种真实文件回归均确认误覆盖。现在仅 NotFound 返回空列表，解析／校验失败拒绝写入并保留原文；扫描失败释放锁并继续后续周期。补充先经历坏文件周期再恢复文件，验证三个到期任务真实入队。Schedule 完整 **10 pass / 36 断言**，Core 类型检查通过。

74. **LLM 流标识与对象原型键冲突导致工具流解析异常**：`constructor`、`__proto__`、`toString` 被误作已登记工具。所有流状态读取限定自身属性；三条回归修前失败，修后 LLM 全套 **459 pass / 30 skip / 0 fail**，类型检查通过，录制关闭。

75. **Insights 计数字典与图表标签误读原型属性**：合法工具名／分类 `constructor`、`__proto__`、`toString` 导致计数变字符串、图表 escapeHtml 崩溃。六项回归修前失败；计数容器改为无原型字典、标签仅取自身属性。Insights／Store／State 最新 **30 pass / 120 断言**。

76. **LLM 诊断脱敏遗漏**：错误 JSON 的转义引号截断匹配、自定义敏感头被正文回显、URL 用户名／密码与传输错误描述泄露假凭据，四项回归修前失败。修复结构匹配、统一使用配置的敏感头规则、脱敏 URL 及错误描述；流读取错误继承同一规则，补查询参数独立存储回显覆盖。LLM 全套 **465 pass / 30 skip / 0 fail / 1621 断言**，类型检查通过。全程本地 fixture，未访问真实服务。
77. **Insights 时区基准错位，半小时时区被截断**：缓存本机小时被当作 PT；现按已存原始时间戳生成含分钟的 UTC 小时，界面按照声明的 UTC offset 换算，保留现有固定偏移选项。旧缓存无需重跑模型分析；空偏移保留当前图表。Insights **21 pass / 83 断言**，真实 Chromium 验证 PT 初始显示、UTC、+5.5、-3.5、空输入及空报告，Copy All 原行为也通过。

78. **IDE 目录匹配遗漏盘符根目录、Windows 大小写和斜线变体**：两条真实登记文件回归修前失败。改用平台路径 relative 判定包含关系，根目录可匹配且同名前缀兄弟目录仍排除。IDE／终端设置 **17 pass / 51 断言**，TUI 类型检查通过。
79. **目录补全在筛选前截断前 100 个目录**：105 个兄弟目录后的 target 无法通过 tar 找到。缓存完整目录条目，筛选之后再限制返回条数；真实目录回归通过。
80. **添加目录确认连续 Enter 重复提交**：真实 Ink 按键复现两次 onAdd，改为同步引用保护待处理提交，失败仍可重试。相邻补全 effect 增加清理并立即清除过期建议，避免旧结果覆盖新输入。Add-dir／弹窗 **10 pass / 42 断言**；迟到文件系统结果取消目前为源码校验，未声称有独立延迟 I/O 回归。

81. **通知计时器跨 App Store 干扰，卸载后继续写状态**：两个真实 Ink root 的通知互相取消、卸载后的 Store 快照仍改变，均已复现。计时器按 Store 共享，同 Store 消费者计数控制清理，重新挂载恢复队列；另验证卸载一个消费者不影响另一个。通知与弹窗合并 **20 pass / 65 断言**。
82. **添加目录弹窗卸载后迟到的完成回调可能关闭后续弹窗**：真实 Ink 卸载后 resolve onAdd，原 onDone 仍触发。验证／提交结果现比较页面 generation，卸载或切换目标后忽略旧结果；真实回归修前失败、修后通过。
83. **小宽度截断反而返回全文**：Core 路径与 TUI 文本在 0、1、2 字符预算下出现 slice(-0) 和负预算错误。非正预算返回空串、零尾部长度不截取全文；两包各 **8 pass**，共 **68 断言**，验证普通截断及文件扩展名保留。

84. **Markdown 容错把合法 YAML 对象／数组改为字符串**：未加引号的描述冒号触发 sanitize，权限对象和 Hook 数组也被改成 block scalar。保留集合语法，损坏集合仍拒绝解析。两条回归修前失败；ConfigMarkdown／SystemContext **32 pass / 57 断言**。
85. **项目副本名称可越过指定父目录**：真实 Git 工作树以 ../escaped 成功创建到父目录外。写入前要求单一有效名称，拒绝空名、点目录与路径分隔符；保留现有自动命名和重名后缀。ProjectCopy 完整 **16 pass / 65 断言**，包含新路径检查与既有取消清理／脏工作树保留。
86. **权限保存会改写语法损坏的配置文件**：缺失闭合括号的原文仍被 jsonc-parser.modify 更新并落盘。现在写入前校验完整 JSONC 对象；损坏／非对象输入拒绝写入且原文保留。配置完整及 Markdown **23 pass / 108 断言**，原有三类保存目标、注释保留及 100 次迁移属性测试均通过。未改变权限合并规则。

87. **命令／附件展开丢失附加目录上下文**：真实 slash command、文件与 MCP 附件展开后 additionalDirectories 与说明开关变 undefined。现从既有 resolveExplicit 结果保留字段；真实展开回归修前失败、修后通过。
88. **命令和 Hook 参数中的美元序列被再次替换**：`$&` 被当作 JS 替换串，参数内 `$1` 又当占位符，结果可能重复追加。两处均改为仅匹配原模板的一次回调替换，按原模板是否存在占位符决定追加。Prompt expansion／Hook arguments／Batch 共 **19 pass / 76 断言**。

89. **引用配置把 Windows 绝对路径误作 Git 地址，~ 未正确展开**：真实 Reference／配置插件回归中本地引用消失。使用平台 absolute 判断，正确展开主目录与平台分隔符；Reference **4 pass / 7 断言**，Git 下载入口被测试隔离。新测试 Location 使用现有完整 fixture 修正类型要求。
90. **取消验证码登录未中断待处理凭据交换**：本地 Deferred／Effect.never 回归确认取消后交换 finalizer 未执行。交换现绑定 attempt scope，调用者中断也释放交换 fiber；Integration 完整 **10 pass / 31 断言**。没有连接外部服务或账号。

91. **OAuth 凭据保存失败仍显示登录成功且遗漏资源清理**：内存 SQLite 触发器拒绝插入，修前 attempt 状态为 complete。现将凭据提交与取消串行，提交成功后才发布 complete；失败记录 failed、释放 attempt scope，原凭据通过事务回滚保留。验证码及自动登录两条实际数据库回归均通过。
92. **凭据标签无法清空**：更新入口把空字符串当作未传值。改为只忽略 undefined；实际存储回归修前仍为 Personal，修后可清空。

93. **引用别名接受无法解析的反斜线**：alias 校验补齐反斜线拒绝；保留原有正斜线拒绝，避免配置列表包含无法按原名解析的引用。修前回归失败。
94. **用户 Agent 来源误判合法双点前缀子目录**：`..nested` 被 startsWith("..") 当成越界。改为完整父目录段判断，验证用户目录内路径与相邻前缀目录；修前实际 Agent 来源为 project，修后为 user。Reference／Agent definition／Agent config／Skill 四文件 **31 pass / 94 断言**。
95. **文件缓存的保护清单使回收过早停止**：保护集合包含未加载文件时，原按集合大小推断“所有文件均受保护”。改为对缓存快照做一次有界遍历，保留受保护项，回收非保护项至容量或字节上限；全部受保护时仍会正常终止。
96. **引用计数缓存重复创建假值并提前释放**：缓存 false／0／空串／undefined／null 时通过 truthiness 判断导致第二个消费者重建并把引用计数重置。改为 Map.has 判断，五种值均验证只创建一次且最后消费者卸载时才释放。
97. **空键使 scoped cache 容量回收失效**：把空串误作迭代结束。现在仅 undefined 表示没有键。缓存三文件 **16 pass / 67 断言**，修前 **7 fail**。
98. **持久化读取复活其他窗口已删除的值**：成功读取 localStorage 返回 null 时仍用旧缓存；现在清缓存并返回 null，只有读取异常才使用降级缓存。direct／prefix 两条修前失败后通过。
99. **配置归一化丢失原型名称字典项**：保存的 `__proto__` 文件状态被当作对象原型而从序列化中消失。合并容器改无原型对象，并只判断默认值自身键，保留合法字典键。
100. **持久化迁移写入失败仍删除旧数据**：scope 写入错误被降级层吞掉后迁移仍删除源数据，配额回收也会先删迁移源。迁移期间保护源键，写入后确认读回值一致才删除旧值。异常／配额失败各有回归；持久化完整 **19 pass / 44 断言**。没有修改会话或 timeline 实现。

101. **文件路径转换破坏实际文件名及标准 Windows URL**：raw 路径的 #／?／百分号被误作 URL 内容，Git 引号中的非 ASCII 字符按低字节截断，file:///C:/... 无法正确去掉工作区。仅对 file URL 解码与去 query/hash、识别 URL 盘符前缀，Git 转义按 UTF-8 字节解码。原 3 fail，路径／watcher **42 pass / 102 断言**，含文件标签往返。
102. **文件树／文件内容／视图状态误把合法原型名称当作已有文件**：constructor／__proto__／toString 分别返回 Object 成员而非文件，视图滚动状态未保存。三个字典改为无原型容器，目录重置也保留该边界。真实 Solid Store 验证树加载／重置、内容读取／目录切换、滚动／选区持久化及重新加载：树 **10 pass / 53 断言**，内容 **3 pass / 12 断言**，视图 **3 pass / 24 断言**。仅宿主 SDK／平台上下文用本地夹具替换。
103. **Windows 工作树路径分隔符差异导致等待永不完成**：C:\\... 与 C:/... 创建两个 waiter，ready 事件只能释放其中一个。复用已有 pathKey 标准化；验证共享 waiter、ready 状态及服务 scope 隔离，Worktree **6 pass / 12 断言**。

104. **终端复制按过期数组下标覆盖其他终端**：复制请求返回时重新按源终端 ID 定位，重排后仍替换正确目标；源终端已关闭则回收新建 PTY，不复活标签。
105. **终端迟到创建与失败回滚越过生命周期或覆盖新值**：owner 卸载／workspace clear 后回收迟到的创建和复制；更新失败按字段及请求顺序结算，保留较新的成功值、正确处理连续失败与不同字段并发。原 4 fail，追加双失败回归复现后补齐；终端专项 **14 pass / 19 断言**。
106. **Team 成员更新期间可被并发读为不存在**：Core 完整回归出现 same-name 并发路由失败，而独立路由文件 21 项通过。受控真实文件写入回归稳定复现 `team.json` 截断期间 get/findBySession 返回 undefined。Team 与 mailbox 改为独立临时文件写入后原子 rename，取消清理临时文件；不改变 Team 路由、Static 权限或消息语义。读写与取消三项通过；随后合并路由 **23 pass / 1 fail**，诊断发现 Windows rename 在并发读取期间偶发 EPERM，已加入仅针对 Windows 占用错误的有限重试，持续失败仍报错并保留旧数据。新增瞬时／持续／非重试错误回归正在验证。

107. **Team 不同名称共享收件箱**：`review/a` 与 `review?a` 被路径清洗成同一目录，名称分配却只比较原字符串。分配与注册改为比较同一收件箱键，保留显示名称并在冲突时加序号；读取旧消息核对 Team 和收件人，防止历史碰撞串读。真实文件回归覆盖自动分配、显式冲突、收件人隔离与相同消息 ID；初步三文件 **13 pass / 97 断言**，补充自动注册覆盖待收集。
108. **App 错误展示可被损坏的错误载荷再次打断**：两个 named-error guard 只验证 data 是对象，随后直接 trim/map。新增完整字段校验，损坏数据使用原错误消息或既有 fallback；正常配置 issue 数字路径继续支持。修前八项失败，修后 **20 pass / 29 断言**。
109. **搜索框 Unicode 编辑与反向选区锚点错误**：全局搜索快捷编辑按 UTF-16 单元移动／删除，拆开 emoji 与组合字符；Shift+Home/End 错用 selectionStart 作为反向选择锚点。改用 Intl.Segmenter 的字符簇边界并保留真实锚点，支持完整字符输入。修前六项失败，新增七项通过，覆盖 emoji、组合音标、ZWJ、旗帜、shift 方向键、边界、ASCII 与修饰键。没有更改 Session／Timeline。

110. **并发 OAuth 刷新重复消耗同一轮换令牌**：八个并发请求对同一过期凭据同时刷新，真实内存数据库与本地一次性令牌实现稳定复现失败。Integration 按凭据 ID 使用跨 Location 的进程内 keyed mutex，获得锁后重读凭据；新值写入后等待方复用。失败／取消释放锁，其他凭据不受阻。Integration／Credential **16 pass / 56 断言**，不涉及实际云账号。
111. **终端并发新建出现重复编号**：编号只从已返回的终端分配，两个未完成的创建都拿到同一编号。以独立请求身份预留编号，成功／失败释放，clear／dispose 失效；旧请求的 finally 不会释放新一代同编号请求。修前两项失败，三项新增覆盖逆序完成、失败重试、clear 后迟到响应。

112. **App 连接凭据编码与服务端 UTF-8 不一致**：直接 btoa 会拒绝中文／emoji，对重音字母则产生 Latin-1 字节；服务端按 UTF-8 编码 Basic auth，导致正确凭据也无法连接。改为 TextEncoder 后标准 Base64，保留默认用户名及密码内冒号；三项新增回归修前失败，中文／emoji／重音字母往返及服务端字节一致性修后通过。

113. **App SDK 包装层丢失数组格式请求头**：将 headers tuple 数组直接展开进对象，生成数字键，自定义头丢失。数组／Headers 统一用 Headers 正规化后再合并鉴权；真实 SDK 请求构造回归覆盖重复自定义头合并、Unicode Basic auth、覆盖旧鉴权及不产生数字头。三文件 **18 pass / 33 断言**。

114. **Desktop 安装中再次检查可覆盖更新状态及下载目标**：install 等待 stop 期间，check 会重新启动检查／下载并将 installing 状态覆盖为 ready。安装期间 check 直接返回 installing，保留当前下载目标。受控 stop promise 稳定复现，修复后 updater／subscriptions／window-registry **15 pass / 34 断言**，Desktop 类型通过。没有调用实际退出、重启、下载或安装。

115. **Stats 指定 provider 的模型统计混合其他 provider 同名模型**：名称解析筛选 provider，后续统计却只匹配 model；真实 comparison 入口注入本地数据复现 100／400 均混为 500。统计范围增加 provider 匹配，保留现有全站排名语义和 provider 别名。回归验证独立 totals、份额及别名。

116. **Stats 特殊名称命中对象原型属性**：__proto__ 模型在聚合后消失，constructor provider 的 author 返回 Object 构造函数；目录页同类标签及 lab lookup 两条回归也失败。聚合字典使用无原型对象，显示名及别名映射仅匹配自有属性；不限制合法自定义名称。

117. **Stats 错误识别遇循环 cause 栈溢出**：缺失 unique_users 列的兼容检测递归遍历未知错误，循环 Error.cause／元数据使错误处理自身失败。两条回归修前失败；改为带访问集合的迭代遍历，保留嵌套数据库错误识别，并覆盖深层包装与普通非匹配错误。

118. **Stats 首页排行榜忽略所选时间区间**：UI 按 range 取榜单，后端每个 range 却都计算 1W。两天隔六天的真实首页数据回归确认 1D 错带旧模型；现按请求区间计算，1D 仅当日模型、1W 保留周内两模型，覆盖顺序及 token 数。

119. **Console memo 初始化失败后永久返回 undefined，重置漏清理假值**：loaded 在执行工厂前置为 true；工厂抛错后后续调用不再重试。改为成功赋值后标记，reset 根据是否加载决定 cleanup。修前五项失败；失败重试、稳定缓存和五种假值清理回归修后通过，合并日期／订阅 **20 pass / 0 fail / 58 断言**，console-core 类型通过。

120. **Console 请求级 actor 缓存混用不同 workspace 权限**：同请求先解析 account 后访问 workspace 会得到 account；先解析 workspace A 后访问 B 会沿用 A 的身份／角色，甚至未校验 B 的成员资格。真实 getActor 与 Drizzle SQL 构造配本地数据边界，修前三项失败。缓存按 workspace 分键，account 使用独立键，保留现有 locals.actor 失效入口；验证并发 A/B、同 workspace 去重、无权 workspace 拒绝、登出失效和跨请求隔离。合并 **25 pass / 0 fail / 69 断言**；最新 Console App 类型复核中。

121. **Code Mode parseInt 对沙箱值忽略进制参数**：SandboxDate／URLSearchParams 等走特殊分支时没有传 radix，与 Number.parseInt 结果不同。真实解释器回归修前失败；统一转换后的解析路径，保留既有沙箱值转字符串语义。Code Mode 完整 **264 pass / 0 fail / 788 断言**，类型检查通过；未扩大沙箱能力。

122. **Code Mode 工具发现把名称内的点号误作层级分隔符**：custom.ns／read.item 的字面名称与 custom→ns→read→item 被展示为同一路径，搜索 namespace 与调用签名均错误。内部索引保留原始路径段，含点号的名称生成唯一括号表达式；普通路径保持兼容。回归覆盖目录、命名空间检索、精确搜索、两种真实工具调用；全套 **265 pass / 0 fail / 795 断言**，类型检查通过。

123. **空 Agent Markdown 文件导致整个 Agent 列表加载失败**：空内容通过 `content && decode(...)` 返回空字符串，又被仅排除 undefined 的过滤器保留，读取 permissions 时抛 TypeError。真实临时目录中空文件与有效定义共存，修前失败；空内容明确返回 undefined，正常定义继续加载。配置目录全部 **83 pass / 0 fail / 276 断言**，Core 类型检查通过。

124. **成员／工作区删除后旧 API Key 仍通过 Console 鉴权**：真实 `User.remove` 更新与 handler 的 Drizzle 查询在本地 SQLite 执行，修前已撤销成员和工作区两项仍到达计费校验。鉴权查询补齐 User／Workspace 的 timeDeleted 检查，五项回归全部通过，包含正常成员、删除 Key 和其他成员隔离。Console Core／App 类型检查通过。测试未连接云端。

125. **Provider 设置列表向浏览器泄露完整密钥**：服务端直接返回 credentials，浏览器才遮盖文本，普通成员同样能取得完整值。真实列表查询修前三项失败；列表现在仅序列化 credentialsDisplay，短密钥全部遮盖，页面直接使用显示字段。正常长密钥显示格式保留；服务端模型调用仍从数据库取凭据。Console Core 全套 **28 pass / 8 skip / 0 fail / 81 断言**，Core 类型通过，App 最新类型结果待收集。

126. **Skill 显式 reload 后仍使用旧内容／保留已删除文件**：缓存独立于重载生命周期且从不失效，真实临时 Skill 修改后仍返回旧文本。缓存随 State 成功重建切换实例，进行中的旧读取只能写回旧缓存；保留正常重复读取的缓存。覆盖编辑、删除、URL 旧读取与 reload 交错，Skill／配置／发现相关 **19 pass / 0 fail / 60 断言**，Core 类型检查通过。

127. **Npm.install 忽略同名依赖版本变化及删除**：原变更检测仅比较包名，manifest 更新、显式 add 指定新版本和删除依赖三项真实本地包回归均失败。现比较各依赖类别的名称与规格，以及显式安装要求；三项修复通过，正在补充无变更时不重装的回归。

128. **PTY 重连回放在分块边界破坏 emoji，中文帧超过字节上限**：原按 UTF-16 长度 slice，切开代理对后 WebSocket 编码产生替换字符；真实逐帧 UTF-8 编码回归修前失败。现在按最多 64 KiB 的 UTF-8 完整字符分帧，保留帧首 BOM。PTY 专项 **14 pass / 6 skip / 0 fail**；跳过的是现有不支持 Windows 的 native PTY 用例，协议回归均执行。

129. **EffectFlock 等锁期间无法取消**：整个 acquireRelease 获取阶段不可中断，包括最长五分钟重试；真实持锁／等待／取消回归必须释放原锁后才能退出。仅单次原子获取及 release finalizer 登记保持不可中断，重试等待恢复可取消。两类锁完整 **23 pass / 0 fail / 48 断言**，包含心跳、多进程互斥及过期恢复。

130. **FileMutation 删除文件不发布 unlink 通知**：真实文件已删但订阅数组为空，文件树依赖事件时不会及时移除旧条目。仅实际删除后发布现有 FileSystemWatcher unlink 事件，不存在文件不重复通知；FileMutation／LocationMutation **26 pass / 45 断言**，真实 ApplyPatch 工具 **9 pass / 29 断言**，均零失败。

131. **流式 Markdown 把分批到达的代码块语言头当成正文**：例如首批 `~~~type`、后批 `script title=example`，原结果语言停在 type 且正文混入后半段。首行换行前重新解析语言头，首行完整后继续复用原有正文增量路径；反引号／波浪号两项修前失败，修后 Session UI 全套 **61 pass / 0 fail / 135 断言**，类型检查通过。

132. **Markdown 特殊语言名触发原型属性并使高亮器报错**：constructor／__proto__／toString 被 in 判为内置语言；真实 Marked／Shiki 修前三项抛错，且可能污染共享高亮器状态。普通 Markdown、原生解析结果及流式 worker 的语言判断改为自有属性检查，未知语言按既有 text 回退。UI 全套 **14 pass / 0 fail / 24 断言**，UI 和 Session UI 类型检查通过。

133. **原生 Markdown 代码实体重复解码改变原文**：`&amp;quot;`／`&amp;#39;` 先解 amp 再解引号，原本要展示的实体文本变成引号。仅匹配原输入执行一次实体替换；独立原生解析回归修前失败，修后保持实体字面文本。包含在上述 UI 全套中；测试仅隔离 Solid Context 装配，使用真实解析器和高亮器。

134. **消息片段缓存误读对象原型导致渲染异常**：片段 ID 为 constructor／__proto__／toString 时，空缓存返回继承的非字符串属性，调用 trim 抛错。仅读取自有缓存项，并保留自有空字符串覆盖原文的语义；三项修前失败，修后 Session UI 全套 **64 pass / 0 fail / 144 断言**，类型检查通过，日志 `session-ui-text-final.log`、`session-ui-text-type.log`。

135. **大范围文件批注逐行查 DOM 阻塞界面**：虚拟化文件只挂载少量节点时，2 万行范围仍进行 20,002 次 DOM 查询，HappyDOM 基线约 526ms。改为只扫描已渲染行，同场景 3 次查询约 2ms；验证反向范围、行号栏、批注行、非选中行、旧高亮清除及可见区域外的范围。App browser harness **83 pass / 0 fail / 231 断言**，Session UI 类型检查通过；这些耗时是测试环境数据，不冒称实机 GUI 基准。

136. **主题对比度公式使用错误的绿色权重**：黑白被算为 18.436 而非 21，自动图标前景因此错选更亮的灰阶。按 WCAG sRGB 相对亮度修正绿色系数和线性化阈值；已验证黑白、三原色、相同颜色，以及真实 mapV2Foreground 的灰阶选择。修前两项失败，修后 UI 全套 **16 pass / 0 fail / 31 断言**，类型检查通过。

137. **旧主题预览恢复覆盖新选择**：懒加载旧主题时取消预览，再选择新主题，旧 Promise 完成仍把旧 CSS 写到新主题名下。恢复时固定目标 ID，并检查当前选择和预览状态；真实懒加载回归修前失败，修后通过。

138. **主题映射继承原型属性导致错误名称或崩溃**：constructor／__proto__／toString 被当作已加载主题或内置名称。主题缓存和名称均限定自有属性；真实组件三项回归从失败转为通过，自定义主题正常注册／预览／提交仍通过。

139. **无效持久化颜色模式进入主题状态**：本地存储及跨窗口 storage 事件直接断言为 ColorScheme，无效值可被写入 DOM color-scheme。统一解析，非 light／dark 值按原 system 默认处理；真实组件启动和事件回归通过。

140. **主题组件卸载后仍执行异步预览**：卸载后 Promise 回调继续修改全局样式并通知宿主。将主题应用限制在组件存活期间；修前卸载后回调从 1 增到 2，修后不再增加。137–140 及正常自定义主题、取消／提交／存储行为均通过；App browser harness **90 pass / 0 fail / 258 断言**，UI 类型检查通过。测试用真实 Vite/Solid 编译及主题懒加载，未运行或重启用户应用。

141. **大文件等长编辑复用旧渲染缓存**：sampledChecksum 只抽取几个片段，片段间隙及末尾编辑不改变 cacheKey。真实 Pierre FileRenderer 行缓存回归中，60 万字符文件的中部／末尾修改仍返回旧内容，两项修前失败。保持现有导出及小文件键，复用完整 checksum 覆盖大文件全部内容；Session UI 全套 **72 pass / 0 fail / 151 断言**，Core／Session UI 类型检查通过。Bun 实测平均耗时：60 万字符约 1.9ms、500 万约 16ms、1000 万约 31ms；完整扫描比抽样慢，这是防止漏掉实际编辑所需的开销，不宣称零性能代价。

142. **中文批注组合输入误提交／取消**：LineCommentEditorV2 将输入法 Enter／Escape 当作普通快捷键，候选词尚未确认就提交或关闭。组合输入标记及 Safari 的 keyCode 229 路径跳过这些快捷键；三项修前失败，修后保留普通 Enter 提交、Shift+Enter 换行和 Escape 取消。App browser harness **94 pass / 0 fail / 271 断言**，UI 类型检查通过。

143. **调用者取消等待导致后台任务清理和通知丢失**：无 durable settlement 的任务先标记 cancelled，再在调用者 fiber 中执行 onCancel；调用者中断后清理被打断，后续 cancel 也无法重试。状态提交及清理启动保持原子，清理绑定注册表 owner scope，调用者仅可取消等待。真实 Deferred 回归修前只执行 interrupted，修后继续 cleaned／notified，重复取消不重复通知；owner 关闭会中断清理。BackgroundJob **21 pass / 470 断言**，任务验收 **3 pass / 12 断言**，后台 Shell HTTP **6 pass / 26 断言**，Core 类型检查通过。

144. **LSP 初始化传错进程 ID**：initialize.processId 传的是语言服务器自己的 PID，服务器无法据此监测客户端宿主退出。改为宿主 process.pid；真实本机 stdio JSON-RPC 子进程回归修前失败，修后通过，未操作用户运行进程。

145. **同文件并发 LSP 同步重复打开并重复版本**：20 个并发 notify.open 发送 20 条 didOpen。复用现有 KeyedMutex 按规范化文件路径串行化读取／版本推进／通知；修后只开一次、版本 0–19 连续，读取失败释放锁，另一文件可独立同步。LSP 完整 **61 pass / 0 fail / 80 断言**。

146. **格式化器失败日志泄露环境变量值**：真实子进程非零退出及启动失败，两路径均把虚构密钥写入日志。移除失败日志中的环境变量展开，保留命令／文件／错误原因；两项修前失败，修后通过，子进程仍按原配置接收环境变量。

147. **格式化器错误替换特殊文件名及重复占位符**：路径中的 $& 被 String.replace 当替换语法，实际写到错误文件；第二个 $FILE 未替换。以回调按字面值替换所有占位符。真实 cash$&.placeholder 文件回归修前未被更新，修后内容及两个参数均正确；Formatter 全套 **14 pass / 0 fail / 23 断言**。OpenCode 类型检查通过。

148. **Go／Kotlin 根目录查找提前回退**：无 go.work 时未继续查找嵌套 go.mod；Kotlin settings 缺失时也跳过 wrapper／build／Maven。前置探测改用已有 StrictNearestRoot，只在最后回退。真实目录逐步添加标志的回归均先失败后通过，保留原优先顺序。

149. **项目关闭期间迟到的 LSP 子进程泄漏**：实例关闭时标记 disposed；spawn 或 initialize 迟到返回后立即停止子进程／客户端，不登记至已关闭实例。真实 stdio 子进程覆盖两个阶段，修前 spawn 场景失败，修后通过。退出测试已改为有超时的实际退出状态等待，避免将发出终止请求等同于退出事件已经到达。

150. **Dockerfile 无扩展名导致语言服务无法匹配**：服务匹配用完整路径作为扩展名回退，匹配不到 Dockerfile。两处匹配改为 basename 回退；真实配置服务测试修前 hasClients 为 false，修后正确匹配并完成握手。

151. **无扩展名文件发送错误语言类型**：Dockerfile／Makefile 被标记 plaintext。用小写 basename 查询无扩展名映射，补齐 dockerfile，且仅读取映射自有属性。真实 didOpen 通信验证 Dockerfile、大小写 Makefile、普通扩展名、未知及 constructor 文件。Windows 大小写不敏感夹具使用独立目录，避免把 didChange 误当 didOpen。

152. **LSP 项目标志通配符与 .NET 文件名未匹配**：根目录 helper 将 *.tf／*.cabal 等当字面文件名；.NET 使用无名称的 .csproj／.sln 等。仅在 LSP 边界展开已有通配符，按最近目录及原标志顺序查找，保留文件和目录标志；.NET 改为匹配具名项目文件。C#／Razor／F#／Terraform／Haskell 五项修前失败，修后通过；补充 Swift 目录标志与查找边界覆盖。

153. **Nix 根目录忽略本地 flake 并使用非 Git 占位路径**：区分未找到 flake 与当前目录确有 flake，回退 worktree 时排除非 Git 项目的 / 哨兵。真实目录测试验证无 Git 回退、有效 worktree、本地／嵌套 flake；修前失败，修后通过。

154. **ACP 旧加载失败删除新目录缓存**：get／refresh 的旧请求失败后无条件移除目录缓存。清理现在校验仍是当前缓存条目；两个 Deferred 门控回归修前失败，修后新 snapshot 保留；补充当前请求失败仍可重新加载的覆盖。

155. **ACP 差异预览失败导致权限请求悬空**：读取文件／生成预览发生在 requestPermission 错误处理之前，异常被外层队列吞掉且无回复。可选预览失败时保留原始参数及位置，继续实际审批；真实目录读失败回归修前超时，修后完成请求和回复。

156. **ACP 客户端编辑未完成即回复批准**：writeTextFile 被 void 丢弃，拒绝也不会进入已有 catch。现在等待写入完成或失败后再走既有回复策略；真实临时文件及门控写入修前提前回复，修后顺序正确，拒绝写入不产生未处理拒绝且队列继续。

157. **ACP 用量 SDK 错误绕过已有恢复分支**：messageLoaderFromSDK 用 Effect.promise 将传输拒绝变成 defect，sendUpdate 的 catch 无法处理。改为 tryPromise 提供正常错误通道；拒绝的 SDK Promise 回归修前失败，修后被恢复。

158. **ACP 同时间戳会话跨页丢失**：仅以更新时间作为排他 cursor，102 个同时间戳会话翻页后丢 2 个。按更新时间和 session ID 稳定排序，以二者作为 opaque cursor，兼容旧数字 cursor。真实服务逻辑回归覆盖边界项被删除后仍可取剩余两项、无重复、旧 cursor 及原正常分页。

159. **ACP 将原型属性当成配置模型／推理强度**：constructor／toString 被当成模型、原型 variant 被接受，未知 provider 还能触发属性读取崩溃。配置解析、实际模型校验、默认模型及 context limit 查询只读取自有条目；四项服务回归及两种 context limit 查询修前失败，修后通过。

160. **ACP 会话间相同工具调用 ID 串扰**：工具开始标记和 Shell 输出缓存只按 provider call ID 索引，其他会话同 ID 时缺失开始消息／首次输出。按 session ID 和真实 part ID 隔离内部状态；跨会话回归修前失败，修后正常，补充会话 A 完成不清除 B 缓存的断言。

161. **ACP 事件订阅传输失败后永久停止**：连接拒绝及异步流异常跳出循环，只在 start 外吞掉错误，后续消息永不送达。将这两类失败送入原有一秒重连路径；两项本地事件流回归修前超时，修后重新订阅并收到真实 delta 转换结果，正常 stop 保留。

162. **ACP 客户端断开时命令列表通知未处理拒绝**：延迟通知丢弃返回 Promise，客户端拒绝会冒泡到进程未处理拒绝。补齐通知失败处理；真实拒绝回归修前失败，修后通过。ACP 最终 **144 pass / 0 fail / 306 断言**，OpenCode 类型检查通过，worker **3693 verified files**。

163. **Windows 解压路径被作为 PowerShell 代码／通配符解释**：压缩包或目标路径含单引号、方括号时真实解压失败。路径改由子进程环境传递，Expand-Archive 使用 LiteralPath 和终止错误；普通／单引号／方括号路径 **3 pass**，修前后两种失败，修后均提取出正确内容。

164. **兼容插件元数据特殊 ID 丢失及无效容器崩溃**：constructor／toString 被误读为已有条目，__proto__ 不能持久化；null／数组／字符串 JSON 导致报错或写入丢失。读取后验证对象容器并使用无原型字典。六个真实文件回归修前失败，修后通过。此兼容元数据模块目前只找到测试入口，不夸大主链路影响。

165. **旧仓库引用工具遗漏已有缓存路径校验修复**：OpenCode 兼容解析器仍接受纯点 host、尾点段及 NUL；Core 对应实现已修正。同步 Core 的现有验证规则，五个失败用例恢复为明确的 InvalidRepositoryReferenceError。元数据／仓库两文件最终 **20 pass / 0 fail / 67 断言**，含 12 个真实进程并发元数据写入。旧工具的解析函数仍被 GitHub CLI 引用，缓存路径方法未找到实际调用者，未访问远程仓库。

166. **插件弃用检测按子串误跳过本地插件**：文件路径、其他包或 scope 中出现旧包名就被静默跳过。改为解析真实 npm 包名并识别 alias，本地路径不按 npm 包退役。真实本地插件初始化写入产物回归及包名对照修前失败，修后通过。

167. **插件事件回调失败破坏分发**：同步 throw 会中断后续 Hook，异步拒绝无人处理。沿用现有 EffectBridge 异步调用，独立捕获并记录每个回调失败；真实插件文件覆盖同步／异步失败和后续正常 Hook 写入。loader／shared／trigger **47 pass / 0 fail / 67 断言**，保留普通同步与异步 transform 回归。

168. **本机 OAuth 回调监听所有网卡**：浏览器登录回调使用无 host 的 listen，真实服务器地址为 ::。明确绑定 127.0.0.1；测试仅将端口替换为系统临时端口，保留真实 HTTP 服务器，没有打开浏览器或访问实际认证服务。

169. **OAuth 取消／失败后未关闭本机回调服务**：停止服务器只在 await token 成功后执行。放入 finally；真实 /cancel 及 provider error 两轮均释放监听，并能重新启动。两项初始断言为 ::／listening=true，修后为 127.0.0.1／false；认证及回调专项 **17 pass / 31 断言**，阶段类型检查和 worker 构建通过。

170. **OAuth fetch 丢失 Request 的 POST 内容及原始头**：将 Request 转成 URL 时仅转发 init，真实本机 HTTP 收到 GET／空 body／缺少原始 header。保留 Request 作为请求对象并合并请求头；修后正确发送 POST 内容和两类 header，也保留 WebSocket 的原回退规则。

171. **OAuth fetch 修改调用者头并破坏切换后的 API Key 认证**：在读取当前认证模式前删除 Authorization，会修改调用者传入的 Headers／对象，且切换 API Key 后空认证透传。去除原地删除，只在 OAuth 分支构造独立头并设置 access token；真实本机 HTTP 验证切换后的 key 仍在、调用者 header 不变。认证／回调／WebSocket 完整 **49 pass / 0 fail / 174 断言**。

172. **连接池清理漏掉仍在握手的 WebSocket**：socket 只在连接成功后进入池条目，remove/close 不能取消 pending handshake，清理后仍可能发送模型请求。为池条目增加独立生命周期信号，握手与调用者取消共同生效，返回 socket 后再次检查，并阻止已清理请求落入 HTTP 回退。真实本机延迟握手两项修前均失败，修后 WebSocket 全套 **32 pass / 0 fail / 150 断言**，覆盖删除后重新连接、已有活动流、HTTP 回退及连接复用。

173. **OAuth 监听启动失败后无法重试／并发启动未等监听就绪**：ChatGPT 原缓存失败的 server；xAI 只处理 error 事件，Bun 同步 listen 异常仍留下引用。两者记录共享启动 Promise，失败按服务器身份清理缓存，后续启动重新监听。真实本机占用临时端口和并发启动回归通过。

174. **重复 OAuth 登录使旧回调悬空或关闭新监听**：ChatGPT 覆盖旧 pending 未拒绝；xAI 虽拒绝旧 pending，但旧 callback finally 无条件关闭共享监听。两者按 state 记录监听归属，替换时结束旧 pending，只有当前 attempt 能关闭监听；提前处理尚未被 UI await 的拒绝，超时只清理自己的 pending。真实本机回调与重试 **7 pass / 0 fail / 25 断言**。

175. **Copilot 请求头丢失及重复认证**：将 Headers／元组强制当普通对象展开会丢头；只删除小写 authorization 留下大写旧头，真实 HTTP 收到两个 Bearer token。改用独立 Headers 合并，大小写无关地覆盖认证、删除旧 x-api-key，并保留已有 x-initiator。三类 HeadersInit 的本机 HTTP 测试修前失败，修后通过，调用者头不被修改。

176. **Copilot 不读取 Request 自带头与消息内容**：仅分析 init.body，Request 输入的图像标记与 agent continuation 被当普通用户消息，原头也丢失。读取 Request 的副本进行分类并保留原请求传输；真实本机 HTTP 验证图像、agent 标记、原头及 body。Copilot 请求／模型相邻回归 **9 pass / 0 fail / 32 断言**。

177. **Snowflake SSE 修正依赖网络分块边界**：原实现逐 chunk 替换空 role，字段跨块时修正失效。改用标准 UTF-8 解码流并按完整 SSE 行处理，保留末尾没有换行的数据及取消／错误传播。七种字节切分含中文边界的回归原有四项失败；修复后 Snowflake **16 pass / 0 fail / 45 断言**，包括流取消和上游错误。

178. **Copilot 模型与 reasoning variant 的原型键丢失**：`id in result` 将 constructor／toString／__proto__ 误当已有模型，普通对象的 __proto__ variant 也无法作为真实自有条目输出。两处字典使用无原型对象；真实本机 models HTTP 回归修前只留下 ordinary，修复后验证完整模型及 variant 清单，相邻 **10 pass / 0 fail / 50 断言**。

179. **DigitalOcean 本机登录回调监听所有网卡**：与第 168 项同类的另一入口仍为 ::；改为 127.0.0.1。独立 Bun 测试进程只替换 open 浏览器边界、监听系统临时端口，真实 HTTP 修前断言失败；没有打开浏览器、连接云账号或操作用户现有端口。

180. **OAuth 非法回调可终止合法登录，DigitalOcean JSON null 可触发异常**：四个现有插件都在错误 state 时拒绝／清除当前 pending，有的 error 分支甚至先于 state 验证。现在先验证 state，非法请求只返回 400，保持当前等待；合法 provider 错误仍正常结束。DigitalOcean 另验证 JSON 容器、token 和 expires 字段类型，Snowflake URL 解析使用固定本机基址而非未经校验的 Host。四入口的本机 HTTP 回归验证无效 state 后仍可合法完成取消；DigitalOcean 覆盖 null、数组、字符串和非法 JSON。

181. **DigitalOcean／Snowflake 的登录启动及替换生命周期错误**：补齐失败监听缓存清理、共享启动 Promise、旧 pending 结束及 state 归属清理；Snowflake token exchange 期间超时不再因 pending 已提取而失效。独立进程验证真实重复登录、旧回调结束后新监听仍活跃、合法错误回调最终关闭。认证相关五文件 **70 pass / 0 fail / 223 断言**，其中独立子进程用真实 HTTP 和 node:assert 验证两入口，不污染其他测试的浏览器模块。

182. **记忆／内部 fork 被误注册为 Team Agent**（用户截图）：SessionFork 的非 ordinary 分支直接继承 parentTeam，导致 side_question／extract_memories／session_memory／auto_dream 都进入成员清单。改为只有明确 teamMember=true 的普通 Agent fork 能注册，Workflow 边界保持不变。TUI 过滤旧 roster 中明确的内部 querySource，避免遗留成员进入底部列表和等待计数。真实 fork／数据库测试覆盖四来源，后台 UI 投影覆盖历史成员。

183. **Agent 名称显示 ses_...**（用户截图）：没有显式 teamMemberName 时使用 child.id 分配名字。默认改为角色名并沿用 TeamStore 冲突编号；旧 Session ID 名称在 TUI 使用实际 Agent 角色显示。真实注册验证 specialist／specialist-2，UI 验证 explore，Session ID 仍仅作路由身份。

184. **底部 x 停止无效／假停止**（用户截图）：Team 投影忽略 stopped/dismissed 集合；停止前就标记 killed；正在查看的 Agent 被选中后 x 反而写入输入框。改为等待 abortSession 成功后更新状态，失败保留运行并显示错误，Team 投影尊重确认的停止与清除，管理列表选中当前查看 Agent 时 x 也执行停止。权限等待／暂停状态不会被直接当完成项清除。实际按键验证延迟成功、服务端失败、再次清除和正在查看的 Agent，相关 **5 pass / 0 fail / 18 断言**。

185. **认证入口的无效选择／插件拒绝绕过正常错误处理**：ProviderAuth 未校验 provider 和 method 就解引用，authorize／callback 使用 Effect.promise 将插件拒绝变成 defect。真实本地插件复现后，增加自有 provider／非负整数下标校验，插件 Promise 拒绝映射到已有 ValidationFailed／OauthCallbackFailed，不改变协议。覆盖未知 provider、constructor、负数／小数／越界下标、API 方法和两种插件拒绝；auth-override 完整 **3 pass / 21 断言**。

186. **Provider 嵌套错误信息没有被提取**：对象类型的 error 提前短路，error.message 永远不会被读取；非字符串顶层 message 也遮蔽有效嵌套文本。按原优先级选择第一个非空字符串，保留完整 responseBody。四种真实 APICallError 回归修前两败，修后全部通过；与认证入口合计 **7 pass / 0 fail / 29 断言**。

187. **Function 分享数据依赖存储遍历顺序且特殊消息 ID 会破坏字典**：`/share_data` 在一次遍历中直接把 Part 挂到 Message，Part 先出现时会因 Message 尚不存在而返回 500；普通对象还会把 `__proto__`、`constructor` 等 ID 当作原型成员。改为无原型消息字典并分两阶段组装，孤立 Part 不再使整个分享读取失败。真实 handler 回归修前 **0 pass / 1 fail**，修后覆盖 Part 先存及 `__proto__` ID。

188. **Enterprise S3/R2 列表只读取第一页且未解码 XML Key**：`Storage.Adapter.list` 忽略 `IsTruncated` 和 continuation token，超过单页的对象会在分享删除和 legacy 迁移中遗漏；XML 实体也被原样当作存储路径。现在逐页读取、尊重整体 limit、拒绝缺失或重复 token，并解码命名及数字 XML 实体。本机存储夹具真实模拟分页和实体编码，Enterprise 完整 **23 pass / 0 fail / 45 断言**。

189. **Function 失效 WebSocket 会把已提交同步变成 HTTP 失败并阻断健康订阅者**：`SyncServer.publish` 已写入 R2 和 Durable Object storage 后逐个广播，任一 stale socket 的 `send()` 或清理 `close()` 抛错都会令 `/share_sync` 返回 500。现在每个订阅者独立隔离发送和清理异常；真实 handler 回归验证提交仍返回 200、数据已持久化且后续健康连接收到消息。Function 完整 **14 pass / 0 fail / 58 断言**，类型检查通过。

190. **Function GitHub PAT 交换会回传上游抛出的任意对象**：非 `Error` 异常被直接放进 401 JSON，可能把上游 response、token 或诊断上下文暴露给调用方。保留现有 `Error.message` 行为，非 `Error` 值统一返回固定错误文本并移除 `any`。真实 handler 回归修前确认完整敏感对象出现在响应，修后只返回 `GitHub token exchange failed`。

191. **Function GitHub App 安装查询用错误文本猜测 404**：消息包含 `Not Found` 的 500 被吞成成功响应，标准的 `{ status: 404 }` 请求错误反而被当作 500。现在只根据结构化 `status === 404` 返回未安装，其他错误保持上抛。两种相反错误回归修前均失败，修后通过；Function 最终 **16 pass / 0 fail / 63 断言**，类型检查通过。

192. **Worktree 回收和 Agent View 漏识别运行中的 Monitor**：隔离回收及首次迁移、手动切换、自动 finish 三处只把 `bash` 当作占用工作树的后台任务，Dynamic Workflow 的 persistent `monitor` 仍运行时可能删除或移动 checkout。所有门禁现在同时识别 `bash` 和 `monitor`；直接 BackgroundJob monitor 及 Agent View 三重门禁回归各 **1 pass / 0 fail**，Core 类型检查通过。

193. **Agent／Team／Fork 完成 token 重复累计历史上下文**：每次 API response 的 input 已包含当轮完整上下文，原实现仍跨轮相加，长任务会显示远大于上下文窗口的数字。按 Claude Code 口径改为：运行进度使用最新 input/cache 加累计 output，完成结果使用最后一次有效 API response；reasoning 合入 Claude-facing output，cache 计入 total，费用仍按所有请求累计。公共 usage、真实普通 Agent 和真实两轮 Fork 回归分别 **2 pass**、**1 pass**、**1 pass**，Team 自动路由 **1 pass**，Core 类型检查通过。

194. **Ink 丢弃 provider usage 的有效性标记**：Core 已通过 step-ended 和历史消息提供 `usageKnown`，TUI 投影却丢弃该字段，无法区分真实零 usage 与流式全零占位。历史加载和实时结算现在保留该标记，Task、Subagents、Workflow 共用运行进度／完成快照两种计算。TUI usage 与后台任务完整局部套件 **47 pass / 0 fail / 179 断言**，类型检查通过。

195. **Memory consolidation 在进程重启后永久显示 running**（用户截图）：Dream BackgroundJob 是进程内任务，重启后不会恢复，但持久 metadata 仍可能停在 running，详情持续显示 `Starting…`，`x` 只能中止已不存在的 Session owner。TUI 现在以当前 ownership 为准：持久 running 且状态明确 idle/inactive 时归为 killed 并从过期活动列表移除，busy/retry 仍保持 running。20 小时陈旧 Dream 与真实活动状态回归通过。

196. **Dynamic Workflow 重启入口和兼容回退低报 token**：panel relaunch 的 Agent 结果漏算 cache read/write，Claude-facing output 也漏掉 reasoning；无结构化 usage 的运行时回退漏算 cache write。统一为最后响应的完整上下文快照，费用／Stats 累计保持原样。回退回归修前应为 195 却得到 155，修后 Dynamic Workflow runtime 完整 **28 pass / 0 fail / 140 断言**，OpenCode 类型检查通过。

197. **Dynamic Workflow 控制接口未绑定 host Session**：同一项目中的其他 Session 只要拿到 `runId`，原来就能停止、暂停、恢复或重启该 Workflow／Agent。公开控制 payload 现在必须携带 `sessionID`；HTTP 边界验证 Session 属于当前目录，运行时再与 live binding 的 host Session 匹配。共享目录 HTTP 恢复／重跑集成回归 **1 pass / 0 fail / 21 断言**，实际覆盖错误 Session 拒绝后所属 Session 仍可成功停止；Client 和 SDK v2 已按生成器更新。

198. **Dynamic Workflow 同一 run 的终态快照存在固定临时文件竞态**：快速 resume 后再次结束时，两次异步写入可同时覆盖 `state.json.tmp`，导致 rename 失败或旧终态最后落盘。终态写入现在按目标文件串行，前一写入失败也不会阻断后一快照；50 个同 run 并发写入回归最终稳定保留第 50 个快照。Persistence 与 Runtime 合计 **33 pass / 0 fail / 155 断言**。

199. **顶层 Dynamic Workflow `scriptPath` 可经项目内链接读取项目外脚本**：原检查只比较解析前的字符串路径，与子 Workflow 已有的 canonical path 门禁不一致。现在同时 realpath 项目目录和脚本，再验证真实路径仍在项目内；Windows junction 越界回归修后通过。

200. **显式 Dynamic Workflow resume 可采用不存在的 run ID**：`resumeFromRunId` 只有在找到旧记录且 host 不匹配时才拒绝，记录缺失时会继续复用该 ID 并创建 journal。恢复现在要求旧 run 必须存在且属于当前 host Session，缺失和跨 Session 分别 fail closed；同时确认失败启动不会遗留可控制的 live binding。

201. **已保存 Dynamic Workflow 的选择键覆盖脚本 `meta.name`**：通过 `name` 启动时，原实现把文件选择键当作运行展示名，违反 Dynamic Workflow 使用 `meta.name` 的既定数据边界。现在 `meta.name` 优先用于 UI／历史展示，`input.name` 仍作为稳定 workflow identity 和保存脚本选择键；外层 title 继续不能覆盖 meta 名称。

202. **Dynamic Workflow 持久状态只验证两个字符串字段**：残缺对象、任意 status 以及目录名与记录 `runId` 不一致的快照都会被 hydrate，可能使状态 API 编码失败或把记录挂到错误 run。磁盘边界现在通过完整 Effect Schema 解码，并要求记录 ID 与读取目录一致；损坏和错配快照被独立忽略，不影响其他历史。

203. **Workflow 保存接口未验证当前 host Session**：控制接口修复后，Dynamic `runId` 和 Static `executionID` 仍可由其他 Session 直接复制为项目／个人 Workflow。共享保存 payload 现在携带当前 `sessionID`；Dynamic 边界验证真实 run owner 与 Session 所在目录，Static 边界验证 execution root owner，TUI 从当前 Session 注入而不由面板行自行伪造。Dynamic HTTP 回归 **1 pass / 23 断言**，Static HTTP 回归 **1 pass / 7 断言**；两者均覆盖错误 Session 拒绝和所属 Session 继续进入真实保存校验。

204. **进程重启后旧 Dynamic Workflow `running` 快照会永久占据活动列表**：新 runtime 没有对应 live binding，控制操作必然返回“不在运行”，但旧快照仍显示 running，形成与陈旧 Memory consolidation 相同的不可停止状态。启动 hydrate 现在把无进程 owner 的持久 running 快照恢复为 killed 历史，并把仍 running 的 Agent 标为 stopped；终态快照保持原样。

205. **Dynamic 子 Session 先于进度行出现时会显示内部 Session 名且 `x` 发往伪 Agent ID**：Workflow 适配层把未匹配子 Session 的字符串 ID 转成负数 CCB ID，标题又优先使用 Session title，造成 `Session ...` 泄漏到 Agent 名称并使 `kill_agent` 找不到目标。现在优先显示真实 `agentType`／`session.agent`，从 `metadata.dynamicWorkflow.agentID` 恢复非负安全整数控制身份；确认期间列表变化时仍保留确认对象的真实数值 ID。旧记录没有 Agent ID 时直接中断对应子 Session。真实 `/workflow` 按键回归分别验证 `agentId: 42` 控制和旧快照 `/api/session/.../interrupt` 回退，界面不再显示内部 Session title。

206. **底部选中的 Workflow 行按 `x` 不执行停止**：主按键分支只按选择位置读取 Agent 数组，Workflow 行位于其后时得到 `undefined` 并直接返回。现在同一选择索引继续解析 Workflow 行，只允许 running／paused／permission 状态停止，并在选中活动行时显示 `x to stop`。真实 TUI 回归从空输入向下选择 footer 后按 `x`，验证 Dynamic Workflow `kill` 请求绑定当前 host Session。

207. **暂停或等待权限的 Agent 在 Background 详情中被误报为 Stopped 且无法按 `x` 停止**：列表层已把 running／paused／permission 都判为可停止，但详情组件再次限定为 running，导致传入的停止回调不可达。详情现在使用相同状态集合，分别显示 Paused／Waiting for permission，并保留 `x stop`。running 原按键组及 paused／permission 两项真实 Ink 回归 **3 pass / 0 fail / 10 断言**。

208. **Background/footer 的 Workflow 停止失败没有进入可见错误通道**：两类 Workflow 停止请求未处理 rejection，服务端拒绝时界面保持原样且用户看不到原因。Static coordinator 与 Dynamic Workflow 停止现在都接入现有 transient error 视图；footer 回归在首次成功后模拟 `Workflow stop rejected`，验证第二次 `x` 显示服务端原因且没有吞掉请求。

209. **持久 Session context usage 会跳过合法零结算并回退到旧的大 token 数**：TUI 消息口径已把 `usageKnown: true` 的全零响应视为最终有效快照，但 `/session/usage` 的 SQL 仍只选择 token 总和大于零的响应；历史未加载时会重新显示更早的大值。V1／V2 持久查询现在统一采用既有语义：`usageKnown=true` 始终有效、`false` 始终无效、字段缺失的旧记录才按非零启发式判断。回归同时放入早期 5000、合法零结算和更晚的 `usageKnown:false` 9000 占位，两种存储都返回 0；Session usage 完整 **7 pass / 0 fail / 18 断言**，OpenCode 类型检查通过。

210. **Workflow usage 刷新期间旧接口值持续覆盖当前 Session token**：`useWorkflowUsage` 只按 Session ID 长期合并结果；请求版本变化后，新请求返回前或失败后仍使用旧值，迟到响应也可能留下旧缓存。缓存现在绑定完整请求 key，当前 key 不匹配时立即回退到消息侧最新上下文；同一版本的分批请求仍累积，取消版本不能覆盖当前显示。工具数从未加载变为 0 不再无意义清空有效 token 快照。Static／Dynamic 真实面板回归验证 12.5k 旧值在当前 2.5k 结算及刷新失败时不再覆盖，恢复后更新到 4.5k；相邻恢复计数三项 **3 pass / 0 fail / 23 断言**，TUI 类型检查通过。完整 Workflow 首轮 **75 pass / 1 fail / 1324 断言**，唯一失败为进程已加载修正前的工具数失效逻辑；最终新进程完整复测 **76 pass / 0 fail / 1326 断言**，原始失败结果保留。

211. **主状态栏和 `/context` 仍会跳过合法零 usage 并接受未知大占位**：两处各自用输入／缓存 token 非零判断有效性，与持久查询及 Workflow 口径不一致。共享 context usage 判定现在采用 `usageKnown=true` 有效、`false` 无效、旧记录才使用非零启发式；早期 50k、随后已知零、最后未知 90k 的回归确认状态栏选择零结算，context API usage 和分类总量也保持为零，不回退到大数或本地估算。Context 完整 **11 pass / 0 fail / 87 断言**，TUI 类型检查和相关 `git diff --check` 通过。

212. **官方 custom status-line 的累计 token 仍包含明确未知的响应**：`context_window.current_usage` 已使用最新有效上下文，但 `total_input_tokens`／`total_output_tokens` 无条件累计全部 Assistant，`usageKnown:false` 的占位仍会制造巨额总数。累计口径现在只计已知 usage 及无标记的兼容旧记录；API 调用时长保持独立累计。真实 status-line 输入回归在 41k／700 已知结算后追加 900k／800k 未知占位，当前与累计 usage 均保持 41k／700，两个相关场景 **2 pass / 0 fail / 13 断言**，TUI 类型检查通过。

213. **`/cost`、Insights 和 Stats 仍会累计明确未知的巨大 token 占位**：三个累计视图此前无条件相加所有 Assistant usage，导致同一 `usageKnown:false` 响应在主状态栏修复后仍污染 Usage by model、历史洞察和统计图。现在三处统一只累计 `usageKnown=true` 及无标记兼容旧记录的 token；成本和 API 时长保持独立累计。回归均使用 100/25 已知值、40/15 旧记录及 900k/800k 未知占位，最终 token 只保留 140/40，成本仍包含三次调用；三个完整测试文件 **26 pass / 0 fail / 98 断言**，TUI 类型检查通过。

214. **V2 projector 忽略 `usageKnown`／`costKnown` 并把未知结算写入 Session 总账**：`SessionEvent.Step.Ended` 已把 token 与成本的可信状态分开传递，但 projector 此前无条件累加两者，未知巨大占位会从持久层污染所有读取 `Session.tokens` 的调用方。现在显式 `usageKnown:false` 只屏蔽 token，显式 `costKnown:false` 只屏蔽成本；字段缺失的旧事件继续按原值累计。回归用两个连续 turn 验证未知 900k/800k token 仍累计已知成本 2，随后已知 100/25 token 在未知成本 999 时只累计 token。SessionProjector 完整 **9 pass / 0 fail / 23 断言**，Core 类型检查通过。

215. **Static Workflow 作业 usage 经 V1 transcript 丢失可信标记，fork 成本也忽略 `costKnown`**：Static 作业完成统计此前从兼容 transcript 逐条相加，但 V1 Assistant schema 不携带 `usageKnown`／`costKnown`，无法排除未知占位。现在 token／cost 从完成后的权威 Session 总账读取，turn 与工具统计仍由 transcript 提供，不改变 Static 调度、权限或证据门。`SessionFork.totalUsage.cost` 改用集中 `AgentUsage.cost`，只排除显式未知成本并兼容旧记录。AgentUsage 与 projector 合计 **12 pass / 0 fail / 27 断言**，真实 Static Task 启动／恢复回归 **1 pass / 0 fail / 14 断言**；Core 与 OpenCode 类型检查通过。

216. **ACP usage 把最后一条未知 token 占位当成当前上下文，并累计未知成本**：`usage_update.used` 以前直接读取最后一个 Assistant，末尾 `usageKnown:false` 会覆盖前一条真实 usage；累计 cost 也忽略 `costKnown:false`。现在当前 usage 遵循明确 true 有效、false 无效、无标记旧记录按非零值兼容的规则，成本独立排除明确未知值。service 回归确认末尾 900k/800k 未知占位不会覆盖 `used: 15`，未知成本 999 不进入累计 3；ACP usage 完整 **12 pass / 0 fail / 16 断言**，OpenCode 类型检查通过。

217. **TUI 丢失 `costKnown`，导致 status-line、`/cost` 和 Stats 累计未知成本**：V2 历史适配和实时 `step.ended` 只保存 `usageKnown`，下游无法区分成本 0 与未知占位。两条消息入口现在都保留 `costKnown`；三个累计视图分别判断 token 与成本，未知 token 仍可保留已知成本，`costKnown:false` 则只排除成本，API 时长不受影响。Cost/Stats **4 pass / 0 fail / 14 断言**，custom status-line 真实渲染 **1 pass / 0 fail / 6 断言**，实时结算映射 **1 pass / 0 fail / 3 断言**；TUI 类型检查通过。

218. **Dynamic Workflow 的观察者异常会让运行永久停在 `running`，且中断恢复快照没有实际写入**：进度总线、Store UI 订阅和宿主刷新以前允许观察者 throw 穿透引擎；后台 `runWorkflow` 意外 reject 后只释放绑定，不发布失败终态。现在观察者彼此隔离，后台异常兜底补发唯一的 `failed` 终态；`run_started`、阶段、Agent、暂停和终态等结构性事件按同一运行串行写入快照，使已有的“启动时将遗留 running 恢复为 killed”逻辑对首次运行真实生效，跳过高频 token progress 和普通 log。异常观察者、运行中快照、恢复／重跑／暂停／停止相邻完整回归 **38 pass / 0 fail / 163 断言**；OpenCode 类型检查通过。

219. **V1 Dynamic Workflow 的真实 usage fallback 仍会把未知巨大 token 计入预算和面板**：普通 Session 的 Workflow 工具经 V1 Task 返回时没有 `usage`，此前 fallback 无条件累计 transcript 的所有 Assistant output，并把最后一条 Assistant 当作 context token；`usageKnown:false` 占位因此仍可污染 Dynamic Workflow。现在 Agent 显示遵循 Claude Code 的最新可信 Assistant context，明确跳过未知占位；output budget 独立读取权威子 Session 总账，确保重启和多轮消耗不会漏算。回归把 Session 累计总账设为 505 token／35 output（30 visible output + 5 reasoning），并在 195 token 的最新可信响应后追加 900k/800k 未知占位，Agent 保持 195、预算保持 35；Dynamic Workflow runtime 完整 **32 pass / 0 fail / 149 断言**，OpenCode 类型检查通过。

220. **Dynamic Workflow 的有限输出预算漏扣 reasoning token**：V1 Session provider-turn 上限和 V2 SessionRunner 都只从批准预算中扣 visible output，V1／V2 返回给 Workflow Engine 的 `outputTokens` 也遗漏 reasoning；高推理模型因此可超过批准的有限 run budget。现在两条执行链都用持久化的 `output + reasoning` 计算已消耗生成量，明确排除 `usageKnown:false` 占位，并把相同口径返回引擎。V1 回归验证首轮 provider output 7（其中 reasoning 3）后，10 token 预算的下一轮上限降为 3；V2 回归验证已有 visible output 4 + reasoning 1 时后续上限依次为 5、2，最终总账为 output 8 + reasoning 2；Dynamic runtime 回归确认 fallback budget spent 为 35。Dynamic runtime **32 pass / 149 断言**，V1 Prompt **1 pass / 4 断言**，V2 SessionRunner **1 pass / 4 断言**，相邻 HTTP budget 两种 finish 分支 **2 pass / 8 断言**；Core 与 OpenCode 类型检查、相关 `git diff --check` 均通过。

221. **V2 Session 中断只取消直属后台 Agent，孙级 Agent 会脱离根 Session 继续运行**：`Session.interrupt` 此前只对调用前的 BackgroundJob 列表做一次直属匹配；取消直属 ordinary Agent 虽会中断其执行 owner，却不会扫描该子 Session 已启动的后台 Agent。新增真实 BackgroundJob 回归同时启动直属、孙级和无关 job，修复前直属为 `cancelled` 而孙级仍为 `running`。现在 V2 按现有 `id`／`metadata.sessionId`／`metadata.parentSessionId` 规则求运行中后代闭包并取消，Team 专用关闭分支及 Static Workflow 生命周期不变。修后 Session prompt 完整 **30 pass / 0 fail / 79 断言**，五条中断、持久 queue/steer、工具结算与 Goal 相邻回归 **5 pass / 0 fail / 21 断言**；Core 类型检查和相关 `git diff --check` 通过。

222. **Agent View 在宿主登记缺失时返回 stop 成功，但本地 Session 和后代 job 继续运行**：`AgentView.stop` 以前只在找到 host 时请求 runtime close；无 host 时直接写 `stopped=true`，而状态投影先看到仍活跃的执行／job，随后继续显示 `working`。新增真实服务图回归以空 host 列表启动根 Session 后代 job，修复前 stop 后 job 仍为 `running`。现在远程 host 仍走其私有 HTTP close，无 host 或当前进程 host 直接执行本地 `closeRuntime(force)`，关闭完成后才持久化 stopped；结合第 221 项会同时收敛所有 ordinary 后代。Core Agent View 完整 **2 pass / 0 fail / 118 断言**，Server Agent View HTTP 集成 **1 pass / 0 fail / 15 断言**；Core 类型检查和相关 `git diff --check` 通过。

- 第 205–208 项相邻完整回归：Background Tasks、Workflow retention／usage／activity 共 **59 pass / 0 fail / 221 断言**。Workflow dialog 首轮 **74 pass / 2 fail / 1306 断言**；两项失败都是第 203 项后仍断言保存 payload 不含 `sessionID` 的旧夹具，更新为明确验证 host Session 后两项 **2 pass / 0 fail / 30 断言**，相关停止／身份／保存六项最终 **6 pass / 0 fail / 39 断言**。TUI 最新类型检查和 `git diff --check` 通过；不把首轮改写为全过。

223. **Dynamic Workflow 权限与脚本隔离复核**：`workflow.start` 的 always grant 仅保存在进程内并按 host Session ID 分区，资源键包含 workflow、source 和 capability 哈希，脚本或能力变化后不会误用旧授权；面板 resume／rerun 重新进入已注册 Workflow Tool，不绕过 launch authorization。实际 V2 fork 的 Dynamic child 不创建 ordinary `SessionAgentTask`，继续执行 Dynamic metadata 的 deny-dominant capability intersection、allowedTools 和 interactive／noninteractive 分支；Static Workflow 权限、调度和证据门未改。Workflow JavaScript 仍在独立 Worker 的 `node:vm` 中执行，禁用字符串代码生成并移除 process、Bun、fetch、WebSocket、require、Buffer。Dynamic permission **6 pass / 0 fail**，Workflow script **26 pass / 0 fail**；合并执行的 32 项目标测试全部通过，命令唯一失败是全局 preload 清理临时目录超过 hook 时限，不是目标测试断言失败。未发现可复现权限绕过，不修改产品代码。

224. **Core 普通 Agent 完成与 durable replay 丢失多轮累计输出 token**：TUI 已按 Claude Code 后台 Agent 口径显示“最新一轮 input/cache + 所有可信轮次 output/reasoning”，但 Core 完成结果此前只保留最后一轮 output/reasoning，导致运行中与完成后数字跳变。集中 `AgentUsage.summarize` 现在排除 `usageKnown:false` 占位，接受 `usageKnown:true` 的真实零响应和非零 legacy 记录，input/cache 取最新可信轮次，output/reasoning 跨可信轮次累计；fork、ordinary 完成／重放和 Team 完成／通知共用该口径。两轮 1000／100 input 与 1500／80 input 的回归最终为 1500 最新上下文加 180 累计生成量，即 **1680 tokens**，不再错误报告 1580。AgentUsage 与 OrdinaryTask 完整合并回归 **45 pass / 0 fail / 327 断言**，TUI Workflow usage **2 pass / 0 fail / 4 断言**，Core 类型检查与相关 `git diff --check` 通过。

225. **Team 默认启用后 ordinary Agent 测试夹具错误进入 teammate 路径**：完整 OrdinaryTask 首轮为 **41 pass / 4 fail**；四项都给 interactive `Task` 传入 `name`，在 Team 默认启用的正确分流下会创建 `ses_team_*`，与用例要验证的 ordinary admission 不符。测试移除 ordinary 场景的 `name`，SendMessage 使用真实 child Session ID，并按 title、parent/root Session 身份验证并发隔离；没有关闭 Team，也没有修改产品分流。首次完整复测又发现三项 exact replay 夹具把 description 回退得到的展示名误作原请求显式 `name`，正确改用持久 query 的可选 name，保留产品的精确源冲突保护；三项专项 **3 pass / 26 断言**。最终 AgentUsage 与 OrdinaryTask 完整合并回归 **45 pass / 0 fail / 327 断言**，Core 类型检查和相关 `git diff --check` 通过。

226. **Dynamic Workflow Agent Worktree 隔离完整复核**：当前实现已真实创建独立 Git checkout，并为并发 Agent 分配不同 worktree；原 checkout 写保护、deny 权限边界、非 Git／hook 创建失败 fail-closed、取消后脏树保留、resume／rerun／restart、clean checkout 回收及 `worktree-failed` 映射均已接通，不是占位实现。OpenCode HTTP 定向首轮 **9 pass / 1 fail / 92 断言**，唯一失败是 Windows 真实 Git 场景超过原 20 秒测试等待；将该测试等待调整为 40 秒后独立复测 **1 pass / 25 断言**，场景约 53.5 秒。Core 七文件合并轮 **75 pass / 1 fail / 1009 断言**，唯一失败来自测试只关闭 Claude Team 开关却继承外部启用的 Stodex Team；夹具同时显式设置两个开关后 `task-isolation-boundaries` 完整 **5 pass / 0 fail / 92 断言**。没有关闭产品默认 Team，Core／OpenCode 类型检查及相关 `git diff --check` 通过。

227. **后台 Agent 尚未完成时重复输出宿主 `Worked ... done`**：宿主 busy→idle 每处理一条 Agent 通知都会被误作整轮结束，产生多条完成行；同时 UI 正确显示仍在等待 Agent，形成自相矛盾。按 CCB 的延迟完成边界保留首次计时和 pending completion，中间通知不重置；Agent 全部结束后仍等待主会话实际处理返回结果，只有最终主会话 busy→idle 才输出一次 `done`。两个 Agent、多次宿主通知、Agent 结束、最终主轮四阶段回归验证运行期间和刚结束时均无完成行，最终恰好一条。相邻 Team／Agent 页脚回归 **20 pass / 0 fail / 125 断言**，完成／recap 定向 **4 pass / 0 fail**，TUI 类型检查与相关 `git diff --check` 通过。

228. **Models token 日图截止日期、跨日归档及热力图时区错误**：横轴刻意避开最右端标签，使 9 月 18 日界面最后只标 `Sep 15`；图表只等距排列有用量日期，空白自然日被压缩；更关键的是整个会话的所有 token 都按第一条消息日期归档，9 月 15 日创建并在 18 日续聊仍记到 15 日。统计现按每条消息的本地自然日过滤和分桶，补齐无用量日期到今天，横轴包含真实最右端日期；最近 7／30 天也能纳入旧会话今天新增的消息。继续审查发现热力图用本地午夜遍历却以 UTC 日期取键，在新加坡会整体提前一天；缓存 today／yesterday、日期递增和 Most active day 已统一为本地自然日。日期统计两文件最终 **6 pass / 0 fail / 21 断言**；日期、Agent 完成及 Stats 页面合并定向 **9 pass / 0 fail / 23 断言**，页面回归确认 Models 横轴包含本地今天；TUI 类型检查和相关 `git diff --check` 通过。

229. **TUI 未知 token 占位值泄漏复核**：默认状态栏和自定义状态栏都通过 `contextUsageMessage` 选择上下文边界，而该选择器用 `hasContextUsage` 明确排除 `usageKnown:false`；`/cost`、Insights、Workflow usage 和 `/stats` 的 Stodex 聚合入口也分别排除未知用量。`/stats` 实际由 `ClaudeStatsPanel` 注入 Stodex history loader，不会使用 CCB 组件的默认本地 transcript loader。后台 Agent 完成提示定向回归重新执行 **1 pass / 0 fail / 4 断言**，确认多个通知期间及 Agent 刚结束时不显示完成行，主会话最终响应完成后恰好显示一条。

230. **普通 Agent 的公开 ID、Team 消息分流和失败终态不一致**：Task 成功输出只向模型公开 `ses_...` Agent ID，但 `TaskOutput`／`TaskStop` 原来只接受内部 `task_msg_...`，导致停止时报 `Unknown task`；存在 Team 上下文时，普通 Agent 的结构化 `shutdown_request` 又被强制送入 Team 路径并报 `Unknown teammate`。两个 Task 工具现在接受真实 Task ID 或直属普通 Agent ID，解析后继续校验 durable owner，越权 Agent ID 仍统一返回 `Unknown task`；`SendMessage` 只在目标确属 Team 成员或广播时走 Team 分支，直属普通 Agent 的 shutdown 会取消其真实 Task，没有本地执行 owner 时 fail-closed。Provider 失败原因从最终 Assistant 保留到 durable outcome，TUI 优先显示该真实错误；`failed`／`killed` Agent 进入 Finished，不再计入活跃 Agent 页脚。TaskOutput／TaskStop **36 pass / 0 fail / 216 断言**，Provider failure 与普通 Agent shutdown **2 pass / 0 fail / 10 断言**，Team tools **3 pass / 0 fail / 17 断言**，TUI Background Tasks **48 pass / 0 fail / 183 断言**；Core／TUI 类型检查及相关 `git diff --check` 通过。

231. **崩溃或强制退出后的 idle Session host 保留一小时并持续占用大量内存**：现场检查发现两个无有效 terminal lease、`idle`、`pinned=false` 的宿主分别保留约 1.0 GB 私有内存；正常退出会立即执行 `stopIfUnattached`，但异常退出只能等待硬编码一小时回收，多个会话累积后使 Stodex 输入和重绘卡顿。空闲保留窗口调整为 5 分钟；attached、pinned、working、needs_input、新活动及睡眠唤醒仍重置或阻止回收，Session 与 worktree 数据保持 durable，重新进入可启动新宿主恢复。真实 worktree／session-host 首轮因测试把释放后的第 1 分钟误算为第 0 分钟而 **1 fail**，修正精确时间轴后 **1 pass / 0 fail / 72 断言**；终端 lease 与 idle clock 相邻 **4 pass / 0 fail / 32 断言**，OpenCode 类型检查及 `git diff --check` 通过。现场遗留进程未强停，现有运行实例不会热加载新窗口。

232. **`/teams` 把自动 Team 的内部 Session key 当成名称**：自动 Team 使用 `session-ses_...` 作为持久路由、mailbox 和 task-list 标识，面板却直接显示该值，暴露内部 ID 且没有展示英文任务名。列表与详情标题现在将内部 key 映射为最早加入的真实任务名称；截图会从 `session-ses_f4c47092affeYHOq9wxNO8MePD` 显示为 `ts3-inventory`。显式 `TeamCreate` 名称保持原样，无任务成员时显示 `agent-team`；选择和消息仍用内部 key，不修改恢复绑定。Team 命名定向 **2 pass / 0 fail / 6 断言**，TUI 类型检查及 `git diff --check` 通过。

233. **主会话工具行继续泄漏 Agent Session ID**：`SendMessage` 已能把 `ses_team_...` 解析为真实 Team 成员，但成功文案仍回显原始输入；`TaskOutput` 标题也直接显示 `task_id`，因此主界面出现多行不可读的长串代码。发送结果现在使用解析后的英文成员名，例如 `Message sent to worker-1's inbox`；`TaskOutput` 等待和完成状态显示真实任务描述，刚排队尚无描述时只显示 `Task Output`，不再用完整或截断 ID 兜底。内部 Session ID 仍用于路由和结果检索。Team tools **3 pass / 0 fail / 17 断言**；TaskOutput 排队／等待／完成渲染 **1 pass / 0 fail / 9 断言**；真实 Team 面板渲染 **1 pass / 0 fail / 2 断言**；Team 名称边界 **2 pass / 0 fail / 6 断言**。Core／TUI 类型检查及全仓 `git diff --check` 通过，检查结束后无 `tsgo.exe` 或 `rg.exe` 残留。

234. **失败 Team Agent 只显示 `error` 且主任务结束后永久残留**：核查最新 `ts4` Session `ses_f4c47092affeYHOq9wxNO8MePD`，主任务已在收到 `ts3-inventory-retry` 完整结果后正常结束；首次失败任务确实重派，`ts3-structure` 失败的是成功结构分析后的补充目录请求，主模型基于已有有效结果明确不再重派，并非遗漏等待。Core 原通知只写 BackgroundJob 状态，现把 provider／runner 的真实错误或终止原因保留到结算结果，失败摘要显示 `Teammate "name" failed: <真实原因>`。TUI 原过期条件只处理 `completed` Team 成员，导致 `failed` 与 `killed/stopped` 永久留在 footer 和 Main 树；三种终态现在统一在全 Team 空闲后保留 30 秒，运行中的同伴、键盘选中行和正在查看的详情仍会保留，stopped 成员存在真实错误时正确归为 failed。TUI Background Tasks **51 pass / 0 fail / 200 断言**，真实 App footer 交互 **1 pass / 0 fail / 5 断言**，Core Team 用户输入完整 **12 pass / 0 fail / 126 断言**；Core／TUI 类型检查和相关 `git diff --check` 通过。

235. **Skill 只加载未完整执行，澄清问题绕过 Question 工具**：核查最新 `ts4` 根 Session `ses_f4c0cf47fffe4f1KYTnUWgLKwf`，`brainstorming` skill 调用成功并返回完整内容，但模型随后提前给出整套难度方案；用户指出流程错误后，它虽然承认应“一次只问一个”，仍把三选一问题作为普通 Assistant 文本输出。该会话没有任何 `AskUserQuestion`／`question` tool call。通过仍在运行的 Session host `context/request` 实际核对，provider 请求同时包含 `AskUserQuestion` 和 `question`，因此不是工具缺失、注册失败或权限过滤；缺陷在公共 Skill 引导只要求使用“适用方法”，没有约束加载后持续执行 mandatory steps／hard gates，也没有规定需用户回答、批准、澄清或选择时必须使用 Question 工具。现在 Skill 公共执行契约要求按顺序完成必选阶段直到 skill 的 terminal state，不得压缩、跳过或只执行部分流程；Question 工具可用时必须调用它，要求一次一问的 skill 每次调用只问一个，同时保留 skill 明确要求普通文本交互的例外。Skill guidance、Skill tool 和 Question tool 合并回归 **13 pass / 0 fail / 56 断言**，Core 类型检查及相关 `git diff --check` 通过。现有 `ts4` host 不会热加载此修复。

236. **Question 回答时无法查看上方会话，且本地界面残留 Claude 品牌**：`QuestionDialog` 打开后曾关闭主 transcript 的滚动处理，用户在回答问题时既看不到上文，也无法用鼠标滚轮回看。问题期间现保留 transcript 的滚轮处理，同时让 `PageUp`／`PageDown`／`Home`／`End` 继续归问题面板所有，避免长问题和答案复核页的键盘滚动退化。活跃本地界面的产品称呼统一为 Stodex，包括 `User answered Stodex's questions:`、权限／设置／帮助／Agent／Insights／安装与状态文案；内置 Agent 的内部 ID `claude-code-guide` 保持协议兼容，只在 `/agents` 列表、详情和操作标题显示为 `stodex-guide`。Claude 模型、Claude Pro／Max、`claude.ai`、Claude Desktop／Web／Chrome、`CLAUDE.md`、`.claude`、`CLAUDE_CODE_*` 和外部服务名称按真实兼容边界保留。问题滚动 **6 pass / 0 fail**，CCB 渲染与 Insights **53 pass / 0 fail / 205 断言**，TUI 类型检查及相关 `git diff --check` 通过。全仓源码 review 仍在进行中。

237. **大交付一次性补丁丢失、Task 参数误用和子 Agent 空转**：核查最新 `ts4` Session `ses_f4c0cf47fffe4f1KYTnUWgLKwf`。首次 `apply_patch` 在 provider 流中断前生成了大段未闭合参数，工具从未执行，因此不是“空补丁”，而是整批内容未落盘；Static Coordinator 原提示又明确要求“一次提交尽可能多的文件改动”。现将通用 edit/write/apply_patch、Core apply_patch、旧 OpenCode apply_patch 和 Static worker 提示统一为小批次落盘、逐批验证；provider 在工具输入未结束时失败会明确显示“未执行、未修改、请缩小批次重试”。新版 Core `Task` 只接受 `run_in_background`，不接受 `background/task_id/resume`；schema 与错误提示现在直接说明合法字段、`SendMessage` 续接及 `TaskStop.task_id` 边界。旧 OpenCode `task` 保留自身真实的 `background/task_id` 契约，未破坏 Static Workflow。两套 Agent 启动说明均要求完整任务直接执行，禁止子 Agent 把唯一返回浪费在“请确认开始”。该会话三路审查实际针对 CSP-J 四题规则、算法复杂度与原创性，其中一路额度失败、一路先要求确认，主 Agent 随后又停止两个已结束任务，确有无效空转；主模型一次回答尝试也遇到 `Codex account usage window limit reached`，后续重试已成功回答，并确认只生成设计文档和 README，正式题面、解析、标程和数据均未完成。Core Task／指导 **32 pass / 0 fail / 313 断言**，流中断回归 **1 pass / 0 fail**，OpenCode 两项定向回归各 **1 pass / 0 fail**；Core 类型检查通过，OpenCode 类型检查因现场 `tsgo.exe` 达约 6.4 GB 且影响 Stodex 响应而主动停止，未记为通过；相关 `git diff --check` 通过。

### 本批后续验证

- 截图问题扩展验证：Core Team 生命周期／成员上下文／用户输入／会话生命周期／执行协调器五文件 **66 pass / 0 fail / 434 断言**，Core 最新类型检查通过。恢复后取消测试原先在通知 resumed 后才安装 onInterrupt，存在被调用者抢先取消的竞态；改为先安装监听再发布 readiness，确认真实 provider 中断、job cancelled、成员 stopped、SendMessage 不能复活。没有为此改执行器或放宽时间预算。
- TUI 原完整轮 **1624 pass / 1 fail / 1625 项**（761 秒），唯一失败为已加载旧版新增导航夹具；修正后按键专项通过。最终新进程完整回归 **1625 pass / 0 fail / 140 文件**（755 秒，tui-all-team-confirmed.log），原轮失败日志保留。未停止或重启应用；先前记录的 PID 10872 目前已不存在，不再假定其仍运行。
- 第 185–186 项 OpenCode 最终类型检查通过，worker 构建 **3693 verified files**，diff --check 通过。指定的 `C:\Users\PC\Downloads\workflow-ui-design-v2-permissions.md` 当前不存在，工作区与 Downloads 同名搜索也未找到；本轮未修改 Workflow 权限或 UI 设计。
- 第 187–191 项修改前失败分别保留在定向执行输出及 `stodex-review-function-share-before.log`、`stodex-review-enterprise-storage-before.log`、`stodex-review-function-websocket-before.log`；修后定向日志及 Enterprise 完整日志同目录保留。Function 与 Enterprise 最新类型检查均通过；本批没有调用真实云存储、GitHub、Feishu、Discord 或 Slack 服务。Web 按用户最新优先级暂不继续扩展审查。
- 源码阅读追加：ProviderAuth、ProviderError、CatalogProjection、ModelStatus、ProviderTransform、Provider 主模块全文件。Provider 的旧 Snowflake SSE 转换、配置键原型边界、认证回调重复消费和 Team 停止后显式恢复的 UI 标记仍是后续核查候选，未将候选问题记作已确认修复；全仓 review 未完成。

- 用户截图修复阶段记录：Core Team 注册／用户输入／生命周期三文件 **41 pass / 0 fail / 327 断言**；TUI background-tasks **44 pass / 0 fail / 172 断言**，五项界面按键回归通过。Core／TUI 最终类型检查通过，worker 已更新。未重启服务；不宣称已运行实例加载了新源码。
- 第 178–181 项 OpenCode 类型检查通过；plugin 目录完整回归 **201 pass / 0 fail / 636 断言 / 19 文件**。这些测试通过不等于全仓 review 完成；最终 worker 构建待补。

- 第 172–177 项七文件完整 **108 pass / 0 fail / 386 断言**，worker 构建 **3693 verified files**。阶段类型检查发现新增测试 fetch 替身缺少 Bun preconnect，已保留原 preconnect 补齐类型；第 178–181 项最终类型检查与 plugin 目录完整回归正在执行，最终构建待补。
- OpenCode plugin 下全部产品 TypeScript 已阅读；仍需继续核对候选与全仓其他包，源码已读不等于不存在缺陷。DigitalOcean 回调请求体大小、Snowflake Request 401 重放等边界仍待验证，不标为已修复。

- 第 173–174 项最终 OpenCode 类型检查通过；按包既有 test 脚本复核认证／WebSocket **83 pass / 0 fail / 309 断言**。最新构建待补。xAI 与 GitHub Copilot 两个源码文件已完整阅读；Snowflake Cortex 已完整分段阅读，其边界问题继续核对。

- 第 172 项 OpenCode 类型检查通过。第 173–174 项合并行为回归 **83 pass**，但 preload afterAll 一项超时，不能记为整套零失败；独立 OAuth 生命周期回归正常结束。诊断区分 AppRuntime 首次导入与 dispose，确认慢点为首次导入。后续使用包中既有 `bun run test` 入口（已配置 30000ms），不修改产品限时或包测试预算。

- 第 170–171 项最终类型检查通过，worker 构建通过（3693 verified files），diff --check 通过。OpenAI 插件 codex.ts、ws-pool.ts、ws.ts 已完整阅读；xAI 正在分段阅读，不标为完成。原始复现日志保留两次 preload afterAll 清理超时；修复后的独立回归均正常完成，未修改产品逻辑或测试限时掩盖超时。

- 第 163–167 项工具／插件相关完整回归 **225 pass / 0 fail / 419 断言 / 21 文件**，OpenCode 类型检查通过，worker 构建 **3693 verified files**；最新 diff --check 通过。OpenCode util 下全部文件已读（转导出入口按入口阅读，不冒称相关整包全读）；插件 meta／shared／loader／install／index、PTY environment／legacy TUI boundary、Azure／Cloudflare／DigitalOcean 已完整阅读，其余插件和全仓范围继续。

- 第 148–153 项 LSP／Formatter 完整 **88 pass / 0 fail / 134 断言**，OpenCode 类型检查通过，worker 构建 **3693 verified files**。第 154–162 项 ACP 最终完整 **144 pass / 0 fail / 306 断言**，最终类型检查与 worker 构建通过。

- 完整阅读 OpenCode LSP client／lsp／launch／diagnostic／language／server 和 format/index／formatter。ACP 的 directory／permission／content／tool／config-option／profile／usage／error／session／agent／event／service 均已完整阅读。新修复不改变公开 Protocol/HttpApi，无需生成客户端。

- BackgroundJob 主文件已分段完整阅读，补读 BackgroundShellRegistry 和 V1/V2 附件配置。没有改动 Static Workflow 的权限、角色或调度规则。

- 第 141 项修改后的 worker 构建通过 **3693 verified files**；日志 `worker-file-cache-final.log`。
- UI V2 line-comment／textarea／text-input／inline-input／field／progress-circle／button／select／segmented-control／radio 追加阅读；Session UI FileFind 完整复读。源码 review 尚未全量完成。

- 补读完整 PTY 服务、UI 主题 context／types／color／default-themes，以及 V2 foreground／resolve／avatar。其余全仓源码审查继续，尚未完成。

- 第 129–130 项 Core 类型检查通过；最新 worker 包含第 123、126–130 项，构建 **3693 verified files**，日志 `worker-flock-unlink-final.log`。
- Session UI 的 selection-bridge／virtualizer／markdown-worker／markdown-shiki.worker／worker-queue／worker-transport、review-file-preview 虚拟化判定、message-file／apply-patch-file 已完整阅读。源码审查仍未覆盖全仓，不能以本批测试通过声明全部完成。

- 第 126–128 项 Core 类型检查通过。第 129–130 项最新 Core 类型检查执行中。
- 补读 FileMutation／FileMutationHooks 和两类锁相关实现；UI createAutoScroll、WorkerPool／File／Context helper／i18n 与完整 marked 实现已读，Session UI 的 markdown-stream／markdown-cache、Pierre media／file-selection／diff-selection／commented-lines／comment-hover 已读。markdown-inline-code-kind 的大型常量表因输出截断未算全读，功能尾部已读。

- 第 127 项依赖规格使用 npm-package-arg 的规范形式比较，防止 file:./dependency 与 file:dependency 造成无意义重装；本地包完整 **8 pass / 0 fail / 13 断言**，含锁文件时间戳不变验证。
- 最新 Config／Skill／Npm／PTY 合并 **110 pass / 6 skip / 0 fail / 339 断言 / 15 文件**，日志 `core-config-npm-pty-final.log`。Core 最新类型检查正在执行。

- 第 125 项 Console App 类型检查通过。Console 权限测试保留真实 Drizzle 查询，本地 SQLite 仅适配 now() 语法及驱动返回格式；App 测试留在 App 类型边界，数据库夹具留在 Core 依赖边界。
- 追加完整阅读：Core Skill／SkillSettings／SkillDiscovery、Npm／NpmConfig、RipgrepBinary、Observability 的 logging／otlp／shared、installation/version、StatusLine、MCPResource／MCPInstructions。其余源码审查继续进行。

- worker 已包含第 122–123 项，最新构建 **3693 verified files**，日志 `worker-agent-empty-final.log`。

- Core 第 123 项修改前完整回归已结束：**2348 pass / 9 skip / 0 fail / 11049 断言 / 239 文件**，日志 `core-after-team-refresh.log`。第 123 项另由上述配置专项覆盖，不将新用例计入旧全量结果。
- Config plugin 的 agent／command／reference／skill／provider 已补读；空文件分支的相邻 Command 加载明确处理 undefined，未发现相同崩溃。

- Code Mode OpenAPI 的 index／runtime／spec／types 已完整阅读；其他大文件继续分段审查。Core 配置 attachments、compaction、tool-output、MCP、LSP、formatter、experimental、output-style、provider、model-api、hook、v1/attachment 已读；config/plugin 仅已完整输出的部分，不因日志截断标记全读。
- worker 第 121 项构建通过 **3693 verified files**；第 122 项修改后需要更新 worker。

- 第 120 项 Console App 最新类型检查通过；显式 actor 返回类型暴露可空 accountID，查询结果在构造 user actor 前明确检查有效 accountID。现有查询本身仅匹配已登录账号，未改权限模式。
- Code Mode 追加完整阅读 stdlib 的 regexp／json／url／object／value／promise／collections／string／number／date／math、values 与 codemode 入口；tool-runtime 和 interpreter/runtime 仅已输出段，不能计为完整阅读。

- 追加阅读 Console Core：Context／Actor／Identifier／Drizzle 与全部 util、Account／Workspace／Key／Provider／User／Black；Enterprise Storage／Share 与 API handler、分享页前 160 行；Console auth／withActor、provider 列表边界及 Zen 鉴权查询。未连接外部账号、发送邮件或启用远程协作。
- Core util 的 array／binary／encode／glob／path／which／shell-timeouts／module／wildcard／token／identifier／error 与 GitLock 已读。缺失的 config/attachment 已定位为 v1/config/attachment，待读，不把缺失路径计入覆盖。

- Stats 第 118 项后 Core **16 pass / 0 fail / 52 断言**、App 目录 **3 pass / 0 fail / 4 断言**，两包最新类型检查通过。App 测试置于 src 根目录，避开文件路由目录。

- Stats 第 116–117 项后 Core **14 pass / 46 断言**、App 目录 **3 pass / 4 断言**，两包类型检查通过；App 最新 headers 修改后的类型检查通过。Stats 150,000 行历史用例原实现通过，未据此修改时间范围 extrema 计算。
- Stats 追加完整阅读：home、stat、database/schema、ensure-unique-users、migrate、honeycomb-backfill；App model-catalog、compare-cards／selector、语言上下文、入口／根组件、locale-links。大型页面仍未完整阅读，不记 Stats 全包完成。

- Stats home 已完整阅读；第 115 项及 Core 特殊名称修复后 **11 pass / 0 fail / 41 断言**，stats-core 类型通过。第 116 项 App 部分及第 117 项待最终合并验证。
- 最新 worker 构建包含 OAuth refresh 修改，**3693 verified files**（worker-refresh-final.log）。Core 完整回归继续运行，未记录为通过。

- Desktop 追加阅读完整文件：attachment-picker、markdown、unresponsive、window-registry、renderer-navigation、updater-controller／updater／subscriptions、store-cleanup、initialization（主／渲染）、server、sidecar、shell-env、renderer/webview-zoom；CLI daemon 与 tui 入口已读。其余文件待审，不将 Desktop 全包标为源码审查完成。

- Core 第 110 项及独立 Integration 实例夹具类型检查通过；新一轮完整 Core 回归已启动，日志 `core-after-team-refresh.log`，尚未结束，不能记为通过。
- Stats 静态阅读追加：server 全部运行源码，core 的 Athena／Database／Config／Runtime／StatSync、Inference／model-normalization／Stat／Model／Provider／Geo，app stats-cache 与 lib/language；home 只读至 180 行，其余待审。未运行云服务、数据同步或迁移。

- App 第 111 项后完整 **606 pass / 0 fail / 87 文件** 单元及 **81 pass / 0 fail / 222 断言 / 18 文件** browser mode，类型通过；第 112 项随后修改待合并验证。Browser harness 为 HappyDOM，不标为实机 GUI。
- OAuth 两个独立 Integration 实例共享真实凭据数据库的并发刷新验证通过；Integration／Credential／PromptExpansion 三文件 **29 pass / 0 fail / 111 断言**。补充实例隔离测试曾因 Layer memo 复用同一实例失败，夹具用 Layer.fresh 修正，未更改产品注册行为。

- Team 最新同名并发与存储五轮重复 **40 pass / 0 fail / 315 断言**；Core 收件箱修复类型检查通过，worker 构建通过 **3693 verified files**（早于第 110 项）。App 搜索／错误修复类型检查通过。
- PDF stdout 管道候选已用真实本机 pdfinfo 和含 2MB metadata 的一页 PDF 检验，原实现成功，**1 pass / 3 断言**；未证实死锁，未修改产品代码。添加的真实进程回归在未安装 pdfinfo 的机器明确跳过。
- 追加阅读 Plugin 工具入口及 Path／Npm 契约、Script 版本入口、Containers build 脚本；未运行发布或容器推送。

- Team 原子替换修复后路由／存储 **27 pass / 0 fail / 408 断言**；有限重试覆盖瞬时恢复、持续失败、不可重试错误与取消清理，Core 对应类型检查通过。后续收件箱修复最终类型检查进行中。
- App 搜索与错误格式化合计 **27 pass / 0 fail / 62 断言**。

- Core 本轮全套最终 **2337 pass / 9 skip / 2 fail / 10982 断言 / 239 文件**，1852.62 秒。失败为 Team 并发路由及进程已加载旧 TeamStore 时新增的写入回归，不将本轮改写为零失败。最新 Team 相关十文件 **85 pass / 0 fail / 1043 断言**。Windows rename 诊断重跑为 **9 pass / 1 fail**，确认底层 EPERM；修复后的专项待收集。

- App 第 104–105 项后最新完整回归：单元 **591 pass / 0 fail（86 文件）**，browser mode **78 pass / 0 fail（18 文件，217 断言）**；类型检查通过（`app-type-terminal.log`），`git diff --check` 通过。browser 新夹具曾因漏 router 导出导致 4 fail，补齐后完整复测通过，没有调整产品行为规避测试。
- Core 新完整测试还在运行，已出现旧 Team 写入竞态失败以及进程加载旧源码后新 TeamStore 回归失败，均保留原始记录；不能将整套改记为零失败。Session Memory 独立 **22 pass / 206 断言**。第 106 项后的 Core 类型检查、Team 相关回归和 worker 更新待收集／执行。

- App 第 95–100 项后的完整回归 **589 pass / 0 fail（86 文件）**，browser mode **55 pass / 0 fail（15 文件）**，类型检查通过。第 101–103 项后类型检查 `app-type-path.log` 已通过，完整回归 `app-path-all.log` 正在执行。

- Core 最新类型检查 `core-type-final-current.log` 通过，含第 87–94 项全部源码与测试；worker 最新构建 **3693 verified files**（`worker-final-current.log`）。`git diff --check` 通过。
- Core 新进程完整回归进行中（`core-final-current.log`），启动于第 94 项后，此后未改 Core 行为；App 最新完整回归及类型检查进行中。不能把尚未结束的检查记为通过。
- 本批补充源码阅读：Integration、Credential、Reference、Repository／RepositoryCache、Config Agent／Reference／Skill／Command 完整实现；App permission／permission-auto-respond、settings、persist、scoped-cache、refcount、file/content-cache、file/view-cache 已完整阅读。全仓其余源码仍待审。

- TUI 最新完整回归已结束：**1621 pass / 0 fail / 140 文件，838.87 秒**，日志 `tui-final-current.log`；覆盖截至第 83 项的全部 TUI 修改。保留此前旧进程 4 fail 的历史记录。
- Integration／Credential／Reference 最新 **17 pass / 0 fail / 50 断言**（`oauth-storage-final.log`）。修前两项失败见 `oauth-storage-before.log`。强制 `STODEX_DB=:memory:`，未连接外部账号。
- Core 类型检查 `core-type-oauth-storage.log` 通过，覆盖第 87–92 项源码；此后只追加自动登录失败测试，待最终复核测试类型。worker 构建需包含最新 Core 修改。

- Core 截至第 86 项类型检查通过；worker 构建 **3693 verified files**，早于第 87–88 项，后续收口需更新。

- TUI 截至第 83 项类型检查通过；Core 新增副本／配置修复后类型检查与 worker 构建正在执行。SystemContext 三文件、ProjectDirectories、ProjectCopy／copy-strategies、Config 主加载后半与 Markdown／directory／watcher 已追加阅读；其余大包源码仍在进行中。

- 最新 TUI 全套已重新启动（tui-final-current.log），包含截至第 83 项修复，尚未结束；类型检查进行中。此前全套失败记录保留。

- TUI 上轮全套最终 **1593 pass / 4 fail / 1597 tests / 139 files**。失败是两项 Insights 缓存与两项 Store 订阅新增回归，均在该进程加载模块后修改；最新独立 Insights **14 pass**、Store／State **10 pass** 已通过。保留原整轮失败结果。

- TUI 全套运行期间已加载旧 Insights 模块，后加载的两条缓存新增回归记录失败；最新独立 Insights 全部 **14 pass / 49 断言**。保留全套原始结果，等待结束后逐项核对，不改写为全套零失败。
- TUI State／Store 修改后的类型检查通过；Core 最新类型检查包含坏定时文件和 lazy 修复。



- TUI Insights 缓存更新后的类型检查通过；后续 State／Store 修改待最终类型检查。
- 源码阅读追加：Ink Clock／事件分发器／TerminalQuerier／focus state 与五个计时 hooks；TUI 公共持久化、SessionRuntime、通知、选择、命令建议、导出／复制、IDE／terminal setup、配置边界、Insights 报告与部分 State 事件订阅。大文件未读全不标为全量完成。



- 最新 worker 构建通过 **3693 verified files**，包含本轮 Schedule 修复。TUI 新一轮全套运行中，尚无最终汇总。



- Insights 完整单元 **12 pass / 44 断言**；Chromium 两场景通过（Web Bun 外层 **1 pass / 2 断言**），TUI Schema 变更后的类型检查通过。



- ToolResultBudget／TaskOutput durable recovery **19 pass / 150 断言**，Core 最新类型检查（含仓库路径与工具输出 UTF-8 修复）通过。

- 逐条解析 Task 日志：首次 fallback 之前 **68 pass / 0 fail**，加后半独立分组共找到 **132 个不同用例的通过记录**，原整文件中记录的失败均有后续通过记录；89 条静态字面测试声明也均能对应通过记录。仍保留整文件被停止的事实，不伪造单轮完整通过汇总。

- Core 工具输出持久化／流式 capture、tool-result budget、microcompact、pair-tool-results、memory-writes、MCP instructions delta、ProcessOutput、Retry、两类 Flock 已继续阅读；部分长文件只阅读已记录部分，不标记整包完成。

- 本批 App 最终单元 **576 pass / 1532 断言**，browser harness **49 pass / 122 断言**，UI **7 pass / 15 断言**；App／UI／SessionUI 最新类型检查通过。浏览器测试仍为 HappyDOM，不冒充 GUI 实机验证。

- 源码阅读追加：SessionUI file-runtime、file-ssr、File 渲染／销毁路径、Markdown streaming、line-comment；UI filtered-list／List、dialog、worker-pool、marked、主题 loader／context；App file-tree／content-cache／view-cache／watcher／FileProvider 及 scoped-cache／refcount。仍未完成全仓源码审查。

- 最新 worker 构建通过 **3693 verified files**，已包含截至第 41 项的 Core／OpenCode 修复。后续 UI 文件不进入该 worker。

- Task 后半 64 项已分 8 组全部通过，合计 **64 pass / 449 断言**，详见 task-batch-0 至 task-batch-7 日志。整文件此前资源压力超时的结果仍保留，不将其改写为全量通过。
- Core 最新类型检查（含 EventV2 与 SessionPlugin）通过；SessionUI／App Unicode 搜索修复后的类型检查通过。

- OpenCode glob Windows junction 修正后完整 **17 pass / 22 断言**；后 21 文件已有 19 文件原轮通过、2 文件修正后完整通过。
- Task 后半分组前三组已各 **8 pass**，累计 **24 pass / 168 断言**，其余组继续执行。
- EventV2 全部实现已阅读；本次修复没有修改公共 Protocol／HttpApi，不涉及客户端重新生成。Core 事件／插件新增修复后的类型检查正在执行。

- Desktop 最新类型检查通过。Core／CLI／OpenCode 最新类型检查均通过（后续只有测试夹具继续调整）。
- OpenCode Task 后 21 个文件逐文件运行已结束：19 个文件通过，filesystem／glob 各两条 Windows 普通 symlink 创建 EPERM；filesystem 已换为真实 junction 并完整 **61 pass / 64 断言**，glob 同类修正正在验证。没有跳过链接边界测试。
- Task 整文件在后半仍出现累积资源压力下超时，已结束本轮测试 PID 20024；前半已执行结果保留，fallback 起剩余 64 用例分 8 组、每组独立进程复核中。该整文件没有最终成功汇总，不改 Static 权限或调度规则来规避测试。
- 源码阅读追加：SessionCopy／Revert／Cwd／Environment／Goal／Plan／Todo／Transcript／ContextEpoch／AgentDefinition／StructuredOutput，Snapshot／SnapshotFiles 及 Git restore／preview，OpenCode 实例注册、ScopedCache 生命周期和文件工具。全仓 review 仍进行中。

- Core 最新类型检查（含插件 Hook、Skill 路径、Snapshot）通过；修正了新增测试引用未公开 Hook 子路径的问题，改用包公开 HookCallback 类型。OpenCode 最新类型检查通过；Desktop 本轮最后类型检查正在执行。

- OpenCode 从 httpapi-v2-location 开始的合并测试后半出现持续超时，已停止本轮测试 PID 13800，保留用户宿主 PID 10872；改为 Task 及其后 21 文件各自独立 Bun 进程继续，合并测试没有最终通过汇总。
- Tool parameters 旧 snapshot 只补已有 question.preview 与 task.execution_id，共 8 行；最新 **58 pass / 65 断言**，没有修改产品契约。Task fallback 三条独立复测 **3 pass / 21 断言**，完整 Task 文件正复核。
- 源码阅读追加：SessionPlugin 全部请求转换、SessionInput admission／projection／promotion、SessionRunCoordinator、SessionRecovery、SubagentPolicy、TaskNotification、CrossSessionPolicy。尚不代表整个 Session 系统审完。

- Core 第 30 项类型检查已通过，后续第 34 项待再检查。Desktop 脚本修复后的类型检查待补。OpenCode 新一轮类型检查进行中。
- Static Reactor recovery 独立完整 **15 pass / 86 断言**；全量中的两项超时尚不能视为产品缺陷，未改 Static 调度行为。
- Windows external-directory/read 两个夹具错误删除 C 盘盘符，在 D 盘工作目录下指向不同文件；改为保留盘符的分隔符／大小写变体。前者与 Skill 路径回归合计 **20 pass / 52 断言**，后者专项 **1 pass / 2 断言**。
- 旧 Zod 插件兼容测试独立通过但真实文件复制耗时约 18 秒，原总限时仅 20 秒；测试预算调整为 45 秒，不改产品限时。Task 背景提示旧文案断言校正，V2 普通任务及 Static 绑定／权限专项 **2 pass / 21 断言**。
- 源码审查追加：Core Skill／settings／discovery、State、PluginHost／Promise bridge／PluginV2／config external plugin、FileWatcher 和保护目录；Desktop 构建、产物收集、版本清单脚本已静态阅读。发布脚本未实际执行。

- Compaction 完整复核 **53 pass / 1 skip / 0 fail / 154 断言**。新 worker 构建通过 **3693 verified files**；此构建早于第 30 项，收口需更新。
- Markdown 已追踪到 session-ui DOMPurify 清洗边界，目前未确认脚本执行问题，不将单纯 HTML 拼接视为已证实漏洞。
- Core permission.ts、FileMutation、KeyedMutex、Location 文件系统与两个搜索后端已阅读；FileSystem 搜索越界为本轮已证实问题。全量源码审查继续。

- Desktop 第 25 项后的完整回归为 **69 pass**；第 28 项后的完整回归为 **70 pass**。两项均没有实际启动 Electron GUI。
- OpenCode 首轮完整测试因旧模块导致后半持续超时已停止，仅停止本轮测试进程，保留用户已有宿主进程。新进程 HTTP CRUD **8 pass / 32 断言**。从 httpapi-v2-location 起的剩余 101 文件仍在执行，未有最终汇总。
- ShareNext 测试的 Location 构建迁移到 AppNodeBuilder，保留 HTTP mock 边界，最新 **7 pass / 34 断言**；processor-effect 对应构建迁移后 **18 pass / 80 断言**。
- Native 录制测试移除产品已废弃的 Zen 与旧 Auth 自动插件加载场景，不恢复已删除行为；保留 OpenAI／Anthropic API key 录制回放和底层 OAuth adapter 覆盖。两文件最新 **17 pass / 1 skip / 0 fail / 58 断言**，RECORD=false，未调用真实云账号。
- Compaction 取消测试对 interrupt 加 await 整体施加两秒期限，插件依赖使用已有就绪夹具；最新 **1 pass / 2 断言**。Prompt 工具权限测试补有效 provider，取消测试定位为首个请求前初始化约 14 秒，实际取消约 700 毫秒；独立限制取消释放调用者为两秒，整项允许文件／Git 初始化。最新相关 **2 pass / 5 断言**。
- 本轮 OpenCode fixture 类型检查通过；之后 Prompt 补充插件就绪及取消时限，待最终复核。Server CORS 类型检查、CLI bind 类型检查通过。
- 源码阅读追加：Desktop 主进程存储、窗口、IPC、权限、sidecar、初始化／更新／日志／迁移入口；CLI 手写入口与构建脚本；Server 大部分 handlers、CORS、认证与后台 shell；VS Code 扩展入口。Function／Slack 只做静态阅读，未运行外部通信。仍不代表全仓源码审完。

- CLI 最新 **11 pass / 0 fail**，包含六种 URL 绕过、20 并发及四个独立进程的凭据一致性。Core／CLI／OpenCode 最新串行类型检查通过。
- LayerNode 完整 **21 pass / 0 fail**，包含替换引入和移除 Location 依赖。遍历仅构建轻量替换索引，避免在大型会话模块初始化中重复编译依赖。
- bootstrap 使用已有插件依赖就绪夹具，保持真实本地插件加载，避免测试意外触发 npm 下载。bootstrap／provider 专项 **14 pass**；服务器夹具两组分别 **8 pass / 1 skip**、**21 pass / 1 skip**。
- Core 异步真实 Hook **1 pass**；MCP 四项通过；WebSocket 相关 **30 pass**。
- 两项 Dynamic Workflow 输出预算 HTTP 回归单独运行通过；全量运行曾超时，仍核对相邻用例。摘要 HTTP 旧夹具绕过了实际私有草稿路径，现根据真实请求提示编辑草稿，并验证最终摘要内容；验证正在进行。
- Core／OpenCode 大套仍在运行，启动后修改不会更新已加载模块；日志中的旧失败必须逐项与最新专项对应，不能直接记为全部通过。
- Core 第二轮全量最终 **2277 pass / 9 skip / 9 fail、10787 断言、236 文件**。9 项分别是异步 Hook 1、内部生命周期 6、LayerNode 替换 2；均为进程已加载旧模块，最新相关专项全部通过，不将该全量结果改写为零失败。
- 摘要及 Workflow 子会话 HTTP 专项 **6 pass / 0 fail / 37 断言**，两种 legacy/mixed 摘要、手动摘要成功／失败、Workflow failed/killed 均覆盖。Static Coordinator graph/status/control 真实 HTTP 单独复测 **1 pass**，未改 Static 权限。

### 测试夹具与旧断言校正

- Enterprise 使用已有本机 storage fixture 作为 preload，保证在加载模块前隔离云 HTTP 边界；**22 pass**，不配置云账号、不调用实际云服务。
- Desktop WSL 控制器测试已注入持久化，但静态 store 导入意外触发 Electron 下载。测试在动态加载控制器前阻断该未使用的平台存储边界；真实控制器／运行策略仍参与测试。未修改产品加载架构。
- TUI 旧断言遗漏子代理输入的 interactive 标记和宿主 runtime/open，并要求已经废弃的 CCB 配色。按现有宿主归属与灰度显示修正；原全量 **1578 pass / 2 fail**，修正后的相关两文件 **72 pass / 0 fail**。
- Core 真实 Catalog 必须登记 fixture 模型，不能让不存在的 replacement 被合理回退后仍断言它被选择；补齐 fake provider 两个模型。异步 wake 测试改为等待真实 coordinator drain。补齐 GoalTool 清单断言、SubagentStop fixture，迁移后的源 Location 测试直接验证旧 runner 的 provider-turn 拒绝边界。压缩不完整摘要测试验证失败保留历史、显式重试成功，不再假设已不存在的 shared-cache 路径。
- Web 的 Chromium 缺失已通过安装测试浏览器解决，真实浏览器安全用例及其余测试 **10 pass / 0 fail**。Desktop 完整 **58 pass / 0 fail**。
- OpenCode 安装测试按实际 npm registry 配置验证，避免将用户本机镜像配置误报为产品错误；请求仍由本地 mock HTTP 处理。后台 worktree 单独完整运行 **1 pass、127 断言、约 137 秒**，原 150 秒外层时限过紧，调整到 240 秒，不改变产品超时或回收规则。
- Core 真实异步 Hook 测试将“启动必须少于 750ms”替换成释放文件门：确认 stop 已返回而子进程尚未完成，再显式释放并验证最终结果。MCP stalled request 先确认本机服务就绪，WebSocket prune 用例保留真实定时回收与重连断言，避免 20ms 网络响应时限误触发流超时；最新专项结果待收集。

## 验证证据与剩余范围

日志统一位于 `%TEMP%/stodex-full-review-*.log`，各包分别记录，不将基线通过视为源码全量 review 完成。

- Protocol **2 pass**；Server **2 pass**；Drizzle **7 pass**；HTTP recorder **33 pass**；LLM **456 pass / 30 skip / 0 fail**（录制关闭）；OMP **5 pass**；Code Mode **263 pass**。
- Client、Protocol、Schema、SDK Next、Server、App、Desktop 最新类型检查通过。SDK JS／Core 本轮追加修复后的类型检查进行中；其余已执行包通过，详见逐包日志。
- Core 全套仍在执行，已分离真实失败和默认 5 秒超时；OpenCode 全套已启动。不能将尚未结束的测试记为通过。
- 源码已阅读：Client 手写入口／契约、SDK Next 实现、legacy SDK 手写客户端／启动和进程辅助、Schema 事件清单与新增事件、Protocol API／协作／文件／事件路由、Server 路由构建与会话／协作／文件／PTY／鉴权／Location、Drizzle 驱动与事务适配、Node SQLite、HTTP recorder 脱敏、Code Mode 执行入口和部分工具边界、codegen 部分编译／生成入口。各大包其余源码仍待审，不标为完成。
- 当前事件清单隔离、SSE 订阅竞态和 SDK 输出分块问题均已核查并修复。剩余大包源码、完整 Core/OpenCode 回归及构建脚本仍待完成。
