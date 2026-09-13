import uniqBy from "lodash-es/uniqBy.js"
import { FILE_READ_TOOL_NAME } from "../_packages/builtin-tools/src/tools/FileReadTool/prompt.js"
import { SEARCH_EXTRA_TOOLS_TOOL_NAME } from "../_packages/builtin-tools/src/tools/SearchExtraToolsTool/constants.js"

export function selectToolsByName<T extends { name: string }>(tools: readonly T[], names: readonly string[]): T[] {
  return names.flatMap((name) => {
    const tool = tools.find((tool) => tool.name === name)
    return tool ? [tool] : []
  })
}

export function selectCompactTools<T extends { name: string; isMcp?: boolean }>(
  tools: readonly T[],
  useSearchExtraTools: boolean,
): T[] {
  const read = selectToolsByName(tools, [FILE_READ_TOOL_NAME])
  if (!useSearchExtraTools) return read
  return uniqBy(
    [...read, ...selectToolsByName(tools, [SEARCH_EXTRA_TOOLS_TOOL_NAME]), ...tools.filter((tool) => tool.isMcp)],
    "name",
  )
}
