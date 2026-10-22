import type { StodexCommand, StodexCommandHandler } from "./command"

type StaticCommand = {
  type: StodexCommand["type"]
  name: string
  aliases?: string[]
  description: string
  argumentHint?: string
  isHidden?: boolean
  source?: "builtin"
  progressMessage?: string
  contentLength?: number
  userFacingName?: () => string
  availability?: readonly string[]
  enabled?: boolean
}

// Static fields copied from Claude Code's command descriptors. Execution stays
// behind Stodex handlers so importing the catalog has no config/startup effects.
const COMMANDS: StaticCommand[] = [
  { type: "local-jsx", name: "add-dir", description: "Add a new working directory", argumentHint: "<path>" },
  { type: "local-jsx", name: "agents", description: "Manage agent configurations" },
  { type: "local-jsx", name: "teams", description: "View and message this session's teammates" },
  {
    type: "local-jsx",
    name: "branch",
    description: "Create a branch of the current conversation at this point",
    argumentHint: "[name]",
  },
  {
    type: "local-jsx",
    name: "fork",
    description: "Fork the conversation into an independent background session",
    argumentHint: "[task]",
  },
  {
    type: "local-jsx",
    name: "subtask",
    description: "Run a foreground subagent with the current conversation context",
    argumentHint: "task",
  },
  { type: "local-jsx", name: "bg", aliases: ["background"], description: "Continue this session in Agent View" },
  { type: "local-jsx", name: "stop", description: "Stop the current session's work" },
  { type: "local-jsx", name: "btw", description: "Ask a quick side question without interrupting the main conversation", argumentHint: "<question>" },
  { type: "local", name: "clear", aliases: ["reset", "new"], description: "Clear conversation history and free up context" },
  { type: "local-jsx", name: "color", description: "Set the prompt bar color for this session", argumentHint: "<color|default>" },
  { type: "local", name: "compact", description: "Clear conversation history but keep a summary in context. Optional: /compact [instructions for summarization]", argumentHint: "<optional custom summarization instructions>" },
  { type: "local-jsx", name: "config", aliases: ["settings"], description: "Open config panel" },
  { type: "local-jsx", name: "copy", description: "Copy Stodex's last response to clipboard (or /copy N for the Nth-latest)" },
  { type: "local", name: "cost", description: "Show the total cost and duration of the current session" },
  { type: "local-jsx", name: "context", description: "Visualize current context usage as a colored grid" },
  { type: "local-jsx", name: "diff", description: "View uncommitted changes and per-turn diffs" },
  { type: "local-jsx", name: "doctor", description: "Diagnose and verify your Stodex installation and settings" },
  { type: "local-jsx", name: "effort", description: "Set effort level for model usage", argumentHint: "[low|medium|high|max|auto]" },
  { type: "local-jsx", name: "exit", aliases: ["quit"], description: "Exit the REPL" },
  { type: "local-jsx", name: "fast", description: "Toggle fast mode (Opus 4.6 only)", argumentHint: "[on|off]", isHidden: true, availability: ["claude-ai", "console"] },
  { type: "local", name: "files", description: "List all files currently in context" },
  { type: "local", name: "heapdump", description: "Dump the JS heap to ~/Desktop", isHidden: true },
  { type: "local-jsx", name: "help", description: "Show help and available commands" },
  { type: "local-jsx", name: "goal", description: "Set, view, or control the persistent session goal", argumentHint: "[objective|status|pause|resume|continue|complete|clear]" },
  { type: "prompt", name: "loop", description: "Run a prompt or slash command on a recurring interval (defaults to 10m)", argumentHint: "[interval] <prompt>", source: "builtin" },
  { type: "local-jsx", name: "ide", description: "Manage IDE integrations and show status", argumentHint: "[open]" },
  { type: "prompt", name: "init", description: "Initialize a new CLAUDE.md file with codebase documentation", source: "builtin", progressMessage: "analyzing your codebase", contentLength: 0 },
  { type: "local", name: "keybindings", description: "Open or create your keybindings configuration file" },
  { type: "local-jsx", name: "mcp", description: "Manage MCP servers", argumentHint: "[enable|disable [server-name]]" },
  { type: "local-jsx", name: "memory", description: "Edit Stodex memory files" },
  { type: "local-jsx", name: "model", description: "Set the AI model for Stodex", argumentHint: "[model]" },
  { type: "local-jsx", name: "output-style", description: "Deprecated: use /config to change output style", isHidden: true },
  { type: "local-jsx", name: "plugin", aliases: ["plugins", "marketplace"], description: "Manage Stodex plugins" },
  { type: "local", name: "reload-plugins", description: "Activate pending plugin changes in the current session" },
  { type: "local", name: "recap", aliases: ["away", "catchup"], description: "Generate a one-line session recap" },
  { type: "local-jsx", name: "rename", description: "Rename the current conversation", argumentHint: "[name]" },
  { type: "local-jsx", name: "resume", aliases: ["continue"], description: "Resume a previous conversation", argumentHint: "[conversation id or search term]" },
  { type: "local-jsx", name: "session", aliases: ["remote"], description: "Show remote session URL and QR code", isHidden: true, enabled: false },
  { type: "local-jsx", name: "skills", description: "Manage skill modes" },
  { type: "local-jsx", name: "stats", description: "Show your Stodex usage statistics and activity" },
  { type: "local-jsx", name: "status", description: "Show Stodex status including version, model, account, API connectivity, and tool statuses" },
  { type: "prompt", name: "statusline", aliases: [], description: "Set up Stodex's status line UI", source: "builtin", progressMessage: "setting up statusLine", contentLength: 0 },
  { type: "local-jsx", name: "tag", description: "Toggle a searchable tag on the current session", argumentHint: "<tag-name>" },
  { type: "local-jsx", name: "theme", description: "Change the theme" },
  { type: "prompt", name: "review", description: "Review a pull request", source: "builtin", progressMessage: "reviewing pull request", contentLength: 0 },
  { type: "local", name: "rewind", aliases: ["checkpoint"], description: "Restore the code and/or conversation to a previous point", argumentHint: "" },
  { type: "prompt", name: "security-review", description: "Complete a security review of the pending changes on the current branch", source: "builtin", progressMessage: "analyzing code changes for security risks", contentLength: 0, userFacingName: () => "security-review" },
  { type: "local-jsx", name: "terminal-setup", description: "Install Shift+Enter key binding for newlines" },
  { type: "local-jsx", name: "usage", description: "Show plan usage limits", availability: ["claude-ai"] },
  { type: "prompt", name: "insights", description: "Generate a report analyzing your Stodex sessions", source: "builtin", progressMessage: "analyzing your sessions", contentLength: 0 },
  { type: "local", name: "vim", description: "Toggle between Vim and Normal editing modes" },
  { type: "local-jsx", name: "permissions", aliases: ["allowed-tools"], description: "Manage allow & deny tool permission rules" },
  { type: "local-jsx", name: "plan", description: "Enable plan mode or view the current session plan", argumentHint: "[open|<description>]" },
  { type: "local-jsx", name: "hooks", description: "View hook configurations for tool events" },
  { type: "local-jsx", name: "export", description: "Export the current conversation to a file or clipboard", argumentHint: "[filename]" },
  { type: "local-jsx", name: "tasks", aliases: ["bashes"], description: "List and manage background tasks" },
]

