import { describe, expect, test } from "bun:test"
import { Database } from "bun:sqlite"
import path from "path"
import { pathToFileURL } from "url"
import {
  coordinatorExecutionNeedsMaintenance,
  coordinatorExecutionNeedsReconciliation,
  createCoordinatorExecution,
  getCoordinatorExecution,
  listCoordinatorExecutions,
  useCoordinatorExecution,
} from "../../src/tool/coordinator-state"
import { tmpdir } from "../fixture/fixture"

function snapshot(database: Database) {
  return {
    version: database.query("PRAGMA data_version").get(),
    sequence: database
      .query("SELECT seq FROM sqlite_sequence WHERE name = 'coordinator_session_execution_history'")
      .get(),
    history: database.query("SELECT * FROM coordinator_session_execution_history ORDER BY id").all(),
    imports: database.query("SELECT * FROM coordinator_legacy_import ORDER BY source_path").all(),
  }
}

describe("coordinator read migrations", () => {
  test("repeated inspection and maintenance reads do not commit or advance history IDs", async () => {
    await using directory = await tmpdir()
    const execution = createCoordinatorExecution({
      project_directory: directory.path,
      session_id: "read-only-session",
      mode: "ensure",
    })
    using observer = new Database(path.join(directory.path, ".stodex", "local", "coordinator.sqlite"))
    const before = snapshot(observer)

    for (let index = 0; index < 20; index++) {
      expect(listCoordinatorExecutions(directory.path).map((item) => item.id)).toEqual([execution.id])
      expect(listCoordinatorExecutions(directory.path, "read-only-session").map((item) => item.id)).toEqual([
        execution.id,
      ])
      expect(getCoordinatorExecution(directory.path, execution.id)?.id).toBe(execution.id)
      expect(coordinatorExecutionNeedsMaintenance(execution)).toBe(false)
      expect(coordinatorExecutionNeedsReconciliation(execution)).toBe(false)
    }

    expect(snapshot(observer)).toEqual(before)
  })

  test("backfills new legacy bindings and sessions with only inactive history exactly once", async () => {
    await using directory = await tmpdir()
    const execution = createCoordinatorExecution({
      project_directory: directory.path,
      session_id: "old-session",
      mode: "ensure",
    })
    using observer = new Database(path.join(directory.path, ".stodex", "local", "coordinator.sqlite"))
    observer.exec("UPDATE coordinator_session_execution_history SET deactivated_at = 100")
    observer.exec("UPDATE coordinator_session_binding SET bound_at = 789")
    observer
      .query("INSERT INTO coordinator_session_binding (session_id, execution_id, bound_at) VALUES (?, ?, ?)")
      .run("legacy-child", execution.id, 123)
    const inactive = observer.query("SELECT * FROM coordinator_session_execution_history").get()

    expect(listCoordinatorExecutions(directory.path, "legacy-child").map((item) => item.id)).toEqual([execution.id])
    expect(
      observer.query("SELECT * FROM coordinator_session_execution_history WHERE deactivated_at IS NOT NULL").get(),
    ).toEqual(inactive)
    expect(
      observer
        .query(
          "SELECT session_id, execution_id, activated_at FROM coordinator_session_execution_history WHERE deactivated_at IS NULL ORDER BY session_id",
        )
        .all(),
    ).toEqual([
      { session_id: "legacy-child", execution_id: execution.id, activated_at: 123 },
      { session_id: "old-session", execution_id: execution.id, activated_at: 789 },
    ])

    const after = snapshot(observer)
    listCoordinatorExecutions(directory.path)
    getCoordinatorExecution(directory.path, execution.id)
    expect(snapshot(observer)).toEqual(after)

    observer
      .query("INSERT INTO coordinator_session_binding (session_id, execution_id, bound_at) VALUES (?, ?, ?)")
      .run("later-legacy-child", execution.id, 456)
    expect(listCoordinatorExecutions(directory.path, "later-legacy-child").map((item) => item.id)).toEqual([
      execution.id,
    ])
    expect(
      observer
        .query("SELECT activated_at FROM coordinator_session_execution_history WHERE session_id = ?")
        .get("later-legacy-child"),
    ).toEqual({ activated_at: 456 })
  })

  test("reads preserve history after switching and restoring the active execution", async () => {
    await using directory = await tmpdir()
    const first = createCoordinatorExecution({
      project_directory: directory.path,
      session_id: "switch-session",
      mode: "ensure",
    })
    const second = createCoordinatorExecution({
      project_directory: directory.path,
      session_id: "switch-session",
      mode: "new",
      allow_parallel: true,
    })
    expect(useCoordinatorExecution(directory.path, "switch-session", first.id).id).toBe(first.id)
    using observer = new Database(path.join(directory.path, ".stodex", "local", "coordinator.sqlite"))
    const before = snapshot(observer)

    expect(
      listCoordinatorExecutions(directory.path, "switch-session")
        .map((item) => item.id)
        .sort(),
    ).toEqual([first.id, second.id].sort())
    expect(
      observer
        .query("SELECT execution_id FROM coordinator_session_execution_history WHERE deactivated_at IS NULL")
        .all(),
    ).toEqual([{ execution_id: first.id }])
    expect(
      observer
        .query(
          "SELECT execution_id FROM coordinator_session_execution_history WHERE deactivated_at IS NOT NULL ORDER BY id",
        )
        .all(),
    ).toEqual([{ execution_id: first.id }, { execution_id: second.id }])
    expect(snapshot(observer)).toEqual(before)
  })

  test("an existing active history remains authoritative for the backfill conflict", async () => {
    await using directory = await tmpdir()
    const first = createCoordinatorExecution({
      project_directory: directory.path,
      session_id: "conflict-session",
      mode: "ensure",
    })
    const second = createCoordinatorExecution({
      project_directory: directory.path,
      session_id: "other-session",
      mode: "ensure",
    })
    using observer = new Database(path.join(directory.path, ".stodex", "local", "coordinator.sqlite"))
    observer
      .query("UPDATE coordinator_session_binding SET execution_id = ? WHERE session_id = ?")
      .run(second.id, "conflict-session")
    const before = snapshot(observer)

    expect(listCoordinatorExecutions(directory.path, "conflict-session").map((item) => item.id)).toEqual([first.id])
    expect(snapshot(observer)).toEqual(before)
  })

  test("missing legacy import metadata is backfilled once without replacing its fingerprint", async () => {
    await using directory = await tmpdir()
    const execution = createCoordinatorExecution({
      project_directory: directory.path,
      session_id: "legacy-session",
      mode: "ensure",
    })
    using observer = new Database(path.join(directory.path, ".stodex", "local", "coordinator.sqlite"))
    observer.query("UPDATE coordinator_execution SET legacy = 1 WHERE id = ?").run(execution.id)
    const source = path.join(directory.path, ".stodex", "shared")

    expect(listCoordinatorExecutions(directory.path)[0]?.legacy).toBe(true)
    expect(observer.query("SELECT * FROM coordinator_legacy_import").all()).toEqual([
      {
        source_path: process.platform === "win32" ? source.toLowerCase() : source,
        execution_id: execution.id,
        imported_at: execution.created_at,
        source_fingerprint: "unknown-pre-v3",
      },
    ])
    observer.exec("UPDATE coordinator_legacy_import SET source_fingerprint = 'existing-fingerprint'")
    const before = snapshot(observer)
    listCoordinatorExecutions(directory.path)
    expect(snapshot(observer)).toEqual(before)
  })

  test.each(["source", "execution"])(
    "an existing legacy %s conflict permits reads while another connection holds the writer lock",
    async (conflict) => {
      await using directory = await tmpdir()
      const execution = createCoordinatorExecution({
        project_directory: directory.path,
        session_id: "legacy-conflict-session",
        mode: "ensure",
      })
      using observer = new Database(path.join(directory.path, ".stodex", "local", "coordinator.sqlite"))
      observer.query("UPDATE coordinator_execution SET legacy = 1 WHERE id = ?").run(execution.id)
      const source = path.join(directory.path, ".stodex", "shared")
      observer
        .query(
          "INSERT INTO coordinator_legacy_import (source_path, execution_id, imported_at, source_fingerprint) VALUES (?, ?, ?, ?)",
        )
        .run(
          conflict === "source" ? (process.platform === "win32" ? source.toLowerCase() : source) : "another-source",
          conflict === "execution" ? execution.id : "another-execution",
          123,
          "preserved-fingerprint",
        )
      const before = snapshot(observer)

      observer.exec("BEGIN IMMEDIATE")
      try {
        expect(listCoordinatorExecutions(directory.path).map((item) => item.id)).toEqual([execution.id])
        expect(coordinatorExecutionNeedsMaintenance(execution)).toBe(false)
        expect(snapshot(observer)).toEqual(before)
      } finally {
        observer.exec("ROLLBACK")
      }
    },
    15_000,
  )

  test("independent processes can backfill the same legacy bindings concurrently", async () => {
    await using directory = await tmpdir()
    const execution = createCoordinatorExecution({
      project_directory: directory.path,
      session_id: "concurrent-history",
      mode: "ensure",
    })
    using observer = new Database(path.join(directory.path, ".stodex", "local", "coordinator.sqlite"))
    observer.exec("DELETE FROM coordinator_session_execution_history")
    observer.query("UPDATE coordinator_execution SET legacy = 1 WHERE id = ?").run(execution.id)
    const module = pathToFileURL(path.resolve(import.meta.dir, "../../src/tool/coordinator-state.ts")).href
    const script = [
      `import { listCoordinatorExecutions } from ${JSON.stringify(module)}`,
      `console.log("ready")`,
      `for await (const _ of Bun.stdin.stream()) break`,
      `console.log(JSON.stringify(listCoordinatorExecutions(${JSON.stringify(directory.path)}, "concurrent-history").map(item => item.id)))`,
    ].join("\n")
    const children = [0, 1].map(() =>
      Bun.spawn([process.execPath, "-e", script], {
        cwd: path.resolve(import.meta.dir, "../.."),
        stdin: "pipe",
        stdout: "pipe",
        stderr: "pipe",
      }),
    )
    try {
      const outputs = await Promise.all(
        children.map(async (child) => {
          const reader = child.stdout.getReader()
          const first = await reader.read()
          expect(new TextDecoder().decode(first.value).trim()).toBe("ready")
          return reader
        }),
      )
      children.forEach((child) => child.stdin.end())
      const results = await Promise.all(
        children.map(async (child, index) => {
          const chunks: Uint8Array[] = []
          for (;;) {
            const chunk = await outputs[index]!.read()
            if (chunk.done) break
            chunks.push(chunk.value)
          }
          const stderr = await new Response(child.stderr).text()
          expect(await child.exited).toBe(0)
          expect(stderr).toBe("")
          return JSON.parse(Buffer.concat(chunks).toString().trim()) as string[]
        }),
      )
      expect(results).toEqual([[execution.id], [execution.id]])
      expect(
        observer.query("SELECT session_id, execution_id FROM coordinator_session_execution_history").all(),
      ).toEqual([{ session_id: "concurrent-history", execution_id: execution.id }])
      expect(observer.query("SELECT execution_id FROM coordinator_legacy_import").all()).toEqual([
        { execution_id: execution.id },
      ])
      const before = snapshot(observer)
      listCoordinatorExecutions(directory.path)
      expect(snapshot(observer)).toEqual(before)
    } finally {
      children.forEach((child) => {
        if (child.exitCode === null) child.kill()
      })
      await Promise.all(children.map((child) => child.exited))
    }
  }, 30_000)
})
