let lastInteractionTime = Date.now()

export function updateLastInteractionTime() {
  lastInteractionTime = Date.now()
}

export function getLastInteractionTime() {
  return lastInteractionTime
}
