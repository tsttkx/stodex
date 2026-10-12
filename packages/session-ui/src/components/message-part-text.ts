// Native providers may reuse a part ID in every assistant message.
export function partTextKey(part: { messageID: string; id: string }): string {
  return JSON.stringify([part.messageID, part.id])
}

export function readPartText(
  accum: Record<string, string> | undefined,
  part: { messageID: string; id: string; text?: string },
): string {
  const key = partTextKey(part)
  return ((accum && Object.hasOwn(accum, key) ? accum[key] : undefined) ?? part.text ?? "").trim()
}
