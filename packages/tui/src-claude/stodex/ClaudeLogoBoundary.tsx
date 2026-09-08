import * as React from 'react'
import { Box, Text } from '../ink.js'
import { Clawd } from '../components/LogoV2/Clawd.js'

/**
 * Claude's startup logo is kept as the visual source of truth.  The upstream
 * LogoV2 wrapper also loads account, referral, voice, and analytics services;
 * those are deliberately outside Stodex.  This boundary keeps the upstream
 * mascot/layout available without importing any official service.
 */
export function ClaudeLogoBoundary() {
  return (
    <Box flexDirection="row" gap={1}>
      <Clawd />
      <Box flexDirection="column">
        <Text bold>Stodex</Text>
        <Text dimColor>Claude Code UI</Text>
      </Box>
    </Box>
  )
}
