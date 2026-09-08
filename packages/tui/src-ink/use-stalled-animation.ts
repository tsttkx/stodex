import { useRef } from "react"

// Directly adapted from Claude Code's Spinner/useStalledAnimation. The
// animation clock is shared with the spinner row so terminal blur throttling
// and the two-second red transition stay identical to the source behavior.
export function useStalledAnimation(
  time: number,
  currentResponseLength: number,
  hasActiveTools = false,
  reducedMotion = false,
) {
  const lastTokenTime = useRef(time)
  const lastResponseLength = useRef(currentResponseLength)
  const mountTime = useRef(time)
  const stalledIntensityRef = useRef(0)
  const lastSmoothTime = useRef(time)

  if (currentResponseLength > lastResponseLength.current) {
    lastTokenTime.current = time
    lastResponseLength.current = currentResponseLength
    stalledIntensityRef.current = 0
    lastSmoothTime.current = time
  }

  const timeSinceLastToken = hasActiveTools
    ? 0
    : currentResponseLength > 0
      ? time - lastTokenTime.current
      : time - mountTime.current
  if (hasActiveTools) lastTokenTime.current = time

  const isStalled = timeSinceLastToken > 3_000 && !hasActiveTools
  const intensity = isStalled ? Math.min((timeSinceLastToken - 3_000) / 2_000, 1) : 0

  if (!reducedMotion && (intensity > 0 || stalledIntensityRef.current > 0)) {
    const delta = time - lastSmoothTime.current
    if (delta >= 50) {
      const steps = Math.floor(delta / 50)
      let current = stalledIntensityRef.current
      for (let index = 0; index < steps; index++) {
        const difference = intensity - current
        if (Math.abs(difference) < 0.01) {
          current = intensity
          break
        }
        current += difference * 0.1
      }
      stalledIntensityRef.current = current
      lastSmoothTime.current = time
    }
  } else {
    stalledIntensityRef.current = intensity
    lastSmoothTime.current = time
  }

  return {
    isStalled,
    stalledIntensity: reducedMotion ? intensity : stalledIntensityRef.current,
  }
}
