export type HorizontalScrollWindow = {
  startIndex: number
  endIndex: number
  showLeftArrow: boolean
  showRightArrow: boolean
}

/** Direct Claude/CCB edge-based pill window calculation. */
export function calculateHorizontalScrollWindow(
  itemWidths: number[],
  availableWidth: number,
  arrowWidth: number,
  selectedIdx: number,
  firstItemHasSeparator = true,
): HorizontalScrollWindow {
  const totalItems = itemWidths.length
  if (totalItems === 0) return { startIndex: 0, endIndex: 0, showLeftArrow: false, showRightArrow: false }
  const clampedSelected = Math.max(0, Math.min(selectedIdx, totalItems - 1))
  const totalWidth = itemWidths.reduce((sum, width) => sum + width, 0)
  if (totalWidth <= availableWidth) return { startIndex: 0, endIndex: totalItems, showLeftArrow: false, showRightArrow: false }
  const cumulativeWidths: number[] = [0]
  for (let index = 0; index < totalItems; index++) cumulativeWidths.push(cumulativeWidths[index]! + itemWidths[index]!)
  const rangeWidth = (start: number, end: number) => {
    const width = cumulativeWidths[end]! - cumulativeWidths[start]!
    return firstItemHasSeparator && start > 0 ? width - 1 : width
  }
  const effectiveWidth = (start: number, end: number) => availableWidth - (start > 0 ? arrowWidth : 0) - (end < totalItems ? arrowWidth : 0)
  let startIndex = 0
  let endIndex = 1
  while (endIndex < totalItems && rangeWidth(startIndex, endIndex + 1) <= effectiveWidth(startIndex, endIndex + 1)) endIndex++
  if (clampedSelected >= startIndex && clampedSelected < endIndex) {
    return { startIndex, endIndex, showLeftArrow: startIndex > 0, showRightArrow: endIndex < totalItems }
  }
  if (clampedSelected >= endIndex) {
    endIndex = clampedSelected + 1
    startIndex = clampedSelected
    while (startIndex > 0 && rangeWidth(startIndex - 1, endIndex) <= effectiveWidth(startIndex - 1, endIndex)) startIndex--
  } else {
    startIndex = clampedSelected
    endIndex = clampedSelected + 1
    while (endIndex < totalItems && rangeWidth(startIndex, endIndex + 1) <= effectiveWidth(startIndex, endIndex + 1)) endIndex++
  }
  return { startIndex, endIndex, showLeftArrow: startIndex > 0, showRightArrow: endIndex < totalItems }
}
