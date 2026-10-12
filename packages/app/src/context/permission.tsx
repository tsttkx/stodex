import { type Accessor, createEffect, createMemo, onCleanup } from "solid-js"
import { createStore, produce } from "solid-js/store"
import { createSimpleContext } from "@stodex-ai/ui/context"
import type { PermissionRequest } from "@stodex-ai/sdk/v2/client"
import { Persist, persisted } from "@/utils/persist"
import { useServerSDK } from "@/context/server-sdk"
import { useServerSync } from "./server-sync"
import { useParams } from "@solidjs/router"
import { decode64 } from "@/utils/base64"
import { isPermissionMode, permissionModeRules, permissionModeUpdate, type PermissionMode } from "./permission-mode"
import { adaptV2PermissionRequest } from "./session-v2-messages"
import {
  acceptKey,
  directoryAcceptKey,
  isDirectoryAutoAccepting,
  autoRespondsPermission,
} from "./permission-auto-respond"
import { workspacePermissionPattern } from "@/utils/web-permission-rules"

type PermissionRespondFn = (input: {
  sessionID: string
  permissionID: string
  response: "once" | "always" | "reject"
  directory?: string
}) => void

function isNonAllowRule(rule: unknown) {
  if (!rule) return false
  if (typeof rule === "string") return rule !== "allow"
  if (typeof rule !== "object") return false
  if (Array.isArray(rule)) return false

  for (const action of Object.values(rule)) {
    if (action !== "allow") return true
  }

  return false
}

function hasPermissionPromptRules(permission: unknown) {
  if (!permission) return false
  if (typeof permission === "string") return permission !== "allow"
  if (typeof permission !== "object") return false
  if (Array.isArray(permission)) return false

  const config = permission as Record<string, unknown>
  return Object.values(config).some(isNonAllowRule)
}

