import { Effect } from "effect"
import type { DatabaseMigration } from "../migration"

export default {
  id: "20260916071623_cross-session-inbox",
  up(tx) {
    return Effect.gen(function* () {
      yield* tx.run(`ALTER TABLE \`session_input\` ADD \`held\` integer DEFAULT false NOT NULL;`)
    })
  },
} satisfies DatabaseMigration.Migration
