import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { Schema } from "effect"
import { ShellPrompt } from "./prompt"

export type Input = Omit<ShellPrompt.Parameters, "command"> & { command?: string; python?: string }

export const Parameters = Schema.Struct({
  ...ShellPrompt.Parameters.fields,
  command: Schema.optional(ShellPrompt.Parameters.fields.command),
  python: Schema.optional(Schema.String).annotate({
    description:
      "Raw Python 3 source for a Static Worker/Reviewer verification. Use actual newlines, without shell quoting or an outer python -c command. Specify exactly one of python or command.",
  }),
})

export function resolve(input: Input, role?: string): ShellPrompt.Parameters {
  assert.ok(
    (typeof input.command === "string") !== (typeof input.python === "string"),
    "Specify exactly one of command or python",
  )
  if (input.python === undefined) return { command: input.command!, timeout: input.timeout, workdir: input.workdir }
  assert.ok(
    role === "worker" || role === "reviewer",
    "Python source input is enabled only for Static Worker/Reviewer sessions",
  )
  return { command: pythonScriptCommand(input.python), timeout: input.timeout, workdir: input.workdir }
}

// The command still goes through the original Bash permission, cwd, timeout,
// process and evidence boundaries. This does not repair or sanitize Python.
export function pythonScriptCommand(source: string) {
  assert.ok(source.length > 0 && Buffer.byteLength(source) <= 64 * 1024)
  assert.ok(!source.includes("\0"), "Python source contains a NUL byte")
  const delimiter = "STODEX_PY_" + createHash("sha256").update(source).digest("hex")
  assert.ok(!source.split(/\r?\n/).includes(delimiter), "Here-document delimiter collides with source")
  return `python3 - <<'${delimiter}'\n${source}${source.endsWith("\n") ? "" : "\n"}${delimiter}`
}

export * as ScriptShell from "./script"
