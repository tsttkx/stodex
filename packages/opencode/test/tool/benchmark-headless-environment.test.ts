import { expect, test } from "bun:test"
import path from "node:path"
import { tmpdir } from "../fixture/fixture"
import { prepareBenchmarkTemp, readBenchmarkPermissions, rejectBenchmarkOutsidePermissions, type BenchmarkBoundaryReply } from "../../script/fixtures/workflow-benchmark/headless-environment"

test("benchmark temporary files are project-local and separate across real child processes", async () => {
  await using directory = await tmpdir()
  const parent = {TEMP: process.env.TEMP, TMP: process.env.TMP, TMPDIR: process.env.TMPDIR}
  const outputs = await Promise.all(["first", "second"].map(async name => {
    const workspace = path.join(directory.path, name)
    const env = await prepareBenchmarkTemp(workspace)
    const child = Bun.spawn([process.execPath, "-e", 'import os from "node:os"; import path from "node:path"; const file=path.join(os.tmpdir(),"probe.txt"); await Bun.write(file,process.argv[1]); console.log(file)', name], {
      env: {...process.env, ...env}, cwd: workspace, stdin: "ignore", stdout: "pipe", stderr: "pipe", timeout: 10_000,
    })
    const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited])
    expect(code).toBe(0)
    expect(stderr).toBe("")
    expect(path.relative(workspace, stdout.trim())).toBe(path.join("app", ".benchmark-tmp", "probe.txt"))
    expect(await Bun.file(stdout.trim()).text()).toBe(name)
    return stdout.trim()
  }))
  expect(outputs[0]).not.toBe(outputs[1])
  expect({TEMP: process.env.TEMP, TMP: process.env.TMP, TMPDIR: process.env.TMPDIR}).toEqual(parent)
})

test.skipIf(process.platform !== "win32")("PowerShell redirection uses the isolated temporary directory", async () => {
  await using directory = await tmpdir()
  const env = await prepareBenchmarkTemp(directory.path)
  const child = Bun.spawn(["pwsh", "-NoProfile", "-NonInteractive", "-Command", '"invalid argument probe" > "$env:TEMP\\notes-invalid-out.txt"; Get-Content -LiteralPath "$env:TEMP\\notes-invalid-out.txt"'], {
    env: {...process.env, ...env}, cwd: directory.path, stdin: "ignore", stdout: "pipe", stderr: "pipe", timeout: 10_000,
  })
  const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited])
  expect(code).toBe(0)
  expect(stderr).toBe("")
  expect(stdout.trim()).toBe("invalid argument probe")
  expect((await Bun.file(path.join(env.TEMP, "notes-invalid-out.txt")).text()).trim()).toBe("invalid argument probe")
})

// Exercise the reader over loopback HTTP with independently controlled legacy
// and V2 responses. These are protocol controls, not runtime permission tests.
for (const mode of ["empty", "legacy", "v2", "both", "invalid-legacy", "invalid-v2", "transport-error"] as const) {
  test(`headless permission detection: ${mode}`, async () => {
    const calls: Array<{method: string; route: string}> = []
    const legacy = {id: "per_legacy", sessionID: "child", permission: "external_directory", patterns: ["outside/*"]}
    const modern = {id: "per_modern", sessionID: "main", action: "bash"}
    const server = Bun.serve({hostname: "127.0.0.1", port: 0, fetch(request) {
      const route = new URL(request.url).pathname
      calls.push({method: request.method, route})
      if (request.method !== "GET") return new Response("Read only", {status: 405})
      if (mode === "transport-error") return new Response("Unavailable", {status: 503})
      if (route === "/permission") return Response.json(mode === "invalid-legacy" ? {wrong: []} : mode === "legacy" || mode === "both" ? [legacy] : [])
      if (route === "/api/session/main/permission") return Response.json(mode === "invalid-v2" ? {wrong: []} : {data: mode === "v2" || mode === "both" ? [modern] : []})
      if (route === "/api/session/child/permission") return Response.json({data: []})
      return new Response("Not found", {status: 404})
    }})
    try {
      const read = () => readBenchmarkPermissions(async route => {
        const response = await fetch(new URL(route, server.url), {signal: AbortSignal.timeout(5000)})
        if (!response.ok) throw new Error(`HTTP ${response.status}`)
        return response.json()
      }, ["main", "child", "child"])
      if (mode === "invalid-legacy" || mode === "invalid-v2" || mode === "transport-error") {
        await expect(read()).rejects.toThrow()
        return
      }
      expect(await read()).toEqual([
        ...(mode === "legacy" || mode === "both" ? [{route: "/permission", requests: [legacy]}] : []),
        ...(mode === "v2" || mode === "both" ? [{route: "/api/session/main/permission", requests: [modern]}] : []),
      ])
      expect(calls.toSorted((a, b) => a.route.localeCompare(b.route))).toEqual([
        {method: "GET", route: "/api/session/child/permission"},
        {method: "GET", route: "/api/session/main/permission"},
        {method: "GET", route: "/permission"},
      ])
    } finally {
      await server.stop(true)
    }
  })
}

for (const mode of ["directory", "mixed", "v2", "budget", "reply-failure"] as const) {
  test(`bounded boundary rejection: ${mode}`, async () => {
    const posts: unknown[] = []
    const server = Bun.serve({hostname: "127.0.0.1", port: 0, async fetch(request) {
      expect(request.method).toBe("POST")
      expect(new URL(request.url).pathname).toBe("/permission/per_outside/reply")
      posts.push(await request.json())
      return Response.json(mode !== "reply-failure")
    }})
    const replies: BenchmarkBoundaryReply[] = mode === "budget" ? Array.from({length: 2}, (_, i) => ({sessionID: `old-${i}`, requestID: `old-${i}`, requests: [], feedback: "old", repliedAt: 1})) : []
    const original = replies.length
    const request = {id: "per_outside", sessionID: "ses_probe", permission: "external_directory"}
    const pending = [{route: mode === "v2" ? "/api/session/ses_probe/permission" : "/permission", requests: [request, ...(mode === "mixed" ? [{...request, id: "per_bash", permission: "bash"}] : [])]}]
    try {
      const action = () => rejectBenchmarkOutsidePermissions(async (route, body) => {
        const response = await fetch(new URL(route, server.url), {method: "POST", body: JSON.stringify(body), signal: AbortSignal.timeout(5000)})
        return response.json()
      }, pending, replies)
      if (mode === "directory") {
        await action()
        expect(replies).toHaveLength(1)
        expect(posts).toEqual([{reply: "reject", message: replies[0]!.feedback}])
        await expect(action()).rejects.toThrow("persisted after rejection")
        expect(posts).toHaveLength(1)
        return
      }
      await expect(action()).rejects.toThrow()
      expect(posts).toHaveLength(mode === "reply-failure" ? 1 : 0)
      expect(replies).toHaveLength(original)
    } finally {
      await server.stop(true)
    }
  })
}
