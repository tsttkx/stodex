import type { LocalWorkflowTask } from "../tasks/types"

export const WORKFLOW_FOOTER_GRACE_MS = 30_000

// Observe completion locally: restored history must not reappear in the footer,
// and a delayed completion event still deserves a full reading interval.
export function retainWorkflowRows(
  active: LocalWorkflowTask[],
  history: LocalWorkflowTask[],
  previous: ReadonlyMap<string, number>,
  now: number,
  pinned: readonly (string | undefined)[],
) {
  const deadlines = new Map(previous)
  active.forEach((task) => deadlines.set(task.id, Infinity))
  history.forEach((task) => {
    if (deadlines.get(task.id) === Infinity) deadlines.set(task.id, now + WORKFLOW_FOOTER_GRACE_MS)
  })
  const retained = history.filter((task) => {
    const deadline = deadlines.get(task.id)
    if (deadline === undefined) return false
    if (now < deadline || pinned.includes(task.id)) return true
    deadlines.delete(task.id)
    return false
  })
  const known = new Set([...active, ...history].map((task) => task.id))
  for (const id of deadlines.keys()) if (!known.has(id)) deadlines.delete(id)
  return { rows: [...active, ...retained], deadlines }
}
