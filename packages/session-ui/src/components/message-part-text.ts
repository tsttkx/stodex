export function readPartText(accum: Record<string, string> | undefined, part: { id: string; text?: string }): string {
  return ((accum && Object.hasOwn(accum, part.id) ? accum[part.id] : undefined) ?? part.text ?? "").trim()
}