export const CLAUDE_COMMANDS = COMMANDS.map((command) => toCommand(command))

export function createClaudeCommandCatalog(handlers: StodexCommandHandler[]): StodexCommand[] {
  const claimed = new Set<StodexCommandHandler>()
  const builtins = COMMANDS.flatMap((command) => {
    const handler = handlers.find((candidate) => candidate.name === command.name && candidate.run)
    if (!handler?.run || command.availability || command.enabled === false) return []
    claimed.add(handler)
    return [toCommand(command, command.name === "model" ? handler.description : undefined)]
  })
  const workflow = handlers.find((handler) => handler.name === "workflow" && handler.run)
  if (workflow) claimed.add(workflow)
  const workflowCommand = workflow?.run
    ? [toCommand({ type: "local-jsx", name: "workflow", description: workflow.description ?? "Open Static and Dynamic Workflows" })]
    : []
  const custom = handlers
    .filter((handler) => handler.source && handler.run && !claimed.has(handler))
    .map(toPromptCommand)
  return [...builtins, ...workflowCommand, ...custom]
}

function toCommand(command: StaticCommand, description = command.description): StodexCommand {
  const base = {
    name: command.name,
    aliases: command.aliases,
    description,
    argumentHint: command.argumentHint,
    isHidden: command.isHidden,
    userFacingName: command.userFacingName,
  }
  if (command.type === "prompt") {
    return {
      ...base,
      type: "prompt",
      source: command.source ?? "builtin",
      progressMessage: command.progressMessage ?? description,
      contentLength: command.contentLength ?? 0,
      getPromptForCommand: async () => [],
    }
  }
  if (command.type === "local") {
    return {
      ...base,
      type: "local",
      supportsNonInteractive: false,
      load: async () => ({ call: async () => ({ type: "skip" }) }),
    }
  }
  return {
    ...base,
    type: "local-jsx",
    load: async () => ({ call: async () => null }),
  }
}

function toPromptCommand(handler: StodexCommandHandler): StodexCommand {
  const source = handler.source === "mcp" ? "mcp" : "projectSettings"
  return {
    type: "prompt",
    name: handler.name,
    aliases: handler.aliases ? [...handler.aliases] : undefined,
    description: handler.description ?? "",
    argumentHint: handler.argumentHint,
    isHidden: handler.isHidden,
    source,
    loadedFrom: handler.source === "command" ? "commands_DEPRECATED" : handler.source === "skill" ? "skills" : handler.source === "mcp" ? "mcp" : undefined,
    kind: handler.source === "workflow" ? "workflow" : undefined,
    argNames: handler.argumentHint ? [handler.argumentHint] : undefined,
    progressMessage: handler.description ?? handler.name,
    contentLength: 0,
    getPromptForCommand: async () => [],
  }
}
