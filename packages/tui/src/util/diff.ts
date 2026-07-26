export const DIFF_MAX_LINES = 14

/**
 * CC 式 diff 缩略：只保留开头 DIFF_MAX_LINES 行。
 * unified diff 不能从 hunk 中间硬切——@@ 头声明的行数与截断后实际行数不符时，
 * DiffRenderable 的 parsePatch 会报「line count did not match」，整块 diff 渲染成
 * 红色解析错误横幅 + 无高亮平文（真实反馈：进入 agent 页面显示有问题）。
 * 所以截断后回头把最后一个 @@ 头的行数改写成与保留内容一致，保证恒可解析。
 */
export function truncateDiff(diff: string): { diff: string; hidden: number } {
  const lines = diff.split("\n")
  if (lines.length <= DIFF_MAX_LINES + 2) return { diff, hidden: 0 }
  const kept = lines.slice(0, DIFF_MAX_LINES)
  for (let i = kept.length - 1; i >= 0; i--) {
    const header = kept[i].match(/^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@(.*)$/)
    if (!header) continue
    let minus = 0
    let plus = 0
    for (let j = i + 1; j < kept.length; j++) {
      const line = kept[j]
      if (line.startsWith("\\")) continue // 「\ No newline at end of file」元数据行不计入行数
      if (line.startsWith("+")) plus++
      else if (line.startsWith("-")) minus++
      else {
        // 上下文行（含 trimDiff 剥掉尾随空格后的空串）双侧都计
        plus++
        minus++
      }
    }
    kept[i] = `@@ -${header[1]},${minus} +${header[2]},${plus} @@${header[3]}`
    break
  }
  return { diff: kept.join("\n"), hidden: lines.length - DIFF_MAX_LINES }
}
