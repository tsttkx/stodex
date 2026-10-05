import { expect, test } from "bun:test"
import { chmod, mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"

test.skipIf(process.platform === "win32")("fish configuration follows XDG_CONFIG_HOME", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "stodex-installer-path-"))
  try {
    const installer = await Bun.file(path.resolve(import.meta.dir, "../../../install")).text()
    const start = installer.indexOf("XDG_CONFIG_HOME=")
    const end = installer.indexOf('if [[ "$no_modify_path"', start)
    expect(start).toBeGreaterThan(0)
    expect(end).toBeGreaterThan(start)
    const harness = path.join(root, "select.sh")
    // Inspect production candidate selection only: no user configuration is read
    // or written even when the unfixed code selects the real HOME directory.
    await Bun.write(
      harness,
      [
        "set -euo pipefail",
        "XDG_CONFIG_HOME=$1",
        "INSTALL_DIR=$2",
        "SHELL=/bin/fish",
        installer.slice(start, end),
        'printf "%s\\n" "${config_files[@]}"',
      ].join("\n"),
    )
    const child = Bun.spawn(["bash", harness, path.join(root, "xdg with spaces"), path.join(root, "bin")], {
      stdout: "pipe",
      stderr: "pipe",
      cwd: root,
    })
    const [code, stdout, stderr] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ])
    expect(code, stderr).toBe(0)
    expect(stdout.trim()).toBe(path.join(root, "xdg with spaces", "fish", "config.fish"))
  } finally {
    if (path.dirname(root) !== path.resolve(tmpdir()) || !path.basename(root).startsWith("stodex-installer-path-"))
      throw new Error(`Unexpected fixture path: ${root}`)
    await rm(root, { recursive: true, force: true })
  }
})

for (const scenario of [
  {
    name: "finds shell configuration in a directory containing spaces",
    config: "config with spaces",
    bin: "bin",
    modify: true,
  },
  {
    name: "quotes literal shell characters in the installed path",
    config: "config",
    bin: "bin with $dollar `literal` and \"quote\" \\slash 'single'",
    modify: true,
  },
  { name: "configures an ordinary installation path once", config: "config", bin: "bin", modify: true },
  { name: "honors no-modify-path", config: "config with spaces", bin: "bin", modify: false },
]) {
  test.skipIf(process.platform === "win32")(scenario.name, async () => {
    const root = await mkdtemp(path.join(tmpdir(), "stodex-installer-path-"))
    try {
      const binary = path.join(root, scenario.bin, "opencode")
      const config = path.join(root, scenario.config, ".zshrc")
      await Bun.write(binary, "#!/bin/sh\nprintf 'fixture command\\n'\n")
      await chmod(binary, 0o755)
      await Bun.write(config, "# fixture shell configuration\n")
      // Run the actual configuration section without installing into the user's HOME.
      // ZDOTDIR and XDG_CONFIG_HOME constrain every candidate to this temporary fixture.
      const installer = await Bun.file(path.resolve(import.meta.dir, "../../../install")).text()
      const start = installer.indexOf("add_to_path() {")
      expect(start).toBeGreaterThan(0)
      await Bun.write(
        path.join(root, "configure.sh"),
        `set -euo pipefail\nINSTALL_DIR=$1\nZDOTDIR=$2\nXDG_CONFIG_HOME=$2\nSHELL=/bin/zsh\nno_modify_path=${!scenario.modify}\nMUTED=\nNC=\nunset GITHUB_ACTIONS\nprint_message() { :; }\n${installer.slice(start)}`,
      )
      for (const attempt of [1, 2]) {
        const configure = Bun.spawn(
          ["bash", path.join(root, "configure.sh"), path.dirname(binary), path.dirname(config)],
          {
            cwd: root,
            stdout: "pipe",
            stderr: "pipe",
          },
        )
        const result = await Promise.all([
          configure.exited,
          new Response(configure.stdout).text(),
          new Response(configure.stderr).text(),
        ])
        expect({ code: result[0], stderr: result[2] }, `attempt ${attempt}: ${result[1]}`).toEqual({
          code: 0,
          stderr: "",
        })
      }
      if (!scenario.modify) {
        expect(await Bun.file(config).text()).toBe("# fixture shell configuration\n")
        return
      }
      expect(await Bun.file(config).text()).toContain("# opencode")
      expect((await Bun.file(config).text()).match(/# opencode/g)).toHaveLength(1)
      const shell = Bun.spawn(["bash", "-c", 'source "$1"; command -v opencode', "fixture", config], {
        cwd: root,
        stdout: "pipe",
        stderr: "pipe",
      })
      const checked = await Promise.all([
        shell.exited,
        new Response(shell.stdout).text(),
        new Response(shell.stderr).text(),
      ])
      expect({ code: checked[0], stderr: checked[2], command: checked[1].trim() }).toEqual({
        code: 0,
        stderr: "",
        command: binary,
      })
    } finally {
      if (path.dirname(root) !== path.resolve(tmpdir()) || !path.basename(root).startsWith("stodex-installer-path-"))
        throw new Error(`Unexpected fixture path: ${root}`)
      await rm(root, { recursive: true, force: true })
    }
  })
}
