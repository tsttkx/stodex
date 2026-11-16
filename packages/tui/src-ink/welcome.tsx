import { Box, Link, Text, useTerminalSize } from "@anthropic/ink"
import React from "react"
import packageInfo from "../package.json"
import { calculateLayoutDimensions, getLayoutMode } from "../src-claude/utils/logoV2Utils"
import { StodexLogo } from "./stodex-logo"
import { selectModel, selectSession, selectVariant, supportedVariant, useAppState } from "./state"
import { truncateToWidth } from "./claude/truncate"
import { webUrlLabel } from "./web-url"

export function Welcome({ version = packageInfo.version, directory, webUrl }: { version?: string; directory?: string; webUrl?: string }) {
  const columns = useTerminalSize().columns
  const model = useAppState(selectModel)
  const variant = useAppState((state) => {
    const value = selectVariant(state)
    return value === "default" ? undefined : supportedVariant(selectModel(state), value)
  })
  const sessionDirectory = useAppState((state) => selectSession(state)?.directory)
  const activities = useAppState((state) => state.recentActivity)
  const showAutoNotice = useAppState(state => state.autoModeNotice === true)
  const cwd = directory ?? sessionDirectory ?? process.cwd()
  const layoutMode = getLayoutMode(columns)
  const dimensions = calculateLayoutDimensions(columns, layoutMode, Math.min(32, Math.floor(columns * 0.3)))
  const textWidth = layoutMode === "horizontal" ? dimensions.rightWidth : Math.max(1, columns - 4)
  const accent = "rgb(35,184,153)"
  const modelLine = `${model?.model.name ?? "Starting"}${variant ? ` · ${variant}` : ""}`
  return (
    <>
    <Box flexDirection="column" borderStyle="round" borderColor={accent} width={columns} flexShrink={0}
      borderText={{ content: ` Stodex v${version} `, position: "top", align: "start", offset: 3 }}>
      <Box flexDirection={layoutMode === "horizontal" ? "row" : "column"} paddingX={1} gap={1}>
        <Box flexDirection="column" width={layoutMode === "horizontal" ? dimensions.leftWidth : textWidth}
          alignItems="center" justifyContent="center" minHeight={layoutMode === "horizontal" ? 12 : 8}>
          <StodexLogo />
          {layoutMode === "compact" && <>
            <Text>{truncateToWidth(modelLine, textWidth)}</Text>
            <Text dimColor>{truncateToWidth(cwd, textWidth)}</Text>
          </>}
        </Box>
        {layoutMode === "horizontal" && <>
          <Box height="100%" borderStyle="single" borderColor={accent} borderDimColor borderTop={false} borderBottom={false} borderLeft={false} />
          <Box flexDirection="column" width={textWidth}>
            <Text bold color={accent}>Tips for getting started</Text>
            <Text>Press / for commands, @ to mention files.</Text>
            <Text>Press Ctrl+O to view the transcript.</Text>
            <Text>Run /terminal-setup to configure your terminal.</Text>
            <Box flexDirection="column" borderStyle="single" borderColor={accent} borderDimColor borderBottom={false} borderLeft={false} borderRight={false} minHeight={5}>
              <Text bold color={accent}>Recent activity</Text>
              {activities?.length ? activities.map(activity => <Text key={activity.sessionID}>{truncateToWidth(activity.prompt.trim().split(/\r?\n/)[0] ?? "", textWidth)}</Text>) : <Text dimColor>No recent activity</Text>}
            </Box>
            <Box flexDirection="column" borderStyle="single" borderColor={accent} borderDimColor borderBottom={false} borderLeft={false} borderRight={false}>
              <Text>{truncateToWidth(modelLine, textWidth)}</Text>
              <Text dimColor>{truncateToWidth(cwd, textWidth)}</Text>
            </Box>
          </Box>
        </>}
      </Box>
      {webUrl && <Box paddingX={1}><Text>Web UI  <Link url={webUrl}>{truncateToWidth(webUrlLabel(webUrl), Math.max(1, columns - 14))}</Link></Text></Box>}
    </Box>
    {showAutoNotice && <Box flexDirection="column" marginTop={1} paddingX={1} borderStyle="single" borderColor={accent}
      borderTop={false} borderRight={false} borderBottom={false}>
      <Text>Auto mode is now Stodex's default permission mode.</Text>
      <Text dimColor>Stodex reviews actions that need approval and blocks risky requests. Press Shift+Tab to switch to Manual.</Text>
    </Box>}
    </>
  )
}
