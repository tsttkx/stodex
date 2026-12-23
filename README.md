<p align="center">
  <img src="./.github/assets/stodex.svg" width="72" height="72" alt="Stodex">
</p>

<h1 align="center">Stodex</h1>

<p align="center"><strong>和 AI 一起查资料、改文件，把经常做的事保存为可重复运行的工作流。</strong></p>

<p align="center">
  <a href="#安装与更新">Windows 正式发行准备中</a> ·
  <a href="./README.zh.md">中文上手指南</a> ·
  <a href="#更多工作场景">使用案例</a> ·
  <a href="#english">English</a>
</p>

Stodex 是一款桌面 AI 工作台。打开一个项目文件夹，就能在同一个窗口里引用资料、讨论问题、查看工具执行记录，逐个文件核对修改。遇到下周还要做的任务，可以把判断标准记进**工作经验**，把处理步骤编排成**工作流**，下次只换输入。

假设你是一名编程老师，手里有 24 份课堂作品的观察记录。下节课只有 10 分钟复习时间，应该先讲什么？

> 根据这份课堂观察，总结本周作品中最常见的问题，安排下节课前十分钟的复习。

![在 Stodex 会话中引用课堂观察，查看作品统计表及十分钟复习安排](./.github/assets/stodex-conversation.png)

*本文截图来自 Stodex 桌面客户端。课堂记录和示例回答均为本地演示数据。*

