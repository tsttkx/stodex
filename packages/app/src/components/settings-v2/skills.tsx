import { createMemo, For, onCleanup, Show } from "solid-js"
import { createStore } from "solid-js/store"
import type { SkillMode, SkillV2Info } from "@stodex-ai/sdk/v2"
import { useDialog } from "@stodex-ai/ui/context/dialog"
import { useLanguage } from "@/context/language"
import { webSkillSource } from "@/utils/web-skill-source"
import { publicWebSkills, webSkillDisplayName } from "@/utils/web-skill-catalog"
import { formatContextTokens } from "@/utils/web-context-format"
import "./skills.css"

const modes = ["on", "name-only", "user-only", "off"] as const

// Ported from src-ink/skills-panel: search, selection, sorting and serialized mode cycling.
export function SettingsSkills(props: {
  skills: readonly SkillV2Info[]
  configDirectory: string
  directory: string
  onModeChange: (name: string, mode: SkillMode) => Promise<void>
  onClose?: () => void
}) {
  const language = useLanguage()
  const dialog = useDialog()
  const [state, setState] = createStore({
    query: "",
    selected: "",
    sort: "name" as "name" | "tokens",
    error: "",
    pending: {} as Record<string, { mode: SkillMode; revision: number } | undefined>,
  })
  const writes = { tail: Promise.resolve(), revision: 0, alive: true }
  onCleanup(() => {
    writes.alive = false
  })
  let container: HTMLDivElement | undefined
  let search: HTMLInputElement | undefined
  const items = createMemo(() =>
    publicWebSkills(props.skills, props.skills).map((skill) => ({
      skill,
      name: webSkillDisplayName(skill.name, language.locale()),
      source: webSkillSource(skill, props.configDirectory, props.directory),
      tokens: Math.round([skill.name, skill.description].filter(Boolean).join(" ").length / 4),
    })),
  )
  const filtered = createMemo(() => {
    const query = state.query.trim().toLocaleLowerCase()
    return items()
      .filter((item) =>
        `${item.name} ${item.skill.name} ${item.skill.description ?? ""} ${item.source} ${language.t(`web.skills.source.${item.source}`)}`.toLocaleLowerCase().includes(query),
      )
      .toSorted(
        (a, b) => (state.sort === "tokens" ? b.tokens - a.tokens : 0) || a.name.localeCompare(b.name),
      )
  })
  const selected = () => filtered().find((item) => item.skill.name === state.selected) ?? filtered()[0]
  const focus = (name: string) => {
    setState("selected", name)
    const button = Array.from(container?.querySelectorAll<HTMLButtonElement>("[data-skill-name]") ?? []).find(
      (item) => item.dataset.skillName === name,
    )
    button?.focus()
    button?.scrollIntoView({ block: "nearest" })
  }
  const cycle = (skill: SkillV2Info) => {
    const current = state.pending[skill.name]?.mode ?? skill.mode ?? "on"
    const mode = modes[(modes.indexOf(current) + 1) % modes.length]!
    const revision = ++writes.revision
    setState({ selected: skill.name, error: "" })
    setState("pending", skill.name, { mode, revision })
    writes.tail = writes.tail
      .then(async () => {
        if (!writes.alive) return
        await props.onModeChange(skill.name, mode)
      })
      .catch((error: unknown) => {
        if (writes.alive) setState("error", error instanceof Error ? error.message : String(error))
      })
      .finally(() => {
        if (!writes.alive || state.pending[skill.name]?.revision !== revision) return
        setState("pending", skill.name, undefined)
      })
  }
  return (
    <div
      ref={container}
      class="web-settings-skills"
      data-component="web-skills-manager"
      data-kb-top-layer
      onKeyDown={(event) => {
        if (event.isComposing || event.ctrlKey || event.metaKey || event.altKey) return
        if (event.key === "Escape") {
          event.preventDefault()
          event.stopPropagation()
          if (event.target === search) {
            if (selected()) focus(selected()!.skill.name)
            else search?.blur()
            return
          }
          if (props.onClose) props.onClose()
          if (!props.onClose) dialog.close()
          return
        }
        if (event.target === search) {
          if (event.key === "Enter" && selected()) {
            event.preventDefault()
            focus(selected()!.skill.name)
          }
          return
        }
        if (event.key === "/") {
          event.preventDefault()
          search?.focus()
          return
        }
        if (event.key === "t") {
          event.preventDefault()
          setState("sort", state.sort === "name" ? "tokens" : "name")
          return
        }
        if (!["ArrowDown", "ArrowUp", "PageDown", "PageUp"].includes(event.key)) return
        event.preventDefault()
        const index = Math.max(
          0,
          filtered().findIndex((item) => item.skill.name === selected()?.skill.name),
        )
        const step = event.key.startsWith("Page") ? 10 : 1
        const next = Math.max(0, Math.min(filtered().length - 1, index + (event.key.endsWith("Up") ? -step : step)))
        const item = filtered()[next]
        if (item) focus(item.skill.name)
      }}
    >
      <p class="web-settings-skills-directory">{props.directory}</p>
      <p>{language.t("web.skills.count", { visible: filtered().length, total: items().length })}</p>
      <p class="web-settings-skills-help">{language.t("web.skills.help")}</p>
      <div class="web-settings-skills-toolbar">
        <input
          ref={search}
          aria-label={language.t("web.skills.search")}
          placeholder={language.t("web.skills.search")}
          value={state.query}
          onInput={(event) => setState("query", event.currentTarget.value)}
        />
        <button type="button" onClick={() => setState("sort", state.sort === "name" ? "tokens" : "name")}>
          {state.sort === "name" ? language.t("web.skills.sortName") : language.t("web.skills.sortTokens")}
        </button>
      </div>
      <Show when={state.error}>
        <p role="alert">{state.error}</p>
      </Show>
      <div class="web-settings-skills-list">
        <For each={filtered().map((item) => item.skill.name)}>
          {(name) => (
            <Show when={items().find((item) => item.skill.name === name)}>
              {(item) => {
                const mode = () => state.pending[name]?.mode ?? item().skill.mode ?? "on"
                return (
                  <button
                    type="button"
                    data-skill-name={name}
                    data-mode={mode()}
                    data-selected={selected()?.skill.name === name}
                    aria-label={`${item().name}: ${language.t(`web.skills.mode.${mode()}`)}`}
                    aria-busy={!!state.pending[name]}
                    title={item().skill.location}
                    onFocus={() => setState("selected", name)}
                    onClick={() => cycle(item().skill)}
                  >
                    <span class="web-settings-skills-name">{item().name}</span>
                    <span class="web-settings-skills-meta">
                      {language.t(`web.skills.source.${item().source}`)} · {language.t("web.skills.tokens", { count: formatContextTokens(item().tokens) })}
                    </span>
                    <span class="web-settings-skills-mode">{language.t(`web.skills.mode.${mode()}`)}</span>
                  </button>
                )
              }}
            </Show>
          )}
        </For>
        <Show when={!filtered().length}>
          <p>{props.skills.length ? language.t("web.skills.noMatches") : language.t("web.skills.empty")}</p>
        </Show>
      </div>
    </div>
  )
}
