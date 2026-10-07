// Read-only expression for Runtime.evaluate({ awaitPromise: true, returnByValue: true }).
// Does not launch/attach a browser, send UI input, access app internals, patch setters,
// change the DOM, or capture prompt text. Invoke only in an explicitly task-owned tab.
;(async (durationMs = 60000) => {
  const selector = '[data-action="prompt-submit"]'
  const ids = new WeakMap()
  const state = {
    nextID: 0,
    frames: 0,
    samples: [],
    dropped: 0,
    last: "",
    mismatchedFrames: 0,
    consecutive: 0,
    longest: 0,
    costMs: 0,
  }
  const identify = (node) => {
    if (!node) return null
    if (!ids.has(node)) ids.set(node, ++state.nextID)
    return ids.get(node)
  }
  const tag = (node) =>
    node instanceof Element
      ? {
          nodeID: identify(node),
          tag: node.tagName,
          component: node.getAttribute("data-component"),
          action: node.getAttribute("data-action"),
          slot: node.getAttribute("data-slot"),
          connected: node.isConnected,
        }
      : { nodeID: identify(node), tag: node?.nodeName }
  const startedAt = Date.now()
  const startedPerformance = performance.now()
  const sample = (phase, extra) => {
    const began = performance.now()
    const buttons = [...document.querySelectorAll(selector)].map((button) => {
      const rect = button.getBoundingClientRect()
      const style = getComputedStyle(button)
      const uses = [...button.querySelectorAll("svg use")]
      const visible =
        (button.checkVisibility?.({ checkOpacity: true, checkVisibilityCSS: true }) ??
          (rect.width > 0 && rect.height > 0 && style.visibility === "visible")) &&
        !button.closest("[inert],[hidden]")
      const icon = button.getAttribute("data-icon")
      const href = uses[0]?.getAttribute("href") ?? null
      const label = button.getAttribute("aria-label")
      const labelKind = /^(Stop|停止)$/i.test(label ?? "")
        ? "stop"
        : /^(Send|发送)$/i.test(label ?? "")
          ? "send"
          : "unknown"
      return {
        ...tag(button),
        visible,
        label,
        labelKind,
        icon,
        iconAttribute: button.getAttribute("icon"),
        disabled: button.disabled,
        rect: { x: rect.x, y: rect.y, width: rect.width, height: rect.height },
        style: {
          display: style.display,
          visibility: style.visibility,
          opacity: style.opacity,
          pointerEvents: style.pointerEvents,
        },
        owner: tag(
          button.closest('[data-session-id],[data-component="session-panel"],[data-component="session-new-composer"]'),
        ),
        parent: tag(button.parentElement),
        centerHit: tag(document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2)),
        useCount: uses.length,
        uses: uses.map((use) => ({
          ...tag(use),
          href: use.getAttribute("href"),
          xlinkHref: use.getAttributeNS("http://www.w3.org/1999/xlink", "href"),
          baseVal: use.href?.baseVal,
          animVal: use.href?.animVal,
        })),
        mismatch:
          visible &&
          (uses.length !== 1 ||
            href !== `#stodex-icon-${icon}` ||
            (labelKind === "stop" && icon !== "stop") ||
            (labelKind === "send" && icon === "stop")),
      }
    })
    const mismatch = buttons.some((button) => button.mismatch)
    if (phase === "animation-frame") {
      state.frames++
      state.consecutive = mismatch ? state.consecutive + 1 : 0
      state.longest = Math.max(state.longest, state.consecutive)
      if (mismatch) state.mismatchedFrames++
    }
    const row = {
      wallTime: Date.now(),
      performanceTime: performance.now(),
      phase,
      frame: state.frames,
      pathname: location.pathname,
      visibility: document.visibilityState,
      activeElement: tag(document.activeElement),
      visibleButtons: buttons.filter((button) => button.visible).length,
      buttons,
      extra,
    }
    const signature = JSON.stringify({ pathname: row.pathname, visibility: row.visibility, buttons })
    if (phase !== "animation-frame" || signature !== state.last || mismatch) {
      if (state.samples.length < 2500) state.samples.push(row)
      else state.dropped++
    }
    state.last = signature
    state.costMs += performance.now() - began
  }
  const observer = new MutationObserver((records) => {
    const relevant = records.filter((entry) => {
      const element = entry.target instanceof Element ? entry.target : entry.target.parentElement
      return (
        element?.closest(selector) ||
        (entry.type === "childList" &&
          [...entry.addedNodes, ...entry.removedNodes].some(
            (node) => node instanceof Element && (node.matches(selector) || node.querySelector(selector)),
          ))
      )
    })
    if (!relevant.length) return
    sample(
      "mutation-microtask",
      relevant.slice(0, 15).map((entry) => ({
        type: entry.type,
        target: tag(entry.target),
        attribute: entry.attributeName,
        oldValue: ["aria-label", "data-icon", "icon", "href", "xlink:href", "disabled"].includes(entry.attributeName)
          ? entry.oldValue
          : undefined,
        added: entry.addedNodes.length,
        removed: entry.removedNodes.length,
      })),
    )
    queueMicrotask(() => sample("after-mutation-microtask"))
  })
  observer.observe(document.documentElement, {
    subtree: true,
    childList: true,
    attributes: true,
    attributeOldValue: true,
    attributeFilter: [
      "aria-label",
      "data-icon",
      "icon",
      "href",
      "xlink:href",
      "disabled",
      "class",
      "style",
      "inert",
      "aria-hidden",
    ],
  })
  const onInput = (event) => sample(`event-${event.type}`, { target: tag(event.target) })
  const events = ["pointerdown", "pointerup", "focusin", "focusout", "input", "visibilitychange"]
  events.forEach((name) => document.addEventListener(name, onInput, true))
  const sprite = () =>
    ["stodex-icon-sprite", "stodex-icon-stop", "stodex-icon-arrow-up"].map((id) => ({
      id,
      count: document.querySelectorAll(`[id="${id}"]`).length,
      symbols: [...document.querySelectorAll(`symbol[id="${id}"]`)].map((node) => ({
        viewBox: node.getAttribute("viewBox"),
        paths: [...node.querySelectorAll("path")].map((item) => item.getAttribute("d")),
        rectangles: [...node.querySelectorAll("rect")].map((item) => ({
          x: item.getAttribute("x"),
          y: item.getAttribute("y"),
          width: item.getAttribute("width"),
          height: item.getAttribute("height"),
        })),
      })),
    }))
  const initialSprites = sprite()
  sample("start")
  const frame = { id: 0, stopped: false }
  const tick = () => {
    if (frame.stopped) return
    sample("animation-frame")
    frame.id = requestAnimationFrame(tick)
  }
  frame.id = requestAnimationFrame(tick)
  await new Promise((resolve) => setTimeout(resolve, Math.max(1000, Math.min(durationMs, 120000))))
  frame.stopped = true
  cancelAnimationFrame(frame.id)
  observer.disconnect()
  events.forEach((name) => document.removeEventListener(name, onInput, true))
  sample("end")
  return {
    startedAt,
    endedAt: Date.now(),
    performanceTimeOrigin: performance.timeOrigin,
    elapsedMs: performance.now() - startedPerformance,
    initialSprites,
    finalSprites: sprite(),
    ...state,
    classification:
      "Evidence only. A clean run does not classify the earlier screenshot. Pair mismatch samples with same-node screenshot brackets before attributing rendering or sampling.",
  }
})(60000)
