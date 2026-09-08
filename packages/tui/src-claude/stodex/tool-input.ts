import { readFileSync } from 'fs'
import { isAbsolute, resolve } from 'path'

type ToolLike = {
  name: string
  inputSchema: { parse(input: unknown): unknown }
}

type AgentId = string

const BASH_TOOL_NAME = 'Bash'
const FILE_EDIT_TOOL_NAME = 'Edit'
const FILE_WRITE_TOOL_NAME = 'Write'
const EXIT_PLAN_MODE_V2_TOOL_NAME = 'ExitPlanMode'
const TASK_OUTPUT_TOOL_NAME = 'TaskOutput'

/** Claude's tool-input normalization with provider-only side effects removed. */
export function normalizeToolInput<T extends ToolLike, Input>(
  tool: T,
  input: Input,
  _agentId?: AgentId,
): Input {
  if (tool.name === BASH_TOOL_NAME) {
    const parsed = tool.inputSchema.parse(input) as Record<string, unknown>
    const command = typeof parsed.command === 'string' ? parsed.command : ''
    const cwd = process.cwd()
    const withoutCwd = command.replace(`cd ${cwd} && `, '')
    const normalizedCommand = (
      process.platform === 'win32'
        ? withoutCwd.replace(`cd ${windowsPathToPosixPath(cwd)} && `, '')
        : withoutCwd
    ).replace(/\\\\;/g, '\\;')

    return {
      command: normalizedCommand,
      ...(typeof parsed.timeout === 'number' && { timeout: parsed.timeout }),
      ...(typeof parsed.description === 'string' && {
        description: parsed.description,
      }),
      ...(typeof parsed.run_in_background === 'boolean' && {
        run_in_background: parsed.run_in_background,
      }),
      ...(typeof parsed.dangerouslyDisableSandbox === 'boolean' && {
        dangerouslyDisableSandbox: parsed.dangerouslyDisableSandbox,
      }),
    } as Input
  }

  if (tool.name === FILE_EDIT_TOOL_NAME) {
    const parsed = tool.inputSchema.parse(input) as Record<string, unknown>
    if (
      typeof parsed.file_path !== 'string' ||
      typeof parsed.old_string !== 'string' ||
      typeof parsed.new_string !== 'string'
    ) {
      return input
    }
    const normalized = normalizeFileEditInput({
      file_path: parsed.file_path,
      edits: [
        {
          old_string: parsed.old_string,
          new_string: parsed.new_string,
          replace_all:
            typeof parsed.replace_all === 'boolean'
              ? parsed.replace_all
              : undefined,
        },
      ],
    })
    return {
      replace_all: normalized.edits[0]!.replace_all,
      file_path: normalized.file_path,
      old_string: normalized.edits[0]!.old_string,
      new_string: normalized.edits[0]!.new_string,
    } as Input
  }

  if (tool.name === FILE_WRITE_TOOL_NAME) {
    const parsed = tool.inputSchema.parse(input) as Record<string, unknown>
    if (
      typeof parsed.file_path !== 'string' ||
      typeof parsed.content !== 'string'
    ) {
      return input
    }
    return {
      file_path: parsed.file_path,
      content: /\.(md|mdx)$/i.test(parsed.file_path)
        ? parsed.content
        : stripTrailingWhitespace(parsed.content),
    } as Input
  }

  if (tool.name === TASK_OUTPUT_TOOL_NAME) {
    const legacyInput = input as Record<string, unknown>
    const timeout =
      legacyInput.timeout ??
      (typeof legacyInput.wait_up_to === 'number'
        ? legacyInput.wait_up_to * 1000
        : undefined)
    return {
      task_id:
        legacyInput.task_id ?? legacyInput.agentId ?? legacyInput.bash_id ?? '',
      block: legacyInput.block ?? true,
      timeout: timeout ?? 30000,
    } as Input
  }

  return input
}

export function normalizeToolInputForAPI<T extends ToolLike, Input>(
  tool: T,
  input: Input,
): Input {
  if (
    tool.name === EXIT_PLAN_MODE_V2_TOOL_NAME &&
    input &&
    typeof input === 'object' &&
    ('plan' in input || 'planFilePath' in input)
  ) {
    const { plan, planFilePath, ...rest } = input as Record<string, unknown>
    return rest as Input
  }

  if (
    tool.name === FILE_EDIT_TOOL_NAME &&
    input &&
    typeof input === 'object' &&
    'edits' in input
  ) {
    const { old_string, new_string, replace_all, ...rest } = input as Record<
      string,
      unknown
    >
    return rest as Input
  }

  return input
}

function windowsPathToPosixPath(value: string): string {
  if (value.startsWith('\\\\')) return value.replace(/\\/g, '/')
  const drive = value.match(/^([A-Za-z]):[/\\]/)
  if (drive) return `/${drive[1]!.toLowerCase()}${value.slice(2).replace(/\\/g, '/')}`
  return value.replace(/\\/g, '/')
}

function stripTrailingWhitespace(value: string): string {
  return value
    .split(/(\r\n|\n|\r)/)
    .map((part, index) => (index % 2 === 0 ? part.replace(/\s+$/, '') : part))
    .join('')
}

function normalizeFileEditInput({
  file_path,
  edits,
}: {
  file_path: string
  edits: Array<{
    old_string: string
    new_string: string
    replace_all?: boolean
  }>
}) {
  const markdown = /\.(md|mdx)$/i.test(file_path)
  const normalized = edits.map(edit => ({
    ...edit,
    new_string: markdown
      ? edit.new_string
      : stripTrailingWhitespace(edit.new_string),
  }))
  try {
    const fullPath = isAbsolute(file_path)
      ? file_path
      : resolve(process.cwd(), file_path)
    const content = readFileSync(fullPath, 'utf8')
    return {
      file_path,
      edits: normalized.map(edit => {
        if (content.includes(edit.old_string)) return edit
        const replacements: Record<string, string> = {
          '<fnr>': '<function_results>',
          '<n>': '<name>',
          '</n>': '</name>',
          '<o>': '<output>',
          '</o>': '</output>',
          '<e>': '<error>',
          '</e>': '</error>',
          '<s>': '<system>',
          '</s>': '</system>',
          '<r>': '<result>',
          '</r>': '</result>',
          '< META_START >': '<META_START>',
          '< META_END >': '<META_END>',
          '< EOT >': '<EOT>',
          '< META >': '<META>',
          '< SOS >': '<SOS>',
          '\n\nH:': '\n\nHuman:',
          '\n\nA:': '\n\nAssistant:',
        }
        let oldString = edit.old_string
        let newString = edit.new_string
        for (const [from, to] of Object.entries(replacements)) {
          if (!oldString.includes(from)) continue
          oldString = oldString.replaceAll(from, to)
          newString = newString.replaceAll(from, to)
        }
        return content.includes(oldString)
          ? { ...edit, old_string: oldString, new_string: newString }
          : edit
      }),
    }
  } catch {
    return { file_path, edits: normalized }
  }
}
