import { Effect } from "effect"
import type { DatabaseMigration } from "../migration"

export default {
  id: "20260914143540_session-agent-task",
  up(tx) {
    return Effect.gen(function* () {
      yield* tx.run(`
        CREATE TABLE \`session_agent_task_input\` (
          \`input_id\` text PRIMARY KEY,
          \`task_id\` text NOT NULL,
          \`parent_session_id\` text NOT NULL,
          \`assistant_message_id\` text NOT NULL,
          \`tool_call_id\` text NOT NULL,
          \`data\` text NOT NULL,
          CONSTRAINT \`fk_session_agent_task_input_task_id_session_agent_task_task_id_fk\` FOREIGN KEY (\`task_id\`) REFERENCES \`session_agent_task\`(\`task_id\`) ON DELETE CASCADE
        );
      `)
      yield* tx.run(`
        CREATE TABLE \`session_agent_task\` (
          \`task_id\` text PRIMARY KEY,
          \`child_id\` text NOT NULL,
          \`parent_session_id\` text NOT NULL,
          \`state\` text NOT NULL,
          \`data\` text NOT NULL,
          CONSTRAINT \`fk_session_agent_task_parent_session_id_session_id_fk\` FOREIGN KEY (\`parent_session_id\`) REFERENCES \`session\`(\`id\`) ON DELETE CASCADE
        );
      `)
      yield* tx.run(`ALTER TABLE \`session_input\` ADD \`agent_task_id\` text;`)
      yield* tx.run(`ALTER TABLE \`session_input\` ADD \`cancelled_seq\` integer;`)
      yield* tx.run(`DROP INDEX \`session_input_session_pending_delivery_seq_idx\`;`)
      yield* tx.run(
        `CREATE INDEX \`session_input_session_pending_delivery_seq_idx\` ON \`session_input\` (\`session_id\`,\`promoted_seq\`,\`cancelled_seq\`,\`delivery\`,\`admitted_seq\`);`,
      )
      yield* tx.run(
        `CREATE UNIQUE INDEX \`session_agent_task_input_source_idx\` ON \`session_agent_task_input\` (\`parent_session_id\`,\`assistant_message_id\`,\`tool_call_id\`);`,
      )
      yield* tx.run(`CREATE INDEX \`session_agent_task_input_task_idx\` ON \`session_agent_task_input\` (\`task_id\`);`)
      yield* tx.run(`CREATE INDEX \`session_agent_task_parent_idx\` ON \`session_agent_task\` (\`parent_session_id\`);`)
      yield* tx.run(`CREATE INDEX \`session_agent_task_child_idx\` ON \`session_agent_task\` (\`child_id\`);`)
      yield* tx.run(
        `CREATE UNIQUE INDEX \`session_agent_task_active_child_idx\` ON \`session_agent_task\` (\`child_id\`) WHERE "session_agent_task"."state" != 'settled';`,
      )
      yield* tx.run(
        `CREATE INDEX \`session_input_agent_task_idx\` ON \`session_input\` (\`agent_task_id\`,\`promoted_seq\`,\`cancelled_seq\`);`,
      )
    })
  },
} satisfies DatabaseMigration.Migration
