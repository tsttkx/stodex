<p align="center">
  <img src="./.github/assets/stodex.svg" width="72" height="72" alt="Stodex">
</p>

<h1 align="center">Stodex</h1>

<p align="center">在桌面上和 AI 一起查资料、整理文件，把常做的事存成工作流。</p>

<p align="center">
  <a href="https://github.com/tsttkx/stodex/releases">下载 Windows 版</a> ·
  <a href="./README.zh.md">上手指南</a> ·
  <a href="https://github.com/tsttkx/stodex/tree/terminal-continuity">桌面端源码</a> ·
  <a href="#english">English</a>
</p>

## 从一份会议记录开始

把会议记录和上周的任务表放进**资料空间**，在会话里引用这两份文件，试着这样提问。

> 对照上周的任务表，把这次会议里已经决定的事整理成一张表。列出负责人、截止日期和原文依据。没有提到的内容标为“待确认”，最后列出仍未解决的问题。

核对回答里的资料来源。下次开完会，换掉输入文件，就可以用同一个工作流继续整理。

| 想做的事 | 在 Stodex 里怎么做 |
| --- | --- |
| 找到一段原文 | 在资料空间搜索文件名或正文，查看命中片段，打开原文件核对。 |
| 边做边调整 | 在会话里补充要求，展开工具记录，查看改动了哪些文件。 |
| 沿用自己的做法 | 把确认过的规则存进工作经验，后续任务可以检索和引用。 |
| 重复处理同类任务 | 在工作流画布上配置输入、处理步骤和输出，逐个查看节点的运行结果。 |

## 安装与使用

1. 登录有仓库访问权限的 GitHub 账号，打开 [Releases](https://github.com/tsttkx/stodex/releases)，下载 `stodex-desktop-win-x64.exe`。
2. 先查看发布说明中的签名状态和 SHA-256 校验值。当前 Windows x64 预览包未签名，需要手动安装和更新。
3. 打开 Stodex，在 **设置 → 模型设置** 中配置供应商并启用模型，然后选择项目文件夹，新建会话。

使用在线模型时，请先确认所选资料可以发送给相应的服务商。处理敏感资料前，建议先用脱敏样例试跑工作流。

## 开发

当前桌面版代码在 [`terminal-continuity`](https://github.com/tsttkx/stodex/tree/terminal-continuity) 分支。请从该分支查看 [构建与验收说明](https://github.com/tsttkx/stodex/blob/terminal-continuity/packages/desktop/README.md)，复现某次发布时以发布页关联的标签为准。

## English

Stodex is a desktop AI workspace for working with files. Search your library, cite documents in a conversation, review file changes and save recurring tasks as workflows.

The [Windows x64 preview](https://github.com/tsttkx/stodex/releases) requires repository access. The installer is unsigned and updates are manual. Check the release notes and SHA-256 digest before installing. Configure a provider under **Settings → Models** and choose a project folder to start.

[License](./LICENSE) · [Source](https://github.com/tsttkx/stodex/tree/terminal-continuity)

<details>
<summary>其他语言 · Other languages</summary>

[简体中文](./README.zh.md) · [العربية](./README.ar.md) · [বাংলা](./README.bn.md) · [Português (Brasil)](./README.br.md) · [Bosanski](./README.bs.md) · [Dansk](./README.da.md) · [Deutsch](./README.de.md) · [Español](./README.es.md) · [Français](./README.fr.md) · [Ελληνικά](./README.gr.md) · [Italiano](./README.it.md) · [日本語](./README.ja.md) · [한국어](./README.ko.md) · [Norsk](./README.no.md) · [Polski](./README.pl.md) · [Русский](./README.ru.md) · [ไทย](./README.th.md) · [Türkçe](./README.tr.md) · [Українська](./README.uk.md) · [Tiếng Việt](./README.vi.md) · [繁體中文](./README.zht.md)

</details>
