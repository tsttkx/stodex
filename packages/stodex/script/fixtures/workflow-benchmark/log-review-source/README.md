# Log analysis

这是一个无需网络或第三方依赖的 NDJSON 日志分析器。每个非空行必须是包含
`service`、`status` 和 `durationMs` 字段的 JSON 对象。

## API

- `parseEvents(text)`（`src/events.ts`）解析并校验 NDJSON，返回规范化的 `LogEvent[]`。
- `summarize(events)`（`src/report.ts`）按服务统计总数、5xx 数量和 nearest-rank 95 分位耗时。

## 命令行

在 `app` 目录执行：

```sh
bun src/cli.ts path/to/events.ndjson
cat path/to/events.ndjson | bun src/cli.ts -
```

成功时 stdout 输出一行 JSON 报告；参数、文件或日志无效时返回退出码 `2` 并写入 stderr。

## 测试

```sh
bun test
```
