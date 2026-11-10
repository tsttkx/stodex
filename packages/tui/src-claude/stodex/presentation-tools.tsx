import type { ToolResultBlockParam, ToolUseBlockParam } from '@anthropic-ai/sdk/resources/index.mjs'
import * as React from 'react'
import { z } from 'zod/v4'
import { buildTool, type Tool, type Tools } from '../Tool.js'
import { Text } from '../ink.js'
import { MessageResponse } from '../components/MessageResponse.js'
import {
  isSearchOrReadBashCommand,
  isSearchOrReadPowerShellCommand,
} from './presentation-classification.js'
import { mcpInfoFromString } from '../services/mcp/mcpStringUtils.js'
import { classifyMcpToolForCollapse } from '../tools/MCPTool/classifyForCollapse.js'
import { lazySchema } from '../utils/lazySchema.js'

export type PresentationTool = Tool
export type PresentationTools = Tools

type ToolUiModule = Partial<Pick<PresentationTool,
  | 'userFacingName'
  | 'userFacingNameBackgroundColor'
  | 'renderToolUseMessage'
  | 'renderToolUseTag'
  | 'renderToolUseProgressMessage'
  | 'renderToolUseQueuedMessage'
  | 'renderToolResultMessage'
  | 'renderToolUseRejectedMessage'
  | 'renderToolUseErrorMessage'
  | 'renderGroupedToolUse'
  | 'getToolUseSummary'
  | 'isResultTruncated'
>> & {
  renderGroupedAgentToolUse?: PresentationTool['renderGroupedToolUse']
}

const presentationSchema = z.object({}).passthrough()
const checklistTools = new Set(['TaskCreate', 'TaskUpdate', 'TaskList', 'TaskGet'])
const checklistResult = lazySchema(() => z.object({ output: z.string(), subject: z.string().optional() }))
const hunkSchema = lazySchema(() =>
  z.object({
    oldStart: z.number(),
    oldLines: z.number(),
    newStart: z.number(),
    newLines: z.number(),
    lines: z.array(z.string()),
  }),
)
const gitDiffSchema = lazySchema(() =>
  z.object({
    filename: z.string(),
    status: z.enum(['modified', 'added']),
    additions: z.number(),
    deletions: z.number(),
    changes: z.number(),
    patch: z.string(),
    repository: z.string().nullable().optional(),
  }),
)
// Copied from CCB FileEditTool.outputSchema.
const fileEditOutputSchema = lazySchema(() =>
  z.object({
    filePath: z.string().describe('The file path that was edited'),
    oldString: z.string().describe('The original string that was replaced'),
    newString: z.string().describe('The new string that replaced it'),
    originalFile: z.string().describe('The original file contents before editing'),
    structuredPatch: z.array(hunkSchema()).describe('Diff patch showing the changes'),
    userModified: z.boolean().describe('Whether the user modified the proposed changes'),
    replaceAll: z.boolean().describe('Whether all occurrences were replaced'),
    gitDiff: gitDiffSchema().optional(),
  }),
)
// Copied from CCB FileWriteTool.outputSchema.
const fileWriteOutputSchema = lazySchema(() =>
  z.object({
    type: z.enum(['create', 'update']).describe('Whether a new file was created or an existing file was updated'),
    filePath: z.string().describe('The path to the file that was written'),
    content: z.string().describe('The content that was written to the file'),
    structuredPatch: z.array(hunkSchema()).describe('Diff patch showing the changes'),
    originalFile: z.string().nullable().describe('The original file content before the write (null for new files)'),
    gitDiff: gitDiffSchema().optional(),
  }),
)
const questionOptionSchema = lazySchema(() =>
  z.object({
    label: z.string(),
    description: z.string(),
    preview: z.string().optional(),
  }),
)
const questionSchema = lazySchema(() =>
  z.object({
    question: z.string(),
    header: z.string(),
    options: z.array(questionOptionSchema()).min(2).max(4),
    multiSelect: z.boolean().default(false),
  }),
)
const annotationsSchema = lazySchema(() =>
  z.record(z.string(), z.object({ preview: z.string().optional(), notes: z.string().optional() })).optional(),
)
// Copied from CCB AskUserQuestionTool.outputSchema.
const askUserQuestionOutputSchema = lazySchema(() =>
  z.object({
    questions: z.array(questionSchema()),
    answers: z.record(z.string(), z.string()),
    annotations: annotationsSchema(),
  }),
)
// Copied from CCB BashTool.outputSchema. Presentation tools must retain the
// same result boundary because CollapsedReadSearchContent validates results
// before rendering them in verbose mode.
const bashOutputSchema = lazySchema(() =>
  z.object({
    stdout: z.string().describe('The standard output of the command'),
    stderr: z.string().describe('The standard error output of the command'),
    rawOutputPath: z
      .string()
      .optional()
      .describe('Path to raw output file for large MCP tool outputs'),
    interrupted: z.boolean().describe('Whether the command was interrupted'),
    isImage: z
      .boolean()
      .optional()
      .describe('Flag to indicate if stdout contains image data'),
    backgroundTaskId: z
      .string()
      .optional()
      .describe('ID of the background task if command is running in background'),
    backgroundedByUser: z
      .boolean()
      .optional()
      .describe('True if the user manually backgrounded the command with Ctrl+B'),
    assistantAutoBackgrounded: z
      .boolean()
      .optional()
      .describe('True if assistant-mode auto-backgrounded a long-running blocking command'),
    dangerouslyDisableSandbox: z
      .boolean()
      .optional()
      .describe('Flag to indicate if sandbox mode was overridden'),
    returnCodeInterpretation: z
      .string()
      .optional()
      .describe('Semantic interpretation for non-error exit codes with special meaning'),
    noOutputExpected: z
      .boolean()
      .optional()
      .describe('Whether the command is expected to produce no output on success'),
    structuredContent: z
      .array(z.any())
      .optional()
      .describe('Structured content blocks'),
    persistedOutputPath: z
      .string()
      .optional()
      .describe('Path to the persisted full output in tool-results dir (set when output is too large for inline)'),
    persistedOutputSize: z
      .number()
      .optional()
      .describe('Total size of the output in bytes (set when output is too large for inline)'),
  }),
)

