import { SDKAssistantMessageErrorSchema } from '../../../src-ccb/entrypoints/sdk/coreSchemas.js'

export function stopFailureDetails(message: Record<string, unknown>) {
  const error = SDKAssistantMessageErrorSchema().safeParse(message.error)
  return {
    error: error.success ? error.data : 'unknown' as const,
    error_details: typeof message.errorDetails === 'string' ? message.errorDetails : undefined,
  }
}