[项目会话](#项目会话) · [资料空间](#资料空间) · [工作经验](#工作经验) · [画布工作流](#画布工作流) · [智能体与扩展](#智能体与扩展) · [电脑控制](#电脑控制) · [模型与用量](#模型与用量) · [数据管理](#数据管理)

## 项目会话

会话按项目组织。你可以用 `@` 选择当前项目的文件或文件夹，从输入框的 **＋ → 从资料空间添加** 选取已保存的资料，也可以通过 `/` 查找命令和技能。

- **边执行边补充要求。** 选择「引导」让智能体在接下来能处理新消息时调整方向，或把独立任务排到当前任务结束后。需要中断时点停止。
- **检查执行过程。** 展开工具记录，查看读取的文件、执行的命令和返回内容。工作流从会话启动后，可以展开进度并打开画布查看节点。
- **核对交付内容。** 在「变更」里按文件查看增删内容，找到修改所在的行。遇到需要保留原件的工作，可以先要求智能体另存副本，检查后再采用。

在这 24 份作品中，18 份通过全部样例，4 份循环次数偏多，2 份初始值设置不当。能否据此写出「有 4 名同学没有掌握循环」？先打开引用的原文。

## 资料空间

把课程大纲、每周记录和练习题放进同一个空间，按文件夹和页面分层。搜索「循环次数偏多」可以找到正文里的记录，即使文件名里没有这个词。

![资料空间中打开第 7 课的课堂观察，核对原始计数和复习安排](./.github/assets/stodex-document.png)

| 资料 | 可以怎样使用 |
| --- | --- |
| 页面、Markdown、文本、字幕 | 搜索正文，核对上下文，编辑页面，把选定内容带回会话 |
| Word、PDF、Excel、PowerPoint | 检索可提取的文字，核对段落、表格和课件内容。扫描件需要另行识别 |
| 表格、幻灯片 | 在支持编辑的文件中调整单元格、文字、页面或对象。复杂排版可用原应用复核 |
| 图像、音频、视频 | 查看图片、播放支持的媒体，搜索已有的字幕和媒体文字。录音内容需先转写 |

文件可以收藏、移动、查看已保存的历史版本，也可以从回收站恢复。跨项目复用资料时，选中具体条目，就能明确告诉智能体这次应该看哪一份。

## 工作经验

原文只统计了**作品**。一份作品可能由几个人合作完成，一名同学也可能交了多份。复盘表应该写「4 份作品循环次数偏多」，学生人数留作待确认。这条规则下次分析作业时还用得上。

![工作经验中记录课堂反馈的适用场景、具体做法、例外和来源](./.github/assets/stodex-experience.png)

你可以自己记录经验，也可以从当前会话提炼，或整理已有记忆。检查「什么时候用」「具体做法」「例外与限制」和「经验来源」，确认后标记为「已整理」。智能体可以查找与新任务相关的经验。标准变化后，修改或停用对应条目即可。

## 画布工作流

把每周复盘保存为一张画布。开始节点接收本周记录，两条分支分别**提取课堂事实**和**归纳教学重点**，再由智能体**核对证据与建议**，最后输出复盘表。

![课堂复盘工作流，从课堂记录分成两条处理分支，再核对证据并输出复盘表](./.github/assets/stodex-workflow.png)

你可以在会话里让智能体创建和修改画布，也可以自己添加节点、连接变量、选择模型和工具。

| 阶段 | 可用操作 |
| --- | --- |
| 设计 | 用文档提取、知识检索、模型和智能体处理内容，按条件分支、循环或逐项处理列表 |
| 接入工具 | 使用模板、代码、HTTP 请求和指定工具。配置相应供应商后，还可以添加图片或视频生成节点 |
| 试跑 | 检查配置，测试单个节点，再运行整张画布。打开「运行日志 → 追踪」查看每一步的输入、输出、耗时和错误 |
| 交付 | 按需启用「完成后存入资料空间」，保存最终结果文字及结果中明确列出的项目文件 |
| 复用 | 下次替换开始节点的输入。需要通过 API 启动时，发布一个版本，后续草稿改动在再次发布后生效 |

[跟着示例创建这条工作流](./README.zh.md#创建每周复盘工作流)

## 智能体与扩展

![智能体列表中查看课后复盘、题目审阅等自定义智能体的职责和模型](./.github/assets/stodex-agents.png)

- **智能体**适合固定分工。「题目审阅」专门检查题意、参考答案和样例，「课后复盘」负责检查教学建议是否有原文支持。可以为不同任务配置说明和模型。
- **技能**保存某类任务的操作方法，可在设置中管理，在会话中通过 `/` 查找。插件可以提供一组相关能力。
- **MCP 服务器**让智能体使用外部工具。命令和钩子可以把项目常用操作接入工作过程。使用第三方扩展前，请确认它会读取什么数据、执行哪些操作。

## 电脑控制

当某一步需要在图形软件里完成，可以在 **设置 → 电脑控制** 中为当前项目启用相应能力。智能体可根据已授权范围查看窗口、读取控件、获取截图，或对目标窗口点击、输入和滚动。

例如，先让它在演示软件里打开排版副本，检查最后一页的文字是否溢出。确认目标窗口后再进行编辑。电脑控制作用于 **Stodex 服务所在的电脑**，可能使用当前桌面的焦点、键盘和鼠标。开始前请关闭敏感窗口。

## 模型与用量

在 **设置 → 模型设置** 中添加供应商，拉取模型列表或手动填入模型 ID。输入框右下角用于切换会话模型和可用的推理强度。画布节点可以按任务选择模型。

文字分析、视觉理解、语音转写和媒体生成需要相应的模型或工具。使用在线服务前，请确认资料可以发送给该供应商。打开「用量」查看按天、按周的 Token 活动和模型分布，实际费用以供应商账单为准。

## 更多工作场景

| 任务 | 输入 | 可以交付的结果 |
| --- | --- | --- |
| 会议跟进 | 上次任务表、本周会议纪要 | 有原文依据的决定、负责人和截止日期清单，缺项标为待确认 |
| 试题审阅 | 课程大纲、试卷、参考答案 | 按题号列出的答案核验、超纲风险和修改建议，保留原卷 |
| 家校沟通 | 已获授权的录音、跟进模板 | 用可用工具转写后，区分家长原话、教师观察和待回访事项 |
| 视频制作 | 脚本、已有镜头、字幕 | 镜头清单、时间码核对表，配合已配置的剪辑工具制作并核验成片 |
| 软件开发 | 项目代码、问题描述、复现步骤 | 定位相关代码，修改文件，运行项目检查并逐项审阅差异 |

## 安装与更新

**[下载 Stodex · Windows x64](https://github.com/tsttkx/stodex/releases/latest/download/stodex-desktop-win-x64.exe)** · [版本说明与 SHA-256](https://github.com/tsttkx/stodex/releases/latest)

首次安装请从本仓库下载 EXE，核对版本说明中的 SHA-256。当前安装包没有 Windows 发布者证书，系统可能显示「未知发布者」。安装向导支持选择独立目录，例如 `D:\Apps\Stodex`。

从 1.17.20 起，Windows 正式版自动检查、验证更新清单签名并下载新版本。正常退出时，Stodex 保存资料并再次核对文件后自动安装。无需登录 GitHub。仍使用旧更新地址或仅提醒更新的客户端需要先手动升级一次。

按 [中文上手指南](./README.zh.md) 练习资料引用和课堂复盘。

## 数据管理

打开 **设置 → 存储与迁移** 查看空间占用、迁移个人资料或安排备份。备份包含资料空间及历史版本、工作流和发布版本、工作经验。会话、项目目录、模型密钥和缓存不在这份备份内。升级前请单独保存重要内容。

## 开发

桌面版通过 Electron 复用 Web 界面，随安装包提供本地后端。服务器默认只监听本机。开发者还可以使用命令行和终端界面。

开发者请从 [`terminal-continuity` 分支](https://github.com/tsttkx/stodex/tree/terminal-continuity) 开始，查看 [桌面端构建与验收说明](https://github.com/tsttkx/stodex/blob/terminal-continuity/packages/desktop/README.md) 和 [许可证](./LICENSE)。

## English

Stodex is a desktop AI workspace for projects and files. Cite a document in a conversation, inspect edits, save the criteria you use to review work and turn recurring tasks into visual workflows. Each run has a trace so you can inspect what each step received and returned.

**[Download Stodex for Windows x64](https://github.com/tsttkx/stodex/releases/latest/download/stodex-desktop-win-x64.exe)**. Check the SHA-256 in the [release notes](https://github.com/tsttkx/stodex/releases/latest). The installer lacks a Windows publisher certificate. Windows may display “Unknown publisher”.

The setup wizard lets you choose a dedicated installation folder. Clients using the old update address need a one-time manual upgrade. Starting with 1.17.20, stable Windows builds verify signed update manifests, download updates in the background and install them on normal exit.

[Getting started in Chinese](./README.zh.md) · [License](./LICENSE)

<details>
<summary>其他语言 · Other languages</summary>

[简体中文](./README.zh.md) · [العربية](./README.ar.md) · [বাংলা](./README.bn.md) · [Português (Brasil)](./README.br.md) · [Bosanski](./README.bs.md) · [Dansk](./README.da.md) · [Deutsch](./README.de.md) · [Español](./README.es.md) · [Français](./README.fr.md) · [Ελληνικά](./README.gr.md) · [Italiano](./README.it.md) · [日本語](./README.ja.md) · [한국어](./README.ko.md) · [Norsk](./README.no.md) · [Polski](./README.pl.md) · [Русский](./README.ru.md) · [ไทย](./README.th.md) · [Türkçe](./README.tr.md) · [Українська](./README.uk.md) · [Tiếng Việt](./README.vi.md) · [繁體中文](./README.zht.md)

</details>