// Copied from CCB PowerShellTool.outputSchema for the same presentation path.
const powershellOutputSchema = lazySchema(() =>
  z.object({
    stdout: z.string().describe('The standard output of the command'),
    stderr: z.string().describe('The standard error output of the command'),
    interrupted: z.boolean().describe('Whether the command was interrupted'),
    returnCodeInterpretation: z
      .string()
      .optional()
      .describe('Semantic interpretation for non-error exit codes with special meaning'),
    isImage: z
      .boolean()
      .optional()
      .describe('Flag to indicate if stdout contains image data'),
    persistedOutputPath: z
      .string()
      .optional()
      .describe('Path to persisted full output when too large for inline'),
    persistedOutputSize: z
      .number()
      .optional()
      .describe('Total output size in bytes when persisted'),
    backgroundTaskId: z
      .string()
      .optional()
      .describe('ID of the background task if command is running in background'),
    backgroundedByUser: z
      .boolean()
      .optional()
      .describe('True if the user manually backgrounded the command with Ctrl+B'),
    assistantAutoBackgrounded: z
      .boolean()
      .optional()
      .describe('True if the command was auto-backgrounded by the assistant-mode blocking budget'),
  }),
)

// Copied from CCB FileReadTool.outputSchema so expanded Read groups can
// validate and render the same one-line result summaries as Claude Code.
const fileReadOutputSchema = lazySchema(() => {
  const imageMediaTypes = z.enum([
    'image/jpeg',
    'image/png',
    'image/gif',
    'image/webp',
  ])

  return z.discriminatedUnion('type', [
    z.object({
      type: z.literal('text'),
      file: z.object({
        filePath: z.string(),
        content: z.string(),
        numLines: z.number(),
        startLine: z.number(),
        totalLines: z.number(),
      }),
    }),
    z.object({
      type: z.literal('image'),
      file: z.object({
        base64: z.string(),
        type: imageMediaTypes,
        originalSize: z.number(),
        dimensions: z
          .object({
            originalWidth: z.number().optional(),
            originalHeight: z.number().optional(),
            displayWidth: z.number().optional(),
            displayHeight: z.number().optional(),
          })
          .optional(),
      }),
    }),
    z.object({
      type: z.literal('notebook'),
      file: z.object({
        filePath: z.string(),
        cells: z.array(z.any()),
      }),
    }),
    z.object({
      type: z.literal('pdf'),
      file: z.object({
        filePath: z.string(),
        base64: z.string(),
        originalSize: z.number(),
      }),
    }),
    z.object({
      type: z.literal('parts'),
      file: z.object({
        filePath: z.string(),
        originalSize: z.number(),
        count: z.number(),
        outputDir: z.string(),
      }),
    }),
    z.object({
      type: z.literal('file_unchanged'),
      file: z.object({
        filePath: z.string(),
      }),
    }),
  ])
})

