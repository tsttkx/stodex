import { Box, Text } from "@anthropic/ink"
import React from "react"

// Stodex's S and a terminal cursor, drawn with cells rather than an image.
export function StodexLogo() {
  return (
    <Box flexDirection="column" flexShrink={0}>
      {[
        "  ▄██████▄      ",
        " ██▀     ▀      ",
        " ▀██▄▄▄▄        ",
        "   ▀▀▀▀██▄      ",
        " ▄     ▄██  ▄▄▄ ",
        " ▀██████▀   ███ ",
      ].map((line, index) => <Text key={index} color="rgb(35,184,153)">{line}</Text>)}
    </Box>
  )
}
