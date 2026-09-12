import { expect, test } from 'bun:test'
import { stopFailureDetails } from '../src-claude/utils/hooks/stopFailureInput'

test.each(['authentication_failed', 'billing_error', 'invalid_request', 'max_output_tokens', 'rate_limit', 'server_error', 'unknown'])(
  'failure hooks preserve the %s error category and details', error => {
    expect(stopFailureDetails({ error, errorDetails: 'Provider request failed' }))
      .toEqual({ error, error_details: 'Provider request failed' })
  },
)

test.each([undefined, null, 500, {}, 'unexpected-error'])(
  'failure hooks use unknown for malformed or missing categories: %j', error => {
    expect(stopFailureDetails({ error, errorDetails: { status: 500 } }))
      .toEqual({ error: 'unknown', error_details: undefined })
  },
)
