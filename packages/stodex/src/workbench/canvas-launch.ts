import { createHash, randomUUID } from "node:crypto"
import { mkdir } from "node:fs/promises"
import path from "node:path"
import { Effect, Schema } from "effect"
import { Flock } from "@stodex-ai/core/util/flock"
import { Workbench } from "@stodex-ai/schema/workbench"
import type { CanvasAdmission } from "./launch"
import { checkPath, readWorkbench, saveWorkbench, WorkbenchConflict, writeText } from "./store"

const Receipt = Schema.Struct({
  fingerprint: Schema.String,
  itemID: Workbench.ID,
  revision: Schema.String,
  accepted: Schema.Boolean,
})

export type CanvasCreation = { title: string; description: string; data: Workbench.Workflow }
export type CanvasIntent = CanvasAdmission & { itemID: string; revision: string }

export function canvasLaunch<A, E, R>(options: {
  directory: string
  sessionID: string
  requestID: string
  payload: { id?: string; expectedRevision?: string; args: unknown; mode: string; nodeID?: string; create?: CanvasCreation }
  authorize: (itemID: string) => Effect.Effect<A, E, R>
  start: (intent: CanvasIntent) => Effect.Effect<{ runId: string }, E, R>
}) {
  const key = createHash("sha256").update(JSON.stringify([options.sessionID, options.requestID])).digest("hex")
  const file = path.join(options.directory, ".stodex", "workspace", "launches", key + ".json")
  const fingerprint = createHash("sha256").update(JSON.stringify(options.payload, (_key, value: unknown) =>
    value && typeof value === "object" && !Array.isArray(value)
      ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)) : value)).digest("hex")
  const runId = "wfr_" + key.slice(0, 32)
  return Effect.gen(function* () {
    yield* Flock.effect(file)
    const receipt = yield* Effect.tryPromise({ try: async () => {
      await checkPath(options.directory, file)
      if (await Bun.file(file).exists()) {
        const saved = Schema.decodeUnknownSync(Receipt)(await Bun.file(file).json())
        if (saved.fingerprint !== fingerprint) throw new WorkbenchConflict("This launch request ID was already used with different inputs")
        return saved
      }
      const created = {
        fingerprint, itemID: options.payload.id ?? `wsi_${Date.now().toString(16).padStart(12, "0")}_${randomUUID()}`,
        revision: options.payload.expectedRevision ?? (options.payload.create ? randomUUID() : ""), accepted: false,
      }
      await mkdir(path.dirname(file), { recursive: true })
      await writeText(options.directory, file, JSON.stringify(created))
      return created
    }, catch: (error) => error instanceof Error ? error : new Error(String(error)) })
    yield* options.authorize(receipt.itemID)
    if (!receipt.accepted) {
      let admitted = false
      const result = yield* options.start({
        itemID: receipt.itemID, revision: receipt.revision, runId,
        // The runtime commits this only after permission and its initial recoverable snapshot,
        // immediately before dispatching any node. A lost response cannot start the graph twice.
        accept: async () => {
          await writeText(options.directory, file, JSON.stringify({ ...receipt, accepted: true }))
          admitted = true
        },
      })
      if (!admitted || result.runId !== runId) return yield* Effect.fail(new Error("The workflow did not confirm its reserved launch"))
    }
    return { runId, id: receipt.itemID, revision: receipt.revision }
  }).pipe(Effect.scoped)
}

export async function saveLaunchDraft(directory: string, owner: string, create: CanvasCreation, intent: CanvasIntent) {
  const file = path.join(directory, ".stodex", "workspace", "items", intent.itemID + ".json")
  await checkPath(directory, file)
  if (await Bun.file(file).exists()) {
    const item = await readWorkbench(directory, intent.itemID)
    if (item.revision !== intent.revision || item.sourceSessionID !== owner || item.data.kind !== "workflow")
      throw new WorkbenchConflict("The saved draft changed before launch. Review its current revision before running it.")
    return item
  }
  return saveWorkbench(directory, { ...create, id: intent.itemID, sourceSessionID: owner }, { creationRevision: intent.revision })
}
