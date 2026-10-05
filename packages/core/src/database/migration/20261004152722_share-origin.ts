import { Effect } from "effect"
import type { DatabaseMigration } from "../migration"

export default {
  id: "20261004152722_share-origin",
  up(tx) {
    return Effect.gen(function* () {
      yield* tx.run(`ALTER TABLE \`session_share\` ADD \`destination\` text;`)
    })
  },
} satisfies DatabaseMigration.Migration
