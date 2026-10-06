/** Recorded session usage. This is not an account billing statement. */
export type SessionCostRecord = {
  providerID: string
  modelID: string
  cost?: number
  costKnown?: boolean
  usageKnown?: boolean
  tokens?: { input: number; output: number; reasoning: number; cache: { read: number; write: number } }
  time: { created: number; completed?: number }
}

// Keep the five sections and formatting used by the CLI's claude-cost formatter.
// Unknown measurements stay unknown, and providers with the same model ID stay distinct.
export function formatSessionCost(
  records: readonly SessionCostRecord[],
  session: {
    time: { created: number; updated: number }
    summary?: { additions: number; deletions: number }
  },
) {
  const models = new Map<string, SessionCostRecord[]>()
  records.forEach((record) => {
    const key = JSON.stringify([record.providerID, record.modelID])
    const group = models.get(key)
    if (group) group.push(record)
    if (!group) models.set(key, [record])
  })
  const totalCost = measured(
    records.map((record) => (record.costKnown === false || !valid(record.cost) ? undefined : record.cost)),
    money,
  )
  const apiDuration = measured(
    records.map((record) =>
      valid(record.time.completed) && record.time.completed >= record.time.created
        ? record.time.completed - record.time.created
        : undefined,
    ),
    duration,
  )
  const changes = session.summary
    ? `${number(session.summary.additions)} ${session.summary.additions === 1 ? "line" : "lines"} added, ${number(session.summary.deletions)} ${session.summary.deletions === 1 ? "line" : "lines"} removed`
    : "not recorded"
  const usage = [...models.values()]
    .map((group) => {
      const counts = (pick: (tokens: NonNullable<SessionCostRecord["tokens"]>) => number) =>
        measured(
          group.map((record) =>
            record.usageKnown !== false && record.tokens && valid(pick(record.tokens))
              ? pick(record.tokens)
              : undefined,
          ),
          number,
        )
      const cost = measured(
        group.map((record) => (record.costKnown !== false && valid(record.cost) ? record.cost : undefined)),
        money,
      )
      return (
        `\n${`${group[0]!.providerID}/${group[0]!.modelID}:`.padStart(21)}  ` +
        `${counts((tokens) => tokens.input)} input, ${counts((tokens) => tokens.output)} output, ` +
        `${counts((tokens) => tokens.cache.read)} cache read, ${counts((tokens) => tokens.cache.write)} cache write (${cost})`
      )
    })
    .join("")
  return (
    `Total cost:            ${totalCost}\n` +
    `Total duration (API):  ${apiDuration}\n` +
    `Total duration (wall): ${valid(session.time.created) && valid(session.time.updated) && session.time.updated >= session.time.created ? duration(session.time.updated - session.time.created) : "not recorded"}\n` +
    `Total code changes:    ${changes}\n` +
    (records.length ? `Usage by model:${usage}` : "Usage:                 No model usage recorded") +
    "\n\nCosts are recorded provider estimates, not account billing. Unknown measurements are not counted as zero."
  )
}

function measured(values: readonly (number | undefined)[], format: (value: number) => string) {
  const known = values.filter((value): value is number => value !== undefined)
  if (known.length === 0 && values.length) return "not recorded"
  const total = format(known.reduce((sum, value) => sum + value, 0))
  const missing = values.length - known.length
  return missing ? `${total} recorded (${missing} unrecorded ${missing === 1 ? "turn" : "turns"})` : total
}

function valid(value: number | undefined): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
}

function number(value: number) {
  return new Intl.NumberFormat("en-US").format(value)
}

function money(value: number) {
  return `$${value.toFixed(4)}`
}

function duration(value: number) {
  const seconds = Math.max(0, Math.floor(value / 1000))
  if (seconds < 60) return `${seconds}s`
  const minutes = Math.floor(seconds / 60)
  if (minutes < 60) return `${minutes}m ${seconds % 60}s`
  return `${Math.floor(minutes / 60)}h ${minutes % 60}m ${seconds % 60}s`
}
