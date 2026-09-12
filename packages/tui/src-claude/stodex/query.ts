import type { Message, RequestStartEvent, StreamEvent, TombstoneMessage, ToolUseSummaryMessage } from '../types/message.js'

export type QueryParams = Record<string, unknown>

export async function* query(_params: QueryParams): AsyncGenerator<Message | RequestStartEvent | StreamEvent | TombstoneMessage | ToolUseSummaryMessage, void> {}
