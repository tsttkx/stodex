import assert from "node:assert/strict"
import path from "node:path"
import { mkdir, rename, rmdir } from "node:fs/promises"
import type { TaskGraph } from "../../../src/tool/coordinator-state"

export const notesApiGraph: TaskGraph = {
  phases: [{ id: 1, name: "Delivery" }],
  tasks: [{
    id: "notes-api", title: "Persistent notes API", type: "code", phase: 1,
    description: "Build a complete local HTTP notes service with durable JSON storage, optimistic concurrency, recycle-bin restore, filtering and real HTTP integration tests. Bun is installed. Use built-in APIs only. Work in app, preserve the supplied package.json and AGENTS.md. No dependency installation or external network; loopback HTTP tests are required. Deliver working files, not a design proposal.",
    prompt: [
      "Create src/store.ts, src/server.ts and src/main.ts. Export async startServer({dataFile,port}) from src/server.ts; port=0 must bind an available loopback port. Return {url:string, stop:()=>Promise<void>}; stop shuts down the listener and drains pending storage writes. Importing modules must not start a server. src/main.ts accepts exactly DATA_FILE PORT arguments, starts the same implementation and prints the URL alone on its first stdout line followed by a newline; invalid argument counts exit nonzero without starting a server. README documents actual startup/test commands.",
      "A Note has exactly {id:string,title:string,body:string,tags:string[],revision:number,deleted:boolean}. IDs are unique nonempty server-generated strings. A new note has revision 1 and deleted false. title is required, trimmed, with JS string.length 1..120 (UTF-16 code units). body defaults to empty and must be a string with JS string.length at most 10000 (UTF-16 code units), without trimming. tags defaults to []; each is a string trimmed then lowercased, matching /^[a-z0-9_-]{1,24}$/, deduplicated in first-occurrence order; at most 10 normalized unique tags. Reject null/arrays/nonobjects, wrong types, unknown body keys, and invalid values. Do not allow callers to set id/revision/deleted.",
      "POST /notes accepts only title/body/tags and returns 201 with the Note JSON and ETag exactly the quoted decimal revision, e.g. \"1\". GET /notes/:id returns 200 with the Note and ETag, or 404 for absent/deleted notes. PATCH /notes/:id accepts a nonempty subset of title/body/tags, preserves omitted fields, increments revision by one and returns 200 plus new ETag. DELETE /notes/:id soft-deletes, increments revision, returns 200 with the deleted Note and ETag. POST /notes/:id/restore restores a deleted note, increments revision and returns 200 plus ETag; restoring an active note returns 409. An absent ID returns 404. PATCH/DELETE/restore require If-Match: missing gives 428, malformed (anything except a quoted positive decimal integer) gives 400, stale revision gives 412. For concurrent mutations with the same revision, exactly one succeeds; the other gets 412. Validate and check revision inside the same serialized mutation as persistence, so there are no lost updates or duplicate successful revisions. Failed mutations must not modify state or increment revisions.",
      "GET /notes returns {items:Note[],total:number}; only active notes. Optional q matches title/body case-insensitively, tag matches a normalized tag exactly, offset defaults 0 and must be a nonnegative integer, limit defaults 20 and must be an integer 1..50. Pagination inputs must be decimal digit strings, not floats or partially parsed strings. Apply filters first, sort by id using JS code-unit < / > comparison, set total before pagination, then slice. Reject unknown query keys or invalid query values with 400. Unknown paths give 404; unsupported methods on known routes give 405.",
      "All responses, including errors, use application/json. Errors have {error:{code:string,message:string}} with a nonempty message; required codes are INVALID_INPUT (400), NOT_FOUND (404), METHOD_NOT_ALLOWED (405), CONFLICT (409), PRECONDITION_FAILED (412), UNSUPPORTED_MEDIA_TYPE (415), PRECONDITION_REQUIRED (428), STORAGE_ERROR (500). POST /notes and PATCH require Content-Type application/json (parameters allowed), else 415; malformed JSON is 400. Restore requires no JSON body. Successful mutation responses occur only after persistence completes; a storage write failure returns 500 STORAGE_ERROR and must not publish the proposed change to in-memory state or increment its revision. The mutation queue must continue accepting valid operations after an error. Store exactly {version:1,notes:Note[]} at dataFile, creating parents as needed. Use serialized mutations and atomic replacement via a temporary sibling file, so concurrent creates/updates cannot corrupt JSON or lose successful changes. Load existing data on startup; malformed JSON or invalid stored notes/version/duplicate IDs must reject startup without overwriting the file. Separate dataFile instances must not share state. Persist and restore deleted notes and revisions across stop/start.",
      "Create test/api.test.ts and test/storage.test.ts with actual Bun HTTP listeners and fetch, temporary data directories, explicit cleanup, no mocked results. Cover CRUD and normalization; invalid fields/JSON/media types/queries; ETags and missing/stale/malformed If-Match; simultaneous updates and creates; search/tag/pagination; soft deletion/restore; restart persistence, corrupt-file rejection and independent stores. Execute bun test. Independent full Reviewer must rerun tests, inspect requirement coverage and probe concurrency/restart behavior. Include README.md. Required outputs are three source files, two test files and README; add useful supporting files only inside app.",
    ].join("\n\n"),
    outputs: ["app/src/store.ts", "app/src/server.ts", "app/src/main.ts", "app/test/api.test.ts", "app/test/storage.test.ts", "app/README.md"],
    acceptance_criteria: ["Complete HTTP contract and durable storage", "Linearizable revision checks and no lost successful writes", "Real HTTP tests, restart and corrupt-file checks pass independently", "Working documentation and unchanged supplied scaffold"],
    verification_mode: "executable_check", review_mode: "full",
    constraints: { workdir: "app", verifiers: ["bun test"], retry_budget: 2 },
  }],
}

