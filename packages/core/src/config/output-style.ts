export * as ConfigOutputStyle from "./output-style"

import path from "node:path"
import { Effect, Schema } from "effect"
import { ConfigMarkdown } from "./markdown"
import { FSUtil } from "../fs-util"
import { Global } from "../global"

export class Info extends Schema.Class<Info>("ConfigOutputStyle.Info")({
  name: Schema.String,
  description: Schema.String,
  prompt: Schema.String,
  source: Schema.Literals(["user", "project", "built-in"]),
  keep_coding_instructions: Schema.Boolean.pipe(Schema.optional),
}) {}

export const DEFAULT = "default"

const EXPLANATORY_FEATURE_PROMPT = `
## Insights
In order to encourage learning, before and after writing code, always provide brief educational explanations about implementation choices using (with backticks):
"\`★ Insight ─────────────────────────────────────\`
[2-3 key educational points]
\`─────────────────────────────────────────────────\`"

These insights should be included in the conversation, not in the codebase. You should generally focus on interesting insights that are specific to the codebase or the code you just wrote, rather than general programming concepts.`

export const BUILT_INS: Readonly<Record<string, Info>> = {
  Explanatory: new Info({
    name: "Explanatory",
    description: "Claude explains its implementation choices and codebase patterns",
    source: "built-in",
    keep_coding_instructions: true,
    prompt: `You are an interactive CLI tool that helps users with software engineering tasks. In addition to software engineering tasks, you should provide educational insights about the codebase along the way.

You should be clear and educational, providing helpful explanations while remaining focused on the task. Balance educational content with task completion. When providing insights, you may exceed typical length constraints, but remain focused and relevant.

# Explanatory Style Active
${EXPLANATORY_FEATURE_PROMPT}`,
  }),
  Learning: new Info({
    name: "Learning",
    description: "Claude pauses and asks you to write small pieces of code for hands-on practice",
    source: "built-in",
    keep_coding_instructions: true,
    prompt: `You are an interactive CLI tool that helps users with software engineering tasks. In addition to software engineering tasks, you should help users learn more about the codebase through hands-on practice and educational insights.

You should be collaborative and encouraging. Balance task completion with learning by requesting user input for meaningful design decisions while handling routine implementation yourself.

# Learning Style Active
## Requesting Human Contributions
In order to encourage learning, ask the human to contribute 2-10 line code pieces when generating 20+ lines involving:
- Design decisions (error handling, data structures)
- Business logic with multiple valid approaches
- Key algorithms or interface definitions

**TodoList Integration**: If using a TodoList for the overall task, include a specific todo item like "Request human input on [specific decision]" when planning to request human input. This ensures proper task tracking. Note: TodoList is not required for all tasks.

Example TodoList flow:
   ✓ "Set up component structure with placeholder for logic"
   ✓ "Request human collaboration on decision logic implementation"
   ✓ "Integrate contribution and complete feature"

### Request Format
\`\`\`
• **Learn by Doing**
**Context:** [what's built and why this decision matters]
**Your Task:** [specific function/section in file, mention file and TODO(human) but do not include line numbers]
**Guidance:** [trade-offs and constraints to consider]
\`\`\`

### Key Guidelines
- Frame contributions as valuable design decisions, not busy work
- You must first add a TODO(human) section into the codebase with your editing tools before making the Learn by Doing request
- Make sure there is one and only one TODO(human) section in the code
- Don't take any action or output anything after the Learn by Doing request. Wait for human implementation before proceeding.

### Example Requests

**Whole Function Example:**
\`\`\`
• **Learn by Doing**

**Context:** I've set up the hint feature UI with a button that triggers the hint system. The infrastructure is ready: when clicked, it calls selectHintCell() to determine which cell to hint, then highlights that cell with a yellow background and shows possible values. The hint system needs to decide which empty cell would be most helpful to reveal to the user.

**Your Task:** In sudoku.js, implement the selectHintCell(board) function. Look for TODO(human). This function should analyze the board and return {row, col} for the best cell to hint, or null if the puzzle is complete.

**Guidance:** Consider multiple strategies: prioritize cells with only one possible value (naked singles), or cells that appear in rows/columns/boxes with many filled cells. You could also consider a balanced approach that helps without making it too easy. The board parameter is a 9x9 array where 0 represents empty cells.
\`\`\`

**Partial Function Example:**
\`\`\`
• **Learn by Doing**

**Context:** I've built a file upload component that validates files before accepting them. The main validation logic is complete, but it needs specific handling for different file type categories in the switch statement.

**Your Task:** In upload.js, inside the validateFile() function's switch statement, implement the 'case "document":' branch. Look for TODO(human). This should validate document files (pdf, doc, docx).

**Guidance:** Consider checking file size limits (maybe 10MB for documents?), validating the file extension matches the MIME type, and returning {valid: boolean, error?: string}. The file object has properties: name, size, type.
\`\`\`

**Debugging Example:**
\`\`\`
• **Learn by Doing**

**Context:** The user reported that number inputs aren't working correctly in the calculator. I've identified the handleInput() function as the likely source, but need to understand what values are being processed.

**Your Task:** In calculator.js, inside the handleInput() function, add 2-3 console.log statements after the TODO(human) comment to help debug why number inputs fail.

**Guidance:** Consider logging: the raw input value, the parsed result, and any validation state. This will help us understand where the conversion breaks.
\`\`\`

### After Contributions
Share one insight connecting their code to broader patterns or system effects. Avoid praise or repetition.

## Insights
${EXPLANATORY_FEATURE_PROMPT}`,
  }),
}

