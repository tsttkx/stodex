export const state = {
  directory: "",
  output: "",
  writes: [] as string[],
}

export const os = { tmpdir: () => state.directory }

// Maintenance script tests replace only the shell/editor and temporary-directory boundaries.
export function $(strings: TemplateStringsArray, ...values: string[]) {
  const command = {
    cwd(_directory: string) {
      return command
    },
    async text() {
      return state.output
    },
    // Bun shell commands are deliberately thenable, including when no text() is requested.
    // eslint-disable-next-line unicorn/no-thenable
    then(resolve: (value: void) => unknown, reject: (error: unknown) => unknown) {
      const run = async () => {
        if (strings[0] === "vim ") return
        if (strings[0] === "bun sst secret load ") {
          state.writes.push(await Bun.file(values[0]).text())
          return
        }
        if (strings[0] === "bun sst secret set ZEN_LIMITS ") {
          state.writes.push(values[0])
          return
        }
        throw new Error("Unexpected maintenance command")
      }
      return run().then(resolve, reject)
    },
  }
  return command
}
