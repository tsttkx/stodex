export * as SessionMemoryPrompt from "./session-memory-prompt"

import { join } from "node:path"
import { Token } from "../../util/token"
import { CompactionPrompt } from "../compaction-prompt"

const MAX_SECTION_LENGTH = 2_000
const MAX_TOTAL_SESSION_MEMORY_TOKENS = 12_000

export const DEFAULT_TEMPLATE = `
# Session Title
_A short and distinctive 5-10 word descriptive title for the session. Super info dense, no filler_

# Current State
_What is actively being worked on right now? Pending tasks not yet completed. Immediate next steps._

# Task specification
_What did the user ask to build? Any design decisions or other explanatory context_

# Files and Functions
_What are the important files? In short, what do they contain and why are they relevant?_

# Workflow
_What bash commands are usually run and in what order? How to interpret their output if not obvious?_

# Errors & Corrections
_Errors encountered and how they were fixed. What did the user correct? What approaches failed and should not be tried again?_

# Codebase and System Documentation
_What are the important system components? How do they work/fit together?_

# Learnings
_What has worked well? What has not? What to avoid? Do not duplicate items from other sections_

# Key results
_If the user asked a specific output such as an answer to a question, a table, or other document, repeat the exact result here_

# Worklog
_Step by step, what was attempted, done? Very terse summary for each step_
`

const defaultUpdatePrompt = () => `IMPORTANT: This message and these instructions are NOT part of the actual user conversation. Do NOT include any references to "note-taking", "session notes extraction", or these update instructions in the notes content.

Based on the user conversation above (EXCLUDING this note-taking instruction message as well as system prompt, claude.md entries, or any past session summaries), update the session notes file.

The file {{notesPath}} has already been read for you. Here are its current contents:
<current_notes_content>
{{currentNotes}}
</current_notes_content>

Your ONLY task is to use the Edit tool to update the notes file, then stop. You can make multiple edits (update every section as needed) - make all Edit tool calls in parallel in a single message. Do not call any other tools.

CRITICAL RULES FOR EDITING:
- The file must maintain its exact structure with all sections, headers, and italic descriptions intact
-- NEVER modify, delete, or add section headers (the lines starting with '#' like # Task specification)
-- NEVER modify or delete the italic _section description_ lines (these are the lines in italics immediately following each header - they start and end with underscores)
-- The italic _section descriptions_ are TEMPLATE INSTRUCTIONS that must be preserved exactly as-is - they guide what content belongs in each section
-- ONLY update the actual content that appears BELOW the italic _section descriptions_ within each existing section
-- Do NOT add any new sections, summaries, or information outside the existing structure
- Do NOT reference this note-taking process or instructions anywhere in the notes
- It's OK to skip updating a section if there are no substantial new insights to add. Do not add filler content like "No info yet", just leave sections blank/unedited if appropriate.
- Write DETAILED, INFO-DENSE content for each section - include specifics like file paths, function names, error messages, exact commands, technical details, etc.
- For "Key results", include the complete, exact output the user requested (e.g., full table, full answer, etc.)
- Do not include information that's already in the CLAUDE.md files included in the context
- Keep each section under ~${MAX_SECTION_LENGTH} tokens/words - if a section is approaching this limit, condense it by cycling out less important details while preserving the most critical information
- Focus on actionable, specific information that would help someone understand or recreate the work discussed in the conversation
- IMPORTANT: Always update "Current State" to reflect the most recent work - this is critical for continuity after compaction
- When the user's task changes, update "Task specification" and replace obsolete requirements. It must agree with "Current State" and the latest user instructions.
- Copy oldString exactly from the supplied notes, including whitespace. An unsuccessful edit means the update is incomplete; never treat updates to other sections as a replacement for the failed edit.
- Use the smallest unique oldString covering each changed passage. Do not resend the entire notes file or unchanged sections as tool arguments. Keep independent edits in one batch; any failed edit ends this update and the draft will be discarded.

Use the Edit tool with path: {{notesPath}}

STRUCTURE PRESERVATION REMINDER:
Each section has TWO parts that must be preserved exactly as they appear in the current file:
1. The section header (line starting with #)
2. The italic description line (the _italicized text_ immediately after the header - this is a template instruction)

You ONLY update the actual content that comes AFTER these two preserved lines. The italic description lines starting and ending with underscores are part of the template structure, NOT content to be edited or removed.

REMEMBER: Use the Edit tool in parallel and stop. Do not continue after the edits. Only include insights from the actual user conversation, never from these note-taking instructions. Do not delete or change section headers or italic _section descriptions_.`

