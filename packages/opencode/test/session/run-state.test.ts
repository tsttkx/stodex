import { describe, expect, test } from "bun:test"
import { Effect } from "effect"
import { cancelBackgroundJobs } from "../../src/session/run-state"
import type { BackgroundJob } from "../../src/background/job"
import type { SessionID } from "../../src/session/schema"

function stubBackground(jobs: Array<Partial<BackgroundJob.Info>>, cancelled: string[]) {
  return {
    list: () => Effect.succeed(jobs as BackgroundJob.Info[]),
    cancel: (id: string) =>
      Effect.sync(() => {
        cancelled.push(id)
      }),
  } as unknown as BackgroundJob.Interface
}

describe("SessionRunState.cancelBackgroundJobs", () => {
  test("打断级联取消主会话名下的普通后台 job", async () => {
    const cancelled: string[] = []
    const background = stubBackground(
      [
        { id: "plain-job", status: "running", metadata: { parentSessionId: "main", sessionId: "child-1" } },
        { id: "grandchild-job", status: "running", metadata: { parentSessionId: "child-1", sessionId: "child-2" } },
        { id: "unrelated-job", status: "running", metadata: { parentSessionId: "other", sessionId: "child-3" } },
      ],
      cancelled,
    )
    await Effect.runPromise(cancelBackgroundJobs(background, "main" as SessionID))
    // 直接子 job 和沿会话链的孙 job 都被取消；无关会话的不动
    expect(cancelled.toSorted()).toEqual(["grandchild-job", "plain-job"])
  })

  test("协调器流水线 job 豁免于打断级联（真实事故：Esc 打断 Main 连坐 worker 烧光重试预算）", async () => {
    const cancelled: string[] = []
    const background = stubBackground(
      [
        { id: "plain-job", status: "running", metadata: { parentSessionId: "main", sessionId: "child-1" } },
        {
          id: "pipeline-worker",
          status: "running",
          metadata: {
            parentSessionId: "main",
            sessionId: "child-2",
            coordinator_execution: "exec-001",
            coordinator_role: "worker",
          },
        },
      ],
      cancelled,
    )
    await Effect.runPromise(cancelBackgroundJobs(background, "main" as SessionID))
    // 普通子 job 照常取消;流水线 worker 归 Reactor/SQLite 所有,打断 Main 不得屠掉它
    expect(cancelled).toEqual(["plain-job"])
  })
})