const UI_MODULES = new Map<string, ToolUiModule>()
const TOOLS = new Map<string, PresentationTool>()

function loadUi(name: string, load: () => ToolUiModule): ToolUiModule {
  const cached = UI_MODULES.get(name)
  if (cached) return cached
  const loaded = load()
  UI_MODULES.set(name, loaded)
  return loaded
}

function uiFor(name: string): ToolUiModule | undefined {
  const paths: Record<string, [string, () => ToolUiModule]> = {
    agent: ['Agent', () => require('../tools/AgentTool/UI.js')],
    askuserquestion: ['AskUserQuestion', () => require('../tools/AskUserQuestionTool/UI.js')],
    bash: ['Bash', () => require('../tools/BashTool/UI.js')],
    brief: ['Brief', () => require('../tools/BriefTool/UI.js')],
    config: ['Config', () => require('../tools/ConfigTool/UI.js')],
    edit: ['Edit', () => require('../tools/FileEditTool/UI.js')],
    enterplanmode: ['EnterPlanMode', () => require('../tools/EnterPlanModeTool/UI.js')],
    enterworktree: ['EnterWorktree', () => require('../tools/EnterWorktreeTool/UI.js')],
    exitplanmode: ['ExitPlanMode', () => require('../tools/ExitPlanModeTool/UI.js')],
    exitworktree: ['ExitWorktree', () => require('../tools/ExitWorktreeTool/UI.js')],
    glob: ['Glob', () => require('../tools/GlobTool/UI.js')],
    grep: ['Grep', () => require('../tools/GrepTool/UI.js')],
    listmcpresources: ['ListMcpResources', () => require('../tools/ListMcpResourcesTool/UI.js')],
    lsp: ['LSP', () => require('../tools/LSPTool/UI.js')],
    mcp: ['MCP', () => require('../tools/MCPTool/UI.js')],
    monitor: ['Monitor', () => require('../tools/MonitorTool/UI.js')],
    notebookedit: ['NotebookEdit', () => require('../tools/NotebookEditTool/UI.js')],
    powershell: ['PowerShell', () => require('../tools/PowerShellTool/UI.js')],
    read: ['Read', () => require('../tools/FileReadTool/UI.js')],
    readmcpresource: ['ReadMcpResource', () => require('../tools/ReadMcpResourceTool/UI.js')],
    sendmessage: ['SendMessage', () => require('../tools/SendMessageTool/UI.js')],
    skill: ['Skill', () => require('../tools/SkillTool/UI.js')],
    taskoutput: ['TaskOutput', () => require('../tools/TaskOutputTool/UI.js')],
    taskstop: ['TaskStop', () => require('../tools/TaskStopTool/UI.js')],
    teamcreate: ['TeamCreate', () => require('../tools/TeamCreateTool/UI.js')],
    teamdelete: ['TeamDelete', () => require('../tools/TeamDeleteTool/UI.js')],
    webfetch: ['WebFetch', () => require('../tools/WebFetchTool/UI.js')],
    websearch: ['WebSearch', () => require('../tools/WebSearchTool/UI.js')],
    write: ['Write', () => require('../tools/FileWriteTool/UI.js')],
  }
  const normalized = normalizeToolName(name)
  const selected = paths[normalized]
  if (selected) return loadUi(selected[0], selected[1])
  if (normalized.startsWith('mcp')) return loadUi('MCP', () => require('../tools/MCPTool/UI.js'))
  return undefined
}

