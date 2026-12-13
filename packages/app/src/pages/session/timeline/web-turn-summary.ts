import { TimelineRow } from "./timeline-row"
import { mergeWebDiffs } from "./web-turn-diffs"
import { same } from "@/utils/same"

// Physical turn rows are immutable and already reconciled. An update to the live
// reply must not copy or hash the patch text of every completed turn again.
const summaries = new WeakMap<TimelineRow.DiffSummary, {
  owner: string
  directory: string
  sources: TimelineRow.DiffSummary[]
  row: TimelineRow.DiffSummary
}>()
const footers = new WeakMap<TimelineRow.Footer, TimelineRow.Footer>()

// Background task receipts are stored as prompts too. Their edits belong to
// the human request that started the work, including after a history reload.
export function webTurnSummaryRows(
  turns: { id: string; notification: boolean; rows: TimelineRow.TimelineRow[] }[],
  active: string | undefined,
  directory: string,
) {
  const result: TimelineRow.TimelineRow[] = []
  let owner: string | undefined
  let working = false
  let changes: TimelineRow.DiffSummary[] = []
  let footer: TimelineRow.Footer | undefined
  function finish() {
    const hasCard = !!owner && changes.length > 0 && !working
    if (owner && hasCard) {
      const previous = summaries.get(changes[0])
      if (previous?.owner === owner && previous.directory === directory && same(previous.sources, changes)) {
        result.push(previous.row)
      } else {
        const row = new TimelineRow.DiffSummary({
          userMessageID: owner, diffs: mergeWebDiffs(changes.flatMap(change => change.diffs), directory),
        })
        summaries.set(changes[0], { owner, directory, sources: changes, row })
        result.push(row)
      }
    }
    if (footer && (!working || footer.pending)) {
      if (hasCard && !footers.has(footer)) footers.set(footer, new TimelineRow.Footer({ ...footer, afterChanges: true }))
      result.push(hasCard ? footers.get(footer)! : footer)
    }
    changes = []
    footer = undefined
    working = false
  }
  for (const turn of turns) {
    if (!turn.notification) {
      finish()
      owner = turn.id
    }
    if (active === turn.id) working = true
    for (const row of turn.rows) {
      if (row._tag === "DiffSummary") changes.push(row)
      else if (row._tag === "Footer") {
        // A later task receipt can replace the turn's copy action. Its memory
        // files and the original answer's files still belong to the same turn.
        footer = footer?.memoryPaths
          ? new TimelineRow.Footer({ ...row, memoryPaths: [...new Set([...footer.memoryPaths, ...(row.memoryPaths ?? [])])] })
          : row
      }
      else result.push(row)
    }
  }
  finish()
  return result
}
