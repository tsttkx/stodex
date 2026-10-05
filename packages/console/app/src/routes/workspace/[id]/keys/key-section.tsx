import { json, query, action, useParams, createAsync, useSubmission } from "@solidjs/router"
import { createEffect, createMemo, createSignal, For, on, onCleanup, Show } from "solid-js"
import { IconCopy, IconCheck } from "~/component/icon"
import { Key } from "@opencode-ai/console-core/key.js"
import { withActor } from "~/context/auth.withActor"
import { createStore } from "solid-js/store"
import styles from "./key-section.module.css"
import { Actor } from "@opencode-ai/console-core/actor.js"
import { useI18n } from "~/context/i18n"
import { formError, localizeError } from "~/lib/form-error"

const removeKey = action(async (form: FormData) => {
  "use server"
  const id = form.get("id") as string | null
  if (!id) return { error: formError.idRequired }
  const workspaceID = form.get("workspaceID") as string | null
  if (!workspaceID) return { error: formError.workspaceRequired }
  return json(await withActor(() => Key.remove({ id }), workspaceID), { revalidate: listKeys.key })
}, "key.remove")

const createKey = action(async (form: FormData) => {
  "use server"
  const name = (form.get("name") as string | null)?.trim()
  if (!name) return { error: formError.nameRequired }
  const workspaceID = form.get("workspaceID") as string | null
  if (!workspaceID) return { error: formError.workspaceRequired }
  return json(
    await withActor(
      () =>
        Key.create({
          userID: Actor.assert("user").properties.userID,
          name,
        })
          .then((data) => ({ error: undefined, data }))
          .catch((e) => ({ error: e.message as string })),
      workspaceID,
    ),
    { revalidate: listKeys.key },
  )
}, "key.create")

const listKeys = query(async (workspaceID: string) => {
  "use server"
  return withActor(() => Key.list(), workspaceID)
}, "key.list")

export function KeySection() {
  const params = useParams()
  const i18n = useI18n()
  const keys = createAsync(() => listKeys(params.id!))
  const submission = useSubmission(createKey, (input) => input[0].get("workspaceID") === params.id)
  const error = createMemo(() => submission.result?.error || submission.error?.message)
  const [store, setStore] = createStore({ show: false })

  let input: HTMLInputElement

  createEffect(
    on(
      () => params.id,
      () => setStore("show", false),
    ),
  )

  createEffect(() => {
    if (!submission.pending && submission.result && !error()) {
      setStore("show", false)
    }
  })

  function show() {
    while (true) {
      submission.clear()
      if (!submission.result && !submission.error) break
    }
    setStore("show", true)
    setTimeout(() => input?.focus(), 0)
  }

  function hide() {
    setStore("show", false)
  }

  return (
    <section class={styles.root}>
      <div data-slot="section-title">
        <h2>{i18n.t("workspace.keys.title")}</h2>
        <div data-slot="title-row">
          <p>{i18n.t("workspace.keys.subtitle")}</p>
          <button data-color="primary" onClick={() => show()}>
            {i18n.t("workspace.keys.create")}
          </button>
        </div>
      </div>
      <Show when={store.show}>
        <form action={createKey} method="post" data-slot="create-form">
          <div data-slot="input-container">
            <input
              ref={(r) => (input = r)}
              data-component="input"
              name="name"
              type="text"
              placeholder={i18n.t("workspace.keys.placeholder")}
            />
            <Show when={error()}>
              {(err) => (
                <div role="alert" data-slot="form-error">
                  {localizeError(i18n.t, err())}
                </div>
              )}
            </Show>
          </div>
          <input type="hidden" name="workspaceID" value={params.id} />
          <div data-slot="form-actions">
            <button type="reset" data-color="ghost" onClick={() => hide()}>
              {i18n.t("common.cancel")}
            </button>
            <button type="submit" data-color="primary" disabled={submission.pending}>
              {submission.pending ? i18n.t("common.creating") : i18n.t("common.create")}
            </button>
          </div>
        </form>
      </Show>
      <div data-slot="api-keys-table">
        <Show
          when={keys()?.length}
          fallback={
            <div data-component="empty-state">
              <p>{i18n.t("workspace.keys.empty")}</p>
            </div>
          }
        >
          <table data-slot="api-keys-table-element">
            <thead>
              <tr>
                <th>{i18n.t("workspace.keys.table.name")}</th>
                <th>{i18n.t("workspace.keys.table.key")}</th>
                <th>{i18n.t("workspace.keys.table.createdBy")}</th>
                <th></th>
              </tr>
            </thead>
            <tbody>
              <For each={keys()!}>
                {(key) => {
                  const [copied, setCopied] = createSignal(false)
                  let copyTimer: ReturnType<typeof setTimeout> | undefined
                  onCleanup(() => clearTimeout(copyTimer))
                  const removeSubmission = useSubmission(
                    removeKey,
                    (input) => input[0].get("id") === key.id && input[0].get("workspaceID") === params.id,
                  )
                  const removeError = createMemo(() => {
                    const result = removeSubmission.result
                    return (result && "error" in result ? result.error : undefined) || removeSubmission.error?.message
                  })
                  return (
                    <tr>
                      <td data-slot="key-name">{key.name}</td>
                      <td data-slot="key-value">
                        <Show when={key.key} fallback={<span>{key.keyDisplay}</span>}>
                          <button
                            data-color="ghost"
                            disabled={copied()}
                            onClick={async (event) => {
                              const button = event.currentTarget
                              if (!key.key || !navigator.clipboard) return
                              const copied = await navigator.clipboard.writeText(key.key).then(
                                () => true,
                                () => false,
                              )
                              if (!copied || !button.isConnected) return
                              clearTimeout(copyTimer)
                              setCopied(true)
                              copyTimer = setTimeout(() => setCopied(false), 1000)
                            }}
                            title={i18n.t("workspace.keys.copyApiKey")}
                          >
                            <span>{key.keyDisplay}</span>
                            <Show when={copied()} fallback={<IconCopy style={{ width: "14px", height: "14px" }} />}>
                              <IconCheck style={{ width: "14px", height: "14px" }} />
                            </Show>
                          </button>
                        </Show>
                      </td>
                      <td data-slot="key-user-email">{key.email}</td>
                      <td data-slot="key-actions">
                        <form action={removeKey} method="post">
                          <input type="hidden" name="id" value={key.id} />
                          <input type="hidden" name="workspaceID" value={params.id} />
                          <button data-color="ghost" disabled={removeSubmission.pending}>
                            {i18n.t("workspace.keys.delete")}
                          </button>
                        </form>
                        <Show when={removeError()}>
                          {(err) => (
                            <div role="alert" data-slot="form-error">
                              {localizeError(i18n.t, err())}
                            </div>
                          )}
                        </Show>
                      </td>
                    </tr>
                  )
                }}
              </For>
            </tbody>
          </table>
        </Show>
      </div>
    </section>
  )
}
