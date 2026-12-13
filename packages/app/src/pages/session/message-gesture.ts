export const historyLoadDistance = 200
// A native page counts provider steps, including steps folded into the same
// visible tool group. Legacy pages count rendered messages and use a smaller batch.
export function scrollHistoryPageSize(
  cursor?: string,
  viewport?: { height: number; contentHeight: number },
  scrolling = false,
) {
  const sources = new URLSearchParams(cursor)
  if (!sources.has("projected") || sources.has("legacy")) return 16
  // A newly opened transcript has very little measured content. Mounting a
  // full page of file cards and tables here competes with the first wheel.
  if (viewport && viewport.height > 0 && viewport.contentHeight <= viewport.height * 6) return 8
  // Prepending 64 projected steps can block the next wheel paint while the
  // transcript builds rows and measures them. Keep idle reads batched.
  return scrolling ? 16 : 64
}
export const historyPrefetchDistance = (viewportHeight: number) =>
  Math.max(historyLoadDistance, Math.min(1_440, Math.ceil(viewportHeight * 1.5)))

export const normalizeWheelDelta = (input: { deltaY: number; deltaMode: number; rootHeight: number }) => {
  if (input.deltaMode === 1) return input.deltaY * 40
  if (input.deltaMode === 2) return input.deltaY * input.rootHeight
  return input.deltaY
}

export const shouldMarkBoundaryGesture = (input: {
  delta: number
  scrollTop: number
  scrollHeight: number
  clientHeight: number
}) => {
  const max = input.scrollHeight - input.clientHeight
  if (max <= 1) return true
  if (!input.delta) return false

  if (input.delta < 0) return input.scrollTop + input.delta <= 0

  const remaining = max - input.scrollTop
  return input.delta > remaining
}
