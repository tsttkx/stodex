import { WebLoading } from "@/components/web-loading"
import { createEffect, createMemo, For, onCleanup, onMount, Show } from "solid-js"
import { createStore } from "solid-js/store"
import type { Agent, AgentConfig } from "@stodex-ai/sdk/v2"
import { useQueryClient } from "@tanstack/solid-query"
import { Icon } from "@stodex-ai/ui/icon"
import { useSDK } from "@/context/sdk"
import { useSync } from "@/context/sync"
import { useLocal } from "@/context/local"
import { useLanguage } from "@/context/language"
import { normalizeAgentList } from "@/context/global-sync/utils"
import { loadAgentsQuery } from "@/context/global-sync/bootstrap"
import { pathKey } from "@/utils/path-key"
import "./dialog-web-agent-manager.css"

// Same definitions and navigation as the CLI AgentsPanel, backed by the directory SDK.
const staticNames = ["intake", "architect", "scheduler", "worker", "reviewer"]
const builtInOrder = ["general", "compaction", "title", "summary", "explore", "plan"]
const displayNames: Record<string, string> = {
  general: "general-purpose",
  compaction: "compact",
  title: "terminalTitleGenerator",
  summary: "summaryGenerator",
  explore: "Explore",
  plan: "Plan",
}
const displayName = (agent: Agent) => (Object.hasOwn(displayNames, agent.name) ? displayNames[agent.name] : agent.name)
type Page =
  | "list"
  | "menu"
  | "model"
  | "definition"
  | "edit"
  | "name"
  | "description"
  | "prompt"
  | "create-model"
  | "memory"

const roleIcons = {
  general: "brain",
  title: "terminal",
  summary: "code-lines",
  compaction: "sliders",
  explore: "magnifying-glass",
  plan: "checklist",
  worker: "code",
  reviewer: "review",
  architect: "branch",
} as const

