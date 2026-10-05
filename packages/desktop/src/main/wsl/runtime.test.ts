import { expect, test } from "bun:test"

test.each(["installWslDistro", "installWslOpencode"])("%s rejects cancellation before spawning", async (method) => {
  const child = Bun.spawn(
    [
      process.execPath,
      "--eval",
      `
      import { expect, mock } from "bun:test"
      let launches = 0
      const spawn = () => { launches++; throw new Error("Installer launch must not occur") }
      mock.module("@lydell/node-pty", () => ({ spawn }))
      expect((await import("@lydell/node-pty")).spawn).toBe(spawn)
      const runtime = await import(${JSON.stringify(new URL("./runtime.ts", import.meta.url).href)})
      const signal = AbortSignal.abort()
      const task = ${method === "installWslDistro" ? 'runtime.installWslDistro("review-fixture", { signal })' : 'runtime.installWslOpencode("1.2.3", "review-fixture", { signal })'}
      await expect(task).rejects.toMatchObject({ name: "AbortError" })
      expect(launches).toBe(0)
      `,
    ],
    { stdout: "pipe", stderr: "pipe" },
  )
  const [code, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ])
  expect({ code, stdout, stderr }).toEqual({ code: 0, stdout: "", stderr: "" })
})