function normalizeToolName(name: string): string {
  return name.toLowerCase().replaceAll('_', '').replaceAll('-', '').replaceAll(' ', '')
}

function mappedToolName(name: string): string {
  const normalized = normalizeToolName(name)
  // Older Stodex projections used `search` for the same file-content search
  // that CCB exposes as Grep (whose user-facing label is Search).
  if (normalized === 'search') return 'Grep'
  if (normalized === 'shell') return 'Bash'
  if (normalized === 'list') return 'Read'
  if (normalized === 'applypatch') return 'Edit'
  if (normalized === 'task' || normalized === 'agent') return 'Agent'
  if (normalized === 'question' || normalized === 'askuserquestion') return 'AskUserQuestion'
  if (normalized === 'taskoutput') return 'TaskOutput'
  if (normalized === 'planenter' || normalized === 'enterplanmode') return 'EnterPlanMode'
  if (normalized === 'planexit' || normalized === 'exitplanmode') return 'ExitPlanMode'
  if (normalized === 'taskcreate') return 'TaskCreate'
  if (normalized === 'taskget') return 'TaskGet'
  if (normalized === 'tasklist') return 'TaskList'
  if (normalized === 'taskupdate') return 'TaskUpdate'
  if (normalized === 'todowrite') return 'TodoWrite'
  const canonical = TOOL_NAMES.find(candidate => normalizeToolName(candidate) === normalized)
  if (canonical) return canonical
  return name
}

function isHiddenTool(name: string): boolean {
  const normalized = normalizeToolName(name)
  return normalized === 'taskcreate' || normalized === 'taskget' || normalized === 'tasklist' ||
    normalized === 'taskupdate' || normalized === 'todowrite' || uiFor(mappedToolName(name)) === undefined
}

/** Matches the absent tool rows at the Stodex presentation boundary. */
export function isHiddenPresentationTool(tool: PresentationTool | undefined): boolean {
  return tool !== undefined && TOOLS.get(tool.name) === tool && isHiddenTool(tool.name)
}