export const { use: usePermission, provider: PermissionProvider } = createSimpleContext({
  name: "Permission",
  gate: false,
  init: (props: { directory?: Accessor<string | undefined> }) => {
    const params = useParams()
    const serverSDK = useServerSDK()
    const serverSync = useServerSync()

    const permissionsEnabled = createMemo(() => {
      const directory = props.directory?.() ?? decode64(params.dir)
      if (!directory) return false
      const [store] = serverSync().child(directory)
      return hasPermissionPromptRules(store.config.permission)
    })

    const [store, setStore, _, ready] = persisted(
      {
        ...Persist.serverGlobal(serverSDK().scope, "permission", ["permission.v3"]),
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

    const writes = new Map<string, Promise<void>>()
    const [saving, setSaving] = createStore<Record<string, boolean>>({})
    const modeKey = (sessionID: string, directory: string) => `${serverSDK().scope}/${acceptKey(sessionID, directory)}`
    const sessionMode = (sessionID: string | undefined, directory: string): PermissionMode => {
      const child = serverSync().child(directory)[0]
      const value = sessionID
        ? (serverSync().session.get(sessionID) ?? child.session.find((session) => session.id === sessionID))?.metadata
            ?.permissionMode
        : (store.draftMode[directory] ?? child.config.permission_mode)
      return isPermissionMode(value) ? value : "default"
    }

    const setMode = (mode: PermissionMode, sessionID: string | undefined, directory: string) => {
      if (!sessionID) {
        setStore("draftMode", directory, mode)
        return Promise.resolve()
      }
      const key = modeKey(sessionID, directory)
      const sdk = serverSDK()
      const sync = serverSync()
      disable(sessionID, directory)
      setSaving(key, true)
      const write = (writes.get(key) ?? Promise.resolve())
        .catch(() => undefined)
        .then(async () => {
          // Read the complete metadata, including fork transcripts, before replacing it.
          const session = (await sdk.client.session.get({ sessionID, directory }, { throwOnError: true })).data
          if (!session) throw new Error("Session not found")
          if (session.metadata?.staticWorkflow !== undefined || session.metadata?.dynamicWorkflow !== undefined) {
            throw new Error("Workflow permissions are managed by the workflow")
          }
          const agent = !session.parentID && mode === "plan" && sync.child(directory)[0].agent.some(agent => agent.name === "plan" && !agent.hidden)
            ? "plan"
            : !session.parentID && mode !== "plan" && session.agent === "plan" ? "general" : undefined
          if (agent === "general") {
            await sdk
              .ensureDirSdkContext(directory)
              .client.v2.session.switchAgent({ sessionID, agent: "general" }, { throwOnError: true })
          }
          const updated = await sdk.client.session.update(
            { sessionID, directory, ...permissionModeUpdate(session, mode) },
            { throwOnError: true },
          )
          if (!updated.data) throw new Error("Permission mode was not saved")
          sync.session.remember(updated.data)
          sync.child(directory)[1]("session", (item) => item.id === sessionID, updated.data)
          // Enter Plan only after its permission guard is durable, as in the CLI.
          if (agent === "plan" && session.agent !== "plan") {
            await sdk.ensureDirSdkContext(directory).client.v2.session.switchAgent({ sessionID, agent }, { throwOnError: true })
            const planned = { ...updated.data, agent }
            sync.session.remember(planned)
            sync.child(directory)[1]("session", (item) => item.id === sessionID, planned)
          }
        })
      writes.set(key, write)
      const finish = () => {
        if (writes.get(key) !== write) return
        writes.delete(key)
        setSaving(key, false)
      }
      void write.then(finish, finish)
      return write
    }

    // When config has permission: "allow", auto-enable directory-level auto-accept
    createEffect(() => {
      if (!ready()) return
      const directory = props.directory?.() ?? decode64(params.dir)
      if (!directory) return
      const [childStore] = serverSync().child(directory)
      const perm = childStore.config.permission
      if (typeof perm === "string" && perm === "allow") {
        const key = directoryAcceptKey(directory)
        if (store.autoAccept[key] === undefined) {
          setStore(
            produce((draft) => {
              draft.autoAccept[key] = true
            }),
          )
        }
      }
    })

    const MAX_RESPONDED = 1000
    const RESPONDED_TTL_MS = 60 * 60 * 1000
    const responded = new Map<string, number>()
    const enableVersion = new Map<string, number>()

    function pruneResponded(now: number) {
      for (const [id, ts] of responded) {
        if (now - ts < RESPONDED_TTL_MS) break
        responded.delete(id)
      }

      for (const id of responded.keys()) {
        if (responded.size <= MAX_RESPONDED) break
        responded.delete(id)
      }
    }

    const respond: PermissionRespondFn = (input) => {
      const request = serverSync().session.requests.enabled
        ? serverSync().session.requests.permission(input.sessionID, input.permissionID, input.response)
        : serverSDK().client.permission.respond(input)
      request.catch(() => {
        responded.delete(input.permissionID)
      })
    }

    function respondOnce(permission: PermissionRequest, directory?: string) {
      const now = Date.now()
      const hit = responded.has(permission.id)
      responded.delete(permission.id)
      responded.set(permission.id, now)
      pruneResponded(now)
      if (hit) return
      respond({
        sessionID: permission.sessionID,
        permissionID: permission.id,
        response: "once",
        directory,
      })
    }

    function isAutoAccepting(sessionID: string, directory?: string) {
      const session = directory ? serverSync().child(directory, { bootstrap: false })[0].session : []
      return autoRespondsPermission(store.autoAccept, session, { sessionID }, directory)
    }

    function isAutoAcceptingDirectory(directory: string) {
      return isDirectoryAutoAccepting(store.autoAccept, directory)
    }

    function shouldAutoRespond(permission: PermissionRequest, directory?: string) {
      const session = directory ? serverSync().child(directory, { bootstrap: false })[0].session : []
      return autoRespondsPermission(store.autoAccept, session, permission, directory)
    }

    function bumpEnableVersion(sessionID: string, directory?: string) {
      const key = acceptKey(sessionID, directory)
      const next = (enableVersion.get(key) ?? 0) + 1
      enableVersion.set(key, next)
      return next
    }

    const unsubscribe = serverSDK().event.listen((e) => {
      const event = e.details
      if (event?.type !== "permission.asked" && event?.type !== "permission.v2.asked") return
      if (event.type === "permission.v2.asked" && !serverSync().session.requests.enabled) return

      const perm = event.type === "permission.v2.asked" ? adaptV2PermissionRequest(event.properties) : event.properties
      if (!shouldAutoRespond(perm, e.name)) return

      respondOnce(perm, e.name)
    })
    onCleanup(unsubscribe)

    function enableDirectory(directory: string) {
      const key = directoryAcceptKey(directory)
      setStore(
        produce((draft) => {
          draft.autoAccept[key] = true
        }),
      )

      serverSDK()
        .client.permission.list({ directory })
        .then((x) => {
          if (!isAutoAcceptingDirectory(directory)) return
          for (const perm of x.data ?? []) {
            if (!perm?.id) continue
            if (!shouldAutoRespond(perm, directory)) continue
            respondOnce(perm, directory)
          }
        })
        .catch(() => undefined)
    }

    function disableDirectory(directory: string) {
      const key = directoryAcceptKey(directory)
      setStore(
        produce((draft) => {
          draft.autoAccept[key] = false
        }),
      )
    }

    function enable(sessionID: string, directory: string) {
      const key = acceptKey(sessionID, directory)
      const version = bumpEnableVersion(sessionID, directory)
      setStore(
        produce((draft) => {
          draft.autoAccept[key] = true
          delete draft.autoAccept[sessionID]
        }),
      )

      serverSDK()
        .client.permission.list({ directory })
        .then((x) => {
          if (enableVersion.get(key) !== version) return
          if (!isAutoAccepting(sessionID, directory)) return
          for (const perm of x.data ?? []) {
            if (!perm?.id) continue
            if (!shouldAutoRespond(perm, directory)) continue
            respondOnce(perm, directory)
          }
        })
        .catch(() => undefined)
    }

    function disable(sessionID: string, directory?: string) {
      bumpEnableVersion(sessionID, directory)
      const key = directory ? acceptKey(sessionID, directory) : sessionID
      setStore(
        produce((draft) => {
          draft.autoAccept[key] = false
          if (!directory) return
          delete draft.autoAccept[sessionID]
        }),
      )
    }

    return {
      ready,
      mode: sessionMode,
      setMode,
      addDirectory(sessionID: string, directory: string, additional: string) {
        const key = modeKey(sessionID, directory)
        const sdk = serverSDK()
        const sync = serverSync()
        setSaving(key, true)
        const write = (writes.get(key) ?? Promise.resolve())
          .catch(() => undefined)
          .then(async () => {
            const session = (await sdk.client.session.get({ sessionID, directory }, { throwOnError: true })).data
            if (session.metadata?.staticWorkflow !== undefined || session.metadata?.dynamicWorkflow !== undefined)
              throw new Error("Workflow permissions are managed by the workflow")
            const pattern = workspacePermissionPattern(additional)
            const normalize = (value: string) => {
              const path = value.replace(/\\/g, "/").replace(/\/*\*?$/, "")
              return /^[a-z]:|^\/\//i.test(path) ? path.toLowerCase() : path
            }
            const existing = session.permission?.some((rule) => {
              if (rule.permission !== "external_directory" || rule.action !== "allow" || rule.origin === "mode")
                return false
              const root = normalize(rule.pattern)
              return normalize(additional) === root || normalize(additional).startsWith(`${root}/`)
            })
            if (existing) throw new Error("This directory is already allowed in this session.")
            const mode = session.metadata?.permissionMode
            const permission = [
              ...(session.permission ?? []).filter(
                (rule) => !(rule.permission === "external_directory" && rule.pattern === pattern),
              ),
              { permission: "external_directory", pattern, action: "allow" as const },
            ]
            const updated = await sdk.client.session.update(
              {
                sessionID,
                directory,
                permission: isPermissionMode(mode)
                  ? permissionModeUpdate({ ...session, permission }, mode).permission
                  : permission,
              },
              { throwOnError: true },
            )
            sync.session.remember(updated.data)
            sync.child(directory)[1]("session", (item) => item.id === sessionID, updated.data)
          })
        writes.set(key, write)
        const finish = () => {
          if (writes.get(key) !== write) return
          writes.delete(key)
          setSaving(key, false)
        }
        void write.then(finish, finish)
        return write
      },
      saving(sessionID: string | undefined, directory: string) {
        return !!sessionID && !!saving[modeKey(sessionID, directory)]
      },
      async waitForMode(sessionID: string, directory: string) {
        await writes.get(modeKey(sessionID, directory))
      },
      creation(directory: string) {
        const mode = sessionMode(undefined, directory)
        return { metadata: { permissionMode: mode, interactive: true }, permission: permissionModeRules(mode) }
      },
      respond,
      autoResponds(permission: PermissionRequest, directory?: string) {
        return shouldAutoRespond(permission, directory)
      },
      isAutoAccepting,
      isAutoAcceptingDirectory,
      toggleAutoAccept(sessionID: string, directory: string) {
        if (isAutoAccepting(sessionID, directory)) {
          disable(sessionID, directory)
          return
        }

        enable(sessionID, directory)
      },
      toggleAutoAcceptDirectory(directory: string) {
        if (isAutoAcceptingDirectory(directory)) {
          disableDirectory(directory)
          return
        }
        enableDirectory(directory)
      },
      enableAutoAccept(sessionID: string, directory: string) {
        if (isAutoAccepting(sessionID, directory)) return
        enable(sessionID, directory)
      },
      disableAutoAccept(sessionID: string, directory?: string) {
        disable(sessionID, directory)
      },
      permissionsEnabled,
      isPermissionAllowAll(directory: string) {
        const [childStore] = serverSync().child(directory)
        const perm = childStore.config.permission
        return typeof perm === "string" && perm === "allow"
      },
    }
  },
})
