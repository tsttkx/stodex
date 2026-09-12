export async function logOTelEvent(
  _name: string,
  _metadata?: Record<string, unknown>,
): Promise<void> {}

export function redactIfDisabled(_content: string): string {
  return '<REDACTED>'
}
