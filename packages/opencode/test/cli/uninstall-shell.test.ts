import { expect } from "bun:test"
import { chmod, copyFile } from "node:fs/promises"
import path from "node:path"
import { Effect } from "effect"
import { FSUtil } from "@opencode-ai/core/fs-util"
import { PathContainment } from "@opencode-ai/core/util/path-containment"
import { cliIt, isolatedEnv } from "../lib/cli-process"

for (const input of [
  {
    name: "mixed Bash PATH",
    shell: "bash",
    file: ".bashrc",
    content: '# opencode\nexport PATH="$HOME/.stodex/bin:/custom/bin:$PATH"\n',
    manual: true,
  },
  {
    name: "mixed Fish PATH",
    shell: "fish",
    file: ".config/fish/config.fish",
    content: '# opencode\nfish_add_path "$HOME/.stodex/bin" "/custom/bin"\n',
    manual: true,
  },
  {
    name: "unrelated Fish command following the marker",
    shell: "fish",
    file: ".config/fish/config.fish",
    content: '# opencode\nfish_add_path "/custom/bin"\n\n\n',
  },
  {
    name: "standalone Bash PATH with Unicode and CRLF",
    shell: "bash",
    file: ".bashrc",
    content: '# 配置\r\nalias ll="ls -l"\r\n\r\n# opencode\r\nexport PATH="$HOME/.stodex/bin:$PATH"\r\n\r\n',
    expected: '# 配置\r\nalias ll="ls -l"\r\n\r\n\r\n',
  },
  {
    name: "standalone Fish installer PATH",
    shell: "fish",
    file: ".config/fish/config.fish",
    content: '# 配置\n\n# opencode\nfish_add_path "$HOME/.stodex/bin"\n\n',
    expected: "# 配置\n\n\n",
  },
  {
    name: "Bash conditional body",
    shell: "bash",
    file: ".bashrc",
    content: 'if true; then\n# opencode\nexport PATH="$HOME/.stodex/bin:$PATH"\nfi\n',
    manual: true,
  },
  {
    name: "Bash heredoc data",
    shell: "bash",
    file: ".bashrc",
    content: "cat <<'END'\n# opencode\nexport PATH=\"$HOME/.stodex/bin:$PATH\"\nEND\n",
    manual: true,
  },
  {
    name: "Bash multiline string data",
    shell: "bash",
    file: ".bashrc",
    content: 'export NOTE="\n# opencode\nexport PATH=$HOME/.stodex/bin:$PATH\n"\n',
    manual: true,
  },
  {
    name: "Fish multiline string data",
    shell: "fish",
    file: ".config/fish/config.fish",
    content: 'set NOTE "\n# opencode\nfish_add_path $HOME/.stodex/bin\n"\n',
    manual: true,
  },
  {
    name: "Fish function body",
    shell: "fish",
    file: ".config/fish/config.fish",
    content: 'function configure_path\n# opencode\nfish_add_path "$HOME/.stodex/bin"\nend\n',
    manual: true,
  },
  {
    name: "Bash compound statement",
    shell: "bash",
    file: ".bashrc",
    content: '# opencode\nexport PATH="$HOME/.stodex/bin:$PATH"; echo custom\n',
    manual: true,
  },
  {
    name: "heredoc delimiter matching the installer marker",
    shell: "bash",
    file: ".bashrc",
    content: "cat <<'# opencode'\ncustom\n# opencode\nexport PATH=\"$HOME/.stodex/bin:$PATH\"\n",
    expected: "cat <<'# opencode'\ncustom\n# opencode\n",
  },
  {
    name: "absolute Bash installer PATH",
    shell: "bash",
    file: ".bashrc",
    content: (home: string) => `# opencode\nexport PATH="${home.replaceAll("\\", "/")}/.stodex/bin:$PATH"\n`,
    expected: "",
  },
  {
    name: "absolute Fish installer PATH",
    shell: "fish",
    file: ".config/fish/config.fish",
    content: (home: string) => `# opencode\nfish_add_path "${home.replaceAll("\\", "/")}/.stodex/bin"\n`,
    expected: "",
  },
  {
    name: "shared local bin PATH",
    shell: "bash",
    file: ".bashrc",
    content: '# opencode\nexport PATH="$HOME/.local/bin:$PATH"\n',
  },
  {
    name: "top-level installer PATH beside a custom conditional",
    shell: "bash",
    file: ".bashrc",
    content:
      'if true; then\nexport PATH="$HOME/.stodex/bin:$PATH"\nfi\n# opencode\nexport PATH="$HOME/.stodex/bin:$PATH"\n',
    expected: 'if true; then\nexport PATH="$HOME/.stodex/bin:$PATH"\nfi\n',
    manual: true,
  },
  {
    name: "config exceeding parser bounds",
    shell: "bash",
    file: ".bashrc",
    content: `${"# custom configuration\n".repeat(500)}# opencode\nexport PATH="$HOME/.stodex/bin:$PATH"\n`,
    manual: true,
  },
  {
    name: "malformed multiline string",
    shell: "bash",
    file: ".bashrc",
    content: 'export NOTE="\n# opencode\nexport PATH=$HOME/.stodex/bin:$PATH\n',
    manual: true,
  },
  {
    name: "dry run",
    shell: "bash",
    file: ".bashrc",
    content: '# opencode\nexport PATH="$HOME/.stodex/bin:$PATH"\n',
    dryRun: true,
  },
]) {
  cliIt.live(
    `uninstall shell cleanup handles ${input.name}`,
    ({ home }) =>
      Effect.gen(function* () {
        const fs = yield* FSUtil.Service
        const binary = path.join(home, ".stodex/bin", path.basename(process.execPath))
        yield* fs.ensureDir(path.dirname(binary))
        yield* Effect.promise(async () => {
          await copyFile(process.execPath, binary)
          await chmod(binary, 0o755)
        })
        yield* fs.ensureDir(path.join(home, "tmp"))
        const config = yield* Effect.promise(() => Bun.file(path.join(home, "stodex.json")).text())
        const env = {
          ...process.env,
          ...isolatedEnv(home, config),
          USERPROFILE: home,
          STODEX_CONFIG_DIR: path.join(home, ".config/stodex"),
          OPENCODE_CONFIG_DIR: path.join(home, ".config/stodex"),
          TMP: path.join(home, "tmp"),
          TEMP: path.join(home, "tmp"),
          TMPDIR: path.join(home, "tmp"),
          SHELL: input.shell,
        }
        const run = (args: string[]) =>
          Effect.gen(function* () {
            const child = yield* Effect.acquireRelease(
              Effect.sync(() =>
                Bun.spawn([binary, "run", "--conditions=browser", ...args], {
                  cwd: home,
                  env,
                  stdin: "ignore",
                  stdout: "pipe",
                  stderr: "pipe",
                  timeout: 30_000,
                }),
              ),
              (child) =>
                Effect.promise(async () => {
                  child.kill()
                  await child.exited
                }),
            )
            const result = yield* Effect.promise(() =>
              Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]),
            )
            expect(result[0], result[1] + result[2]).toBe(0)
            return result[1]
          })
        const preflight = path.join(home, "paths.ts")
        yield* fs.writeFileString(
          preflight,
          `
      import { Global } from ${JSON.stringify(path.resolve(import.meta.dir, "../../../core/src/global.ts").replaceAll("\\", "/"))}
      import os from "node:os"
      console.log(JSON.stringify({...Global.make(), shellHome: os.homedir(), executable: process.execPath}))
    `,
        )
        const paths: Record<string, unknown> = JSON.parse(yield* run([preflight]))
        expect(Object.keys(paths)).toContain("shellHome")
        expect(Object.keys(paths)).toContain("cache")
        expect(Object.keys(paths)).toContain("state")
        // Verify every runtime target before invoking the real uninstall handler.
        for (const target of Object.values(paths)) {
          expect(typeof target === "string" && PathContainment.contains(home, target), String(target)).toBe(true)
        }
        const content = typeof input.content === "string" ? input.content : input.content(home)
        yield* fs.writeWithDirs(path.join(home, input.file), content)
        const before = yield* Effect.promise(() => Bun.file(path.join(home, input.file)).stat())
        const output = yield* run([
          path.resolve(import.meta.dir, "../../src/index.ts"),
          "uninstall",
          "--force",
          "--keep-data",
          "--keep-config",
          ...("dryRun" in input && input.dryRun ? ["--dry-run"] : []),
        ])
        expect(output).toContain("Installation method: curl")
        expect(yield* fs.readFileString(path.join(home, input.file))).toBe(input.expected ?? content)
        if (input.expected === undefined) {
          const after = yield* Effect.promise(() => Bun.file(path.join(home, input.file)).stat())
          expect(after.mtimeMs).toBe(before.mtimeMs)
        }
        if (input.manual) expect(output).toContain("Remove only the Stodex path manually")
        if (input.dryRun) expect(output).toContain("Dry run - no changes made")
      }),
    60_000,
  )
}