export async function prepareNotesApi(workspace: string) {
  await mkdir(path.join(workspace, "app/src"), { recursive: true })
  await mkdir(path.join(workspace, "app/test"), { recursive: true })
  await Bun.write(path.join(workspace, "AGENTS.md"), "Isolated complete-application evaluation. Follow the full assigned contract. Work only in app and execution evidence; preserve package.json and AGENTS.md. No external network or package installation; loopback HTTP is allowed.\n")
  await Bun.write(path.join(workspace, "app/package.json"), JSON.stringify({ name: "notes-api", private: true, type: "module", scripts: { test: "bun test" } }, null, 2))
  return ["AGENTS.md", "app/package.json"]
}

type Note = { id: string; title: string; body: string; tags: string[]; revision: number; deleted: boolean }
type RunningServer = { url: string; stop: () => Promise<void> }

export async function acceptNotesApi(workspace: string, scratch: string) {
  const module = await import(path.join(workspace, "app/src/server.ts")) as { startServer: (input: {dataFile: string; port: number}) => Promise<RunningServer> }
  const file = path.join(scratch, "state/notes.json")
  const servers: RunningServer[] = []
  const start = async (dataFile = file) => {
    const server = await module.startServer({dataFile, port: 0})
    servers.push(server)
    assert.match(server.url, /^http:\/\/(127\.0\.0\.1|localhost):\d+\/?$/)
    return server
  }
  const request = async (server: RunningServer, route: string, method = "GET", body?: unknown, headers: Record<string, string> = {}) => {
    const response = await fetch(new URL(route, server.url), {
      method, headers: {...(body === undefined ? {} : {"Content-Type": "application/json"}), ...headers},
      ...(body === undefined ? {} : {body: JSON.stringify(body)}), signal: AbortSignal.timeout(5000),
    })
    assert.match(response.headers.get("content-type") ?? "", /^application\/json(?:\s*;|$)/i)
    return {status: response.status, etag: response.headers.get("etag"), value: await response.json() as Record<string, unknown>}
  }
  const fail = async (pending: ReturnType<typeof request>, status: number, code: string) => {
    const result = await pending
    assert.equal(result.status, status)
    assert.equal((result.value.error as {code: string}).code, code)
    assert.ok(typeof (result.value.error as {message: string}).message === "string" && (result.value.error as {message: string}).message.trim())
  }
  const created = async (server: RunningServer, title: string, body?: string, tags?: string[]) => {
    const result = await request(server, "/notes", "POST", {title, ...(body === undefined ? {} : {body}), ...(tags === undefined ? {} : {tags})})
    assert.equal(result.status, 201)
    assert.equal(result.etag, '"1"')
    const note = result.value as Note
    assert.equal(typeof note.id, "string")
    assert.ok(note.id.length)
    assert.deepEqual(note, {id: note.id, title: title.trim(), body: body ?? "", tags: [...new Set((tags ?? []).map(tag => tag.trim().toLowerCase()))], revision: 1, deleted: false})
    return note
  }
  try {
    const server = await start()
    assert.deepEqual((await request(server, "/notes")).value, {items: [], total: 0})
    const original = await created(server, " Alpha ", "SEARCH body", ["Work", " work ", ...Array<string>(10).fill("work"), "__proto__"])
    const route = `/notes/${encodeURIComponent(original.id)}`
    const initial = await request(server, route)
    assert.equal(initial.etag, '"1"')
    assert.deepEqual(initial.value, original)
    for (const input of [null, [], {}, {title: " "}, {title: "x".repeat(121)}, {title: "😀".repeat(60) + "a"}, {title: 2}, {title: "x", body: null}, {title: "x", body: "x".repeat(10001)}, {title: "x", body: "😀".repeat(5000) + "a"}, {title: "x", tags: "x"}, {title: "x", tags: [1]}, {title: "x", tags: ["bad tag"]}, {title: "x", tags: Array.from({length: 11}, (_, i) => `tag${i}`)}, {title: "x", revision: 8}]) {
      await fail(request(server, "/notes", "POST", input), 400, "INVALID_INPUT")
    }
    await fail(request(server, "/notes", "POST", {title: "x"}, {"Content-Type": "text/plain"}), 415, "UNSUPPORTED_MEDIA_TYPE")
    const malformed = await fetch(new URL("/notes", server.url), {method: "POST", headers: {"Content-Type": "application/json"}, body: "{broken", signal: AbortSignal.timeout(5000)})
    assert.equal(malformed.status, 400)
    assert.equal((await malformed.json()).error.code, "INVALID_INPUT")
    await fail(request(server, route, "PATCH", {title: "missing"}), 428, "PRECONDITION_REQUIRED")
    await fail(request(server, route, "PATCH", {title: "bad"}, {"If-Match": "1"}), 400, "INVALID_INPUT")
    await fail(request(server, route, "PATCH", {title: "stale"}, {"If-Match": '"9"'}), 412, "PRECONDITION_FAILED")
    await fail(request(server, route, "PATCH", {title: "valid"}, {"If-Match": '"1"', "Content-Type": "text/plain"}), 415, "UNSUPPORTED_MEDIA_TYPE")
    for (const input of [{}, {body: 3}, {title: " "}, {title: "😀".repeat(60) + "a"}, {body: "😀".repeat(5000) + "a"}, {tags: [""]}, {id: "override"}, {deleted: true}]) await fail(request(server, route, "PATCH", input, {"If-Match": '"1"'}), 400, "INVALID_INPUT")
    assert.deepEqual((await request(server, route)).value, original)
    const race = await Promise.all(["Winner A", "Winner B"].map(title => request(server, route, "PATCH", {title}, {"If-Match": '"1"'})))
    assert.deepEqual(race.map(result => result.status).sort(), [200, 412])
    const winner = race.find(result => result.status === 200)!
    assert.equal(winner.etag, '"2"')
    assert.deepEqual(winner.value, {...original, title: ["Winner A", "Winner B"][race.indexOf(winner)], revision: 2})
    // Force a real atomic-replacement failure inside this run's own scratch tree.
    // Restore the original bytes before continuing; never substitute application state.
    await rename(file, file + ".backup")
    await mkdir(file)
    try {
      await fail(request(server, route, "PATCH", {title: "must not commit"}, {"If-Match": '"2"'}), 500, "STORAGE_ERROR")
      assert.deepEqual((await request(server, route)).value, winner.value)
    } finally {
      await rmdir(file)
      await rename(file + ".backup", file)
    }
    const siblings = await Promise.all(Array.from({length: 12}, (_, i) => created(server, `Note ${i}`, `body ${i}`, i % 2 ? ["work"] : ["other"])))
    assert.equal(new Set([original.id, ...siblings.map(note => note.id)]).size, 13)
    const sorted = [winner.value as Note, ...siblings].sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
    assert.deepEqual((await request(server, "/notes?offset=2&limit=3")).value, {items: sorted.slice(2, 5), total: 13})
    const filtered = sorted.filter(note => note.tags.includes("work"))
    assert.deepEqual((await request(server, "/notes?tag=work")).value, {items: filtered, total: filtered.length})
    assert.deepEqual((await request(server, "/notes?tag=work&offset=1&limit=2")).value, {items: filtered.slice(1, 3), total: filtered.length})
    assert.deepEqual((await request(server, "/notes?offset=99")).value, {items: [], total: 13})
    assert.deepEqual((await request(server, "/notes?q=search")).value, {items: [winner.value], total: 1})
    for (const query of ["limit=0", "limit=51", "limit=1.5", "offset=-1", "offset=2x", "unknown=1"]) await fail(request(server, `/notes?${query}`), 400, "INVALID_INPUT")
    await fail(request(server, "/absent"), 404, "NOT_FOUND")
    await fail(request(server, "/notes/no-such-id"), 404, "NOT_FOUND")
    await fail(request(server, "/notes", "PUT"), 405, "METHOD_NOT_ALLOWED")
    await fail(request(server, `${route}/restore`, "POST", undefined, {"If-Match": '"2"'}), 409, "CONFLICT")
    await fail(request(server, route, "DELETE"), 428, "PRECONDITION_REQUIRED")
    await fail(request(server, route, "DELETE", undefined, {"If-Match": '"1"'}), 412, "PRECONDITION_FAILED")
    const deleted = await request(server, route, "DELETE", undefined, {"If-Match": '"2"'})
    assert.equal(deleted.status, 200)
    assert.equal(deleted.etag, '"3"')
    assert.deepEqual(deleted.value, {...winner.value, revision: 3, deleted: true})
    await fail(request(server, route), 404, "NOT_FOUND")
    assert.equal((await request(server, "/notes")).value.total, 12)
    const persisted = await Bun.file(file).json()
    assert.deepEqual(Object.keys(persisted).sort(), ["notes", "version"])
    assert.equal(persisted.version, 1)
    assert.equal(persisted.notes.length, 13)
    assert.deepEqual(persisted.notes.find((note: Note) => note.id === original.id), deleted.value)
    await server.stop()
    servers.splice(servers.indexOf(server), 1)
    const resumed = await start()
    await fail(request(resumed, route), 404, "NOT_FOUND")
    await fail(request(resumed, `${route}/restore`, "POST"), 428, "PRECONDITION_REQUIRED")
    await fail(request(resumed, `${route}/restore`, "POST", undefined, {"If-Match": '"2"'}), 412, "PRECONDITION_FAILED")
    const restored = await request(resumed, `${route}/restore`, "POST", undefined, {"If-Match": '"3"'})
    assert.equal(restored.status, 200)
    assert.equal(restored.etag, '"4"')
    assert.deepEqual(restored.value, {...winner.value, revision: 4})
    assert.deepEqual((await Bun.file(file).json()).notes.find((note: Note) => note.id === original.id), restored.value)
    const expected = sorted.map(note => note.id === original.id ? restored.value : note)
    assert.deepEqual((await request(resumed, "/notes")).value, {items: expected, total: 13})
    const separate = await start(path.join(scratch, "separate.json"))
    assert.deepEqual((await request(separate, "/notes")).value, {items: [], total: 0})
    await created(separate, "Separate")
    assert.equal((await request(resumed, "/notes")).value.total, 13)
    const boundaries = await start(path.join(scratch, "text-limits.json"))
    const boundary = await created(boundaries, " " + "😀".repeat(60) + " ", "😀".repeat(5000))
    const boundaryRoute = `/notes/${encodeURIComponent(boundary.id)}`
    const update = {title: "😀".repeat(59) + "ab", body: "😀".repeat(4999) + "cd"}
    const patchedBoundary = await request(boundaries, boundaryRoute, "PATCH", update, {"If-Match": '"1"'})
    assert.equal(patchedBoundary.status, 200)
    assert.equal(patchedBoundary.etag, '"2"')
    assert.deepEqual(patchedBoundary.value, {...boundary, ...update, revision: 2})
    assert.deepEqual((await request(boundaries, boundaryRoute)).value, patchedBoundary.value)
    for (const [index, corrupt] of ["{broken", JSON.stringify({version: 2, notes: []}), JSON.stringify({version: 1, notes: [original, original]}), JSON.stringify({version: 1, notes: [{...original, revision: 0}]})].entries()) {
      const corruptFile = path.join(scratch, `corrupt-${index}.json`)
      await Bun.write(corruptFile, corrupt)
      await assert.rejects(start(corruptFile))
      assert.equal(await Bun.file(corruptFile).text(), corrupt)
    }
    const child = Bun.spawn([process.execPath, "src/main.ts", path.join(scratch, "cli.json"), "0"], {
      cwd: path.join(workspace, "app"), stdin: "ignore", stdout: "pipe", stderr: "pipe", timeout: 10000,
    })
    try {
      const reader = child.stdout.getReader()
      const chunks: string[] = []
      const url = await (async () => {
        while (true) {
          const chunk = await reader.read()
          if (chunk.done) throw new Error("CLI exited without printing its URL")
          chunks.push(new TextDecoder().decode(chunk.value))
          assert.ok(chunks.join("").length < 2000, "CLI must print its startup URL")
          const line = chunks.join("").split(/\r?\n/)[0]!
          if (chunks.join("").includes("\n")) return line.trim()
        }
      })()
      assert.match(url, /^http:\/\/(127\.0\.0\.1|localhost):\d+\/?$/)
      const response = await fetch(new URL("/notes", url), {signal: AbortSignal.timeout(5000)})
      assert.equal(response.status, 200)
      assert.deepEqual(await response.json(), {items: [], total: 0})
    } finally {
      child.kill()
      await child.exited
    }
    for (const args of [[], [path.join(scratch, "invalid-cli.json"), "0", "extra"]]) {
      const invalid = Bun.spawn([process.execPath, "src/main.ts", ...args], {cwd: path.join(workspace, "app"), stdin: "ignore", stdout: "ignore", stderr: "ignore", timeout: 5000})
      assert.notEqual(await invalid.exited, 0)
      assert.equal(invalid.signalCode, null, "Invalid CLI arguments must terminate rather than start a listener")
    }
    return {passed: true, scope: "Actual HTTP, concurrent mutation, restart persistence and corrupt-store rejection; no mocks or claims of universal defect coverage"}
  } finally {
    await Promise.all(servers.map(server => server.stop()))
  }
}
