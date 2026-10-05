import { Effect } from "effect"
import type { DatabaseMigration } from "../migration"

export default {
  id: "20260922123215_session_task_isolation_directory",
  up(tx) {
    return Effect.gen(function* () {
      yield* tx.run(
        `CREATE INDEX \`session_task_isolation_directory_idx\` ON \`session\` (\`directory\`) WHERE json_type("session"."metadata", '$.taskIsolation') = 'object' AND json_type("session"."metadata", '$.staticWorkflow') IS NULL;`,
      )
    })
  },
} satisfies DatabaseMigration.Migration
