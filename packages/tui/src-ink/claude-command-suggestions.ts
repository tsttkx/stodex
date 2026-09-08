import Fuse, { type FuseResult } from "fuse.js"
import type { StodexCommand } from "./command"
import type { SuggestionItem } from "./suggestions"

const SEPARATORS = /[:_-]/g

type CommandSearchItem = {
  descriptionKey: string[]
  partKey: string[] | undefined
  commandName: string
  command: StodexCommand
  aliasKey: string[] | undefined
}

let fuseCache: {
  commands: StodexCommand[]
  fuse: Fuse<CommandSearchItem>
} | null = null

export function getCommandName(command: StodexCommand) {
  return command.userFacingName?.() ?? command.name
}

export function generateCommandSuggestions(input: string, commands: StodexCommand[]): SuggestionItem[] {
  if (!input.startsWith("/") || hasCommandArgs(input)) return []
  const query = input.slice(1).toLowerCase().trim()
  if (query === "") {
    const visible = commands.filter((command) => !command.isHidden)
    const builtins = visible.filter((command) => command.type !== "prompt")
    const user = visible.filter((command) => command.type === "prompt" && ["userSettings", "localSettings"].includes(command.source))
    const project = visible.filter((command) => command.type === "prompt" && command.source === "projectSettings")
    const policy = visible.filter((command) => command.type === "prompt" && command.source === "policySettings")
    const categorized = new Set([...builtins, ...user, ...project, ...policy])
    const other = visible.filter((command) => !categorized.has(command))
    return [builtins, user, project, policy, other]
      .flatMap((group) => group.toSorted((left, right) => getCommandName(left).localeCompare(getCommandName(right))))
      .map((command) => createCommandSuggestionItem(command))
  }

  let hiddenExact = commands.find(
    (command) => command.isHidden && getCommandName(command).toLowerCase() === query,
  )
  if (hiddenExact && commands.some((command) => !command.isHidden && getCommandName(command).toLowerCase() === query)) {
    hiddenExact = undefined
  }
  const sorted = getCommandFuse(commands)
    .search(query)
    .map((result) => ({
      result,
      name: result.item.commandName.toLowerCase(),
      aliases: result.item.aliasKey?.map((alias) => alias.toLowerCase()) ?? [],
    }))
    .sort((left, right) => compareSearchResults(left, right, query))
  const suggestions = sorted.map(({ result }) =>
    createCommandSuggestionItem(result.item.command, findMatchedAlias(query, result.item.command.aliases)),
  )
  if (!hiddenExact) return suggestions
  const id = getCommandId(hiddenExact)
  if (suggestions.some((suggestion) => suggestion.id === id)) return suggestions
  return [createCommandSuggestionItem(hiddenExact), ...suggestions]
}

export function applyCommandSuggestion(
  suggestion: string | SuggestionItem,
  shouldExecute: boolean,
  commands: StodexCommand[],
  onInputChange: (value: string) => void,
  setCursorOffset: (offset: number) => void,
  onSubmit: (value: string, isSubmittingSlashCommand?: boolean) => void,
) {
  const command = typeof suggestion === "string"
    ? commands.find((candidate) => getCommandName(candidate) === suggestion || candidate.aliases?.includes(suggestion))
    : isCommandMetadata(suggestion.metadata) ? suggestion.metadata : undefined
  const commandName = command ? getCommandName(command) : typeof suggestion === "string" ? suggestion : undefined
  if (!commandName) return
  const value = `/${commandName} `
  onInputChange(value)
  setCursorOffset(value.length)
  if (!shouldExecute || !command) return
  if (command.type !== "prompt" || (command.argNames ?? []).length === 0) onSubmit(value, true)
}

