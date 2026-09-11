import { createHash } from "crypto"
import type { CoordinatorDatabase } from "./coordinator-database"

export const COORDINATOR_SCHEMA_VERSION = 14

/** @internal Exported for migration compatibility tests. */
export const coordinatorMigrations = [
  {
    version: 3,
    id: "coordinator-baseline-v3",
    sql: `
      CREATE TABLE coordinator_execution (
        id TEXT PRIMARY KEY,
        root_session_id TEXT NOT NULL,
        label TEXT,
        created_at INTEGER NOT NULL,
        status TEXT NOT NULL,
        legacy INTEGER NOT NULL DEFAULT 0
      );
      CREATE UNIQUE INDEX coordinator_execution_legacy
        ON coordinator_execution(legacy) WHERE legacy = 1;
      CREATE TABLE coordinator_legacy_import (
        source_path TEXT PRIMARY KEY,
        execution_id TEXT NOT NULL UNIQUE,
        imported_at INTEGER NOT NULL,
        source_fingerprint TEXT NOT NULL
      );
      CREATE TABLE coordinator_session_binding (
        session_id TEXT PRIMARY KEY,
        execution_id TEXT NOT NULL,
        bound_at INTEGER NOT NULL,
        FOREIGN KEY(execution_id) REFERENCES coordinator_execution(id) ON DELETE CASCADE
      );
      CREATE INDEX coordinator_session_execution ON coordinator_session_binding(execution_id);
      CREATE TABLE coordinator_session_scope (
        session_id TEXT PRIMARY KEY,
        execution_id TEXT NOT NULL,
        role TEXT NOT NULL,
        task_id TEXT,
        artifact_revision TEXT,
        updated_at INTEGER NOT NULL,
        FOREIGN KEY(execution_id) REFERENCES coordinator_execution(id) ON DELETE CASCADE
      );
      CREATE TABLE coordinator_session_execution_history (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        session_id TEXT NOT NULL,
        execution_id TEXT NOT NULL,
        activated_at INTEGER NOT NULL,
        deactivated_at INTEGER,
        FOREIGN KEY(execution_id) REFERENCES coordinator_execution(id) ON DELETE CASCADE
      );
      CREATE INDEX coordinator_session_history_lookup
        ON coordinator_session_execution_history(session_id, activated_at DESC);
      CREATE UNIQUE INDEX coordinator_session_history_active
        ON coordinator_session_execution_history(session_id) WHERE deactivated_at IS NULL;
      CREATE TABLE coordinator_runtime (
        execution_id TEXT PRIMARY KEY,
        revision INTEGER NOT NULL,
        data TEXT NOT NULL,
        FOREIGN KEY(execution_id) REFERENCES coordinator_execution(id) ON DELETE CASCADE
      );
      CREATE TABLE coordinator_runtime_meta (
        execution_id TEXT PRIMARY KEY,
        revision INTEGER NOT NULL,
        architect_dispatch_total INTEGER NOT NULL,
        FOREIGN KEY(execution_id) REFERENCES coordinator_execution(id) ON DELETE CASCADE
      );
      CREATE TABLE coordinator_task_runtime (
        execution_id TEXT NOT NULL,
        task_id TEXT NOT NULL,
        revision INTEGER NOT NULL,
        state_kind TEXT NOT NULL,
        data TEXT NOT NULL,
        PRIMARY KEY(execution_id, task_id),
        FOREIGN KEY(execution_id) REFERENCES coordinator_execution(id) ON DELETE CASCADE
      );
      CREATE TABLE coordinator_phase_runtime (
        execution_id TEXT NOT NULL,
        phase_id TEXT NOT NULL,
        revision INTEGER NOT NULL,
        state_kind TEXT NOT NULL,
        data TEXT NOT NULL,
        PRIMARY KEY(execution_id, phase_id),
        FOREIGN KEY(execution_id) REFERENCES coordinator_execution(id) ON DELETE CASCADE
      );
      CREATE TABLE coordinator_dispatch (
        key TEXT PRIMARY KEY,
        execution_id TEXT NOT NULL,
        subject_id TEXT NOT NULL,
        role TEXT NOT NULL CHECK(role IN ('worker', 'reviewer', 'architect')),
        state TEXT NOT NULL CHECK(state IN ('issued', 'claimed', 'started', 'superseded', 'completed')),
        job_id TEXT,
        issued_at INTEGER NOT NULL,
        claimed_at INTEGER,
        started_at INTEGER,
        artifact_revision TEXT,
        FOREIGN KEY(execution_id) REFERENCES coordinator_execution(id) ON DELETE CASCADE
      );
      CREATE UNIQUE INDEX coordinator_dispatch_active_subject
        ON coordinator_dispatch(execution_id, subject_id)
        WHERE state IN ('issued', 'claimed', 'started');
      CREATE TABLE coordinator_dispatch_action (
        dispatch_key TEXT PRIMARY KEY,
        action TEXT NOT NULL,
        subagent_type TEXT NOT NULL,
        prompt TEXT NOT NULL,
        description TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        FOREIGN KEY(dispatch_key) REFERENCES coordinator_dispatch(key) ON DELETE CASCADE
      );
      CREATE TABLE coordinator_attempt (
        execution_id TEXT NOT NULL,
        task_id TEXT NOT NULL,
        revision TEXT NOT NULL,
        worker_job_id TEXT,
        status TEXT NOT NULL CHECK(status IN ('open', 'staged', 'committed', 'invalid')),
        committed_at INTEGER,
        manifest_path TEXT,
        manifest_sha256 TEXT,
        PRIMARY KEY(execution_id, task_id, revision),
        FOREIGN KEY(execution_id) REFERENCES coordinator_execution(id) ON DELETE CASCADE
      );
      CREATE TABLE coordinator_job (
        id TEXT PRIMARY KEY,
        execution_id TEXT NOT NULL,
        dispatch_key TEXT NOT NULL UNIQUE,
        task_id TEXT NOT NULL,
        role TEXT NOT NULL CHECK(role IN ('worker', 'reviewer', 'architect')),
        artifact_revision TEXT,
        owner_process_id TEXT NOT NULL,
        status TEXT NOT NULL CHECK(status IN ('claimed', 'running', 'completed', 'error', 'cancelled')),
        created_at INTEGER NOT NULL,
        started_at INTEGER,
        heartbeat_at INTEGER NOT NULL,
        finished_at INTEGER,
        cancel_requested_at INTEGER,
        output TEXT,
        error TEXT,
        FOREIGN KEY(execution_id) REFERENCES coordinator_execution(id) ON DELETE CASCADE,
        FOREIGN KEY(dispatch_key) REFERENCES coordinator_dispatch(key) ON DELETE CASCADE
      );
      CREATE INDEX coordinator_job_execution_status
        ON coordinator_job(execution_id, status, heartbeat_at);
      CREATE TABLE coordinator_event (
        id TEXT PRIMARY KEY,
        execution_id TEXT NOT NULL,
        type TEXT NOT NULL,
        payload TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        FOREIGN KEY(execution_id) REFERENCES coordinator_execution(id) ON DELETE CASCADE
      );
      CREATE INDEX coordinator_event_execution_created
        ON coordinator_event(execution_id, created_at);
      CREATE TABLE coordinator_outbox (
        id TEXT PRIMARY KEY,
        execution_id TEXT NOT NULL,
        kind TEXT NOT NULL CHECK(kind IN ('cancel_job', 'publish_file')),
        payload TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        attempts INTEGER NOT NULL DEFAULT 0,
        completed_at INTEGER,
        last_error TEXT,
        FOREIGN KEY(execution_id) REFERENCES coordinator_execution(id) ON DELETE CASCADE
      );
      CREATE INDEX coordinator_outbox_pending
        ON coordinator_outbox(execution_id, completed_at, created_at);
      CREATE TABLE coordinator_scheduler_lease (
        execution_id TEXT PRIMARY KEY,
        owner_id TEXT NOT NULL,
        epoch INTEGER NOT NULL,
        expires_at INTEGER NOT NULL,
        FOREIGN KEY(execution_id) REFERENCES coordinator_execution(id) ON DELETE CASCADE
      );
    `,
  },
  {
    version: 4,
    id: "coordinator-reactor-v4",
    sql: `
      ALTER TABLE coordinator_execution ADD COLUMN graph_revision INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE coordinator_execution ADD COLUMN graph_hash TEXT;
      ALTER TABLE coordinator_runtime_meta ADD COLUMN graph_revision INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE coordinator_runtime_meta ADD COLUMN graph_hash TEXT;

      CREATE TABLE coordinator_task_graph (
        execution_id TEXT PRIMARY KEY,
        revision INTEGER NOT NULL,
        graph_hash TEXT NOT NULL,
        data TEXT NOT NULL,
        published_at INTEGER NOT NULL,
        FOREIGN KEY(execution_id) REFERENCES coordinator_execution(id) ON DELETE CASCADE
      );

      ALTER TABLE coordinator_job RENAME TO coordinator_job_v3;
      CREATE TABLE coordinator_job (
        id TEXT PRIMARY KEY,
        execution_id TEXT NOT NULL,
        dispatch_key TEXT NOT NULL UNIQUE,
        task_id TEXT NOT NULL,
        role TEXT NOT NULL CHECK(role IN ('worker', 'reviewer', 'architect')),
        artifact_revision TEXT,
        provider_id TEXT,
        owner_process_id TEXT NOT NULL,
        owner_epoch INTEGER NOT NULL,
        status TEXT NOT NULL CHECK(status IN ('claimed', 'running', 'completed', 'error', 'cancelled', 'orphaned', 'superseded')),
        created_at INTEGER NOT NULL,
        started_at INTEGER,
        heartbeat_at INTEGER NOT NULL,
        lease_expires_at INTEGER NOT NULL,
        finished_at INTEGER,
        cancel_requested_at INTEGER,
        output TEXT,
        error TEXT,
        FOREIGN KEY(execution_id) REFERENCES coordinator_execution(id) ON DELETE CASCADE,
        FOREIGN KEY(dispatch_key) REFERENCES coordinator_dispatch(key) ON DELETE CASCADE
      );
      INSERT INTO coordinator_job (
        id, execution_id, dispatch_key, task_id, role, artifact_revision, provider_id,
        owner_process_id, owner_epoch, status, created_at, started_at, heartbeat_at,
        lease_expires_at, finished_at, cancel_requested_at, output, error
      ) SELECT
        id, execution_id, dispatch_key, task_id, role, artifact_revision, NULL,
        owner_process_id, 1, status, created_at, started_at, heartbeat_at,
        heartbeat_at + 30000, finished_at, cancel_requested_at, output, error
      FROM coordinator_job_v3;
      DROP TABLE coordinator_job_v3;
      CREATE INDEX coordinator_job_execution_status
        ON coordinator_job(execution_id, status, heartbeat_at);

      CREATE TABLE coordinator_concurrency_slot (
        id TEXT PRIMARY KEY,
        execution_id TEXT NOT NULL,
        dispatch_key TEXT NOT NULL UNIQUE,
        job_id TEXT NOT NULL UNIQUE,
        role TEXT NOT NULL CHECK(role IN ('worker', 'reviewer', 'architect')),
        provider_id TEXT,
        owner_process_id TEXT NOT NULL,
        owner_epoch INTEGER NOT NULL,
        acquired_at INTEGER NOT NULL,
        heartbeat_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL,
        FOREIGN KEY(execution_id) REFERENCES coordinator_execution(id) ON DELETE CASCADE,
        FOREIGN KEY(job_id) REFERENCES coordinator_job(id) ON DELETE CASCADE
      );
      CREATE INDEX coordinator_concurrency_active
        ON coordinator_concurrency_slot(expires_at, execution_id, role, provider_id);

      ALTER TABLE coordinator_outbox RENAME TO coordinator_outbox_v3;
      CREATE TABLE coordinator_outbox (
        id TEXT PRIMARY KEY,
        execution_id TEXT NOT NULL,
        kind TEXT NOT NULL CHECK(kind IN ('cancel_job', 'publish_file', 'cleanup_scratch')),
        payload TEXT NOT NULL,
        idempotency_key TEXT,
        created_at INTEGER NOT NULL,
        attempts INTEGER NOT NULL DEFAULT 0,
        next_attempt_at INTEGER NOT NULL,
        claimed_by TEXT,
        claim_expires_at INTEGER,
        completed_at INTEGER,
        dead_lettered_at INTEGER,
        last_error TEXT,
        FOREIGN KEY(execution_id) REFERENCES coordinator_execution(id) ON DELETE CASCADE
      );
      INSERT INTO coordinator_outbox (
        id, execution_id, kind, payload, idempotency_key, created_at, attempts,
        next_attempt_at, completed_at, last_error
      ) SELECT id, execution_id, kind, payload, NULL, created_at, attempts, created_at, completed_at, last_error
      FROM coordinator_outbox_v3;
      DROP TABLE coordinator_outbox_v3;
      CREATE INDEX coordinator_outbox_pending
        ON coordinator_outbox(completed_at, dead_lettered_at, next_attempt_at, created_at);
      CREATE UNIQUE INDEX coordinator_outbox_idempotency
        ON coordinator_outbox(execution_id, idempotency_key) WHERE idempotency_key IS NOT NULL;

      CREATE TABLE coordinator_reactor_wake (
        project_directory TEXT NOT NULL,
        execution_id TEXT,
        reason TEXT NOT NULL,
        revision INTEGER NOT NULL,
        created_at INTEGER NOT NULL,
        claimed_by TEXT,
        claim_expires_at INTEGER,
        completed_at INTEGER,
        PRIMARY KEY(project_directory, execution_id)
      );
      CREATE INDEX coordinator_reactor_wake_pending
        ON coordinator_reactor_wake(completed_at, claim_expires_at, created_at);
    `,
  },
  {
    version: 5,
    id: "coordinator-operations-v5",
    sql: `
      ALTER TABLE coordinator_outbox RENAME TO coordinator_outbox_v4;
      CREATE TABLE coordinator_outbox (
        id TEXT PRIMARY KEY,
        execution_id TEXT NOT NULL,
        kind TEXT NOT NULL CHECK(kind IN ('cancel_job', 'publish_file', 'cleanup_scratch', 'notify_main')),
        payload TEXT NOT NULL,
        idempotency_key TEXT,
        created_at INTEGER NOT NULL,
        attempts INTEGER NOT NULL DEFAULT 0,
        next_attempt_at INTEGER NOT NULL,
        claimed_by TEXT,
        claim_expires_at INTEGER,
        completed_at INTEGER,
        dead_lettered_at INTEGER,
        resolved_at INTEGER,
        resolution TEXT,
        last_error TEXT,
        FOREIGN KEY(execution_id) REFERENCES coordinator_execution(id) ON DELETE CASCADE
      );
      INSERT INTO coordinator_outbox (
        id, execution_id, kind, payload, idempotency_key, created_at, attempts, next_attempt_at,
        claimed_by, claim_expires_at, completed_at, dead_lettered_at, last_error
      ) SELECT
        id, execution_id, kind, payload, idempotency_key, created_at, attempts, next_attempt_at,
        claimed_by, claim_expires_at, completed_at, dead_lettered_at, last_error
      FROM coordinator_outbox_v4;
      DROP TABLE coordinator_outbox_v4;
      CREATE INDEX coordinator_outbox_pending
        ON coordinator_outbox(completed_at, dead_lettered_at, next_attempt_at, created_at);
      CREATE INDEX coordinator_outbox_dead_letter
        ON coordinator_outbox(execution_id, dead_lettered_at, resolved_at);
      CREATE UNIQUE INDEX coordinator_outbox_idempotency
        ON coordinator_outbox(execution_id, idempotency_key) WHERE idempotency_key IS NOT NULL;
    `,
  },
  {
    version: 6,
    id: "coordinator-capacity-v6",
    sql: `
      ALTER TABLE coordinator_dispatch_action ADD COLUMN waiting_capacity INTEGER NOT NULL DEFAULT 0;
    `,
  },
  {
    version: 7,
    id: "coordinator-control-v7",
    sql: `
      ALTER TABLE coordinator_execution ADD COLUMN control_epoch INTEGER NOT NULL DEFAULT 1;
      ALTER TABLE coordinator_dispatch ADD COLUMN control_epoch INTEGER NOT NULL DEFAULT 1;
    `,
  },
  {
    version: 8,
    id: "coordinator-manifest-sync-v8",
    sql: `
      ALTER TABLE coordinator_outbox RENAME TO coordinator_outbox_v7;
      CREATE TABLE coordinator_outbox (
        id TEXT PRIMARY KEY,
        execution_id TEXT NOT NULL,
        kind TEXT NOT NULL CHECK(kind IN ('cancel_job', 'publish_file', 'cleanup_scratch', 'notify_main', 'sync_manifest')),
        payload TEXT NOT NULL,
        idempotency_key TEXT,
        created_at INTEGER NOT NULL,
        attempts INTEGER NOT NULL DEFAULT 0,
        next_attempt_at INTEGER NOT NULL,
        claimed_by TEXT,
        claim_expires_at INTEGER,
        completed_at INTEGER,
        dead_lettered_at INTEGER,
        resolved_at INTEGER,
        resolution TEXT,
        last_error TEXT,
        FOREIGN KEY(execution_id) REFERENCES coordinator_execution(id) ON DELETE CASCADE
      );
      INSERT INTO coordinator_outbox (
        id, execution_id, kind, payload, idempotency_key, created_at, attempts, next_attempt_at,
        claimed_by, claim_expires_at, completed_at, dead_lettered_at, resolved_at, resolution, last_error
      ) SELECT
        id, execution_id, kind, payload, idempotency_key, created_at, attempts, next_attempt_at,
        claimed_by, claim_expires_at, completed_at, dead_lettered_at, resolved_at, resolution, last_error
      FROM coordinator_outbox_v7;
      DROP TABLE coordinator_outbox_v7;
      CREATE INDEX coordinator_outbox_pending
        ON coordinator_outbox(completed_at, dead_lettered_at, next_attempt_at, created_at);
      CREATE INDEX coordinator_outbox_dead_letter
        ON coordinator_outbox(execution_id, dead_lettered_at, resolved_at);
      CREATE UNIQUE INDEX coordinator_outbox_idempotency
        ON coordinator_outbox(execution_id, idempotency_key) WHERE idempotency_key IS NOT NULL;
    `,
  },
  {
    version: 9,
    id: "coordinator-review-verdict-v9",
    sql: `
      ALTER TABLE coordinator_execution ADD COLUMN review_protocol TEXT NOT NULL DEFAULT 'text'
        CHECK(review_protocol IN ('text', 'structured'));
      CREATE TABLE coordinator_review_decision (
        reviewer_job_id TEXT PRIMARY KEY,
        execution_id TEXT NOT NULL,
        task_id TEXT NOT NULL,
        dispatch_key TEXT NOT NULL UNIQUE,
        artifact_revision TEXT NOT NULL,
        verdict TEXT NOT NULL CHECK(verdict IN ('pass', 'fail', 'invalid_spec')),
        reasons TEXT NOT NULL,
        produced_graph_revision INTEGER,
        produced_spec_hash TEXT,
        submitted_at INTEGER NOT NULL,
        FOREIGN KEY(execution_id) REFERENCES coordinator_execution(id) ON DELETE CASCADE,
        FOREIGN KEY(reviewer_job_id) REFERENCES coordinator_job(id) ON DELETE CASCADE,
        FOREIGN KEY(dispatch_key) REFERENCES coordinator_dispatch(key) ON DELETE CASCADE
      );
      CREATE INDEX coordinator_review_decision_execution
        ON coordinator_review_decision(execution_id, task_id, submitted_at);
    `,
  },
  {
    version: 10,
    id: "coordinator-context-v10",
    sql: `
      ALTER TABLE coordinator_execution ADD COLUMN context_protocol TEXT NOT NULL DEFAULT 'legacy'
        CHECK(context_protocol IN ('legacy', 'capsule_v1'));

      ALTER TABLE coordinator_review_decision RENAME TO coordinator_review_decision_v9;
      CREATE TABLE coordinator_review_decision (
        reviewer_job_id TEXT PRIMARY KEY,
        execution_id TEXT NOT NULL,
        task_id TEXT NOT NULL,
        dispatch_key TEXT NOT NULL UNIQUE,
        artifact_revision TEXT NOT NULL,
        verdict TEXT NOT NULL CHECK(verdict IN ('pass', 'fail', 'invalid_spec', 'insufficient_context')),
        reasons TEXT NOT NULL,
        produced_graph_revision INTEGER,
        produced_spec_hash TEXT,
        submitted_at INTEGER NOT NULL,
        FOREIGN KEY(execution_id) REFERENCES coordinator_execution(id) ON DELETE CASCADE,
        FOREIGN KEY(reviewer_job_id) REFERENCES coordinator_job(id) ON DELETE CASCADE,
        FOREIGN KEY(dispatch_key) REFERENCES coordinator_dispatch(key) ON DELETE CASCADE
      );
      INSERT INTO coordinator_review_decision (
        reviewer_job_id, execution_id, task_id, dispatch_key, artifact_revision, verdict, reasons,
        produced_graph_revision, produced_spec_hash, submitted_at
      ) SELECT
        reviewer_job_id, execution_id, task_id, dispatch_key, artifact_revision, verdict, reasons,
        produced_graph_revision, produced_spec_hash, submitted_at
      FROM coordinator_review_decision_v9;
      DROP TABLE coordinator_review_decision_v9;
      CREATE INDEX coordinator_review_decision_execution
        ON coordinator_review_decision(execution_id, task_id, submitted_at);

      CREATE TABLE coordinator_job_usage (
        job_id TEXT PRIMARY KEY,
        execution_id TEXT NOT NULL,
        model_turns INTEGER NOT NULL,
        tokens_input INTEGER NOT NULL,
        tokens_output INTEGER NOT NULL,
        tokens_reasoning INTEGER NOT NULL,
        tokens_cache_read INTEGER NOT NULL,
        tokens_cache_write INTEGER NOT NULL,
        cost REAL NOT NULL,
        tool_calls INTEGER NOT NULL,
        read_calls INTEGER NOT NULL,
        read_bytes INTEGER NOT NULL,
        tool_usage TEXT NOT NULL,
        context_profile TEXT NOT NULL,
        recorded_at INTEGER NOT NULL,
        FOREIGN KEY(job_id) REFERENCES coordinator_job(id) ON DELETE CASCADE,
        FOREIGN KEY(execution_id) REFERENCES coordinator_execution(id) ON DELETE CASCADE
      );
      CREATE INDEX coordinator_job_usage_execution
        ON coordinator_job_usage(execution_id, recorded_at);

      CREATE TABLE coordinator_inspection_cache (
        cache_key TEXT PRIMARY KEY,
        execution_id TEXT NOT NULL,
        task_id TEXT NOT NULL,
        spec_hash TEXT NOT NULL,
        artifact_hash TEXT NOT NULL,
        verification_hash TEXT NOT NULL,
        policy_version TEXT NOT NULL,
        verdict TEXT NOT NULL CHECK(verdict IN ('pass')),
        reasons TEXT NOT NULL,
        report TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        FOREIGN KEY(execution_id) REFERENCES coordinator_execution(id) ON DELETE CASCADE
      );
      CREATE INDEX coordinator_inspection_cache_lookup
        ON coordinator_inspection_cache(execution_id, task_id, spec_hash, artifact_hash);
    `,
  },
  {
    version: 11,
    id: "coordinator-workdir-v11",
    sql: `
      ALTER TABLE coordinator_dispatch_action ADD COLUMN workdir TEXT NOT NULL DEFAULT '.';
      ALTER TABLE coordinator_dispatch_action ADD COLUMN spec_hash TEXT;
      ALTER TABLE coordinator_session_scope ADD COLUMN dispatch_key TEXT;
      ALTER TABLE coordinator_session_scope ADD COLUMN workdir TEXT NOT NULL DEFAULT '.';
      ALTER TABLE coordinator_session_scope ADD COLUMN spec_hash TEXT;
    `,
  },
  {
    version: 12,
    id: "coordinator-resume-revision-v12",
    sql: `
      ALTER TABLE coordinator_execution ADD COLUMN last_resumed_revision INTEGER NOT NULL DEFAULT 0;
      UPDATE coordinator_execution SET last_resumed_revision = graph_revision
        WHERE graph_revision > 0 AND (status <> 'paused' OR control_epoch > 1);
    `,
  },
  {
    version: 13,
    id: "coordinator-run-concurrency-v13",
    sql: `
      ALTER TABLE coordinator_execution ADD COLUMN max_concurrency INTEGER NOT NULL DEFAULT 3
        CHECK(max_concurrency BETWEEN 1 AND 16);
    `,
  },
  {
    version: 14,
    id: "coordinator-description-v14",
    sql: `ALTER TABLE coordinator_execution ADD COLUMN description TEXT;`,
  },
] as const

