/** Token-count recording/replay is not part of the Stodex UI boundary. */
export async function withTokenCountVCR<T>(
  _messages: unknown,
  _tools: unknown,
  operation: () => Promise<T>,
): Promise<T> {
  return operation()
}