export default function WebAgentManager(props: { onClose: () => void }) {
  const sdk = useSDK()()
  const sync = useSync()()
  const queries = useQueryClient()
  const local = useLocal()
  const language = useLanguage()
  const [state, setState] = createStore({
    page: "list" as Page,
    selected: "",
    catalog: [] as Agent[],
    loading: true,
    saving: false,
    error: "",
    query: "",
    name: "",
    description: "",
    prompt: "",
    model: "inherit",
    alive: true,
  })
  let content: HTMLDivElement | undefined
  createEffect(() => {
    state.page
    state.loading
    queueMicrotask(() => {
      if (!state.alive) return
      const restored =
        state.page === "list" && state.selected
          ? Array.from(content?.querySelectorAll<HTMLButtonElement>("[data-agent-name]") ?? []).find(
              (button) => button.dataset.agentName === state.selected,
            )
          : undefined
      const target =
        restored ??
        content?.querySelector<HTMLElement>(".web-agent-manager-content :is(input,textarea,button:not(:disabled))")
      ;(target ?? content)?.focus()
    })
  })
  onCleanup(() => setState("alive", false))
  const agents = createMemo(() => state.catalog.filter((agent) => !["main", "build"].includes(agent.name)))
  const selected = createMemo(() => agents().find((agent) => agent.name === state.selected))
  const models = () => local.model.list()
  const label = (agent: Agent) => {
    if (!agent.model)
      return `${local.model.current()?.name ?? language.t("web.agents.manager.default")} (${language.t("web.agents.manager.inherited")})`
    return (
      models().find((model) => model.provider.id === agent.model?.providerID && model.id === agent.model.modelID)
        ?.name ?? `${agent.model.providerID}/${agent.model.modelID}`
    )
  }
  const refresh = async () => {
    const result = await sdk.client.app.agents({}, { throwOnError: true })
    const catalog = normalizeAgentList(result.data)
    // Directory bootstrap reads this cache again after a project config change.
    queries.setQueryData(loadAgentsQuery(sdk.scope, pathKey(sdk.directory), sdk.client).queryKey, catalog)
    sync.set("agent", catalog)
    if (state.alive) setState("catalog", catalog)
  }
  onMount(() => {
    void refresh()
      .catch((error: unknown) => {
        if (state.alive) setState("error", error instanceof Error ? error.message : String(error))
      })
      .finally(() => {
        if (state.alive) setState("loading", false)
      })
  })
  const go = (page: Page) => setState({ page, error: "", query: "" })
  const back = () => {
    if (state.saving) return
    if (state.page === "list") return props.onClose()
    if (["model", "definition", "edit"].includes(state.page)) return go("menu")
    if (state.page === "memory") return go("create-model")
    if (state.page === "create-model") return go("prompt")
    if (state.page === "prompt") return go("description")
    if (state.page === "description") return go("name")
    go("list")
  }
  const save = async (name: string, patch: AgentConfig) => {
    if (state.saving) return
    setState({ saving: true, error: "" })
    await sdk.client.config
      .update({ config: { agent: { [name]: patch } } }, { throwOnError: true })
      .then(refresh)
      .then(() => {
        if (state.alive) setState({ selected: name, page: "menu" })
      })
      .catch((error: unknown) => {
        if (state.alive) setState("error", error instanceof Error ? error.message : String(error))
      })
      .finally(() => {
        if (state.alive) setState("saving", false)
      })
  }
  const create = (memory?: "user" | "project" | "local") =>
    save(state.name.trim(), {
      description: state.description.trim(),
      prompt: state.prompt.trim(),
      mode: "subagent",
      ...(state.model !== "inherit" ? { model: state.model } : {}),
      ...(memory ? { memory } : {}),
    })
  const chooseModel = (model: string) => {
    if (state.page === "model") return void save(state.selected, { model })
    setState("model", model)
    if (sync.data.config.autoMemoryEnabled === false) return void create()
    go("memory")
  }
  const groups = createMemo(() => [
    {
      title: language.t("web.agents.manager.project"),
      items: agents()
        .filter((agent) => !agent.native && !staticNames.includes(agent.name))
        .toSorted((a, b) => a.name.localeCompare(b.name)),
    },
    {
      title: language.t("web.agents.manager.builtin"),
      items: agents()
        .filter((agent) => agent.native && !staticNames.includes(agent.name))
        .toSorted(
          (a, b) =>
            (builtInOrder.indexOf(a.name) < 0 ? 100 : builtInOrder.indexOf(a.name)) -
            (builtInOrder.indexOf(b.name) < 0 ? 100 : builtInOrder.indexOf(b.name)),
        ),
    },
    {
      title: language.t("web.agents.manager.static"),
      items: agents()
        .filter((agent) => staticNames.includes(agent.name))
        .toSorted((a, b) => staticNames.indexOf(a.name) - staticNames.indexOf(b.name)),
    },
  ])
  const title = () =>
    state.page === "list"
      ? language.t("web.agents.manager.title")
      : ["menu", "model", "definition", "edit"].includes(state.page)
        ? selected()
          ? displayName(selected()!)
          : state.selected
        : language.t("web.agents.manager.create")
  const submitField = () => {
    const page = state.page
    if (page !== "name" && page !== "description" && page !== "prompt") return
    if (!state[page].trim()) return setState("error", language.t("web.agents.manager.required"))
    if (
      page === "name" &&
      (!/^[a-zA-Z0-9_-]+$/.test(state.name.trim()) ||
        ["main", "build"].includes(state.name.trim().toLowerCase()) ||
        state.catalog.some((agent) => agent.name.toLowerCase() === state.name.trim().toLowerCase()))
    ) {
      return setState("error", language.t("web.agents.manager.invalidName"))
    }
    go(page === "name" ? "description" : page === "description" ? "prompt" : "create-model")
  }
  return (
    <section
      class="agent-manager-page"
      aria-label={language.t("web.agents.manager.title")}
      onKeyDown={(event) => {
        if (event.key !== "Escape" || event.isComposing || event.defaultPrevented) return
        event.preventDefault()
        event.stopPropagation()
        back()
      }}
    >
      <header class="agent-page-toolbar">
        <button disabled={state.saving} onClick={back}>
          <Icon name="chevron-left" size="small" />
          {language.t(
            state.page === "list"
              ? "web.activity.back"
              : state.page === "menu"
                ? "web.agents.manager.backToList"
                : "web.agents.manager.back",
          )}
        </button>
      </header>
      <div
        ref={content}
        tabindex={-1}
        class="web-agent-manager"
        data-component="web-agent-manager"
        data-page={state.page}
        data-kb-top-layer
        onKeyDown={(event) => {
          if ((event.key === "ArrowDown" || event.key === "ArrowUp") && event.target instanceof HTMLButtonElement) {
            const buttons = Array.from(content?.querySelectorAll<HTMLButtonElement>("button:not(:disabled)") ?? [])
            const index = buttons.indexOf(event.target)
            if (index < 0) return
            event.preventDefault()
            const next = buttons[(index + (event.key === "ArrowDown" ? 1 : -1) + buttons.length) % buttons.length]
            next?.focus()
            next?.scrollIntoView({ block: "nearest" })
            return
          }
          if (event.key !== "Escape" || event.isComposing) return
          event.preventDefault()
          event.stopPropagation()
          back()
        }}
      >
        <header class="agent-page-heading" classList={{ "agent-detail-heading": state.page !== "list" }}>
          <Show when={["menu", "model", "definition", "edit"].includes(state.page) && selected()}>
            {(agent) => (
              <span class="agent-detail-icon" aria-hidden="true">
                <Icon name={roleIcons[agent().name as keyof typeof roleIcons] ?? "brain"} />
              </span>
            )}
          </Show>
          <div>
            <h1>{title()}</h1>
            <p class="web-agent-manager-directory" title={sdk.directory}>
              <Icon name="folder" size="small" />
              <span>{sdk.directory}</span>
            </p>
          </div>
        </header>
        <Show when={state.error}>
          <p role="alert">{state.error}</p>
        </Show>
        <Show when={state.loading}>
          <p>
            <WebLoading fill />
          </p>
        </Show>
        <div class="web-agent-manager-content" aria-busy={state.saving}>
          <Show when={state.page === "list"}>
            <button
              class="web-agent-manager-primary"
              autofocus
              disabled={state.loading}
              onClick={() => {
                setState({ name: "", description: "", prompt: "", model: "inherit" })
                go("name")
              }}
            >
              <Icon name="plus-small" size="small" />
              {language.t("web.agents.manager.create")}
            </button>
            <Show when={!state.loading && !groups()[0].items.length}>
              <p class="web-agent-manager-empty">{language.t("web.agents.manager.empty")}</p>
            </Show>
            <For each={groups()}>
              {(group) => (
                <Show when={group.items.length}>
                  <section>
                    <h3>{group.title}</h3>
                    <div class="agent-card-grid">
                      <For each={group.items}>
                        {(agent) => (
                          <button
                            data-agent-name={agent.name}
                            onClick={() => {
                              setState("selected", agent.name)
                              go("menu")
                            }}
                          >
                            <span class="web-agent-manager-initial" aria-hidden="true">
                              <Icon
                                name={
                                  roleIcons[agent.name as keyof typeof roleIcons] ??
                                  (staticNames.includes(agent.name) ? "branch" : "brain")
                                }
                                size="normal"
                              />
                            </span>
                            <span class="web-agent-manager-summary">
                              <strong>{displayName(agent)}</strong>
                              <Show when={agent.description}>
                                <small title={agent.description}>{agent.description}</small>
                              </Show>
                            </span>
                            <span class="web-agent-manager-model">{label(agent)}</span>
                            <span class="agent-card-open" aria-hidden="true">
                              <Icon name="chevron-right" size="small" />
                            </span>
                          </button>
                        )}
                      </For>
                    </div>
                  </section>
                </Show>
              )}
            </For>
          </Show>
          <Show when={state.page === "menu" && selected()}>
            {(agent) => (
              <div class="agent-detail-overview">
                <Show when={agent().description}>
                  <p class="agent-detail-description">{agent().description}</p>
                </Show>
                <section class="agent-detail-model">
                  <dl>
                    <dt>{language.t("web.agents.manager.current")}:</dt>
                    <dd>{label(agent())}</dd>
                  </dl>
                  <button onClick={() => go("model")}>{language.t("web.agents.manager.editModel")}</button>
                </section>
                <div class="agent-detail-actions">
                  <button onClick={() => go("definition")}>
                    <span>
                      <Icon name="code" size="small" />
                      {language.t("web.agents.manager.definition")}
                    </span>
                    <Icon name="chevron-right" size="small" />
                  </button>
                  <Show when={!agent().native && !staticNames.includes(agent().name)}>
                    <button
                      onClick={() => {
                        setState({ description: agent().description ?? "", prompt: agent().prompt ?? "" })
                        go("edit")
                      }}
                    >
                      <span>
                        <Icon name="edit" size="small" />
                        {language.t("web.agents.manager.editDefinition")}
                      </span>
                      <Icon name="chevron-right" size="small" />
                    </button>
                  </Show>
                </div>
              </div>
            )}
          </Show>
          <Show when={state.page === "edit" && selected()}>
            <form
              onSubmit={(event) => {
                event.preventDefault()
                if (!state.description.trim() || !state.prompt.trim())
                  return setState("error", language.t("web.agents.manager.required"))
                void save(state.selected, { description: state.description.trim(), prompt: state.prompt.trim() })
              }}
            >
              <label for="agent-edit-use">{language.t("web.agents.manager.description")}</label>
              <textarea
                id="agent-edit-use"
                rows={2}
                value={state.description}
                disabled={state.saving}
                onInput={(event) => setState("description", event.currentTarget.value)}
              />
              <label for="agent-edit-prompt">{language.t("web.agents.manager.prompt")}</label>
              <textarea
                id="agent-edit-prompt"
                rows={6}
                value={state.prompt}
                disabled={state.saving}
                onInput={(event) => setState("prompt", event.currentTarget.value)}
              />
              <button class="web-agent-manager-primary" disabled={state.saving} type="submit">
                {language.t("common.save")}
              </button>
            </form>
          </Show>
          <Show when={state.page === "definition" && selected()}>
            {(agent) => (
              <dl>
                <dt>{language.t("web.agents.manager.description")}</dt>
                <dd>{agent().description || "—"}</dd>
                <dt>{language.t("web.agents.manager.current")}</dt>
                <dd>{label(agent())}</dd>
                <dt>{language.t("web.agents.manager.prompt")}</dt>
                <dd>{agent().prompt || language.t("web.agents.manager.standardPrompt")}</dd>
                <Show when={agent().memory}>
                  <dt>{language.t("web.agents.manager.memory")}</dt>
                  <dd>{agent().memory}</dd>
                </Show>
              </dl>
            )}
          </Show>
          <Show when={["name", "description", "prompt"].includes(state.page)}>
            <form
              onSubmit={(event) => {
                event.preventDefault()
                submitField()
              }}
            >
              <label for="agent-manager-field">
                {state.page === "name"
                  ? language.t("web.agents.manager.name")
                  : state.page === "description"
                    ? language.t("web.agents.manager.description")
                    : language.t("web.agents.manager.prompt")}
              </label>
              <Show
                when={state.page === "prompt"}
                fallback={
                  <input
                    id="agent-manager-field"
                    value={state.page === "name" ? state.name : state.description}
                    onInput={(event) =>
                      setState(state.page === "name" ? "name" : "description", event.currentTarget.value)
                    }
                  />
                }
              >
                <textarea
                  id="agent-manager-field"
                  rows={7}
                  value={state.prompt}
                  onInput={(event) => setState("prompt", event.currentTarget.value)}
                />
              </Show>
              <button class="web-agent-manager-primary" type="submit">
                {language.t("web.agents.manager.continue")}
              </button>
            </form>
          </Show>
          <Show when={state.page === "model" || state.page === "create-model"}>
            <input
              aria-label={language.t("dialog.model.search.placeholder")}
              placeholder={language.t("dialog.model.search.placeholder")}
              value={state.query}
              onInput={(event) => setState("query", event.currentTarget.value)}
            />
            <button disabled={state.saving} onClick={() => chooseModel("inherit")}>
              {language.t("web.agents.manager.inherit")}
            </button>
            <For
              each={models().filter((model) =>
                `${model.name} ${model.provider.name} ${model.id}`.toLowerCase().includes(state.query.toLowerCase()),
              )}
            >
              {(model) => (
                <button disabled={state.saving} onClick={() => chooseModel(`${model.provider.id}/${model.id}`)}>
                  <span>{model.name}</span>
                  <span class="web-agent-manager-model">{model.provider.name}</span>
                </button>
              )}
            </For>
          </Show>
          <Show when={state.page === "memory"}>
            <p>{language.t("web.agents.manager.memory")}</p>
            <button disabled={state.saving} onClick={() => void create("project")}>
              {language.t("web.agents.manager.memoryProject")}
            </button>
            <button disabled={state.saving} onClick={() => void create()}>
              {language.t("web.agents.manager.memoryNone")}
            </button>
            <button disabled={state.saving} onClick={() => void create("user")}>
              {language.t("web.agents.manager.memoryUser")}
            </button>
            <button disabled={state.saving} onClick={() => void create("local")}>
              {language.t("web.agents.manager.memoryLocal")}
            </button>
          </Show>
        </div>
        <Show when={state.saving}>
          <p role="status">{language.t("web.agents.manager.saving")}</p>
        </Show>
      </div>
    </section>
  )
}
