import { expect, test } from "bun:test"
import { copyFile, mkdir, mkdtemp, rm } from "node:fs/promises"
import path from "node:path"
import { link, osc, OSC, parseOSC, tabStatus } from "../src/core/termio/osc"

test.each(["\x07", "\x1b\\", "\x9c", "\x18", "\x1a", "\x1b]52;c;YQ==\x07"])(
  "OSC data cannot inject terminal control %j",
  (control) => {
    for (const sequence of [
      osc(OSC.SET_TITLE, `hello${control}世界`),
      link(`https://example.com/${control}`),
      tabStatus({ status: `running${control}` }),
    ]) {
      const content = sequence.slice(2).replace(/(?:\x07|\x1b\\)$/, "")
      expect(content).not.toMatch(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/)
    }
  },
)

test.each(["8junk", "2.5", "0x8", " 2", "+2"])(
  "malformed OSC command %s is not interpreted as a valid command",
  (command) => {
    expect(parseOSC(`${command};name;https://example.com`)).toHaveProperty("type", "unknown")
  },
)

test("valid OSC title, links and escaped tab status keep their payloads", () => {
  expect(parseOSC("2;Hello 世界")).toEqual({ type: "title", action: { type: "windowTitle", title: "Hello 世界" } })
  expect(parseOSC("8;id=example;https://example.com/a;b?q=中文")).toEqual({
    type: "link",
    action: { type: "start", url: "https://example.com/a;b?q=中文", params: { id: "example" } },
  })
  expect(
    parseOSC(
      tabStatus({ status: "a;b\\c" })
        .slice(2)
        .replace(/(?:\x07|\x1b\\)$/, ""),
    ),
  ).toEqual({ type: "tabStatus", action: { status: "a;b\\c" } })
  expect(osc(9, "hello\nworld")).toContain("hello\nworld")
})

test("native helper closes stdin when clearing the tmux buffer", async () => {
  const root = path.resolve(".tmp")
  await mkdir(root, { recursive: true })
  const directory = await mkdtemp(path.join(root, "osc-shim-"))
  const node = Bun.which("node")
  if (!node) throw new Error("Node is required for the clipboard process fixture")
  try {
    await Bun.write(path.join(directory, "package.json"), '{"type":"commonjs"}')
    const script =
      "const fs = require('node:fs'); const chunks = []; process.stdin.on('data', x => chunks.push(x)); process.stdin.on('end', () => fs.writeFileSync(process.env.REVIEW_CLIPBOARD_CAPTURE, Buffer.concat(chunks)));"
    if (process.platform === "win32") {
      await copyFile(node, path.join(directory, "tmux.exe"))
      await Bun.write(path.join(directory, "load-buffer"), script)
    } else {
      await Bun.write(path.join(directory, "tmux"), `#!${node}\n${script}`, { mode: 0o755 })
    }
    await Bun.write(
      path.join(directory, "run.ts"),
      `import { tmuxLoadBuffer } from ${JSON.stringify(path.resolve("src/core/termio/osc.ts"))}; for (const text of ["hello 世界", ""]) { if (!await tmuxLoadBuffer(text)) throw new Error("clipboard helper failed for " + JSON.stringify(text)); if (await Bun.file(process.env.REVIEW_CLIPBOARD_CAPTURE).text() !== text) throw new Error("clipboard payload mismatch"); } console.log("pass")`,
    )
    const child = Bun.spawn([process.execPath, path.join(directory, "run.ts")], {
      cwd: directory,
      env: {
        ...process.env,
        PATH: directory,
        TMUX: "review-fixture",
        SSH_CONNECTION: "review-fixture",
        REVIEW_CLIPBOARD_CAPTURE: path.join(directory, "capture"),
      },
      stdout: "pipe",
      stderr: "pipe",
    })
    const [code, stdout, stderr] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ])
    expect({ code, stdout: stdout.trim(), stderr }).toEqual({ code: 0, stdout: "pass", stderr: "" })
  } finally {
    if (!path.resolve(directory).startsWith(`${root}${path.sep}osc-shim-`))
      throw new Error("Unexpected temporary directory")
    await rm(directory, { recursive: true, force: true })
  }
}, 15000)
