import React, { useEffect, useState } from 'react'
import { Spinner } from '../components/Spinner.js'
import { useTimeout } from '../hooks/useTimeout.js'
import { Box, Text } from '../ink.js'

export interface PreflightCheckResult {
  success: boolean
  error?: string
  sslHint?: string
}

async function checkEndpoints(): Promise<PreflightCheckResult> {
  // Stodex uses its configured local provider through the SDK. The upstream
  // Anthropic connectivity probe is intentionally omitted.
  return { success: true }
}

interface PreflightStepProps {
  onSuccess: () => void
}

export function PreflightStep({
  onSuccess,
}: PreflightStepProps): React.ReactNode {
  const [result, setResult] = useState<PreflightCheckResult | null>(null)
  const [isChecking, setIsChecking] = useState(true)

  // delay showing the check since it's so fast that we normally
  // want to just immediately show the next step without a flash
  const showSpinner = useTimeout(1000) && isChecking

  useEffect(() => {
    async function run() {
      const checkResult = await checkEndpoints()
      setResult(checkResult)
      setIsChecking(false)
    }
    void run()
  }, [])

  useEffect(() => {
    if (result?.success) {
      onSuccess()
    } else if (result && !result.success) {
      const timer = setTimeout(() => process.exit(1), 100)
      return () => clearTimeout(timer)
    }
  }, [result, onSuccess])

  return (
    <Box flexDirection="column" gap={1} paddingLeft={1}>
      {isChecking && showSpinner ? (
        <Box paddingLeft={1}>
          <Spinner />
          <Text>Checking connectivity...</Text>
        </Box>
      ) : (
        !result?.success &&
        !isChecking && (
          <Box flexDirection="column" gap={1}>
            <Text color="error">Unable to connect to Anthropic services</Text>
            <Text color="error">{result?.error}</Text>
            {result?.sslHint ? (
              <Box flexDirection="column" gap={1}>
                <Text>{result.sslHint}</Text>
                <Text color="suggestion">
                  See https://code.claude.com/docs/en/network-config
                </Text>
              </Box>
            ) : (
              <Box flexDirection="column" gap={1}>
                <Text>
                  Please check your internet connection and network settings.
                </Text>
                <Text>
                  Note: Claude Code might not be available in your country.
                  Check supported countries at{' '}
                  <Text color="suggestion">
                    https://anthropic.com/supported-countries
                  </Text>
                </Text>
              </Box>
            )}
          </Box>
        )
      )}
    </Box>
  )
}
