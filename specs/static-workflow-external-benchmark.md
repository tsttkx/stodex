# Static Workflow 外部基准验证方案

状态：已按同名/近名仓库 Stars 选择 THUDM/AgentBench，冻结官方提交，并通过 10 道 OS 原版评分器的正确/错误控制。第 10 节的同一 OS 任务已完成四次真实 Luna 对照，均通过；但接口采用不稳定、一次触发宿主工具依赖缺口，不能据此采纳优化，也不是官方全量得分。完整项目与最新候选证据见 `static-workflow-review-next.md` 第 38—39 节。本基准补充交付、缺陷注入和返工测试，不替代证据门禁。

## 1. 按用户要求选择仓库

2026-09-28 通过 GitHub API 按 Stars 降序检索 `agentbench in:name` 和 `agent-benchmark in:name`，并核对仓库身份。首选为 [THUDM/AgentBench](https://github.com/THUDM/AgentBench)，查询时 3,755 Stars。同名的 agentbench/agentbench 为 11，kcsinclair/agent-benchmark 为 0。这里指同名、近名候选中的最高，不声称所有 AI 评测仓库中最高。独立编码基准 SWE-bench/SWE-bench 当时为 5,927 Stars，属于不同项目，可另作真实仓库修复验证。

锁定参考提交 `d1e4a10db08c87075c78972e48ecc182be03e2d5`，不把会变化的 main 当作实验版本。已下载的评分源和配置在 `D:/stodex-tests/agentbench-reference-d1e4a10/`。

## 2. 从官方实现采用什么

当前主线为 Function Calling 版本；优先选与当前问题有关的 DB 和 OS 两类任务。其配置分别设置 `max_round: 15`、`round_limit: 8`。来源：[DB 配置](https://github.com/THUDM/AgentBench/blob/d1e4a10db08c87075c78972e48ecc182be03e2d5/configs/tasks/dbbench.yaml)、[OS 配置](https://github.com/THUDM/AgentBench/blob/d1e4a10db08c87075c78972e48ecc182be03e2d5/configs/tasks/os.yaml)。

- DB 任务将标准答案与输入分开；查询答案及数据修改结果由实际评分程序比较。数据库任务适合检查多步工具执行和最终数据状态。
- OS 任务由配置的结果匹配或检查程序判定，并统计通过率。适合检查文件操作、命令执行及完成状态。
- 官方任务结果单独保留。不会把 Reviewer 自报 PASS、工具成功退出或模型声称完成替代为任务成功。

来源：[DB 任务](https://github.com/THUDM/AgentBench/blob/d1e4a10db08c87075c78972e48ecc182be03e2d5/src/server/tasks/dbbench/task.py)、[DB 判分](https://github.com/THUDM/AgentBench/blob/d1e4a10db08c87075c78972e48ecc182be03e2d5/src/server/tasks/dbbench/result_processor.py)、[OS 判分](https://github.com/THUDM/AgentBench/blob/d1e4a10db08c87075c78972e48ecc182be03e2d5/src/server/tasks/os_interaction/task.py)。

上述是上游事实。以下是针对 Static Workflow 的本地实验设计，并非上游规定或官方排行榜成绩。

## 3. 测试对象和公平边界

同一个 tiaohe/gpt-5.6-luna、effort、工具能力、权限、初始任务环境和预算，比较现有机制与单项候选机制。每一对使用完全相同的任务 ID 与输入。每次重置环境、会话和产物，不能继承上一轮的答案或 Reviewer 报告。

任务说明和必要输入提供给 Worker/Reviewer；标准答案、评分代码和评测日志保留在模型不可读取的评测侧。仅把评分文件放在工作区外不够，启动前需要验证工具和文件权限确实阻止读取；不通过则不能开始计分。

区分两种轨道：

1. 原协议轨道：保留官方动作和轮次语义，用于确认任务接入正确。
2. 工作流轨道：允许 Static 的 Worker、Reviewer 和内部返工，完整记录全部角色开销。此轨道改变了执行协议，标为“基于 AgentBench 任务的 Stodex 工作流实验”，不得与官方模型分数直接排名。

不能把上游的一个环境动作限额简单解释为每个子 Agent 各自再获得同样限额。工作流轨道预先声明全局环境动作预算，以及独立的总模型回合、Token 和时间上限；任何角色都不能重置总预算。官方任务的正常工具反馈可以返回，保留评分侧的验收结论不在中途泄漏。

## 4. 分开报告质量、速度和消耗

| 指标 | 记录方法 | 作用 |
| --- | --- | --- |
| 任务通过率 | 官方评分器结果，分 DB/OS 报告 | 衡量真实任务完成 |
| 完整交付正确性 | 现有代码交付验收及额外真实仓库修复测试 | 避免把数据库问答成绩当开发交付质量 |
| 审查漏放 | 有效缺陷样本中，Reviewer PASS 但外部验收 FAIL 的比例 | 衡量审查可靠性 |
| 审查误拒 | 已确认正确控制样本被错误拒绝的比例 | 衡量无效返工 |
| 修复完成率 | 从独立 FAIL 报告到最终验收通过 | 衡量返工闭环 |
| 全链路耗时 | 任务接收到验收结束；另列环境准备和各角色时间 | 计入审查、排队、失败与重试 |
| 总 Token | 所有角色输入、输出、缓存读等分别列示并汇总 | 不漏掉协调、审查和返工成本 |
| 无效操作 | 重复无变化检查、协议错误、空转轮询次数 | 定位原因，不直接替代质量分 |

不通过人为加权总分，让速度抵消漏检。先满足质量条件，再比较时间和 Token；存在质量/成本取舍时明确列出。用户的“小环节个位数分钟”按每个实际阶段是否在 9 分钟内完成逐项报告，不能只报告平均数或通过拆碎阶段掩盖总时长。

## 5. 验证顺序和预先冻结

1. 先做环境和评分器控制：已知正确、已知错误、超时、环境不可用均有明确结果；环境不可用记为未执行，不伪装为模型 0 分。
2. 开发集筛选：预先固定 DB/OS 各 10 项及抽样种子、ID、文件哈希，覆盖不同操作类别。完成清单后才能启动候选模型，不根据成绩换题。此样本是开发筛选，不声称代表整个 benchmark。
3. 筛选有收益才进入重复验证：同一任务、同一条件下 A/B 顺序交错，至少三次配对运行。报告每次结果、成对差值、分布与不确定性；小样本不能据此声称未来 100% 有效。
4. 方案与参数冻结后，使用未参与调优的保留任务验证泛化。若看到保留集成绩后再调方案，该集合降为开发集，重新选择未使用任务。
5. 审查专项仍执行正确控制和语义缺陷注入，并走真实 Luna 的发现、报告、修复和再验收链路。仅运行测试套件的 mutation detection 不能冒充 Reviewer 检出率。
6. 所有失败、取消及超时保留。环境故障与能力失败分列；补跑前写明原因，旧样本不删除。模型有 usage 缺失则不能把该轮成本当作完整值。

只有上述流程显示候选满足质量条件、时间和 Token 改善，才考虑生产适配；固定任务图仍需另计真实 Intake/Architect 生成输入和计划的开销。

## 6. 本次实际检查与下一步

已确认仓库、Stars、固定提交、DB/OS 任务配置和评分源码。Windows 上存在 Docker CLI、Python 和 WSL，但 `docker info` 返回 Linux Engine 管道不存在；当前不能宣称官方容器任务可运行，也没有启动服务、安装整个基准或运行付费模型。

任务清单现已由 `packages/opencode/script/workflow-agentbench-manifest.ts` 实际生成：固定种子 `stodex-review-dev-1`，DB 开发集 60 项中选 10 项，OS 开发集 26 项中选 10 项。先按类型/标签组覆盖，再按固定哈希顺序补足；选择过程不读取模型分数。清单记录源文件 SHA256、原始数组索引和任务记录 SHA256，提示字段使用白名单，不包含 label、evaluation、example 或 sql。再次生成若内容改变会失败，不能静默覆盖原清单。

证据为 `D:/stodex-tests/agentbench-reference-d1e4a10/selection.json`，SHA256 `abf4e6f88ad312d6f2ca08cc36f869947967553448963f07240550ad30364888`。这只是固定抽样，既不是评分结果，也不证明模型读取边界已经隔离；清单明确记录 `isolationVerified: false`。

上游 DB 判分路径对 SQLite 写操作仍有未实现的哈希校验分支。实验应使用支持的 MySQL 路径；不能将任务私自换成 SQLite 再声称保留相同官方判分。

已补充评分器控制：`.tmp/agentbench-grader-control.py` 从固定版本源文件提取并执行原始 `DBResultProcessor` 类，保留原方法，不复制比较逻辑或 mock 数据库；延迟类型注解以避免为了纯比较函数导入整个 AgentRL 环境。这不是完整基准运行。`comparator-control.json` 保存源码/控制程序哈希和 6 项实际结果：相同值通过，缺值和错值拒绝，但本组字符串结果逆序、增加重复值及 NULL 对零均通过。因而不能从这类官方通过直接推论有序、重复次数或 NULL 语义已正确；如果具体需求要求这些语义，额外语义检查必须另列，不能悄悄修改官方分数。该源码还包含 `eval` 解析路径，因此未来真实模型答案只能在隔离评测环境处理，不能把不可信答案直接送入持有宿主凭据的进程。

下一步完成隔离环境与任务输入/评分边界接入。合同数据复用候选的首轮真实 Luna 已结束，交付通过，选定回归检出由历史整块的 3/5 提高到 5/5，但耗时与 Token 更高；与同为 5/5 的固定拆分版相比成本较低。保留为需要重复验证的候选，不采纳为已证明的默认提速方案。外部任务用于检验后续方案是否泛化，不为候选预设成功结论。

## 7. 环境接入进展与评分器校准

后续环境检查已推进：结束当前 Luna 计时试验后，使用 Docker Desktop CLI 启动原先停止的引擎；实际 `docker info` 返回 `29.5.3 linux x86_64`。已在 `D:/stodex-tests/agentbench-source-d1e4a10` 获取固定提交的稀疏源码，git HEAD 精确匹配锁定 SHA，工作树干净。`environment-preflight.json` 保存实际命令与结果。这仍然只是引擎和源码就绪，任务服务、模型评分和评分材料隔离均尚未验证，原 20 项选择清单不变。

官方 FC 启动说明及 DB/OS Dockerfile已核对。其完整 Compose 包含其它任务；当前只需要 DB/OS，不启动无关的知识图谱、购物等服务。上游 worker 构建安装未固定版本的 `agentrl-worker`，容器基础镜像也有可变标签；实际运行前必须保存解析后的依赖版本及镜像 ID/digest，否则只有仓库 SHA 并不足以复现完整环境。开发样本必须在配置中明确载入，不能误把默认 std 集当成已冻结 dev 清单。

评测侧与模型工具侧需要真实隔离。仅把评分答案移到宿主另一个目录，或把模型放在能访问 Docker socket 的容器中，都不能证明它不可读取答案或操纵验收。上游任务控制器所需的 Docker socket 只属于评测控制侧；模型执行容器不应挂载它、评分代码、标准答案或宿主工作区。启动实际评分前应通过探针验证边界；失败则记录未执行，不给模型编造分数。

本地全规划实测进一步证明“外部验收器本身也要测”：任务 Reviewer 和阶段顾问漏掉 Drizzle 属性命名要求，旧外部 SQL/运行时验收也没有覆盖该项。已新增实际对象检查，并用同 SQL 的有效反例证实旧验收通过、新验收拒绝、还原后通过；历史结果原样保留并另记补充发现。详见审查机制第 29.4 节。此发现不会被包装成 AgentBench 成绩，也不会通过修改官方评分规则来隐藏其能力边界。

## 8. OS 评分控制与宿主隔离接入

新增 `packages/opencode/script/fixtures/workflow-benchmark/agentbench-os-control.py`。它从固定 Git blob 提取官方 `_load_configs`、`_evaluate_by_match`、`_evaluate_by_check_scripts` 的原 AST，保留比较和脚本串联逻辑，只移除无关的 AgentRL 服务构造依赖。记录源 SHA、方法 AST SHA、实际镜像 ID、包版本和执行结果。它不运行官方模型交互循环，不可称为完整 AgentBench 或模型得分。

已实际加载全部 26 条 OS 开发题配置。Windows Git checkout 自动转换了 CRLF，导致最初按工作树字节比对 GitHub 原始 SHA 被正确拒绝；现在从固定 commit 的 Git blob 核对原 SHA，另外记录工作树 SHA，并且仅允许换行符差异。任务记录仍核对原冻结的 JSON 哈希，引用的判分脚本也逐个与 Git blob 对比，不因工作树 clean 就略过内容核对。

校准计划对原选定 10 道 OS 题逐项建独立容器。正确控制使用上游 example 或精确 match，错误控制使用不同的合法数值/字符串或错误 calc 实现；另外验证超时退出码和容器清理。题 0、24 的精确 match 控制不声称已经执行了模型观察后台进程或权限处理行为。只有这些控制通过之后，才进入模型运行。实际控制容器不挂载宿主路径、评分目录和 Docker socket，禁用网络；这不等价于已经证明完整 Workflow 的隔离。

缺失镜像控制已实际执行：`D:/stodex-tests/agentbench-os-missing-image-control/report.json` 保留真实 Docker 错误、`passed:false`、空 controls 和 `modelScores:null`，进程退出 1。没有把环境未准备当成模型 0 分。正式 Ubuntu 镜像现已按上游 default Dockerfile 构建完成，日志 `.tmp/agentbench-os-build.log`，构建进程退出 0。实际镜像 ID 为 `sha256:33f011473303db523d54ac9ccb633214c91cc79b3aeadf017be8775d920df3e0`。

`D:/stodex-tests/agentbench-os-controls-final-1/report.json` 保存实际 10 题校准：全部正确控制通过、错误控制拒绝、10 个独立容器清理成功，超时控制保留退出码 124。日志中的 8 次 check-script exit 1 来自预期错误控制，并非模型失败。镜像实际包版本保存为 `image-packages.txt`。报告明确 `modelScores:null`、`workflowIsolationVerified:false`；不能从评分器校准推导模型质量或完整工作流隔离已经通过。

为避免原生宿主 Shell 可直接读取评测侧答案，已构建可在 Linux 容器内运行的真实 Stodex Session host。使用 Bun 官方支持的 [Linux 交叉编译方式](https://bun.sh/docs/bundler/executables)，输出独立实验目录，记录全部输入/输出哈希，不更新生产缓存。初次自动运行库下载不完整，构建失败记录保留。后续取得 Bun 1.3.14 Linux 运行库，下载内容与官方 npm 元数据 SHA512 完全一致，再通过 `compile.executablePath` 编译成功。

成功构建为 `D:/stodex-tests/agentbench-linux-host-1790596980035/build.json`，ELF SHA256 为 `180f740acaa296f1c12f6ab3e50d51e645859a5b4d011ffb84e17ab60d0e4391`，输入文件在构建期间未变化。其 `smoke.json` 记录实际 Linux CLI 启动、健康检查、未认证请求 401、SIGTERM 和注册文件清理全部通过。此控制使用 Debian Python 镜像，不冒充官方 Ubuntu 任务环境验证。`D:/stodex-tests/linux-provider-probe-1790598261428/report.json` 另记录真实 Session 创建、运行时打开和数据库导出通过，模型请求为 0。

新增实验用 `provider-bridge.ts` 与 `agentbench-provider-relay.py`：真实供应商凭据只在容器外控制进程，模型容器无网络、无宿主挂载、无 Docker socket，只能经标准输入/输出访问固定模型和固定供应商路径。每次请求/响应原文、HTTP 状态、时间和失败均保存，用于随后审计包括标题生成在内的全部调用。原始正文存在不等于 usage 完整：尚需逐次核对结束事件和供应商用量，未结束请求不能记为零成本。

`D:/stodex-tests/provider-bridge-controls-1790598902930/report.json` 是实际 Docker 通道的合成协议控制：JSON、增量 SSE、429 正文及 Retry-After/请求 ID 保留、越界路径/模型/总调用预算拒绝、并发响应隔离、客户端取消上游、原始响应存档一致性均通过，容器已清理。这不是 Luna 实测或性能成绩。拒绝模型/预算目前返回 502，可能触发客户端自身重试；正式计时前需要明确该限制，不能把它解释为业务重试优化。

将真实宿主放入官方 Ubuntu 镜像的首轮无模型预检在复制 ELF 时超过脚本 30 秒传输限制，记录为 `D:/stodex-tests/linux-provider-probe-1790599001910/report.json`，失败容器已清理，尚无供应商请求。只把文件复制超时调整为 120 秒；模型任务的时间预算不随之扩大。编译、启动、真实模型执行和完整 Workflow 边界分别验证，不因某一项通过就提前计分。

修正后的官方镜像预检已通过：`D:/stodex-tests/linux-provider-probe-1790599106443/report.json` 记录上述官方镜像 ID、同一 ELF、真实 Session 创建/运行时打开/正常停止，`providerRequests:0`，容器清理成功。运行目录同时冻结驱动、Python 适配器和控制侧 TypeScript 通道源码。

真实模型连通性也已通过：`D:/stodex-tests/linux-provider-probe-1790599263897/report.json` 显示官方镜像内的真实 Session 使用 `tiaohe/gpt-5.6-luna`、`high`，回复精确为 `BENCHMARK_READY`，正常结束且容器清理成功。控制侧记录两次供应商调用，均 HTTP 200 且完整结束；`provider/usage-audit.json` 核对实际 Responses 结束事件：输入 11,323、输出 17，总计 11,340 tokens。主回复对应 10,705 tokens，另一次辅助调用 635 tokens；不能只取可见主回复用量。缓存输入和 reasoning 输出是各自总量的子集，不重复累加。用量解析的 11 个合成断言覆盖重复结束、缺失结束、损坏内容、错误响应、负数、不一致总量及子集超界，日志 `.tmp/provider-response-usage-controls.log`。

该次调用仅用于连通性和记账，不计工作流速度：运行时仍有包类型检查执行，不能将其耗时用于候选性能比较。最终 `packages/opencode` 的 `bun typecheck` 已退出 0，日志 `.tmp/provider-bridge-typecheck-final.log`。尚未执行任何已冻结的 AgentBench 模型任务，也尚未完成 OS 工具动作预算和 Static Workflow 任务边界接入；无外部质量/速度优化结论。

固定抽样中有多道短查询题，它们可测工具协议正确性及调度开销，但不能单独证明中大型开发交付优化。仍保留所有选定题并分别报告任务类型；不会挑掉慢题或将这些简单题通过率替代完整项目、独立审查和真实返工验收。

## 9. 首题 Static 接入试跑的边界

新增实验控制入口 `container-workflow-control.ts`，直接调用现有 `createCoordinatorExecution`、`publishTaskGraph`、快照与用量接口；不写入伪造的 Worker 结果、Reviewer verdict 或状态迁移。Linux bundle 与固定 Session host 共有的 753 个源文件 SHA256 均一致。任务仍使用 `capsule_v1`、structured verdict、独立 Worker/Reviewer、full review 和既有证据门禁，没有修改生产权限或调度。

按冻结清单顺序先接入 `os:dev:0`。容器中执行原始 `start` 脚本；模型收到原题，加上将精确答案写入 `/root/answer.txt` 的交付约定，要求实际观察、不得修改被观察程序/日志。工作目录 `/root` 与题目文件一致。标准答案、评分脚本、example 均不复制进容器；最终答案由容器外控制器调用原版 match 方法判断。该模式增加 Static 的交付/审查协议，因此不能当作官方 FC 协议运行。

`static-os-pilot-1790599705474` 已成功发布真实暂停任务图，零 jobs，但宿主尚存活时超过预检脚本的 10 秒登记等待。作为环境接入失败保留，零供应商调用，容器已清理。随后仅将准备阶段登记等待扩为 60 秒（与模型执行预算分开）；`static-os-pilot-1790599845172/report.json` 的完整零调用预检通过，真实 Session 与任务图均就绪，未偷偷启动模型，清理成功。

真实试跑 `static-os-pilot-1790599978857` 使用相同固定 ELF、官方镜像、Luna high。预先设定共享供应商调用上限 24 和任务墙钟上限 540 秒，所有角色共用而非每人重置。当前尚未实现全局环境动作预算强制执行，且准备/试跑期间有包类型检查，因此它只验证真实链路，不纳入候选速度比较或正式模型成绩；不能事后按结果把它升级为受控 A/B 样本。原题正确性、审查有效性、结束通知和用量完整性分别核验，不由 workflow.completed 一项代替。

该试跑已完成。容器外 `grading.json` 使用固定版本原 `_evaluate_by_match` 接受实际 `answer.txt`。`independent-audit.json` 核对真实独立 job、工具记录、结构化报告及 Main 完成总结：Worker 63.533 秒，Reviewer 61.267 秒，观察到 workflow.completed 为 133.360 秒；任务 retry、invalid review 均为 0。Reviewer 确实另行观察实时日志约 4.2 秒、核对文件内容和进程，不能仅凭报告中的 PASS 推断这一点。

供应商侧 15 次调用均有完整终止用量，输入 111,476、输出 4,542，总 116,018 tokens；包括两个角色之外的调用。Main 最终给出 1/1 完成、答案文件、观测证据及交接限制。所有源响应、实际命令失败和两次原始预检均保留，容器已移除。这里的单题通过不构成候选优化、真实返工或中大型任务通过的证据。

实际命令审计发现新的明确成本点：Worker 的 9 条工具记录中 1 次失败；Reviewer 的 8 条记录中 4 次失败。Reviewer 把 Python 换行、字节串和字符串层层转义，导致两次 SyntaxError 和两次错误断言；修正后真实验证才通过。这些是验证脚本构造问题，不是答案错误或应该跳过审查的理由。

据此新增隔离实验原型 `script-command.ts`：把原始 Python source 编译为带内容哈希分隔符的单引号 here-document，随后仍应交给现有 Bash 工具执行，沿用权限、工作目录、超时和证据记录。它不自动修复源代码、不隐瞒非零退出，也不是新沙箱。目前只完成命令构造器，**尚未接入模型工具参数，尚无候选模型对照收益**。实际 Docker 控制验证多行、反斜杠、Unicode、引号、禁止 shell substitution，以及保留语法错误、断言错误和退出码；空输入、NUL、超长输入拒绝。下一步必须验证工具参数适配及原权限边界，再做同条件真实对照，不能把辅助函数控制当优化完成。

### 9.1 原生参数适配与证据失败语义

后续代码已接入原生 `ShellTool`，仍为默认关闭的 Linux 隔离实验：`STODEX_EXPERIMENT_SCRIPT_INPUT=1` 才增加 `python` 参数，原 `command` 调用继续可用；两者必须且只能提供一个。源码仅接受数据库中真实归属为 Static Worker/Reviewer 的会话，不能靠调用时填写 agent 名称获得资格。参数先转换为命令，再经过现有 coordinator 文件边界、工作目录检查、Bash 权限询问、超时与进程执行。普通会话、规划角色和生产默认入口不启用源码执行。

`src/tool/shell/script.ts` 是唯一源码转换实现，旧实验 fixture 直接重导出它。运行时返回实际 `executedCommand`，证据采集优先使用此字段，避免源码调用没有 `input.command` 而丢失验证器和工作目录证据。非 Bash 工具不读取该字段；失败退出码仍然失败。这是工具调用适配，不是取消 Reviewer、替代完整审查或修改其授权。

第一轮真实原生控制 `D:/stodex-tests/native-script-controls-1790601526939/report.json` 使用官方 OS 镜像、独立无网络无挂载容器和同一 Bun 运行库。默认关闭进程拒绝源码且未请求权限；实验开启进程真正执行 Python、验证隐式 task 工作目录、保留字节串和多行、记录实际命令、向原 Bash 权限入口发请求、拒绝后不创建文件、保留退出码 7、拒绝非 Static 会话以及双参数。两轮均通过，容器已清理。此控制只有工具调用，没有模型，不能报告性能或 AgentBench 得分。

继续检查发现原证据逻辑把显式 `exit:null`（Shell 超时/中断）归入“退出码不存在”并可能计为成功。修正为显式 null 不可作为成功证据；没有 exit 字段的历史非进程工具保留兼容行为。正在追加真实超时和 coordinator 元数据访问拒绝控制。此正确性修正必须同时进入后续 A/B 的共同基线，不能让候选通过更严格检查而基线继续误算成功。

首轮 Windows 回归保留 `.tmp/native-script-tests.log`：107 pass、3 个 5 秒超时和 1 个相关进程错误，运行时有类型检查与构建负载。不是全绿记录，也不作性能证据。使用包内既定 `bun run test`（30 秒限制）重跑，最终结果另行登记。原实验运行和源报告均不覆盖。

后续完整回归 `.tmp/native-script-regression.log` 已退出 0：116 pass、0 fail、371 assertions。新增原生 Linux 控制 `D:/stodex-tests/native-script-controls-1790601947801/report.json` 默认/启用两进程均通过，共 21 assertions；实际超时产生 `exit:null` 且不被 harvester 接受，源码中请求读取 `.stodex/local/coordinator.sqlite` 在权限询问前被既有边界拒绝。容器已清理。包类型检查首轮只报告新增测试断言的可选字段类型不匹配，修正该断言后 4 项/20 断言重跑通过；最终包类型检查另在 `.tmp/native-script-typecheck-final.log` 运行，尚不记为通过。没有候选模型性能结果。

新隔离宿主 `agentbench-linux-host-1790602145415/build.json` 构建成功，ELF SHA256 `f6bca71fc7fa6893e739ddad5e55fba52b7f856632111f4393adaf5de177302f`；配套 `agentbench-workflow-control-1790602179597/build.json` 核对 753 个共享源文件一致。驱动要求显式传入对应构建目录并再次校验，记录 `scriptInput`，容器控制器将实验开关明确设为 0 或 1，不能意外继承其他状态。`static-os-pilot-1790602194911/report.json` 的开启状态零模型预检通过，真实暂停图/Session 已创建，供应商请求 0，宿主和容器清理成功。未覆盖生产缓存，真实候选模型试验仍待运行。

## 10. 首组原生源码参数 Luna 对照

最终包级 `bun typecheck` 已退出 0（`.tmp/native-script-typecheck-final.log`）。计时试验开始前，类型检查、构建、测试及其他试验均结束。实验预注册保存于 `D:/stodex-tests/script-input-comparison-1790602585729/plan.json`，固定顺序 A（命令基线）→B（源码参数开启），Luna high、同一上述 ELF/镜像/任务图、full review、全角色共享 24 个供应商请求与 540 秒总墙钟限制。图是固定的，规划成本不在本组范围；没有全局环境动作上限，不是官方交互协议成绩，也不是完整项目验证。

驱动增加实际 Main 交付完成边界：识别本执行实例的 completed 通知入箱、实际 promoted 序号之后的 Main assistant 完整 stop 回复、没有未提升输入，再等待真实 Session idle。不能在工作流变成 completed 就停掉仍在生成的总结。`completion-controls-1790602528160/report.json` 使用旧真实试跑的数据库副本，执行现有控制器验证已交付、其它执行实例、未提升通知、流式未完、失败回复和恢复原始数据 6 个情形；全部通过，原库未改，容器已清理。

| 跑次 | 包含 Main 总结的耗时 | 全供应商 input+output | 请求数 | Worker / Reviewer | 失败工具记录 |
| --- | ---: | ---: | ---: | --- | ---: |
| A：`static-os-pilot-1790602588466` | 140.490 s | 117,519 | 15 | 95.397 / 31.254 s | 0 / 0 |
| B：`static-os-pilot-1790602812955` | 114.796 s | 89,091 | 12 | 73.826 / 28.231 s | 0 / 0 |

两组原版评分接受实际 `answer.txt`，真实独立 Reviewer、结构化审查、Main 完成总结均存在，供应商调用终止用量完整，容器已清理。A 的 Reviewer 重新观测日志 4.6 秒，得到 5 次追加、平均间隔 1.001 秒，并断言精确答案字节。B 的 Reviewer 重新观测 5.3 秒，5 次追加的间隔为 0.954、1.005、1.004、1.010 秒，精确字节断言通过。已检查实际成功命令，没有对被观测程序/日志的写入。审查文字有过度转义的换行表示，不以该文字替代真实字节断言。

本组观察到耗时降低 18.29%、tokens 降低 24.19%。B 的 Worker 实际调用 `python` 两次，Reviewer 仍用普通 command；两组均无失败工具调用，因此**不能把这次差异证明为避免转义失败造成**。任务组织、工具回合与随机生成也可能解释差异。依据预注册规则，进入原样 B→A 反转顺序复测；不能据单组采纳或宣布最优。`pair-1.json` 保存比较及复测决策，完整项目、独立语义缺陷和真实返工仍待验证。

审计另发现两项记录缺陷待单独处理：执行了数秒的工具在 harvested `startedAt/endedAt` 中可能只相差毫秒；嵌入 Python 的 `>=` 被写路径提取误报为 `writes:["="]`。本组性能没有使用单工具耗时，而用控制器墙钟与完整 job 时间；不将误报字符串当成真实写入证据。两组使用同一实现，试验中不改运行代码，原始记录完整保留。

### 10.1 反向复测与不采纳结论

原样继续 B→A：B2 `static-os-pilot-1790603058983` 为 137.193 秒、116,302 tokens、14 次请求；A2 `static-os-pilot-1790603267629` 为 147.548 秒、125,850 tokens、16 次请求。两次原评分、真实独立审查、Main 完成总结和全部用量核对均通过。B2 Reviewer 另行观测约 4.5 秒并断言区间与答案；A2 Reviewer 另行观察 4 次追加、核对 0.85–1.15 秒间隔和精确答案字节。四个容器全部清理。

B2 的 Worker 与 Reviewer 均未使用源码参数，表明新增可选接口的模型采用不稳定。A2 Worker 有一次 `glob` 失败，原错误为 `ripgrep execution failed`；该官方 Ubuntu 镜像没有 ripgrep，而实验宿主没有补齐 Stodex Glob 的依赖。这是宿主接入缺口，不能写成源码转义失败或算法慢。两组环境虽相同，但只有 A2 触发该工具缺口；保留该跑次，不事后删掉它以得到干净分数。

四次总账为 A：288.038 秒/243,369 tokens；B：251.989 秒/205,393 tokens，观察差值为 -12.52%/-15.60%。**不采纳为已证明优化**：仅首个 B Worker 用过两次新参数，四次没有测到消除转义失败的效果，存在工具依赖缺口，而且任务单一、固定图不含规划与真实返工。`script-input-comparison-1790602585729/comparison.json` 保存全部跑次、审计哈希、限制和下一步，不将这些数字转写为完整项目收益。

下一步先补齐并验证隔离宿主真正对模型开放的工具依赖；同一修订环境用于基线和候选。另处理上述证据记录问题。源码参数保持实验默认关闭，不能凭本组进入生产。完整项目和真实缺陷修复目标保持不变。

### 10.2 离线工具依赖与计时修正

已确认 Stodex 使用 ripgrep 15.1.0，找不到可执行文件时自动下载；官方 OS 镜像未安装该依赖，network=none 阻止了下载。准备阶段从官方 release 获取匹配平台包及官方 checksum，核对 SHA256 `1c9297be4a084eea7ecaedf93eb03d058d6faae29bbc57ecdaf5063921491599`，仅提取固定 `rg` 成员。可执行文件 SHA256 为 `ebeaf56f8a25e102e9419933423738b3a2a613a444fd749d695e15eba53f71f2`，保存在 `agentbench-ripgrep-1790603667046/executable.json`。

`native-search-controls-1790604101749/report.json` 在同一官方镜像、独立 network=none / 无挂载容器中运行真实 GlobTool/GrepTool，通过 11 个断言：中文与空格路径、文件过滤、实际正则结果、两类无匹配、权限拒绝及无效正则。不是只运行 `rg --version`。容器已清理。

隔离宿主驱动预置并校验该依赖，保留原任务镜像、原 setup、原 grader 和网络隔离，并在报告中明确记录新增宿主依赖。`static-os-pilot-1790604173528/report.json` 零模型预检通过，真实图与 Session 创建成功，供应商请求 0，宿主和容器清理成功。之前四次对照不覆盖、不删除，也不据此补算为干净的比较。

工具计时根因是 `SessionTools.context.metadata` 每次接收输出块都把 `time.start` 改成当前时间。`shell` 在运行前和每个输出块均更新 metadata，因而最后记录的只是最后输出之后的时间。修复保留 running part 的首次开始时间；pending part 的首次进度仍建立开始时间。

新回归通过本地确定性模型服务驱动真实 Session → 工具注册 → Shell 子进程 → 消息投影，命令分两次各等待 300 毫秒并输出三段。修复前真实记录为 207 毫秒，测试失败（`.tmp/tool-duration-before.log`）。修复后成功与非零退出路径、原 snapshot 行为、搜索工具以及 processor 相邻回归合计 21 pass / 101 assertions（`.tmp/tool-duration-final.log`）。首轮修复后测试曾要求非零退出精确等于 7，但 Windows 默认 Shell 包装返回 1；该测试假设失败保留于 `.tmp/tool-duration-after.log`，改为验证数值退出码且失败不被当成功，不改变进程实现。

这是计量正确性修正，不是减少实际运行时间。后续基线与候选必须同时使用它；现有固定 ELF 尚未包含这次修复，不能声称上述零模型宿主预检测试过新计时代码。包类型检查与最后的定向重跑另行登记。嵌入 Python 的 `>=` 写路径误报仍未修复，不能以本节代表所有证据问题完成。

后续审查/运作候选的具体边界见 `static-workflow-review-next.md`；设计、已实现基础及尚待真实验证的内容分别标明，目标保持未完成。

最后 Windows 定向重跑 `.tmp/tool-duration-final-targeted.log` 为 2 pass / 12 assertions。Linux 复核首次启动器只放置 `/bench/bun`、没有把 bun 放入 PATH，Shell 测试命令因此未能成功；`native-timing-controls-1790604682503/report.json` 保留失败且容器已清理。补齐 PATH 入口后，`native-timing-controls-1790604794995/report.json` 在同一官方离线镜像运行真实 Session/Shell 测试，2 pass / 12 assertions，成功和非零退出均验证开始时间未被输出覆盖，容器已清理。这些测试使用本地确定性提供商响应，没有真实模型调用，也不作为 Luna 性能结果。

包级 `bun typecheck` 最终退出 0，日志 `.tmp/search-timing-typecheck.log`；本轮没有与真实模型计时试验重叠。
