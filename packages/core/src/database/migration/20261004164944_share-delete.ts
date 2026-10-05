import { Effect } from "effect"
import type { DatabaseMigration } from "../migration"

export default {
  id: "20261004164944_share-delete",
  up(tx) {
    return Effect.gen(function* () {
      yield* tx.run(`
        CREATE TABLE \`session_share_delete\` (
          \`id\` text PRIMARY KEY,
          \`session_id\` text NOT NULL,
          \`share_id\` text NOT NULL,
          \`secret\` text NOT NULL,
          \`url\` text NOT NULL,
          \`destination\` text,
          \`project_id\` text NOT NULL,
          \`directory\` text NOT NULL,
          \`workspace_id\` text,
          \`time_created\` integer NOT NULL
        );
      `)
      yield* tx.run(`CREATE INDEX \`session_share_delete_session_idx\` ON \`session_share_delete\` (\`session_id\`);`)
      yield* tx.run(
        `CREATE INDEX \`session_share_delete_placement_idx\` ON \`session_share_delete\` (\`project_id\`,\`directory\`,\`workspace_id\`);`,
      )
    })
  },
} satisfies DatabaseMigration.Migration
