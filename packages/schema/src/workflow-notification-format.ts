/** Presentation only: preserve the durable notification and its model-visible context. */
export function formatWorkflowNotification(text: string) {
  const lines = text.trim().split(/\r?\n/)
  const command = lines.findIndex((line) => /^(待授权操作|已处理操作)：(?:bash|shell)$/.test(line.trim()))
  if (command >= 0) {
    const end = lines.findLastIndex((line) => /^(权限结果：|等待你在权限弹窗)/.test(line.trim()))
    const stop = end > command ? end : lines.length
    const body = lines.slice(command + 1, stop)
    if (body.length > 6 || body.join("\n").length > 240) {
      return [
        ...lines.slice(0, command + 1),
        "多行或长命令；完整内容见对应子 agent 的工具记录。",
        ...lines.slice(stop),
      ].filter((line) => line.trim()).join("\n\n")
    }
  }
  const phases = lines
    .find((line) => line.startsWith("阶段："))
    ?.slice(3)
    .split("；")
  const tasks = lines
    .find((line) => line.startsWith("任务："))
    ?.slice(3)
    .split("；")
  if (lines[0]?.startsWith("蓝图已发布：") && phases?.length && tasks?.length) {
    const declared = phases.map((phase) => /^(\d+)\.\s*(.+)$/.exec(phase.trim()))
    // Unknown legacy shapes remain visible verbatim rather than losing information.
    if (declared.some((phase) => !phase)) return text
    const counts = new Map<string, number>()
    for (const task of tasks) {
      const phase = /（阶段 (\d+)）$/.exec(task.trim())?.[1]
      if (!phase || !declared.some((item) => item![1] === phase)) return text
      counts.set(phase, (counts.get(phase) ?? 0) + 1)
    }
    return [
      lines[0],
      ...lines.filter((line) => line.startsWith("范围：")),
      [
        "| 阶段 | 任务数 |",
        "| --- | ---: |",
        ...declared.map(
          (phase) => `| ${phase![1]}. ${phase![2]!.replaceAll("|", "\\|")} | ${counts.get(phase![1]!) ?? 0} |`,
        ),
      ].join("\n"),
      "完整任务及逐项进度：打开 `/workflow` 查看。",
      ...lines.filter((line, index) => index > 0 && !/^(范围|阶段|任务)：/.test(line) && line.trim()),
    ].join("\n\n")
  }
  // Keep supplied Markdown intact. Legacy plain-text notifications need paragraph
  // boundaries for long questions and answers; adjacent bullet items stay a list.
  if (/\n\s*\|.*\||^#{1,6}\s/m.test(text)) return text
  return lines
    .map((raw, index) => {
      const line = raw
        .replaceAll("<", "\\<")
        .replaceAll(">", "\\>")
        // In plain directory notices, Markdown would consume the backslash in \*.
        .replace(/^((?:-\s+|目录\s+)?)([A-Za-z]:\\[^`<>]+)$/, "$1`$2`")
      if (!line.trim() || index === 0 || !lines[index - 1]?.trim()) return line
      return /^[-*]\s/.test(line) && /^[-*]\s/.test(lines[index - 1]!) ? line : `\n${line}`
    })
    .join("\n")
}
