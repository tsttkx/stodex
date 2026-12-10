import { createMemo, createSignal, For, onCleanup, onMount, Show } from "solid-js"
import type { ProviderDiscoverResponse } from "@stodex-ai/sdk/v2/client"
import { MediaGeneration } from "@stodex-ai/schema/media-generation"
import { useLanguage } from "@/context/language"
import { formatServerError } from "@/utils/server-errors"
import { ModelDialog } from "./model-editor"

export function ModelDiscoveryDialog(props: {
  fetch: (signal: AbortSignal) => Promise<ProviderDiscoverResponse>
  miniMax: boolean
  exists: (id: string) => boolean
  add: (models: ProviderDiscoverResponse) => Promise<void>
  close: () => void
}) {
  const language = useLanguage()
  const l = (zh: string, en: string) => (language.locale().startsWith("zh") ? zh : en)
  const [response, setResponse] = createSignal<{ models: ProviderDiscoverResponse; error?: string }>()
  let request: AbortController | undefined
  let searchInput!: HTMLInputElement
  onCleanup(() => request?.abort())
  const fetchList = async () => {
    request?.abort()
    const controller = new AbortController()
    request = controller
    setResponse(undefined)
    try {
      const models = await props.fetch(controller.signal)
      if (!controller.signal.aborted) setResponse({ models })
    } catch (error) {
      if (controller.signal.aborted) return
      const message = formatServerError(error, language.t)
      setResponse({
        models: [],
        error: message.includes("Model discovery returned HTTP 401")
          ? l("供应商拒绝了模型列表请求（401）。请核对该服务地址使用的完整 API Key。", "The provider rejected the model list request (401). Check the full API key for this Base URL.")
          : message,
      })
    }
  }
  onMount(fetchList)
  const [search, setSearch] = createSignal("")
  const [selected, setSelected] = createSignal(new Set<string>())
  const [limit, setLimit] = createSignal(80)
  const [saving, setSaving] = createSignal(false)
  const [error, setError] = createSignal("")
  const remote = createMemo(() =>
    (response()?.models ?? []).filter(
      (model) =>
        model.id.trim() &&
        model.id.length <= 256 &&
        !/[\u0000-\u001f]/.test(model.id) &&
        !["__proto__", "constructor", "prototype"].includes(model.id),
    ),
  )
  const official = createMemo(() => {
    const found = new Set(remote().map((model) => model.id))
    return props.miniMax && response()
      ? [...MediaGeneration.imageModels, ...MediaGeneration.videoModels]
          .filter((id) => !found.has(id))
          .map((id) => ({ id }))
      : []
  })
  const matches = (model: ProviderDiscoverResponse[number]) =>
    (model.id + " " + (model.name ?? "")).toLowerCase().includes(search().trim().toLowerCase())
  const save = async () => {
    if (saving() || !response()) return
    setSaving(true)
    setError("")
    try {
      const additions = [...remote(), ...official()].filter(
        (model) => selected().has(model.id) && !props.exists(model.id),
      )
      if (additions.length) await props.add(additions)
      props.close()
    } catch (err) {
      setError(formatServerError(err, language.t))
    } finally {
      setSaving(false)
    }
  }
  const rows = (items: ProviderDiscoverResponse) => (
    <For each={items}>
      {(model) => (
        <label class="model-discover-row">
          <input
            type="checkbox"
            disabled={props.exists(model.id) || saving()}
            checked={props.exists(model.id) || selected().has(model.id)}
            onChange={(e) =>
              setSelected((previous) => {
                const next = new Set(previous)
                if (e.currentTarget.checked) next.add(model.id)
                else next.delete(model.id)
                return next
              })
            }
          />
          <span title={model.id}>{model.id}</span>
          <Show when={props.exists(model.id)}>
            <small>{l("已添加", "Added")}</small>
          </Show>
        </label>
      )}
    </For>
  )
  return (
    <ModelDialog title={l("拉取模型", "Fetch models")} close={props.close} busy={saving()}>
      <div class="model-discover-content">
        <input
          ref={searchInput}
          type="search"
          class="model-search"
          aria-label={l("筛选候选模型", "Filter available models")}
          placeholder={l("搜索模型 ID 或名称", "Search model ID or name")}
          value={search()}
          onInput={(e) => {
            setSearch(e.currentTarget.value)
            setLimit(80)
          }}
        />
        <div
          class="model-scroll-list model-discover-list"
          tabindex="0"
          role="region"
          aria-label={l("可选模型", "Available models")}
        >
          <Show when={!response()}>
            <p role="status">{l("正在向供应商请求模型列表…", "Requesting models from the provider…")}</p>
          </Show>
          <Show when={response()?.error}>
            <p class="model-error" role="alert">
              {response()?.error}{" "}
              <button type="button" class="model-soft" disabled={saving()} onClick={() => {
                searchInput.focus({ preventScroll: true })
                void fetchList()
              }}>
                {l("重试", "Retry")}
              </button>
            </p>
          </Show>
          <Show when={response() && !response()?.error}>
            <h4>
              {l("供应商返回", "From provider")} · {remote().length}
            </h4>
            <Show when={!remote().length}>
              <p>{l("供应商返回了空列表。你仍可以手动添加模型。", "The provider returned an empty list. You can still add models manually.")}</p>
            </Show>
          </Show>
          {rows(remote().filter(matches).slice(0, limit()))}
          <Show when={remote().filter(matches).length > limit()}>
            <button type="button" class="model-soft" onClick={() => setLimit(limit() + 80)}>
              {l("显示更多", "Show more")}
            </button>
          </Show>
          <Show when={official().filter(matches).length}>
            <details class="model-documented-list" open={!!search().trim()}>
              <summary>{l("从 MiniMax 官方文档手动添加", "Add from MiniMax documentation")} · {official().filter(matches).length}</summary>
              <p>{l("账号能否使用这些型号取决于供应商权限。", "Availability depends on your account permissions.")}</p>
              {rows(official().filter(matches))}
            </details>
          </Show>
          <Show when={response() && !response()?.error && search().trim() && ![...remote(), ...official()].some(matches)}>
            <p>{l("没有匹配的模型。", "No matches.")}</p>
          </Show>
        </div>
        <Show when={error()}>
          <p class="model-error" role="alert">
            {error()}
          </p>
        </Show>
      </div>
      <footer>
        <button type="button" disabled={saving()} onClick={props.close}>
          {l("取消", "Cancel")}
        </button>
        <button type="button" class="model-primary" disabled={saving() || !response() || !selected().size} onClick={() => void save()}>
          {l("添加所选", "Add selected")} ({selected().size})
        </button>
      </footer>
    </ModelDialog>
  )
}
