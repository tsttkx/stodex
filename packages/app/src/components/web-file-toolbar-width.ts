/** Width of the visible toolbar with just its filename and action buttons. */
export function minimumFileToolbarWidth(panel?: HTMLElement) {
  const toolbar = Array.from(panel?.querySelectorAll<HTMLElement>(".web-file-workbench-toolbar") ?? [])
    .find((item) => item.getClientRects().length > 0)
  const file = toolbar?.querySelector<HTMLElement>(".web-file-crumb[data-current]")
  const actions = toolbar?.querySelector<HTMLElement>(".web-file-toolbar-actions")
  const path = file?.parentElement
  const breadcrumb = path?.parentElement
  if (!toolbar || !file || !actions || !path || !breadcrumb) return
  const style = getComputedStyle(toolbar)
  return Math.ceil(
    parseFloat(style.paddingInlineStart) + parseFloat(style.paddingInlineEnd) + parseFloat(style.columnGap) +
    actions.getBoundingClientRect().width + breadcrumb.offsetWidth - path.clientWidth + file.scrollWidth,
  )
}
