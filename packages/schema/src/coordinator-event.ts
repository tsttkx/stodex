export * as CoordinatorEvent from "./coordinator-event"

import { Schema } from "effect"
import { define, inventory } from "./event"

/**
 * 协调器状态变更信号（轻量，不携带全量状态）：UI 收到后按需拉取
 * GET /experimental/coordinator/state。由 CoordinatorReactor 在每轮处理完
 * 执行实例后发布——所有状态变更（tick/控制动作/job 结束）都会经由 wake 走到
 * Reactor，因此单一发布点即可覆盖，且天然带 Reactor 周期（~1s）的合并节流。
 */
const Updated = define({
  type: "coordinator.updated",
  schema: {
    directory: Schema.String,
    executionID: Schema.String,
    status: Schema.String,
  },
})

export const Event = { Updated, Definitions: inventory(Updated) }