function createPresentationTool(name: string): PresentationTool {
  const toolName = mappedToolName(name)
  const cached = TOOLS.get(toolName)
  if (cached) return cached
  const tool = buildTool({
    name: toolName,
    inputSchema: presentationSchema,
    ...(checklistTools.has(toolName) ? { outputSchema: checklistResult() } : {}),
    ...(toolName === 'Bash'
      ? { outputSchema: bashOutputSchema() }
      : toolName === 'PowerShell'
        ? { outputSchema: powershellOutputSchema() }
        : toolName === 'Read'
          ? { outputSchema: fileReadOutputSchema() }
          : toolName === 'Edit'
            ? { outputSchema: fileEditOutputSchema() }
            : toolName === 'Write'
              ? { outputSchema: fileWriteOutputSchema() }
              : toolName === 'AskUserQuestion'
                ? { outputSchema: askUserQuestionOutputSchema() }
                : toolName === 'Grep' || toolName === 'Glob'
                  ? { outputSchema: presentationSchema }
                  : {}),
    maxResultSizeChars: Infinity,
    async description() {
      return `${toolName} presentation`
    },
    async prompt() {
      return ''
    },
    async call() {
      return { data: {} }
    },
    mapToolResultToToolResultBlockParam(content, toolUseID) {
      return {
        type: 'tool_result',
        tool_use_id: toolUseID,
        content: typeof content === 'string' ? content : stringifyOutput(content),
      }
    },
    userFacingName(input) {
      if (toolName === 'TodoWrite') return ''
      return uiFor(toolName)?.userFacingName?.(input) ?? toolName
    },
    renderToolUseMessage(input, options) {
      if (options.verbose && checklistTools.has(toolName)) {
        if (toolName === 'TaskCreate') return typeof input.subject === 'string' ? input.subject : ''
        const id = typeof input.taskId === 'string' ? `#${input.taskId}` : ''
        if (toolName === 'TaskUpdate') return [id, input.status, input.subject].filter(value => typeof value === 'string' && value.length > 0).join(' · ')
        return id
      }
      if (isHiddenTool(toolName)) return null
      const ui = uiFor(toolName)
      return ui?.renderToolUseMessage?.(input, options) ?? ui?.getToolUseSummary?.(input) ?? null
    },
    ...searchOrReadClassifier(toolName),
    ...mcpClassifier(toolName),
  } satisfies Parameters<typeof buildTool>[0])
  // Preserve Claude's renderer functions and fallbacks, but materialize them
  // only when a message actually needs this tool's UI. Most startup tools are unused.
  const fields = [
    'userFacingNameBackgroundColor', 'renderToolUseTag', 'renderToolUseProgressMessage',
    'renderToolUseQueuedMessage', 'renderToolResultMessage', 'renderToolUseRejectedMessage',
    'renderToolUseErrorMessage', 'renderGroupedToolUse', 'getToolUseSummary', 'isResultTruncated',
  ] as const
  const defaults: PresentationTool = tool
  const fallback = Object.fromEntries(fields.map(field => [field, defaults[field]]))
  for (const field of fields) {
    Object.defineProperty(tool, field, {
      enumerable: true,
      configurable: true,
      get() {
        const renderers = { ...fallback, ...presentationUi(toolName) }
        for (const key of fields) {
          Object.defineProperty(tool, key, { value: renderers[key], enumerable: true, configurable: true, writable: true })
        }
        return renderers[field]
      },
    })
  }
  TOOLS.set(toolName, tool)
  return tool
}

function presentationUi(toolName: string): Partial<PresentationTool> {
  if (checklistTools.has(toolName)) return {
    renderToolResultMessage(output, _progress, options) {
      if (!options.verbose && !options.isTranscriptMode) return null
      const result = checklistResult().safeParse(output)
      if (!result.success || !result.data.output) return null
      const { output: text, subject } = result.data
      const redundant = toolName === 'TaskCreate' && subject && text.endsWith(`: ${subject}`)
      return <MessageResponse><Text dimColor>{redundant ? text.slice(0, -(subject.length + 2)) : text}</Text></MessageResponse>
    },
  } satisfies Partial<PresentationTool>
  const ui = uiFor(toolName)
  const grouped = ui?.renderGroupedToolUse ?? ui?.renderGroupedAgentToolUse
  return {
    ...(ui?.userFacingNameBackgroundColor
      ? { userFacingNameBackgroundColor: ui.userFacingNameBackgroundColor }
      : {}),
    ...(ui?.renderToolUseTag ? { renderToolUseTag: input => ui.renderToolUseTag?.(input) } : {}),
    ...(ui?.renderToolUseProgressMessage
      ? { renderToolUseProgressMessage: (progress, options) => ui.renderToolUseProgressMessage?.(progress, options) }
      : {}),
    ...(ui?.renderToolUseQueuedMessage
      ? { renderToolUseQueuedMessage: () => ui.renderToolUseQueuedMessage?.() }
      : {}),
    ...(ui?.renderToolResultMessage && !isHiddenTool(toolName)
      ? { renderToolResultMessage: (output, progress, options) => ui.renderToolResultMessage?.(output, progress, options) }
      : {}),
    ...(ui?.renderToolUseRejectedMessage
      ? { renderToolUseRejectedMessage: (input, options) => ui.renderToolUseRejectedMessage?.(input, options) }
      : {}),
    ...(ui?.renderToolUseErrorMessage
      ? { renderToolUseErrorMessage: (result, options) => ui.renderToolUseErrorMessage?.(result, options) }
      : {}),
    ...(grouped ? { renderGroupedToolUse: grouped } : {}),
    ...(ui?.getToolUseSummary ? { getToolUseSummary: input => ui.getToolUseSummary?.(input) ?? null } : {}),
    ...(ui?.isResultTruncated ? { isResultTruncated: output => ui.isResultTruncated?.(output) ?? false } : {}),
  } satisfies Partial<PresentationTool>
}

