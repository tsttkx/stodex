import { useCallback, useContext, useLayoutEffect, useRef } from 'react'
import StdinContext from '../components/StdinContext.js'
import type { DOMElement } from '../core/dom.js'
import instances from '../core/instances.js'

/** Notify after a visible element's frame has been written to the terminal.
 * Mount/layout effects alone do not imply a paint: rendering may be paused,
 * throttled, clipped, or waiting for stdout to drain.
 */
export function useAfterPaint(onPaint: () => void) {
  const ink = instances.get(useContext(StdinContext).internal_stdout ?? process.stdout)
  const callback = useRef(onPaint)
  const unsubscribe = useRef<(() => void) | undefined>(undefined)
  useLayoutEffect(() => {
    callback.current = onPaint
    // The initial synchronous frame can precede layout effects/ref attachment.
    // Coalesce with the renderer's normal throttle; never force a sync repaint.
    if (unsubscribe.current) ink?.requestPaint()
  })
  return useCallback((element: DOMElement | null) => {
    unsubscribe.current?.()
    unsubscribe.current = element && ink ? ink.subscribeToPaint(element, () => callback.current) : undefined
  }, [ink])
}