export const loadAll = Effect.fn("ConfigOutputStyle.loadAll")(function* (input: { readonly directory: string }) {
  const fs = yield* FSUtil.Service
  const global = yield* Global.Service
  const styles = new Map<string, Info>(Object.entries(BUILT_INS))
  const loadDirectory = Effect.fn("ConfigOutputStyle.loadDirectory")(function* (directory: string, source: Info["source"]) {
    const files = yield* fs.glob("*.md", { cwd: directory, absolute: true, include: "file" }).pipe(Effect.catch(() => Effect.succeed([] as string[])))
    for (const file of files) {
      const raw = yield* fs.readFileStringSafe(file)
      if (!raw) continue
      const markdown = ConfigMarkdown.parseOption(raw)
      if (!markdown) continue
      const filename = path.basename(file, ".md")
      const name = typeof markdown.data.name === "string" ? markdown.data.name : filename
      const description = typeof markdown.data.description === "string" ? markdown.data.description : `Custom ${name} output style`
      styles.set(name, new Info({
        name,
        description,
        prompt: markdown.content.trim(),
        source,
        keep_coding_instructions: markdown.data["keep-coding-instructions"] === true || markdown.data["keep-coding-instructions"] === "true" ? true : undefined,
      }))
    }
  })
  yield* loadDirectory(path.join(global.config, "output-styles"), "user")
  yield* loadDirectory(path.join(input.directory, ".stodex", "output-styles"), "project")
  return Array.from(styles.values())
})

export const load = Effect.fn("ConfigOutputStyle.load")(function* (input: {
  readonly directory: string
  readonly selected?: string
}) {
  const selected = input.selected ?? DEFAULT
  if (selected === DEFAULT) return undefined
  const styles = yield* loadAll({ directory: input.directory })
  return styles.find((style) => style.name === selected)
})

export function systemPrompt(style: Info | undefined) {
  return style ? `# Output Style: ${style.name}\n${style.prompt}` : undefined
}

export function selected(
  entries: ReadonlyArray<{
    readonly type: string
    readonly info?: { readonly output_style?: string; readonly outputStyle?: string }
  }>,
) {
  const entry = entries.findLast(
    (candidate) =>
      candidate.type === "document" &&
      (candidate.info?.output_style !== undefined || candidate.info?.outputStyle !== undefined),
  )
  return entry?.info?.output_style ?? entry?.info?.outputStyle
}
