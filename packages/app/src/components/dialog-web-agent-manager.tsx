import { createEffect, createMemo, For, onCleanup, onMount, Show } from "solid-js"
import { createStore } from "solid-js/store"
import type { Agent, AgentConfig } from "@stodex-ai/sdk/v2"
import { useQueryClient } from "@tanstack/solid-query"
import { Icon } from "@stodex-ai/ui/icon"
import { InterfaceIcon } from "@stodex-ai/ui/interface-icon"
import { useSDK } from "@/context/sdk"
import { useServerSDK } from "@/context/server-sdk"
import { useServerSync } from "@/context/server-sync"
import { useSync } from "@/context/sync"
import { useLocal } from "@/context/local"
import { useLanguage } from "@/context/language"
import { normalizeAgentList } from "@/context/global-sync/utils"
import { loadAgentsQuery } from "@/context/global-sync/bootstrap"
import { pathKey } from "@/utils/path-key"
import { webAgentDisplay } from "@/utils/web-agent-display"
import { pluginMark } from "./plugin-market/catalog"
import { Tile } from "./plugin-market/tile"
import "./settings-v2/resource-library.css"
import "./dialog-web-agent-manager.css"

const staticNames = ["intake", "architect", "scheduler", "worker", "reviewer"]
const builtInOrder = ["general", "explore", "plan"]
const displayNames: Record<string, string> = {
  general: "general-purpose",
  explore: "Explore",
  plan: "Plan",
}
const characterLabels = {
  general: { name: "web.agents.character.general", description: "web.agents.character.generalDescription" },
  explore: { name: "web.agents.character.explore", description: "web.agents.character.exploreDescription" },
  plan: { name: "web.agents.character.plan", description: "web.agents.character.planDescription" },
  coordinator: { name: "web.agents.character.coordinator", description: "web.agents.character.coordinatorDescription" },
  intake: { name: "web.agents.character.intake", description: "web.agents.character.intakeDescription" },
  architect: { name: "web.agents.character.architect", description: "web.agents.character.architectDescription" },
  scheduler: { name: "web.agents.character.scheduler", description: "web.agents.character.schedulerDescription" },
  worker: { name: "web.agents.character.worker", description: "web.agents.character.workerDescription" },
  reviewer: { name: "web.agents.character.reviewer", description: "web.agents.character.reviewerDescription" },
} as const
type Page = "list" | "menu" | "model" | "edit" | "name" | "description" | "prompt" | "create-model" | "memory"

const characterTasks = {
  general: ["web.agents.character.generalTask1", "web.agents.character.generalTask2"],
  explore: ["web.agents.character.exploreTask1", "web.agents.character.exploreTask2"],
  plan: ["web.agents.character.planTask1", "web.agents.character.planTask2"],
  coordinator: ["web.agents.character.coordinatorTask1", "web.agents.character.coordinatorTask2"],
  intake: ["web.agents.character.intakeTask1", "web.agents.character.intakeTask2"],
  architect: ["web.agents.character.architectTask1", "web.agents.character.architectTask2"],
  scheduler: ["web.agents.character.schedulerTask1", "web.agents.character.schedulerTask2"],
  worker: ["web.agents.character.workerTask1", "web.agents.character.workerTask2"],
  reviewer: ["web.agents.character.reviewerTask1", "web.agents.character.reviewerTask2"],
} as const

