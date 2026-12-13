import { createStore } from "solid-js/store"
import { Persist, persisted } from "@/utils/persist"
import type { ServerScope } from "@/utils/server-scope"
import type { PermissionMode } from "./permission-mode"

// The composer and Settings can be mounted at the same time. Keep one copy
// per server so that closing either view cannot lose an in-flight write.
export function createServerPermissionState(scope: ServerScope) {
  const [store, setStore, , ready] = persisted(
    {
      ...Persist.serverGlobal(scope, "permission", ["permission.v3"]),
      migrate(value) {
        if (!value || typeof value !== "object" || Array.isArray(value)) return value
        const data = value as Record<string, unknown>
        if (data.autoAccept) return value
        return {
          ...data,
          autoAccept:
            typeof data.autoAcceptEdits === "object" && data.autoAcceptEdits && !Array.isArray(data.autoAcceptEdits)
              ? data.autoAcceptEdits
              : {},
        }
      },
    },
    createStore({
      autoAccept: {} as Record<string, boolean>,
      draftMode: {} as Record<string, PermissionMode>,
    }),
  )
  return {
    store,
    setStore,
    ready,
    responded: new Map<string, number>(),
    enableVersion: new Map<string, number>(),
    ...createPermissionWrites(),
  }
}

export function createPermissionWrites() {
  const pending = new Map<string, Promise<void>>()
  const [saving, setSaving] = createStore<Record<string, boolean | undefined>>({})
  return {
    saving: (key: string) => !!saving[key],
    wait: (key: string) => pending.get(key) ?? Promise.resolve(),
    write(key: string, run: () => Promise<void>) {
      const next = (pending.get(key) ?? Promise.resolve()).catch(() => undefined).then(run)
      pending.set(key, next)
      setSaving(key, true)
      const finish = () => {
        if (pending.get(key) !== next) return
        pending.delete(key)
        setSaving(key, undefined)
      }
      void next.then(finish, finish)
      return next
    },
  }
}
