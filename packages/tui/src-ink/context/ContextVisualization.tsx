import { Box, Text } from "@anthropic/ink"
import React from "react"
import { ContextSuggestions } from "./ContextSuggestions"
import { formatTokens, getDisplayPath } from "./format"
import { generateContextSuggestions } from "./suggestions"
import type { ContextData } from "./types"

const RESERVED_CATEGORY_NAME = "Autocompact buffer"
const SOURCE_DISPLAY_ORDER = ["Project", "User", "Managed", "Plugin", "Custom", "Built-in"]

function formatLastCompaction(decision: NonNullable<ContextData["lastCompaction"]>) {
  const reason = decision.trigger === "overflow" ? "provider reported context overflow" : "input crossed the threshold"
  const count = decision.source === "provider-count" ? "provider count" : "estimate"
  const previous = decision.previousInput === undefined ? "" : `\nPrevious input: ${decision.previousInput.toLocaleString("en-US")} · change ${(decision.projectedInput - decision.previousInput).toLocaleString("en-US", { signDisplay: "always" })}`
  return `Last auto-compact: ${reason}\nNext input ${count}: ${decision.projectedInput.toLocaleString("en-US")} · threshold ${decision.threshold.toLocaleString("en-US")}${previous}`
}

function groupBySource<T extends { source: string; tokens: number }>(items: T[]) {
  const groups = new Map<string, T[]>()
  items.forEach((item) => groups.set(item.source, [...(groups.get(item.source) ?? []), item]))
  groups.forEach((group, key) =>
    groups.set(
      key,
      group.toSorted((left, right) => right.tokens - left.tokens),
    ),
  )
  return new Map(
    [...SOURCE_DISPLAY_ORDER, ...groups.keys()]
      .filter((source, index, all) => all.indexOf(source) === index && groups.has(source))
      .map((source) => [source, groups.get(source)!]),
  )
}

function treePrefix(index: number, length: number) {
  return index === length - 1 ? "└" : "├"
}

function countLabel(count: number, singular: string) {
  return `${count} ${singular}${count === 1 ? "" : "s"}`
}