export default function WebAgentManager(props: { userDirectory?: string; onClose: () => void }) {
  const server = useServerSDK()()
  const serverSync = useServerSync()()
  const project = props.userDirectory ? undefined : { sdk: useSDK()(), sync: useSync()(), local: useLocal() }
  const sdk = project?.sdk ?? server.ensureDirSdkContext(props.userDirectory!)
  const queries = useQueryClient()
  const language = useLanguage()
  const agentQuery = loadAgentsQuery(sdk.scope, pathKey(sdk.directory), sdk.client)
  const cachedAgents = queries.getQueryData(agentQuery.queryKey) ?? project?.sync.data.agent ?? []
  const [state, setState] = createStore({
    page: "list" as Page,
    selected: "",
    catalog: cachedAgents as Agent[],
    loading: cachedAgents.length === 0,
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
  let panel!: HTMLElement
  let backButton!: HTMLButtonElement
  let modelButton: HTMLButtonElement | undefined
  let editButton: HTMLButtonElement | undefined
  createEffect<Page | undefined>((previous) => {
    const page = state.page
    state.loading
    queueMicrotask(() => {
      if (!state.alive || state.page !== page) return
      // A catalog refresh must not move focus away from the control being used.
      if (page === previous && panel.contains(document.activeElement)) return
      if (page !== previous) panel.scrollTop = 0
      if (page === "menu") {
        const target = previous === "model" ? modelButton : previous === "edit" ? editButton : backButton
        ;(target ?? backButton).focus({ preventScroll: true })
        return
      }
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
    return page
  })
  onCleanup(() => setState("alive", false))
  const agents = createMemo(() =>
    state.catalog.filter((agent) => !["main", "build", "statusline-setup"].includes(agent.name)
      && !(agent.native && ["compaction", "title", "summary"].includes(agent.name))),
  )
  const wrapName = (agent: Parameters<typeof displayName>[0]) =>
    displayName(agent).split(/(?<=[_-])/).map((part) => <>{part}<wbr /></>)
  const selected = createMemo(() => agents().find((agent) => agent.name === state.selected))
  const models = createMemo(() => project ? project.local.model.list() : serverSync.data.provider.connected.flatMap(id => {
    const provider = serverSync.data.provider.all.get(id)
    return provider ? Object.values(provider.models).map(model => ({ ...model, provider })) : []
  }))
  const displayName = (agent: Agent) => {
    const entry = agent.native ? characterLabels[agent.name as keyof typeof characterLabels] : undefined
    if (entry) return language.t(entry.name)
    const display = webAgentDisplay(agent.name)
    if (display.key) return language.t(display.key)
    return Object.hasOwn(displayNames, agent.name) ? displayNames[agent.name] : display.name
  }
  const description = (agent: Agent) => {
    const entry = agent.native ? characterLabels[agent.name as keyof typeof characterLabels] : undefined
    return entry ? language.t(entry.description) : agent.description
  }
  const startCreate = () => {
    setState({
      name: "",
      description: "",
      prompt: "",
      model: "inherit",
    })
    go("name")
  }
  const memoryLabel = (scope: string) => {
    if (scope === "project") return language.t("web.skills.source.project")
    if (scope === "user") return language.t("context.breakdown.user")
    if (scope === "local") return language.t("session.new.workspace.triggerLocal")
    return scope
  }
  const label = (agent: Agent) => {
    if (!agent.model) {
      const model = project ? project.local.model.current()?.name : serverSync.data.config.model
      return models().find(item => item.provider.id + "/" + item.id === model)?.name ?? model ?? language.t("web.agents.manager.default")
    }
    return (
      models().find((model) => model.provider.id === agent.model?.providerID && model.id === agent.model.modelID)
        ?.name ?? `${agent.model.providerID}/${agent.model.modelID}`
    )
  }
  let catalogRequest = 0
  const refresh = async () => {
    const request = ++catalogRequest
    const result = await sdk.client.app.agents({}, { throwOnError: true })
    if (!state.alive || request !== catalogRequest) return
    const catalog = normalizeAgentList(result.data)
    // Directory bootstrap reads this cache again after a project config change.
    queries.setQueryData(agentQuery.queryKey, catalog)
    project?.sync.set("agent", catalog)
    if (state.alive) setState("catalog", catalog)
  }
  onMount(() => {
    const reload = () => void refresh()
      .catch((error: unknown) => {
        if (state.alive) setState("error", error instanceof Error ? error.message : String(error))
      })
      .finally(() => {
        if (state.alive) setState("loading", false)
      })
    reload()
    onCleanup(server.event.listen(event => { if (event.details.type === "global.agents.updated") reload() }))
  })
  const go = (page: Page) => setState({ page, error: "", query: "" })
  const back = () => {
    if (state.saving) return
    if (state.page === "list") return props.onClose()
    if (["model", "edit"].includes(state.page)) return go("menu")
    if (state.page === "memory") return go("create-model")
    if (state.page === "create-model") return go("prompt")
    if (state.page === "prompt") return go("description")
    if (state.page === "description") return go("name")
    go("list")
  }
  const save = async (name: string, patch: AgentConfig) => {
    if (state.saving) return
    setState({ saving: true, error: "" })
    const body = { config: { agent: { [name]: patch } } }
    const options = { throwOnError: true as const }
    const projectModel = project && state.page === "model"
    await (projectModel ? sdk.client.config.update(body, options) : server.client.global.config.update(body, options))
      .then(refresh)
      .then(() => {
        if (state.alive) setState({ selected: name, page: "menu" })
      })
      .catch((error: unknown) => {
        if (state.alive) setState("error", error instanceof Error ? error.message : String(error))
      })
      .finally(() => {
        if (!state.alive) return
        setState("saving", false)
        // Disabling the submit button during a failed save can move focus outside the panel.
        if (state.error) backButton.focus({ preventScroll: true })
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
    if ((project?.sync.data.config ?? serverSync.data.config).autoMemoryEnabled === false) return void create()
    go("memory")
  }
  const visibleAgents = createMemo(() => agents().filter(agent =>
    [displayName(agent), description(agent), agent.name].some(value => value?.toLowerCase().includes(state.query.trim().toLowerCase())),
  ))
  const groups = createMemo(() => [
    {
      kind: "custom",
      title: language.t("web.agents.manager.personal"),
      items: visibleAgents()
        .filter((agent) => !agent.native && !staticNames.includes(agent.name))
        .toSorted((a, b) => a.name.localeCompare(b.name)),
    },
    {
      kind: "builtin",
      title: language.t("web.agents.manager.builtin"),
      items: visibleAgents()
        .filter((agent) => agent.native && !staticNames.includes(agent.name))
        .toSorted(
          (a, b) =>
            (builtInOrder.indexOf(a.name) < 0 ? 100 : builtInOrder.indexOf(a.name)) -
            (builtInOrder.indexOf(b.name) < 0 ? 100 : builtInOrder.indexOf(b.name)),
        ),
    },
    {
      kind: "static",
      title: language.t("web.agents.manager.static"),
      items: visibleAgents()
        .filter((agent) => staticNames.includes(agent.name))
        .toSorted((a, b) => staticNames.indexOf(a.name) - staticNames.indexOf(b.name)),
    },
  ])
  const title = () =>
    state.page === "list"
      ? language.t("web.agents.manager.title")
      : ["menu", "model", "edit"].includes(state.page)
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
      ref={panel}
      class="agent-manager-page"
      data-kb-top-layer
      aria-label={language.t("web.agents.manager.title")}
      onKeyDown={(event) => {
        if (event.key !== "Escape" || event.isComposing || event.defaultPrevented) return
        event.preventDefault()
        event.stopPropagation()
        back()
      }}
    >
      <header class="agent-page-toolbar">
        <button ref={backButton} type="button" disabled={state.saving} onClick={back}>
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
        class="web-agent-manager resource-library"
        data-component="web-agent-manager"
        data-scope={project ? "project" : "user"}
        data-page={state.page}
        data-loading={state.loading}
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
        }}
      >
        <Show when={state.page !== "menu"}>
          <header class="agent-page-heading">
            <div>
              <h1>{title()}</h1>
              <Show when={project && state.page === "model"}><p class="web-agent-manager-directory" title={sdk.directory}>
                <Icon name="folder" size="small" />
                <span>{sdk.directory}</span>
              </p></Show>
            </div>
          </header>
        </Show>
        <Show when={state.error}>
          <p role="alert">{state.error}</p>
        </Show>
        <div class="web-agent-manager-content" aria-busy={state.saving || state.loading}>
          <Show when={state.page === "list"}>
            <div class="resource-toolbar">
              <div>
                <button class="resource-primary" autofocus disabled={state.loading} onClick={startCreate}>
                  <InterfaceIcon name="plus" />
                  {language.t("web.agents.manager.create")}
                </button>
                <span class="resource-total">{language.t("web.agents.manager.title")} {agents().length}</span>
              </div>
              <label class="resource-search">
                <InterfaceIcon name="search" />
                <input
                  type="search"
                  aria-label={language.t("web.agents.manager.search")}
                  placeholder={language.t("web.agents.manager.search")}
                  value={state.query}
                  onInput={(event) => setState("query", event.currentTarget.value)}
                />
              </label>
            </div>
            <Show when={state.loading}>
              <div class="resource-empty agent-directory-loading" role="status">
                {language.t("common.loading")}
              </div>
            </Show>
            <Show when={!state.loading && state.query && !groups().some(group => group.items.length)}>
              <div class="resource-empty" role="status">{language.t("web.agents.manager.searchEmpty")}</div>
            </Show>
            <For each={state.loading ? [] : groups()}>
              {(group) => (
                <Show when={group.items.length || (group.kind === "custom" && !state.query)}>
                  <section class="resource-group" data-agent-group={group.kind}>
                    <h2>{group.title} <small>{group.items.length}</small></h2>
                    <Show when={group.kind === "custom" && !group.items.length}>
                      <div class="resource-empty">
                        <p class="web-agent-manager-empty">{language.t("web.agents.manager.personalEmpty")}</p>
                      </div>
                    </Show>
                    <div class="resource-rows agent-directory">
                      <For each={group.items}>
                        {(agent) => (
                          <div class="resource-row">
                            <button
                              class="resource-summary"
                              data-agent-name={agent.name}
                              onClick={() => {
                                setState("selected", agent.name)
                                go("menu")
                              }}
                            >
                              <span class="resource-mark">
                                <Tile item={agent.native
                                  ? { icon: "package", color: "slate", letters: "S" }
                                  : pluginMark(webAgentDisplay(agent.name).namespace ?? agent.name)} />
                              </span>
                              <span class="resource-text">
                                <span>
                                  <strong title={displayName(agent)}>{wrapName(agent)}</strong>
                                  <small>{label(agent)} · {language.t(agent.model
                                    ? "web.agents.character.selectedModel"
                                    : "web.agents.manager.inherited")}</small>
                                </span>
                                <span title={description(agent)}>{description(agent) || language.t("web.agents.manager.standardPrompt")}</span>
                              </span>
                              <InterfaceIcon name="chevron-right" />
                            </button>
                          </div>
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
                <header class="agent-detail-identity">
                  <small>{language.t(
                    staticNames.includes(agent().name)
                      ? "web.agents.character.staticRole"
                      : agent().native
                        ? "web.agents.character.builtinRole"
                        : "web.agents.character.customRole",
                  )}</small>
                  <h1>{wrapName(agent())}</h1>
                  <Show when={description(agent())}>
                    <p class="agent-detail-description">{description(agent())}</p>
                  </Show>
                </header>
                <div class="agent-detail-sections">
                  <section class="resource-group agent-detail-instructions">
                    <h2>{language.t("web.agents.character.instructions")}</h2>
                    <Show
                      when={agent().native && characterTasks[agent().name as keyof typeof characterTasks]}
                      fallback={
                        <p class="agent-detail-prompt" tabindex="0">
                          {agent().prompt || language.t("web.agents.manager.standardPrompt")}
                        </p>
                      }
                    >
                      {(tasks) => (
                        <ul class="resource-rows agent-detail-tasks">
                          <For each={tasks()}>
                            {(key) => (
                              <li class="resource-row">
                                <div class="resource-summary">
                                  <div class="resource-text">
                                    <span><strong>{language.t(key)}</strong></span>
                                    <span>{language.t(`${key}Description`)}</span>
                                  </div>
                                </div>
                              </li>
                            )}
                          </For>
                        </ul>
                      )}
                    </Show>
                  </section>
                  <section class="resource-group agent-detail-model">
                    <h2>{language.t("web.agents.manager.current")}</h2>
                    <div class="resource-rows">
                      <div class="resource-summary agent-detail-model-row">
                        <div class="resource-text">
                          <span class="agent-detail-model-name"><strong>{label(agent())}</strong></span>
                          <span class="agent-detail-model-source">{language.t(
                            agent().model ? "web.agents.character.selectedModel" : "web.agents.manager.inherited",
                          )}</span>
                        </div>
                        <button class="resource-button" ref={modelButton} type="button" onClick={() => go("model")}>
                          {language.t("web.agents.manager.editModel")}
                        </button>
                      </div>
                    </div>
                    <Show when={agent().memory}>{scope =>
                      <p class="agent-detail-memory">
                        {language.t("web.agents.character.memoryScope")} · {memoryLabel(scope())}
                      </p>
                    }</Show>
                  </section>
                </div>
                <Show when={!agent().native && !staticNames.includes(agent().name)}>
                  <button
                    class="resource-button agent-detail-edit"
                    ref={editButton}
                    type="button"
                    onClick={() => {
                      setState({
                        description: agent().description ?? "",
                        prompt: agent().prompt ?? "",
                      })
                      go("edit")
                    }}
                  >
                    <Icon name="edit" size="small" />
                    {language.t("web.agents.manager.editDefinition")}
                  </button>
                </Show>
              </div>
            )}
          </Show>
          <Show when={state.page === "edit" && selected()}>
            <form class="resource-form"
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
              <button class="resource-primary" disabled={state.saving} type="submit">
                {language.t("common.save")}
              </button>
            </form>
          </Show>
          <Show when={["name", "description", "prompt"].includes(state.page)}>
            <form class="resource-form"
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
              <button class="resource-primary" type="submit">
                {language.t("web.agents.manager.continue")}
              </button>
            </form>
          </Show>
          <Show when={state.page === "model" || state.page === "create-model"}>
            <input class="agent-model-search"
              aria-label={language.t("dialog.model.search.placeholder")}
              placeholder={language.t("dialog.model.search.placeholder")}
              value={state.query}
              onInput={(event) => setState("query", event.currentTarget.value)}
            />
            <button class="resource-choice" disabled={state.saving} onClick={() => chooseModel("inherit")}>
              {language.t("web.agents.manager.inherit")}
            </button>
            <For
              each={models().filter((model) =>
                `${model.name} ${model.provider.name} ${model.id}`.toLowerCase().includes(state.query.toLowerCase()),
              )}
            >
              {(model) => (
                <button class="resource-choice" disabled={state.saving} onClick={() => chooseModel(`${model.provider.id}/${model.id}`)}>
                  <span>{model.name}</span>
                  <span class="web-agent-manager-model">{model.provider.name}</span>
                </button>
              )}
            </For>
          </Show>
          <Show when={state.page === "memory"}>
            <p>{language.t("web.agents.manager.memory")}</p>
            <button class="resource-choice" disabled={state.saving} onClick={() => void create("project")}>
              {language.t("web.agents.manager.memoryProject")}
            </button>
            <button class="resource-choice" disabled={state.saving} onClick={() => void create()}>
              {language.t("web.agents.manager.memoryNone")}
            </button>
            <button class="resource-choice" disabled={state.saving} onClick={() => void create("user")}>
              {language.t("web.agents.manager.memoryUser")}
            </button>
            <button class="resource-choice" disabled={state.saving} onClick={() => void create("local")}>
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
