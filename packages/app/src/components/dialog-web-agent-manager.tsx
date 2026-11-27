import { createEffect, createMemo, For, onCleanup, onMount, Show } from "solid-js"
import { createStore } from "solid-js/store"
import type { Agent, AgentConfig } from "@stodex-ai/sdk/v2"
import { useQueryClient } from "@tanstack/solid-query"
import { Icon } from "@stodex-ai/ui/icon"
import { useSDK } from "@/context/sdk"
import { useServerSDK } from "@/context/server-sdk"
import { useServerSync } from "@/context/server-sync"
import { useSync } from "@/context/sync"
import { useLocal } from "@/context/local"
import { useLanguage } from "@/context/language"
import { normalizeAgentList } from "@/context/global-sync/utils"
import { loadAgentsQuery } from "@/context/global-sync/bootstrap"
import { pathKey } from "@/utils/path-key"
import { Persist, persisted } from "@/utils/persist"
import { agentCharacter, agentCharacters, agentCharacterColors, type AgentCharacter } from "@/utils/agent-character"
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
  const [appearances, setAppearances, , appearancesReady] = persisted(
    Persist.serverGlobal(sdk.scope, "agent-characters"),
    createStore<{ roles: Record<string, { portrait: AgentCharacter; color: string } | undefined> }>({ roles: {} }),
  )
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
    portrait: "buddy" as AgentCharacter,
    color: agentCharacterColors[0],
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
    appearancesReady()
    queueMicrotask(() => {
      if (!state.alive || state.page !== page) return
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
  const selected = createMemo(() => agents().find((agent) => agent.name === state.selected))
  const models = createMemo(() => project ? project.local.model.list() : serverSync.data.provider.connected.flatMap(id => {
    const provider = serverSync.data.provider.all.get(id)
    return provider ? Object.values(provider.models).map(model => ({ ...model, provider })) : []
  }))
  const displayName = (agent: Agent) => {
    const entry = agent.native ? characterLabels[agent.name as keyof typeof characterLabels] : undefined
    if (entry) return language.t(entry.name)
    return Object.hasOwn(displayNames, agent.name) ? displayNames[agent.name] : agent.name
  }
  const description = (agent: Agent) => {
    const entry = agent.native ? characterLabels[agent.name as keyof typeof characterLabels] : undefined
    return entry ? language.t(entry.description) : agent.description
  }
  const appearance = (name: string) => {
    const saved = Object.hasOwn(appearances.roles, name) ? appearances.roles[name] : undefined
    const portrait = agentCharacter(name, saved?.portrait)
    return {
      ...agentCharacters[portrait],
      pale: saved && agentCharacterColors.includes(saved.color) ? saved.color : agentCharacters[portrait].pale,
    }
  }
  const startCreate = () => {
    setState({
      name: "",
      description: "",
      prompt: "",
      model: "inherit",
      portrait: "buddy",
      color: agentCharacterColors[0],
    })
    go("name")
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
        if (["memory", "create-model", "edit"].includes(state.page))
          setAppearances("roles", name, { portrait: state.portrait, color: state.color })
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
  const groups = createMemo(() => [
    {
      kind: "builtin",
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
      kind: "custom",
      title: language.t("web.agents.manager.personal"),
      items: agents()
        .filter((agent) => !agent.native && !staticNames.includes(agent.name))
        .toSorted((a, b) => a.name.localeCompare(b.name)),
    },
    {
      kind: "static",
      title: language.t("web.agents.manager.static"),
      items: agents()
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
  const CharacterPicker = () => (
    <fieldset class="agent-character-picker" disabled={state.saving}>
      <legend>{language.t("web.agents.character.choose")}</legend>
      <div class="agent-character-options">
        <For each={Object.entries(agentCharacters)}>
          {([key, character]) => (
            <button
              type="button"
              data-character={key}
              aria-label={language.t("web.agents.character.portrait", { name: key })}
              aria-pressed={state.portrait === key}
              onClick={() => setState({ portrait: key as AgentCharacter, color: character.pale })}
            >
              <img src={character.image} alt="" width="72" height="80" />
            </button>
          )}
        </For>
      </div>
      <div class="agent-character-colors" role="group" aria-label={language.t("web.agents.character.background")}>
        <For each={agentCharacterColors}>
          {(color, index) => (
            <button
              type="button"
              data-character-color={color}
              aria-label={language.t("web.agents.character.color", { count: index() + 1 })}
              aria-pressed={state.color === color}
              style={{ "--swatch": color }}
              onClick={() => setState("color", color)}
            />
          )}
        </For>
      </div>
    </fieldset>
  )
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
        class="web-agent-manager"
        data-component="web-agent-manager"
        data-scope={project ? "project" : "user"}
        data-page={state.page}
        data-loading={state.loading || !appearancesReady()}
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
        <div class="web-agent-manager-content" aria-busy={state.saving || state.loading || !appearancesReady()}>
          <Show when={state.page === "list"}>
            <button
              class="web-agent-manager-primary"
              autofocus
              disabled={state.loading || !appearancesReady()}
              onClick={startCreate}
            >
              <Icon name="plus-small" size="small" />
              {language.t("web.agents.manager.create")}
            </button>
            <Show when={state.loading || !appearancesReady()}>
              <section class="agent-directory-loading" aria-label={language.t("common.loading")}>
                <span class="sr-only" role="status">
                  {language.t("common.loading")}
                </span>
                <div class="agent-directory" aria-hidden="true">
                  <For each={[0, 1, 2, 3]}>
                    {() => (
                      <div class="agent-character-placeholder">
                        <span />
                        <span />
                      </div>
                    )}
                  </For>
                </div>
              </section>
            </Show>
            <For each={state.loading || !appearancesReady() ? [] : groups()}>
              {(group) => (
                <Show when={group.items.length || group.kind === "custom"}>
                  <section data-agent-group={group.kind}>
                    <h3>{group.title}</h3>
                    <Show when={group.kind === "custom" && !group.items.length}>
                      <div class="agent-character-empty">
                        <button onClick={startCreate} aria-label={language.t("web.agents.character.addPartner")}>
                          <Icon name="plus-small" />
                        </button>
                        <p class="web-agent-manager-empty">{language.t("web.agents.manager.personalEmpty")}</p>
                      </div>
                    </Show>
                    <div class="agent-directory">
                      <For each={group.items}>
                        {(agent) => (
                          <button
                            class="agent-character-card"
                            data-agent-name={agent.name}
                            style={{
                              "--role-accent": appearance(agent.name).accent,
                              "--role-pale": appearance(agent.name).pale,
                            }}
                            onClick={() => {
                              setState("selected", agent.name)
                              go("menu")
                            }}
                          >
                            <span class="web-agent-manager-summary">
                              <strong>{displayName(agent)}</strong>
                              <Show when={description(agent)}>
                                <small title={agent.description}>{description(agent)}</small>
                              </Show>
                              <span class="agent-card-open">
                                {language.t("web.agents.character.learnMore")}
                                <Icon name="chevron-right" size="small" />
                              </span>
                            </span>
                            <span class="agent-character-art" aria-hidden="true">
                              <img
                                src={appearance(agent.name).image}
                                alt=""
                                width="180"
                                height="200"
                                decoding="async"
                              />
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
              <div
                class="agent-detail-overview"
                style={{
                  "--role-accent": appearance(agent().name).accent,
                  "--role-pale": appearance(agent().name).pale,
                }}
              >
                <header class="agent-detail-hero">
                  <div class="agent-detail-identity">
                    <small>
                      {language.t(
                        staticNames.includes(agent().name)
                          ? "web.agents.character.staticRole"
                          : agent().native
                            ? "web.agents.character.builtinRole"
                            : "web.agents.character.customRole",
                      )}
                    </small>
                    <h1>{displayName(agent())}</h1>
                    <Show when={displayName(agent()) !== (displayNames[agent().name] ?? agent().name)}>
                      <span class="agent-detail-id" lang="en">
                        {displayNames[agent().name] ?? agent().name}
                      </span>
                    </Show>
                    <Show when={description(agent())}>
                      <p class="agent-detail-description">{description(agent())}</p>
                    </Show>
                  </div>
                  <div class="agent-detail-illustration" aria-hidden="true">
                    <svg
                      class="agent-detail-contours"
                      viewBox="0 0 400 290"
                      preserveAspectRatio="xMidYMid slice"
                      fill="none"
                      stroke="currentColor"
                    >
                      <path d="M110 -30C160 32 102 68 147 95S232 99 215 167 277 256 338 235 398 251 450 279" />
                      <path d="M129 -30C180 37 120 61 162 82S254 91 236 165 280 234 338 217 409 240 450 259" />
                      <path d="M150 -30C199 36 141 57 181 70S278 86 256 160 286 212 339 200 412 221 450 239" />
                      <path d="M174 -30C222 42 166 50 199 59S301 79 275 157 296 190 344 184 411 202 450 218" />
                    </svg>
                    <img src={appearance(agent().name).image} alt="" width="250" height="285" />
                  </div>
                </header>
                <div class="agent-detail-sections">
                  <section class="agent-detail-instructions">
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
                        <ul class="agent-detail-tasks">
                          <For each={tasks()}>
                            {(key, index) => (
                              <li>
                                <span class="agent-detail-task-icon" aria-hidden="true">
                                  <Icon name={index() === 0 ? "magnifying-glass" : "bullet-list"} size="small" />
                                </span>
                                <div>
                                  <strong>{language.t(key)}</strong>
                                  <p>{language.t(`${key}Description`)}</p>
                                </div>
                              </li>
                            )}
                          </For>
                        </ul>
                      )}
                    </Show>
                  </section>
                  <section class="agent-detail-model">
                    <h2>{language.t("web.agents.manager.current")}</h2>
                    <p class="agent-detail-model-name">
                      <Icon name="models" size="small" />
                      {label(agent())}
                    </p>
                    <p class="agent-detail-model-source">
                      {language.t(
                        agent().model ? "web.agents.character.selectedModel" : "web.agents.manager.inherited",
                      )}
                    </p>
                    <button ref={modelButton} type="button" onClick={() => go("model")}>
                      {language.t("web.agents.manager.editModel")}
                    </button>
                    <Show when={agent().memory}>
                      <p class="agent-detail-memory">
                        {language.t("web.agents.character.memoryScope")} · {agent().memory}
                      </p>
                    </Show>
                  </section>
                </div>
                <Show when={!agent().native && !staticNames.includes(agent().name)}>
                  <button
                    class="agent-detail-edit"
                    ref={editButton}
                    type="button"
                    onClick={() => {
                      setState({
                        description: agent().description ?? "",
                        prompt: agent().prompt ?? "",
                        portrait: agentCharacter(agent().name, appearances.roles[agent().name]?.portrait),
                        color: appearance(agent().name).pale,
                      })
                      go("edit")
                    }}
                  >
                    <Icon name="edit" size="small" />
                    {language.t("web.agents.character.editRole")}
                  </button>
                </Show>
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
              <div class="agent-edit-appearance">
                <div class="agent-edit-preview" style={{ "--role-pale": state.color }}>
                  <img src={agentCharacters[state.portrait].image} alt="" width="160" height="180" />
                </div>
                <CharacterPicker />
              </div>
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
              <Show when={state.page === "name"}>
                <CharacterPicker />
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
