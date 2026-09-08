import { Box, Text } from "@anthropic/ink"
import React from "react"
import { useSelectedMessageBg } from "../message-actions"
import { UserImageMessage } from "./UserImageMessage"

export function AttachmentMessage({ filename, url, mime }: { filename?: string; url: string; mime: string }) {
  const selectedBackground = useSelectedMessageBg()
  if (mime.startsWith("image/")) return <UserImageMessage filename={filename} />
  return <Box marginTop={1} backgroundColor={selectedBackground}><Text dimColor>Attached {filename ?? url} ({mime})</Text></Box>
}
