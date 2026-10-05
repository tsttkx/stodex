import { expect, test } from "bun:test"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"

for (const scenario of ["missing-file", "success", "prompt-failure", "missing-message", "help"] as const) {
  test(`duplicate PR script releases its server: ${scenario}`, async () => {
    const root = await mkdtemp(path.join(tmpdir(), "stodex-duplicate-pr-"))
    try {
      const journal = path.join(root, "actions.json")
      await Bun.write(path.join(root, "attachment.txt"), "fixture PR content")
      await Bun.write(
        path.join(root, "duplicate-pr.ts"),
        Bun.file(path.resolve(import.meta.dir, "../../../script/duplicate-pr.ts")),
      )
      await Bun.write(
        path.join(root, "node_modules/@opencode-ai/sdk/package.json"),
        JSON.stringify({ name: "@opencode-ai/sdk", type: "module", exports: "./index.ts" }),
      )
      // Replace only the SDK boundary in this child: no real server or model is started.
      // The script's parsing, attachment checks, exit behavior and finally all execute.
      await Bun.write(
        path.join(root, "node_modules/@opencode-ai/sdk/index.ts"),
        `
import { writeFileSync } from "node:fs"
const actions = []
process.on("exit", () => writeFileSync(${JSON.stringify(journal)}, JSON.stringify(actions)))
export async function createOpencode() {
  actions.push("start")
  return {
    server: { close() { actions.push("close") } },
    client: { session: {
      async create() { actions.push("session"); return { data: { id: "ses_fixture" } } },
      async prompt(input) {
        actions.push(input)
        if (${scenario === "prompt-failure"}) throw new Error("fixture prompt failure")
        return { data: { parts: [{ type: "text", text: "  fixture result  " }] } }
      }
    } }
  }
}
`,
      )
      const args =
        scenario === "help"
          ? ["--help"]
          : scenario === "missing-message"
            ? []
            : [
                "--file",
                path.join(root, scenario === "missing-file" ? "absent.txt" : "attachment.txt"),
                "fixture",
                "message",
              ]
      const child = Bun.spawn([process.execPath, "--no-install", path.join(root, "duplicate-pr.ts"), ...args], {
        cwd: root,
        stdout: "pipe",
        stderr: "pipe",
        env: { ...process.env, RECORD: "false" },
      })
      const [code, stdout, stderr] = await Promise.all([
        child.exited,
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
      ])
      expect(code, stderr).toBe(scenario === "success" || scenario === "help" ? 0 : 1)
      const actions = (await Bun.file(journal).json()) as Array<
        string | { body: { agent: string; parts: Array<{ type: string; text?: string; url?: string }> } }
      >
      expect(actions.filter((item) => item === "close")).toHaveLength(
        scenario === "missing-message" || scenario === "help" ? 0 : 1,
      )
      if (scenario === "missing-file") expect(actions).toEqual(["start", "close"])
      if (scenario === "success") {
        expect(stdout.trim()).toBe("fixture result")
        const request = actions.find((item) => typeof item !== "string")
        expect(request?.body.agent).toBe("duplicate-pr")
        expect(request?.body.parts).toMatchObject([{ type: "file" }, { type: "text", text: "fixture message" }])
      }
    } finally {
      if (path.dirname(root) !== path.resolve(tmpdir()) || !path.basename(root).startsWith("stodex-duplicate-pr-"))
        throw new Error(`Unexpected fixture path: ${root}`)
      await rm(root, { recursive: true, force: true })
    }
  })
}