export async function template(configDirectory: string) {
  return Bun.file(join(configDirectory, "session-memory", "config", "template.md"))
    .text()
    .catch(() => DEFAULT_TEMPLATE)
}

async function updateTemplate(configDirectory: string) {
  return Bun.file(join(configDirectory, "session-memory", "config", "prompt.md"))
    .text()
    .catch(defaultUpdatePrompt)
}

export async function empty(content: string, configDirectory: string) {
  return content.trim() === (await template(configDirectory)).trim()
}

export async function build(input: { readonly currentNotes: string; readonly notesPath: string; readonly configDirectory: string }) {
  const sections: Record<string, number> = {}
  const lines = input.currentNotes.split("\n")
  let currentSection = ""
  let currentContent: string[] = []
  for (const line of lines) {
    if (!line.startsWith("# ")) {
      currentContent.push(line)
      continue
    }
    if (currentSection && currentContent.length > 0)
      sections[currentSection] = Token.estimate(currentContent.join("\n").trim())
    currentSection = line
    currentContent = []
  }
  if (currentSection && currentContent.length > 0)
    sections[currentSection] = Token.estimate(currentContent.join("\n").trim())

  const totalTokens = Token.estimate(input.currentNotes)
  const overBudget = totalTokens > MAX_TOTAL_SESSION_MEMORY_TOKENS
  const oversized = Object.entries(sections)
    .filter(([, tokens]) => tokens > MAX_SECTION_LENGTH)
    .toSorted(([, left], [, right]) => right - left)
    .map(([section, tokens]) => `- "${section}" is ~${tokens} tokens (limit: ${MAX_SECTION_LENGTH})`)
  const reminders = [
    ...(overBudget
      ? [
          `\n\nCRITICAL: The session memory file is currently ~${totalTokens} tokens, which exceeds the maximum of ${MAX_TOTAL_SESSION_MEMORY_TOKENS} tokens. You MUST condense the file to fit within this budget. Aggressively shorten oversized sections by removing less important details, merging related items, and summarizing older entries. Prioritize keeping "Current State" and "Errors & Corrections" accurate and detailed.`,
        ]
      : []),
    ...(oversized.length > 0
      ? [
          `\n\n${overBudget ? "Oversized sections to condense" : "IMPORTANT: The following sections exceed the per-section limit and MUST be condensed"}:\n${oversized.join("\n")}`,
        ]
      : []),
  ].join("")
  const variables = { currentNotes: input.currentNotes, notesPath: input.notesPath }
  return (
    (await updateTemplate(input.configDirectory)).replace(/\{\{(\w+)\}\}/g, (match, key: string) =>
      Object.prototype.hasOwnProperty.call(variables, key) ? variables[key as keyof typeof variables] : match,
    ) + reminders + "\n\n" + CompactionPrompt.USER_CONSTRAINTS_INSTRUCTION
  )
}

export function truncateForCompact(content: string) {
  const output: string[] = []
  const maxCharsPerSection = MAX_SECTION_LENGTH * 4
  let section: string[] = []
  let header = ""
  let wasTruncated = false
  const flush = () => {
    if (!header) {
      output.push(...section)
      return
    }
    if (section.join("\n").length <= maxCharsPerSection) {
      output.push(header, ...section)
      return
    }
    output.push(header)
    let characters = 0
    for (const line of section) {
      if (characters + line.length + 1 > maxCharsPerSection) break
      output.push(line)
      characters += line.length + 1
    }
    output.push("\n[... section truncated for length ...]")
    wasTruncated = true
  }
  for (const line of content.split("\n")) {
    if (!line.startsWith("# ")) {
      section.push(line)
      continue
    }
    flush()
    header = line
    section = []
  }
  flush()
  return { truncatedContent: output.join("\n"), wasTruncated }
}
