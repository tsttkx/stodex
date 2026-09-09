export * as ToolGuidance from "./tool-guidance"

export const heading = "# Available tool guidance"

/** Claude's getUsingYourToolsSection, adapted to the effective Stodex tool catalog. */
export function render(tools: ReadonlyArray<{ readonly name: string }>, deferred = false) {
  const names = new Set(tools.map((tool) => tool.name))
  const items = [
    names.has("read") ? "To read files, use read." : undefined,
    names.has("glob") ? "To search for files, use glob." : undefined,
    names.has("grep") ? "To search file contents, use grep." : undefined,
    names.has("edit") ? "To replace specific text in a file, use edit." : undefined,
    names.has("write") ? "To create files, use write." : undefined,
    names.has("bash")
      ? "Prefer the dedicated tools above for their supported operations. Reserve bash for system commands and terminal operations that require shell execution."
      : undefined,
    // Both the legacy todos and native TaskCreate list feed the session checklist.
    names.has("todowrite")
      ? "Break down and manage non-trivial multi-step work with todowrite so the user can track progress. Use it when the user requests a todo list or gives several tasks. Mark the current task in_progress before working on it and mark each completed task immediately; do not batch completions. Maintain the list through the tool instead of only printing a Markdown checklist. Skip tracking for trivial one-step tasks and purely informational replies."
      : names.has("TaskCreate") && names.has("TaskUpdate")
        ? "Break down and manage multi-step work with TaskCreate and TaskUpdate. Use them when the user requests a todo list or gives several tasks. Maintain the actual task list through these tools instead of substituting a Markdown checklist in your reply. Mark each task as completed as soon as it is done; do not batch completions. Skip tracking for trivial one-step tasks."
        : undefined,
    names.has("question")
      ? "Use question when you need missing information or a user decision to proceed. Investigate what you can first; do not ask about routine implementation choices."
      : undefined,
    deferred && names.has("ToolSearch")
      ? "Some available tools are deferred. Use ToolSearch to load their definitions before calling them, including the task management tools when needed."
      : undefined,
  ].filter((item) => item !== undefined)
  if (items.length === 0) return
  return [heading, ...items.map((item) => `- ${item}`)].join("\n")
}
