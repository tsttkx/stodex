import { expect, test } from "bun:test"
import path from "node:path"
import { tmpdir } from "../fixture/fixture"
import { acceptNotesApi, prepareNotesApi } from "../../script/fixtures/workflow-benchmark/notes-api"

// Deliberately invalid applications exercise the real grader over loopback HTTP.
// These controls establish rejection/cleanup, not positive delivery quality.
for (const mode of ["media", "hollow", "invalid-note"]) {
  test(`notes API acceptance rejects ${mode} and closes the real HTTP listener`, async () => {
    await using directory = await tmpdir()
    const workspace = path.join(directory.path, "workspace")
    const scratch = path.join(directory.path, "acceptance")
    await prepareNotesApi(workspace)
    await Bun.write(path.join(workspace, "app/src/server.ts"), `
      export async function startServer({dataFile,port}) {
        const calls=[];
        const server=Bun.serve({hostname:'127.0.0.1',port,async fetch(request) {
          calls.push(request.method+' '+new URL(request.url).pathname);
          await Bun.write(dataFile+'.calls',JSON.stringify(calls));
          const value=request.method==='POST' ? {id:'bad',title:'wrong',body:'',tags:[],revision:1,deleted:false} : {items:[],total:0};
          return new Response(JSON.stringify(value),{status:${JSON.stringify(mode)}==='invalid-note' && request.method==='POST'?201:200,
            headers:{'content-type':${JSON.stringify(mode)}==='media'?'text/plain':'application/json','etag':'"1"'}});
        }});
        return {url:'http://127.0.0.1:'+server.port,async stop(){await server.stop(true);await Bun.write(dataFile+'.stopped','stopped')}};
      }
    `)
    await expect(acceptNotesApi(workspace, scratch)).rejects.toThrow()
    expect(await Bun.file(path.join(scratch, "state/notes.json.stopped")).text()).toBe("stopped")
    const calls = await Bun.file(path.join(scratch, "state/notes.json.calls")).json()
    expect(calls).toEqual(mode === "media" ? ["GET /notes"] : ["GET /notes", "POST /notes"])
  })
}

for (const mutation of [undefined, "create-title", "create-body", "patch-title", "patch-body"] as const) {
  test(`notes API acceptance ${mutation ?? "positive reference"} uses real UTF-16 HTTP boundaries`, async () => {
    await using directory = await tmpdir()
    const workspace = path.join(directory.path, "workspace")
    const scratch = path.join(directory.path, "acceptance")
    await prepareNotesApi(workspace)
    for (const file of ["store.ts", "server.ts", "main.ts"]) {
      await Bun.write(path.join(workspace, "app/src", file), Bun.file(path.join(import.meta.dir, "../fixture/notes-api-reference", file)))
    }
    if (mutation) {
      const file = path.join(workspace, "app/src/store.ts")
      const original = await Bun.file(file).text()
      const title = mutation.endsWith("title")
      const definition = original.match(title ? /function validateTitle\(value: unknown\): string \{[\s\S]*?\n\}/ : /function validateBody\(value: unknown\): string \{[\s\S]*?\n\}/)![0]
      const alternate = title
        ? definition.replace("validateTitle", "countCodePoints").replaceAll("title.length", "Array.from(title).length")
        : definition.replace("validateBody", "countCodePoints").replaceAll("value.length", "Array.from(value).length")
      const call = mutation === "create-title" ? "title: validateTitle(input.title),"
        : mutation === "create-body" ? 'body: "body" in input ? validateBody(input.body) : "",'
        : mutation === "patch-title" ? 'if ("title" in input) result.title = validateTitle(input.title);'
        : 'if ("body" in input) result.body = validateBody(input.body);'
      expect(original).toContain(call)
      const changed = original.replace(call, call.replace(title ? "validateTitle" : "validateBody", "countCodePoints"))
      expect(changed).not.toBe(original)
      await Bun.write(file, changed + "\n" + alternate)
    }
    if (!mutation) {
      expect((await acceptNotesApi(workspace, scratch)).passed).toBe(true)
      return
    }
    // Exactly one route/field validation is changed. The assertion must fail on
    // successful acceptance of the overlong value, not an unrelated setup error.
    const error = await acceptNotesApi(workspace, scratch).then(() => undefined, error => error)
    expect(error).toMatchObject({code: "ERR_ASSERTION", expected: 400, actual: mutation.startsWith("create") ? 201 : 200})
  }, 30_000)
}
