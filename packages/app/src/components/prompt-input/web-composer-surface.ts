export type WebComposerSurface = "model" | "effort"

export const webComposerSurfaceEvent = "stodex:composer-surface"

export function webComposerRoute(pathname: string, search: string) {
  return JSON.stringify([pathname, new URLSearchParams(search).get("draftId")])
}

// Commands target the mounted composer for this session. A retained or hidden
// session must never receive another conversation's model/effort selection.
export function requestWebComposerSurface(surface: WebComposerSurface, sessionID: string | undefined, route: string) {
  const trigger = Array.from(document.querySelectorAll<HTMLElement>("[data-composer-model-session]")).find(
    (element) =>
      element.dataset.composerModelSession === (sessionID ?? "") &&
      element.dataset.composerModelRoute === route &&
      !element.closest("[hidden], [inert]") &&
      visible(element),
  )
  if (!trigger) return false
  const event = new CustomEvent(webComposerSurfaceEvent, { detail: surface, cancelable: true })
  trigger.dispatchEvent(event)
  return event.defaultPrevented
}

function visible(element: HTMLElement) {
  if (element.checkVisibility) return element.checkVisibility({ checkVisibilityCSS: true })
  // Older webviews lack checkVisibility. Keep CSS-hidden ancestors excluded
  // without relying on geometry, which display:contents does not provide.
  for (let node: HTMLElement | null = element; node; node = node.parentElement) {
    const style = getComputedStyle(node)
    if (style.display === "none" || style.visibility === "hidden" || style.visibility === "collapse") return false
  }
  return true
}