function searchOrReadClassifier(name: string): Pick<PresentationTool, 'isSearchOrReadCommand'> | Record<never, never> {
  const normalized = normalizeToolName(name)
  if (normalized === 'read') {
    return { isSearchOrReadCommand: () => ({ isRead: true, isSearch: false }) }
  }
  if (normalized === 'grep' || normalized === 'glob') {
    return { isSearchOrReadCommand: () => ({ isRead: false, isSearch: true }) }
  }
    if (normalized === 'bash') {
      return {
        isSearchOrReadCommand: input => isSearchOrReadBashCommand(
        typeof (input as Record<string, unknown>).command === 'string'
          ? (input as Record<string, unknown>).command as string
          : '',
      ),
      }
  }
  if (normalized === 'powershell') {
    return {
      isSearchOrReadCommand: input => isSearchOrReadPowerShellCommand(
        typeof (input as Record<string, unknown>).command === 'string'
          ? (input as Record<string, unknown>).command as string
          : '',
      ),
    }
  }
  return {}
}

/**
 * Claude's MCP client builds every dynamic MCP Tool by cloning MCPTool and
 * setting `mcpInfo`, `isMcp`, and `isSearchOrReadCommand` from
 * `classifyMcpToolForCollapse` (services/mcp/client.ts). Without those three
 * fields `collapseReadSearch` can never group an MCP tool use, because it keys
 * the MCP branch on `tool.isMcp && tool.mcpInfo?.serverName`. Stodex receives
 * MCP tools at this boundary as already-qualified names, so recover the same
 * fields with Claude's own inverse parser instead of re-deriving them.
 */
function mcpClassifier(
  name: string,
): Pick<PresentationTool, 'isMcp' | 'mcpInfo' | 'isSearchOrReadCommand'> | Record<never, never> {
  const info = mcpInfoFromString(name)
  const toolName = info?.toolName
  if (!info || !toolName) return {}
  return {
    isMcp: true,
    mcpInfo: { serverName: info.serverName, toolName },
    isSearchOrReadCommand: () => classifyMcpToolForCollapse(info.serverName, toolName),
  }
}

const TOOL_NAMES = [
  'Agent',
  'AskUserQuestion',
  'Bash',
  'Brief',
  'Config',
  'Edit',
  'EnterPlanMode',
  'EnterWorktree',
  'ExitPlanMode',
  'ExitWorktree',
  'Glob',
  'Grep',
  'ListMcpResources',
  'LSP',
  'MCP',
  'NotebookEdit',
  'PowerShell',
  'Read',
  'ReadMcpResource',
  'SendMessage',
  'Skill',
  'TaskCreate',
  'TaskGet',
  'TaskList',
  'TaskOutput',
  'TaskStop',
  'TaskUpdate',
  'TeamCreate',
  'TeamDelete',
  'TodoWrite',
  'WebFetch',
  'WebSearch',
  'Write',
] as const

export const presentationTools: PresentationTools = TOOL_NAMES.map(createPresentationTool)

// Same primitive names as Claude's REPL registry, using Stodex's presentation boundary.
export const replPresentationTools = ['Read', 'Write', 'Edit', 'Glob', 'Grep', 'Bash', 'NotebookEdit', 'Agent'].map(presentationToolFor)

export function presentationToolsFor(names: readonly string[]): PresentationTools {
  return [...presentationTools, ...names.map(createPresentationTool)]
    .filter((tool, index, tools) => tools.findIndex(candidate => candidate.name === tool.name) === index)
}

export function presentationToolFor(name: string): PresentationTool {
  return createPresentationTool(name)
}

export function presentationToolName(name: string): string {
  return mappedToolName(name)
}

function stringifyOutput(value: unknown): string {
  if (typeof value === 'string') return value
  try {
    return JSON.stringify(value, null, 2)
  } catch {
    return String(value)
  }
}