export function migrateCoordinatorDatabase(database: CoordinatorDatabase) {
  database.exec(`
    CREATE TABLE IF NOT EXISTS coordinator_schema (
      version INTEGER PRIMARY KEY,
      applied_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS coordinator_migration (
      version INTEGER PRIMARY KEY,
      id TEXT NOT NULL UNIQUE,
      checksum TEXT NOT NULL,
      applied_at INTEGER NOT NULL
    );
  `)
  const current =
    database.statement("SELECT MAX(version) AS version FROM coordinator_schema").get<{ version: number | null }>()
      ?.version ?? 0
  if (current > COORDINATOR_SCHEMA_VERSION) {
    throw new Error(
      `Coordinator database schema ${current} is newer than supported schema ${COORDINATOR_SCHEMA_VERSION}`,
    )
  }

  for (const migration of coordinatorMigrations) {
    const checksum = createHash("sha256").update(migration.sql).digest("hex")
    const applied = database
      .statement("SELECT id, checksum FROM coordinator_migration WHERE version = ?")
      .get<{ id: string; checksum: string }>(migration.version)
    if (applied && (applied.id !== migration.id || applied.checksum !== checksum)) {
      throw new Error(`Coordinator migration ${migration.version} checksum mismatch`)
    }
    if (migration.version <= current) {
      if (!applied) {
        database
          .statement(
            "INSERT OR IGNORE INTO coordinator_migration (version, id, checksum, applied_at) VALUES (?, ?, ?, ?)",
          )
          .run(migration.version, migration.id, checksum, Date.now())
      }
      continue
    }

    database.exec("BEGIN IMMEDIATE")
    try {
      // 事务外的 current 读取只是快路径——两个进程可能同时读到旧版本号，都走到这里。
      // BEGIN IMMEDIATE 拿到写锁后**必须复查**：后到的进程此刻能看到先行者已提交的
      // 迁移记录，直接跳过；不复查就会重放 ALTER TABLE 而崩溃（竞态测试 ~50% 失败的根因）。
      const appliedNow = database
        .statement("SELECT 1 AS ok FROM coordinator_migration WHERE version = ?")
        .get<{ ok: number }>(migration.version)
      if (appliedNow) {
        database.exec("ROLLBACK")
        continue
      }
      database.exec(migration.sql)
      const now = Date.now()
      database
        .statement("INSERT INTO coordinator_migration (version, id, checksum, applied_at) VALUES (?, ?, ?, ?)")
        .run(migration.version, migration.id, checksum, now)
      database
        .statement("INSERT INTO coordinator_schema (version, applied_at) VALUES (?, ?)")
        .run(migration.version, now)
      database.exec("COMMIT")
    } catch (cause) {
      database.exec("ROLLBACK")
      throw cause
    }
  }
}
