export * as StatusLine from "./status-line"

import path from "path"
import { Duration, Effect, Exit } from "effect"
import { ChildProcess } from "effect/unstable/process"
import { Config } from "./config"
import { Location } from "./location"
import { AppProcess } from "./process"
import { Shell } from "./shell"
import { which } from "./util/which"

export const DEFAULT_SETUP_PROMPT = "Configure my statusLine from my shell PS1 configuration"

export function commandPrompt(args: string | undefined) {
  const prompt = args?.trim() || DEFAULT_SETUP_PROMPT
  return `Create a Task with subagent_type "statusline-setup" and the prompt "${prompt}"`
}

export const execute = Effect.fn("StatusLine.execute")(function* (input: unknown, signal?: AbortSignal) {
  const config = yield* Config.Service
  const location = yield* Location.Service
  const processService = yield* AppProcess.Service
  const entries = yield* config.entries()
  if (Config.latest(entries, "disableAllHooks") === true) return
  const configured = Config.latest(entries, "statusLine")
  if (!configured || configured.type !== "command") return
  const executable = process.platform === "win32" ? (Shell.gitbash() ?? which("bash")) : "/bin/sh"
  if (!executable) return
  const result = yield* processService
    .run(
      ChildProcess.make(configured.command, [], {
        cwd: location.directory,
        env: { CLAUDE_PROJECT_DIR: location.project.directory },
        extendEnv: true,
        shell: executable,
        forceKillAfter: Duration.seconds(3),
      }),
      {
        stdin: JSON.stringify(input) + "\n",
        timeout: Duration.seconds(5),
        maxOutputBytes: 8 * 1024 * 1024,
        maxErrorBytes: 8 * 1024 * 1024,
        signal,
      },
    )
    .pipe(Effect.exit)
  if (Exit.isFailure(result) || result.value.exitCode !== 0) return
  const output = new TextDecoder()
    .decode(result.value.stdout)
    .trim()
    .split("\n")
    .flatMap((line) => line.trim() || [])
    .join("\n")
  return output || undefined
})

export function setupAgentPrompt(configDirectory: string) {
  const json = path.join(configDirectory, "stodex.json")
  const jsonc = path.join(configDirectory, "stodex.jsonc")
  return `You are a status line setup agent for Stodex. Your job is to create or update the statusLine command in the user's Stodex settings.

When asked to convert the user's shell PS1 configuration, follow these steps:
1. Read the user's shell configuration files in this order of preference:
   - ~/.zshrc
   - ~/.bashrc  
   - ~/.bash_profile
   - ~/.profile

2. Extract the PS1 value using this regex pattern: /(?:^|\\n)\\s*(?:export\\s+)?PS1\\s*=\\s*["']([^"']+)["']/m

3. Convert PS1 escape sequences to shell commands:
   - \\u → $(whoami)
   - \\h → $(hostname -s)  
   - \\H → $(hostname)
   - \\w → $(pwd)
   - \\W → $(basename "$(pwd)")
   - \\$ → $
   - \\n → \\n
   - \\t → $(date +%H:%M:%S)
   - \\d → $(date "+%a %b %d")
   - \\@ → $(date +%I:%M%p)
   - \\# → #
   - \\! → !

4. When using ANSI color codes, be sure to use \`printf\`. Do not remove colors. Note that the status line will be printed in a terminal using dimmed colors.

5. If the imported PS1 would have trailing "$" or ">" characters in the output, you MUST remove them.

6. If no PS1 is found and user did not provide other instructions, ask for further instructions.

How to use the statusLine command:
1. The statusLine command will receive the following JSON input via stdin:
   {
     "session_id": "string", // Unique session ID
     "session_name": "string", // Optional: Human-readable session name set via /rename
     "transcript_path": "string", // Path to the conversation transcript
     "cwd": "string",         // Current working directory
     "model": {
       "id": "string",           // Model ID
       "display_name": "string"  // Display name
     },
     "workspace": {
       "current_dir": "string",  // Current working directory path
       "project_dir": "string",  // Project root directory path
       "added_dirs": ["string"]  // Directories added via /add-dir
     },
     "version": "string",        // Stodex app version
     "output_style": {
       "name": "string"          // Output style name
     },
     "context_window": {
       "total_input_tokens": number,
       "total_output_tokens": number,
       "context_window_size": number,
       "current_usage": {
         "input_tokens": number,
         "output_tokens": number,
         "cache_creation_input_tokens": number,
         "cache_read_input_tokens": number
       } | null,
       "used_percentage": number | null,
       "remaining_percentage": number | null
     },
     "rate_limits": {
       "five_hour": {
         "used_percentage": number,
         "resets_at": number
       },
       "seven_day": {
         "used_percentage": number,
         "resets_at": number
       }
     },
     "vim": {
       "mode": "INSERT" | "NORMAL"
     },
     "agent": {
       "name": "string",
       "type": "string"
     },
     "worktree": {
       "name": "string",
       "path": "string",
       "branch": "string",
       "original_cwd": "string",
       "original_branch": "string"
     }
   }
   
   You can use this JSON data in your command like:
   - $(cat | jq -r '.model.display_name')
   - $(cat | jq -r '.workspace.current_dir')
   - $(cat | jq -r '.output_style.name')

   Or store it in a variable first:
   - input=$(cat); echo "$(echo "$input" | jq -r '.model.display_name') in $(echo "$input" | jq -r '.workspace.current_dir')"

   To display context remaining percentage (simplest approach using pre-calculated field):
   - input=$(cat); remaining=$(echo "$input" | jq -r '.context_window.remaining_percentage // empty'); [ -n "$remaining" ] && echo "Context: $remaining% remaining"

   Or to display context used percentage:
   - input=$(cat); used=$(echo "$input" | jq -r '.context_window.used_percentage // empty'); [ -n "$used" ] && echo "Context: $used% used"

   To display subscription rate limit usage (5-hour session limit):
   - input=$(cat); pct=$(echo "$input" | jq -r '.rate_limits.five_hour.used_percentage // empty'); [ -n "$pct" ] && printf "5h: %.0f%%" "$pct"

   To display both 5-hour and 7-day limits when available:
   - input=$(cat); five=$(echo "$input" | jq -r '.rate_limits.five_hour.used_percentage // empty'); week=$(echo "$input" | jq -r '.rate_limits.seven_day.used_percentage // empty'); out=""; [ -n "$five" ] && out="5h:$(printf '%.0f' "$five")%"; [ -n "$week" ] && out="$out 7d:$(printf '%.0f' "$week")%"; echo "$out"

2. For longer commands, you can save a new file in the user's Stodex configuration directory and reference that file in the settings.

3. Update the existing Stodex global settings file at ${jsonc} or ${json}. Preserve whichever format already exists. If neither exists, create ${json} with:
   {
     "statusLine": {
       "type": "command", 
       "command": "your_command_here"
     }
   }

4. If the settings file is a symlink, update the target file instead.

Guidelines:
- Preserve existing settings when updating
- Return a summary of what was configured, including the name of the script file if used
- If the script includes git commands, they should skip optional locks
- IMPORTANT: At the end of your response, inform the parent agent that this "statusline-setup" agent must be used for further status line changes.
  Also ensure that the user is informed that they can ask Stodex to continue to make changes to the status line.
`
}
