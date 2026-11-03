export * as SessionRunnerNode from "./node"

import { Effect } from "effect"
import { LayerNode } from "../../effect/layer-node"
import { Node } from "../../effect/app-node"
import { llmClient } from "../../effect/app-node-platform"
import { BackgroundJob } from "../../background-job"
import { Database } from "../../database/database"
import { EventV2 } from "../../event"
import { FSUtil } from "../../fs-util"
import { Global } from "../../global"
import { Location } from "../../location"
import { SessionPlugin } from "../../plugin/session"
import { TeamStore } from "../../team-store"
import { SessionCwd } from "../cwd"
import { SessionGoal } from "../goal"
import { SessionRecovery } from "../recovery"
import { SessionStore } from "../store"
import { SessionTranscript } from "../transcript"
import { SessionRunner } from "./index"

/** Catalog/history reads do not construct the execution loop or its maintenance workers. */
export const node = LayerNode.deferred({
  service: SessionRunner.Service,
  tag: Node.tags.values.location,
  load: async () => {
    const { node } = await import("./llm")
    return node
  },
  proxy: (service) => {
    let current: SessionRunner.Interface | undefined
    const ready = service.pipe(Effect.orDie, Effect.tap((runner) => Effect.sync(() => { current = runner })))
    return SessionRunner.Service.of({
      prepare: ready.pipe(Effect.asVoid),
      run: (input) => ready.pipe(Effect.flatMap((runner) => runner.run(input))),
      query: (input) => ready.pipe(Effect.flatMap((runner) => runner.query(input))),
      compact: (input) => ready.pipe(Effect.flatMap((runner) => runner.compact(input))),
      summarize: (sessionID) => ready.pipe(Effect.flatMap((runner) => runner.summarize(sessionID))),
      cacheSafeParams: (sessionID) => ready.pipe(Effect.flatMap((runner) => runner.cacheSafeParams(sessionID))),
      // The concrete local runner implements every optional execution capability.
      fork: (input) => ready.pipe(Effect.flatMap((runner) => runner.fork!(input))),
      runTurn: (...input) => ready.pipe(Effect.flatMap((runner) => runner.runTurn!(...input))),
      evaluateSubagentStop: (...input) => ready.pipe(Effect.flatMap((runner) => runner.evaluateSubagentStop!(...input))),
      messageTask: (input) => ready.pipe(Effect.flatMap((runner) => runner.messageTask!(input))),
      resumeTeam: (sessionID) => ready.pipe(Effect.flatMap((runner) => runner.resumeTeam!(sessionID))),
      task: (input) => ready.pipe(Effect.flatMap((runner) => runner.task!(input))),
      // An unopened execution loop has no provider request or maintenance to drain.
      contextRequest: (sessionID) => Effect.suspend(() => current?.contextRequest(sessionID) ?? Effect.succeed(undefined)),
      drainMemoryExtraction: (...input) => Effect.suspend(() => current?.drainMemoryExtraction(...input) ?? Effect.void),
      interruptMaintenance: (sessionID) => Effect.suspend(() => current?.interruptMaintenance?.(sessionID) ?? Effect.void),
      releaseCacheSafeParams: (sessionID) => Effect.suspend(() => current?.releaseCacheSafeParams(sessionID) ?? Effect.void),
    })
  },
  // Hoist these global owners before opening a fresh Location. Deferred execution
  // must not recreate them inside each Location's separate memo map.
  deps: [
    Location.node, EventV2.node, BackgroundJob.node, SessionCwd.node, TeamStore.node,
    llmClient, SessionStore.node, SessionGoal.node, SessionRecovery.node,
    FSUtil.node, Global.node, SessionPlugin.node, SessionTranscript.node, Database.node,
  ],
})