export function ContextVisualization({
  data,
  detailed = true,
}: {
  data: ContextData
  detailed?: boolean
}): React.ReactNode {
  const denominator = Math.max(1, data.rawMaxTokens)
  const visibleCategories = data.categories.filter(
    (category) =>
      category.tokens > 0 &&
      category.name !== "Free space" &&
      category.name !== RESERVED_CATEGORY_NAME &&
      !category.isDeferred,
  )
  const hasDeferredMcpTools = data.categories.some((category) => category.isDeferred && category.name.includes("MCP"))
  const deferredBuiltinTools = data.deferredBuiltinTools ?? []
  const hasDeferredBuiltinTools = deferredBuiltinTools.length > 0
  const autocompactCategory = data.categories.find((category) => category.name === RESERVED_CATEGORY_NAME)
  const freeSpace = data.categories.find((category) => category.name === "Free space")

  return (
    <Box flexDirection="column" paddingLeft={1}>
      <Text bold>Context Usage</Text>
      <Box flexDirection="row" gap={2}>
        <Box flexDirection="column" flexShrink={0}>
          {data.gridRows.map((row, rowIndex) => (
            <Box key={rowIndex} flexDirection="row" marginLeft={-1} height={1}>
              {row.map((square, columnIndex) => {
                if (square.categoryName === "Free space") {
                  return (
                    <Text key={columnIndex} dimColor>
                      {"⛶ "}
                    </Text>
                  )
                }
                if (square.categoryName === RESERVED_CATEGORY_NAME) {
                  return (
                    <Text key={columnIndex} color={square.color}>
                      {"⛝ "}
                    </Text>
                  )
                }
                return (
                  <Text key={columnIndex} color={square.color}>
                    {square.squareFullness >= 0.7 ? "⛁ " : "⛀ "}
                  </Text>
                )
              })}
            </Box>
          ))}
        </Box>

        <Box flexDirection="column" gap={0} flexShrink={0}>
          <Text dimColor>{data.model}</Text>
          {data.modelID ? <Text dimColor>{data.modelID}</Text> : null}
          <Text dimColor>
            {data.rawMaxTokens > 0 ? `${!data.apiUsage || data.previousUsageModel ? "~" : ""}${formatTokens(data.totalTokens)}/${formatTokens(data.rawMaxTokens)} tokens (${data.percentage}%)` : "Context window: unknown"}
          </Text>
          {data.previousUsageModel ? <Text dimColor>Last input measured on {data.previousUsageModel}</Text> : null}
          {data.contextInfo?.source === "fallback" ? (
            <>
              <Text dimColor>Local budget</Text>
              <Text dimColor>Model context limit unknown</Text>
            </>
          ) : data.contextInfo ? (
            <Text dimColor>Context limit source: {data.contextInfo.source}</Text>
          ) : null}
          {data.cacheHitRate !== undefined && data.cacheThreshold !== undefined ? (
            <Text color={data.cacheHitRate < data.cacheThreshold ? "warning" : undefined}>
              Cache hit rate: {data.cacheHitRate.toFixed(0)}%
              {data.cacheHitRate < data.cacheThreshold ? ` (below ${data.cacheThreshold}% threshold)` : ""}
            </Text>
          ) : null}
          <Text> </Text>
          <Text dimColor italic>
            Estimated usage by category
          </Text>
          {visibleCategories.map((category, index) => (
            <Box key={index}>
              <Text color={category.color}>⛁</Text>
              <Text> {category.name}: </Text>
              <Text dimColor>
                {formatTokens(category.tokens)} tokens ({((category.tokens / denominator) * 100).toFixed(1)}%)
              </Text>
            </Box>
          ))}
          {(freeSpace?.tokens ?? 0) > 0 ? (
            <Box>
              <Text dimColor>⛶</Text>
              <Text> Free space: </Text>
              <Text dimColor>
                {formatTokens(freeSpace?.tokens ?? 0)} ({(((freeSpace?.tokens ?? 0) / denominator) * 100).toFixed(1)}%)
              </Text>
            </Box>
          ) : null}
          {autocompactCategory && autocompactCategory.tokens > 0 ? (
            <Box>
              <Text color={autocompactCategory.color}>⛝</Text>
              <Text dimColor> {autocompactCategory.name}: </Text>
              <Text dimColor>
                {formatTokens(autocompactCategory.tokens)} tokens (
                {((autocompactCategory.tokens / denominator) * 100).toFixed(1)}%)
              </Text>
            </Box>
          ) : null}
        </Box>
      </Box>

      {data.autoCompactThreshold !== undefined ? (
        <Text dimColor>Auto-compact threshold: {data.autoCompactThreshold.toLocaleString("en-US")} tokens</Text>
      ) : null}
      {data.lastCompaction ? <Text dimColor>{formatLastCompaction(data.lastCompaction)}</Text> : null}

      <Box flexDirection="column" marginLeft={-1}>
        {data.mcpTools.length > 0 ? (
          <Box flexDirection="column" marginTop={1}>
            <Box>
              <Text bold>MCP tools</Text>
              <Text dimColor> · /mcp{hasDeferredMcpTools ? " (loaded on-demand)" : ""}</Text>
            </Box>
            {!detailed ? (
              <Box marginTop={1}>
                <Text dimColor>
                  └ {countLabel(data.mcpTools.length, "tool")} · {formatTokens(
                    data.mcpTools.reduce((sum, tool) => sum + tool.tokens, 0),
                  )} tokens
                </Text>
              </Box>
            ) : hasDeferredMcpTools && data.mcpTools.some((tool) => tool.isLoaded) ? (
              <Box flexDirection="column" marginTop={1}>
                <Text dimColor>Loaded</Text>
                {data.mcpTools
                  .filter((tool) => tool.isLoaded)
                  .map((tool, index, tools) => (
                    <Box key={index}>
                      <Text>
                        {treePrefix(index, tools.length)} {tool.name}:{" "}
                      </Text>
                      <Text dimColor>{formatTokens(tool.tokens)} tokens</Text>
                    </Box>
                  ))}
              </Box>
            ) : null}
            {detailed && hasDeferredMcpTools && data.mcpTools.some((tool) => !tool.isLoaded) ? (
              <Box flexDirection="column" marginTop={1}>
                <Text dimColor>Available</Text>
                {data.mcpTools
                  .filter((tool) => !tool.isLoaded)
                  .map((tool, index, tools) => (
                    <Box key={index}>
                      <Text dimColor>
                        {treePrefix(index, tools.length)} {tool.name}
                      </Text>
                    </Box>
                  ))}
              </Box>
            ) : null}
            {detailed && !hasDeferredMcpTools
              ? data.mcpTools.map((tool, index, tools) => (
                  <Box key={index}>
                    <Text>
                      {treePrefix(index, tools.length)} {tool.name}:{" "}
                    </Text>
                    <Text dimColor>{formatTokens(tool.tokens)} tokens</Text>
                  </Box>
                ))
              : null}
          </Box>
        ) : null}

        {((data.systemTools && data.systemTools.length > 0) || hasDeferredBuiltinTools) &&
        process.env.USER_TYPE === "ant" ? (
          <Box flexDirection="column" marginTop={1}>
            <Box>
              <Text bold>[ANT-ONLY] System tools</Text>
              {hasDeferredBuiltinTools ? <Text dimColor> (some loaded on-demand)</Text> : null}
            </Box>
            <Box flexDirection="column" marginTop={1}>
              <Text dimColor>Loaded</Text>
              {data.systemTools?.map((tool, index, tools) => (
                <Box key={`sys-${index}`}>
                  <Text>
                    {treePrefix(index, tools.length)} {tool.name}:{" "}
                  </Text>
                  <Text dimColor>{formatTokens(tool.tokens)} tokens</Text>
                </Box>
              ))}
              {deferredBuiltinTools
                .filter((tool) => tool.isLoaded)
                .map((tool, index, tools) => (
                  <Box key={`def-${index}`}>
                    <Text>
                      {treePrefix(index, tools.length)} {tool.name}:{" "}
                    </Text>
                    <Text dimColor>{formatTokens(tool.tokens)} tokens</Text>
                  </Box>
                ))}
            </Box>
            {deferredBuiltinTools.some((tool) => !tool.isLoaded) ? (
              <Box flexDirection="column" marginTop={1}>
                <Text dimColor>Available</Text>
                {deferredBuiltinTools
                  .filter((tool) => !tool.isLoaded)
                  .map((tool, index, tools) => (
                    <Box key={index}>
                      <Text dimColor>
                        {treePrefix(index, tools.length)} {tool.name}
                      </Text>
                    </Box>
                  ))}
              </Box>
            ) : null}
          </Box>
        ) : null}

        {data.systemPromptSections && data.systemPromptSections.length > 0 && process.env.USER_TYPE === "ant" ? (
          <Box flexDirection="column" marginTop={1}>
            <Text bold>[ANT-ONLY] System prompt sections</Text>
            {data.systemPromptSections.map((section, index, sections) => (
              <Box key={index}>
                <Text>
                  {treePrefix(index, sections.length)} {section.name}:{" "}
                </Text>
                <Text dimColor>{formatTokens(section.tokens)} tokens</Text>
              </Box>
            ))}
          </Box>
        ) : null}

        {data.agents.length > 0 ? (
          <Box flexDirection="column" marginTop={1}>
            <Box>
              <Text bold>Custom agents</Text>
              <Text dimColor> · /agents</Text>
            </Box>
            {!detailed ? (
              <Box marginTop={1}>
                <Text dimColor>
                  └ {countLabel(data.agents.length, "agent")} · {formatTokens(
                    data.agents.reduce((sum, agent) => sum + agent.tokens, 0),
                  )} tokens
                </Text>
              </Box>
            ) : (
              Array.from(groupBySource(data.agents)).map(([source, agents]) => (
                <Box key={source} flexDirection="column" marginTop={1}>
                  <Text dimColor>{source}</Text>
                  {agents.map((agent, index, sourceAgents) => (
                    <Box key={index}>
                      <Text>
                        {treePrefix(index, sourceAgents.length)} {agent.agentType}:{" "}
                      </Text>
                      <Text dimColor>{formatTokens(agent.tokens)} tokens</Text>
                    </Box>
                  ))}
                </Box>
              ))
            )}
          </Box>
        ) : null}

        {data.memoryFiles.length > 0 ? (
          <Box flexDirection="column" marginTop={1}>
            <Box>
              <Text bold>Memory files</Text>
              <Text dimColor> · /memory</Text>
            </Box>
            {!detailed ? (
              <Box marginTop={1}>
                <Text dimColor>
                  └ {countLabel(data.memoryFiles.length, "file")} · {formatTokens(
                    data.memoryFiles.reduce((sum, file) => sum + file.tokens, 0),
                  )} tokens
                </Text>
              </Box>
            ) : (
              data.memoryFiles.map((file, index, files) => (
                <Box key={index}>
                  <Text>
                    {treePrefix(index, files.length)} {getDisplayPath(file.path)}:{" "}
                  </Text>
                  <Text dimColor>{formatTokens(file.tokens)} tokens</Text>
                </Box>
              ))
            )}
          </Box>
        ) : null}

        {data.skills && data.skills.skillFrontmatter.length > 0 ? (
          <Box flexDirection="column" marginTop={1}>
            <Box>
              <Text bold>Skills</Text>
              <Text dimColor> · /skills</Text>
            </Box>
            {!detailed ? (
              <Box marginTop={1}>
                <Text dimColor>
                  └ {countLabel(data.skills.skillFrontmatter.length, "skill")} · {formatTokens(data.skills.tokens)} tokens
                </Text>
              </Box>
            ) : (
              Array.from(groupBySource(data.skills.skillFrontmatter)).map(([source, skills]) => (
                <Box key={source} flexDirection="column" marginTop={1}>
                  <Text dimColor>{source}</Text>
                  {skills.map((skill, index, sourceSkills) => (
                    <Box key={index}>
                      <Text>
                        {treePrefix(index, sourceSkills.length)} {skill.name}:{" "}
                      </Text>
                      <Text dimColor>~{formatTokens(skill.tokens)} tokens</Text>
                    </Box>
                  ))}
                </Box>
              ))
            )}
          </Box>
        ) : null}

        {!detailed ? (
          <Box marginTop={1}>
            <Text dimColor>/context all to expand</Text>
          </Box>
        ) : null}

        {data.messageBreakdown && process.env.USER_TYPE === "ant" ? (
          <Box flexDirection="column" marginTop={1}>
            <Text bold>[ANT-ONLY] Message breakdown</Text>
            <Box flexDirection="column" marginLeft={1}>
              <Box>
                <Text>Tool calls: </Text>
                <Text dimColor>{formatTokens(data.messageBreakdown.toolCallTokens)} tokens</Text>
              </Box>
              <Box>
                <Text>Tool results: </Text>
                <Text dimColor>{formatTokens(data.messageBreakdown.toolResultTokens)} tokens</Text>
              </Box>
              <Box>
                <Text>Attachments: </Text>
                <Text dimColor>{formatTokens(data.messageBreakdown.attachmentTokens)} tokens</Text>
              </Box>
              <Box>
                <Text>Assistant messages (non-tool): </Text>
                <Text dimColor>{formatTokens(data.messageBreakdown.assistantMessageTokens)} tokens</Text>
              </Box>
              <Box>
                <Text>User messages (non-tool-result): </Text>
                <Text dimColor>{formatTokens(data.messageBreakdown.userMessageTokens)} tokens</Text>
              </Box>
            </Box>
            {data.messageBreakdown.toolCallsByType.length > 0 ? (
              <Box flexDirection="column" marginTop={1}>
                <Text bold>[ANT-ONLY] Top tools</Text>
                {data.messageBreakdown.toolCallsByType.slice(0, 5).map((tool, index, tools) => (
                  <Box key={index} marginLeft={1}>
                    <Text>
                      {treePrefix(index, tools.length)} {tool.name}:{" "}
                    </Text>
                    <Text dimColor>
                      calls {formatTokens(tool.callTokens)}, results {formatTokens(tool.resultTokens)}
                    </Text>
                  </Box>
                ))}
              </Box>
            ) : null}
            {data.messageBreakdown.attachmentsByType.length > 0 ? (
              <Box flexDirection="column" marginTop={1}>
                <Text bold>[ANT-ONLY] Top attachments</Text>
                {data.messageBreakdown.attachmentsByType.slice(0, 5).map((attachment, index, attachments) => (
                  <Box key={index} marginLeft={1}>
                    <Text>
                      {treePrefix(index, attachments.length)} {attachment.name}:{" "}
                    </Text>
                    <Text dimColor>{formatTokens(attachment.tokens)} tokens</Text>
                  </Box>
                ))}
              </Box>
            ) : null}
          </Box>
        ) : null}
      </Box>
      <ContextSuggestions suggestions={generateContextSuggestions(data)} />
    </Box>
  )
}
