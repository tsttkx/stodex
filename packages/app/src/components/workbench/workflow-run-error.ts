export function workflowTokenBudget(error: string | undefined) {
  const match = error?.match(/Workflow agent output token budget exhausted \(([1-9]\d*) tokens\) before completing its response\./)
  if (!match) return
  const budget = Number(match[1])
  return Number.isSafeInteger(budget) ? budget : undefined
}