function getCommandFuse(commands: StodexCommand[]) {
  if (fuseCache?.commands === commands) return fuseCache.fuse
  const data = commands
    .filter((command) => !command.isHidden)
    .map((command): CommandSearchItem => {
      const name = getCommandName(command)
      const parts = name.split(SEPARATORS).filter(Boolean)
      return {
        descriptionKey: command.description.split(" ").map(cleanWord).filter(Boolean),
        partKey: parts.length > 1 ? parts : undefined,
        commandName: name,
        command,
        aliasKey: command.aliases,
      }
    })
  const fuse = new Fuse(data, {
    includeScore: true,
    threshold: 0.3,
    location: 0,
    distance: 100,
    keys: [
      { name: "commandName", weight: 3 },
      { name: "partKey", weight: 2 },
      { name: "aliasKey", weight: 2 },
      { name: "descriptionKey", weight: 0.5 },
    ],
  })
  fuseCache = { commands, fuse }
  return fuse
}

function compareSearchResults(
  left: { result: FuseResult<CommandSearchItem>; name: string; aliases: string[] },
  right: { result: FuseResult<CommandSearchItem>; name: string; aliases: string[] },
  query: string,
) {
  const exactName = Number(right.name === query) - Number(left.name === query)
  if (exactName !== 0) return exactName
  const exactAlias = Number(right.aliases.includes(query)) - Number(left.aliases.includes(query))
  if (exactAlias !== 0) return exactAlias
  const leftNamePrefix = left.name.startsWith(query)
  const rightNamePrefix = right.name.startsWith(query)
  if (leftNamePrefix !== rightNamePrefix) return leftNamePrefix ? -1 : 1
  if (leftNamePrefix && left.name.length !== right.name.length) return left.name.length - right.name.length
  const leftAlias = left.aliases.find((alias) => alias.startsWith(query))
  const rightAlias = right.aliases.find((alias) => alias.startsWith(query))
  if (Boolean(leftAlias) !== Boolean(rightAlias)) return leftAlias ? -1 : 1
  if (leftAlias && rightAlias && leftAlias.length !== rightAlias.length) return leftAlias.length - rightAlias.length
  return (left.result.score ?? 0) - (right.result.score ?? 0)
}

function createCommandSuggestionItem(command: StodexCommand, matchedAlias?: string): SuggestionItem {
  const name = getCommandName(command)
  const workflow = command.type === "prompt" && command.kind === "workflow"
  const local = command.type === "prompt" && !workflow && ["projectSettings", "localSettings"].includes(command.source)
  return {
    id: getCommandId(command),
    displayText: `/${name}${matchedAlias ? ` (${matchedAlias})` : ""}`,
    tag: workflow ? "workflow" : local ? "local" : undefined,
    description: `${formatDescriptionWithSource(command)}${command.type === "prompt" && command.argNames?.length ? ` (arguments: ${command.argNames.join(", ")})` : ""}`,
    metadata: command,
    kind: "command",
    value: name,
  }
}

function formatDescriptionWithSource(command: StodexCommand) {
  if (command.type !== "prompt" || command.source === "builtin" || command.source === "mcp") return command.description
  if (command.kind === "workflow") return `${command.description} (workflow)`
  if (command.source === "plugin") {
    const name = command.pluginInfo?.pluginManifest.name
    return name ? `(${name}) ${command.description}` : `${command.description} (plugin)`
  }
  if (command.source === "bundled") return `${command.description} (bundled)`
  const sources = {
    userSettings: "user",
    projectSettings: "project",
    localSettings: "project, gitignored",
    flagSettings: "cli flag",
    policySettings: "managed",
  } as const
  return `${command.description} (${sources[command.source]})`
}

function getCommandId(command: StodexCommand) {
  const name = getCommandName(command)
  if (command.type !== "prompt") return `${name}:${command.type}`
  if (command.source === "plugin" && command.pluginInfo?.repository) {
    return `${name}:${command.source}:${command.pluginInfo.repository}`
  }
  return `${name}:${command.source}`
}

function findMatchedAlias(query: string, aliases?: string[]) {
  if (!aliases || query === "") return
  return aliases.find((alias) => alias.toLowerCase().startsWith(query))
}

function hasCommandArgs(input: string) {
  return input.includes(" ") && !input.endsWith(" ")
}

function isCommandMetadata(metadata: unknown): metadata is StodexCommand {
  return typeof metadata === "object" && metadata !== null && "name" in metadata && "type" in metadata
}

function cleanWord(word: string) {
  return word.toLowerCase().replace(/[^a-z0-9]/g, "")
}
