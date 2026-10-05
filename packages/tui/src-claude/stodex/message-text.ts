const STRIPPED_TAGS_RE =
  /<(commit_analysis|context|function_analysis|pr_analysis)>.*?<\/\1>\n?/gs

export const INTERRUPT_MESSAGE = '[Request interrupted by user]'
export const INTERRUPT_MESSAGE_FOR_TOOL_USE =
  '[Request interrupted by user for tool use]'

export function stripPromptXMLTags(content: string): string {
  return content.replace(STRIPPED_TAGS_RE, '').trim()
}

export function extractTag(content: string, tagName: string) {
  const match = content.match(
    new RegExp(`<${escapeRegExp(tagName)}(?:\\s[^>]*)?>([\\s\\S]*?)<\\/${escapeRegExp(tagName)}>`),
  )
  return match?.[1]?.replace(/&(lt|gt|amp);/g, (entity) => entity === '&lt;' ? '<' : entity === '&gt;' ? '>' : '&') ?? null
}

export function taskNotificationSummary(content: string) {
  const summary = extractTag(content, 'summary')
  if (summary && extractTag(content, 'status') === 'failed' && extractTag(content, 'task-type') === 'local_workflow') {
    const result = extractTag(content, 'result')
    const failure = (result ? extractTag(result, 'coordinator-event') ?? result : '')
      .replace(/<!--planning-session:[\s\S]*?-->/g, '').trim()
    return failure && failure !== summary ? `${summary}\n${failure}` : summary
  }
  if (!summary || extractTag(content, 'status') !== 'completed' || !/^Agent "[\s\S]*" (completed|finished)$/.test(summary)) return summary
  const finished = summary.replace(/ completed$/, ' finished')
  const rawDuration = extractTag(content, 'duration_ms')
  if (!rawDuration?.trim()) return finished
  const duration = Number(rawDuration)
  if (!Number.isSafeInteger(duration) || duration < 0) return finished
  const seconds = Math.floor(duration / 1000)
  const elapsed = [
    seconds >= 3600 ? `${Math.floor(seconds / 3600)}h` : undefined,
    seconds >= 60 ? `${Math.floor(seconds / 60) % 60}m` : undefined,
    `${seconds % 60}s`,
  ].filter(Boolean).join(' ')
  return `${finished} · ${elapsed}`
}

function escapeRegExp(value: string) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}
