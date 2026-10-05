import { afterAll, beforeAll, beforeEach, describe, expect, mock, test } from "bun:test"
import { drizzle } from "drizzle-orm/mysql2"
import { Actor } from "../src/actor"
import { createPool, readMigrations, type RowDataPacket } from "./fixture/mysql"

const mysqlURL = process.env.STODEX_TEST_MYSQL_URL
describe.skipIf(!mysqlURL)("Referral and invitation transaction boundaries", () => {
  const name = `stodex_referral_${crypto.randomUUID().replaceAll("-", "")}`
  const connection = new URL(mysqlURL ?? "mysql://root@127.0.0.1:43316")
  if (!["127.0.0.1", "localhost", "[::1]"].includes(connection.hostname)) throw new Error("Local MySQL required")
  const admin = createPool(connection.toString())
  connection.pathname = `/${name}`
  const pool = createPool({ uri: connection.toString(), connectionLimit: 12 })
  const database = drizzle({ client: pool })
  let Referral: typeof import("../src/referral").Referral
  let User: typeof import("../src/user").User
  let Workspace: typeof import("../src/workspace").Workspace

  beforeAll(async () => {
    await admin.query("CREATE DATABASE ??", [name])
    for (const migration of readMigrations()) for (const statement of migration.sql) await pool.query(statement)
    // Only the hosted DB transport/resource is replaced. All model methods and SQL are real.
    mock.module("@opencode-ai/console-resource", () => ({
      Resource: {
        Database: { host: "unused.invalid", username: "fixture", password: "fixture" },
        ZEN_LITE_PRICE: {},
      },
    }))
    mock.module("drizzle-orm/planetscale-serverless", () => ({ drizzle: () => database }))
    Referral = (await import("../src/referral")).Referral
    User = (await import("../src/user")).User
    Workspace = (await import("../src/workspace")).Workspace
  }, 60_000)
  beforeEach(async () => {
    for (const table of ["key", "lite", "referral_reward", "referral", "referral_code", "user", "workspace", "account"])
      await pool.query("DELETE FROM ??", [table])
    await pool.query("INSERT INTO account (id) VALUES ('acc_invitee')")
    await pool.query(
      "INSERT INTO workspace (id, name) VALUES ('wrk_inviter', 'Inviter'), ('wrk_first', 'First'), ('wrk_second', 'Second')",
    )
    await pool.query(
      "INSERT INTO user (id, workspace_id, account_id, name, role) VALUES ('usr_first', 'wrk_first', 'acc_invitee', '', 'admin'), ('usr_second', 'wrk_second', 'acc_invitee', '', 'admin')",
    )
    await pool.query(
      "INSERT INTO referral (id, workspace_id, invitee_account_id) VALUES ('ref_one', 'wrk_inviter', 'acc_invitee')",
    )
  })
  afterAll(async () => {
    await pool.end()
    await admin.query("DROP DATABASE IF EXISTS ??", [name])
    await admin.end()
    mock.restore()
  })

  const rewards = async () => {
    const [rows] = await pool.query<RowDataPacket[]>(
      "SELECT workspace_id, amount FROM referral_reward ORDER BY workspace_id",
    )
    return rows.map((row) => ({ workspaceID: String(row.workspace_id), amount: Number(row.amount) }))
  }
  const account = <T>(run: () => T) =>
    Actor.provide("account", { accountID: "acc_invitee", email: "invitee@example.test" }, run)

  test("simultaneous subscriptions in different workspaces issue only one invitee reward", async () => {
    // Hold the existing inviter reward so every competing transaction has time to read its snapshot.
    await pool.query(
      "INSERT INTO referral_reward (workspace_id, referral_id, amount) VALUES ('wrk_inviter', 'ref_one', ?)",
      [Referral.REWARD_AMOUNT],
    )
    const blocker = await pool.getConnection()
    await blocker.beginTransaction()
    await blocker.query("SELECT * FROM referral_reward WHERE workspace_id = 'wrk_inviter' FOR UPDATE")
    const pending = Promise.allSettled(
      ["first", "second"].map((suffix) =>
        Referral.completeFromLiteSubscription({ workspaceID: `wrk_${suffix}`, userID: `usr_${suffix}` }),
      ),
    )
    try {
      const deadline = Date.now() + 5000
      for (;;) {
        const [rows] = await admin.query<RowDataPacket[]>(
          "SELECT COUNT(*) AS count FROM performance_schema.data_lock_waits",
        )
        if (Number(rows[0].count) >= 2) break
        if (Date.now() > deadline) throw new Error("Competing transactions did not reach the held reward")
        await Bun.sleep(20)
      }
    } finally {
      await blocker.commit()
      blocker.release()
    }
    expect((await pending).every((result) => result.status === "fulfilled")).toBe(true)
    expect(await rewards()).toHaveLength(2)
  }, 10_000)

  test("replayed subscription completion is idempotent", async () => {
    await Referral.completeFromLiteSubscription({ workspaceID: "wrk_first", userID: "usr_first" })
    await Referral.completeFromLiteSubscription({ workspaceID: "wrk_second", userID: "usr_second" })
    await Referral.completeFromLiteSubscription({ workspaceID: "wrk_first", userID: "usr_first" })
    expect(await rewards()).toEqual([
      { workspaceID: "wrk_first", amount: Referral.REWARD_AMOUNT },
      { workspaceID: "wrk_inviter", amount: Referral.REWARD_AMOUNT },
    ])
  })

  test("manual referral completion cannot award a second workspace for the same invitee", async () => {
    await pool.query(
      "INSERT INTO lite (id, workspace_id, user_id) VALUES ('lit_first', 'wrk_first', 'usr_first'), ('lit_second', 'wrk_second', 'usr_second')",
    )
    const results = await Promise.allSettled(
      ["first", "second"].map((suffix) =>
        Referral.create({ inviterWorkspaceID: "wrk_inviter", inviteeWorkspaceID: `wrk_${suffix}` }),
      ),
    )
    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1)
    expect(await rewards()).toHaveLength(2)
  })

  test("manual completion replays the original workspace and rejects later workspace reuse", async () => {
    await pool.query(
      "INSERT INTO lite (id, workspace_id, user_id) VALUES ('lit_first', 'wrk_first', 'usr_first'), ('lit_second', 'wrk_second', 'usr_second')",
    )
    await Referral.create({ inviterWorkspaceID: "wrk_inviter", inviteeWorkspaceID: "wrk_first" })
    const replay = await Referral.create({ inviterWorkspaceID: "wrk_inviter", inviteeWorkspaceID: "wrk_first" })
    expect(replay.createdReferral).toBe(false)
    const error = await Referral.create({ inviterWorkspaceID: "wrk_inviter", inviteeWorkspaceID: "wrk_second" }).catch(
      (error: unknown) => error,
    )
    expect(error).toEqual(new Error("Referral already redeemed"))
    expect(await rewards()).toHaveLength(2)
  })

  test("reward insert failure rolls back both rewards and remains retryable", async () => {
    await pool.query(
      "CREATE TRIGGER reject_reward BEFORE INSERT ON referral_reward FOR EACH ROW BEGIN IF NEW.workspace_id = 'wrk_first' THEN SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'fixture insert rejected'; END IF; END",
    )
    try {
      const error = await Referral.completeFromLiteSubscription({
        workspaceID: "wrk_first",
        userID: "usr_first",
      }).catch((error: unknown) => error)
      expect(error).toBeInstanceOf(Error)
      expect(await rewards()).toEqual([])
    } finally {
      await pool.query("DROP TRIGGER reject_reward")
    }
    await Referral.completeFromLiteSubscription({ workspaceID: "wrk_first", userID: "usr_first" })
    expect(await rewards()).toHaveLength(2)
  })

  async function invite() {
    await pool.query("DELETE FROM user")
    await pool.query(
      "INSERT INTO user (id, workspace_id, email, name, role) VALUES ('usr_first', 'wrk_first', 'invitee@example.test', '', 'member'), ('usr_second', 'wrk_second', 'invitee@example.test', '', 'member')",
    )
  }
  test.each(["member", "workspace"])("deleted %s invitations are not adopted or given keys", async (kind) => {
    await invite()
    if (kind === "member") await pool.query("UPDATE user SET time_deleted = NOW() WHERE workspace_id = 'wrk_second'")
    if (kind === "workspace") await pool.query("UPDATE workspace SET time_deleted = NOW() WHERE id = 'wrk_second'")
    await account(() => User.joinInvitedWorkspaces())
    const [users] = await pool.query<RowDataPacket[]>(
      "SELECT account_id, email FROM user WHERE workspace_id = 'wrk_second'",
    )
    expect(users[0]).toMatchObject({ account_id: null, email: "invitee@example.test" })
    const [keys] = await pool.query<RowDataPacket[]>("SELECT workspace_id FROM `key`")
    expect(keys.map((row) => row.workspace_id)).toEqual(["wrk_first"])
  })
  test("concurrent logins adopt each invitation and create its default key once", async () => {
    await invite()
    const results = await Promise.allSettled(
      Array.from({ length: 6 }, () => account(() => User.joinInvitedWorkspaces())),
    )
    expect(results.every((result) => result.status === "fulfilled")).toBe(true)
    const [keys] = await pool.query<RowDataPacket[]>("SELECT workspace_id FROM `key` ORDER BY workspace_id")
    expect(keys.map((row) => row.workspace_id)).toEqual(["wrk_first", "wrk_second"])
  })
  test("default key failure rolls back invitation adoption for a later login", async () => {
    await invite()
    await pool.query(
      "CREATE TRIGGER reject_default_key BEFORE INSERT ON `key` FOR EACH ROW SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'fixture key rejected'",
    )
    try {
      const error = await account(() => User.joinInvitedWorkspaces()).catch((error: unknown) => error)
      expect(error).toBeInstanceOf(Error)
      const [users] = await pool.query<RowDataPacket[]>("SELECT account_id FROM user ORDER BY workspace_id")
      expect(users.map((row) => row.account_id)).toEqual([null, null])
    } finally {
      await pool.query("DROP TRIGGER reject_default_key")
    }
    await account(() => User.joinInvitedWorkspaces())
    const [keys] = await pool.query<RowDataPacket[]>("SELECT id FROM `key`")
    expect(keys).toHaveLength(2)
  })
  test("workspace deletion requires an administrator", async () => {
    await expect(
      Actor.provide(
        "user",
        { workspaceID: "wrk_first", userID: "usr_first", accountID: "acc_invitee", role: "member" },
        () => Workspace.remove(),
      ),
    ).rejects.toThrow("Action not allowed")
    const [rows] = await pool.query<RowDataPacket[]>("SELECT time_deleted FROM workspace WHERE id = 'wrk_first'")
    expect(rows[0].time_deleted).toBeNull()
    await Actor.provide(
      "user",
      { workspaceID: "wrk_first", userID: "usr_first", accountID: "acc_invitee", role: "admin" },
      () => Workspace.remove(),
    )
    const [removed] = await pool.query<RowDataPacket[]>("SELECT time_deleted FROM workspace WHERE id = 'wrk_first'")
    expect(removed[0].time_deleted).not.toBeNull()
  })
})
