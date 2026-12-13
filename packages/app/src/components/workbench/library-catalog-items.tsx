import { createMemo, For, Show } from "solid-js"
import type { Workbench } from "@stodex-ai/schema/workbench"
import { useLanguage } from "@/context/language"
import { getRelativeTime } from "@/utils/time"
import { useWorkbenchText } from "./copy"
import { libraryFileIcon, WorkbenchIcon } from "./icon"
import "./library-catalog-items.css"

export type LibraryCatalogEntry = {
  id: string
  title: string
  kind: Workbench.Kind
  path?: string
  directory?: string
  revision?: string
  description?: string
  searchMatch?: Workbench.Summary["searchMatch"]
  local?: boolean
  favorite?: boolean
  source?: string
  updatedAt?: number
  lastActivityAt?: number
  size?: number
}

const month = 30 * 24 * 60 * 60 * 1_000
const year = 365 * 24 * 60 * 60 * 1_000

export default function LibraryCatalogItems<Entry extends LibraryCatalogEntry>(props: {
  items: readonly Entry[]
  view: "grid" | "list"
  columns?: "activity" | "slides"
  label?: string
  onOpen: (item: Entry) => void
}) {
  const t = useWorkbenchText()
  const language = useLanguage()
  const slides = () => props.columns === "slides"
  const icon = (item: Entry) => item.kind === "folder" || item.kind === "space" ? item.kind : libraryFileIcon(item.path)
  const dateTime = createMemo(() => new Intl.DateTimeFormat(language.intl(), { dateStyle: "medium", timeStyle: "short" }))
  const fullDateTime = createMemo(() => new Intl.DateTimeFormat(language.intl(), { dateStyle: "long", timeStyle: "long" }))
  const relativeTime = createMemo(() => new Intl.RelativeTimeFormat(language.intl()))
  const sizeFormats = createMemo(() => ["byte", "kilobyte", "megabyte", "gigabyte", "terabyte"].map((unit) =>
    new Intl.NumberFormat(language.intl(), { style: "unit", unit, maximumFractionDigits: 1 }),
  ))
  const size = (bytes: number | undefined) => {
    if (bytes === undefined || !Number.isFinite(bytes) || bytes < 0) return "—"
    const scale = bytes < 1_000 ? 0 : Math.min(sizeFormats().length - 1, Math.floor(Math.log10(bytes) / 3))
    return sizeFormats()[scale].format(bytes / 1_000 ** scale)
  }
  const time = (item: Entry, relative = false) => {
    if (item.local) return <span>{t("localDraft")}</span>
    const value = slides() ? item.updatedAt : item.lastActivityAt ?? item.updatedAt
    if (value === undefined) return <span>—</span>
    const date = new Date(value)
    if (!Number.isFinite(date.valueOf())) return <span>—</span>
    const iso = date.toISOString()
    if (!relative) return <time datetime={iso} title={fullDateTime().format(date)}>{dateTime().format(date)}</time>
    const now = Date.now()
    const age = now - value
    const formatted = age >= year
      ? relativeTime().format(-Math.floor(age / year), "year")
      : age >= month
        ? relativeTime().format(-Math.floor(age / month), "month")
        : getRelativeTime(iso, language.t, now)
    return <time datetime={iso} title={fullDateTime().format(date)}>{formatted}</time>
  }
  const favorite = (item: Entry) => <Show when={item.favorite}>
    <span class="wb-catalog-favorite" aria-label={t("favorites")} title={t("favorites")} role="img"><WorkbenchIcon name="star" size={13} /></span>
  </Show>
  return (
    <div class="wb-items wb-catalog-items" data-kind="library" data-view={props.view} data-columns={slides() ? "slides" : "activity"}>
      <Show when={props.view === "list"} fallback={
        <For each={props.items}>{(item) => (
          <button type="button" class="wb-catalog-card" data-item-id={item.id} data-project-directory={item.directory}
            aria-label={item.title} title={item.title} onClick={() => props.onOpen(item)}>
            <span class="wb-catalog-card-icon" data-icon={icon(item)} data-page={item.kind === "page" || undefined}><WorkbenchIcon name={icon(item)} size={25} /></span>
            <span class="wb-catalog-card-body">
              <span class="wb-catalog-name"><span class="wb-catalog-title">{item.title}</span>{favorite(item)}</span>
              <Show when={item.searchMatch?.snippet || item.description}>{snippet => <span class="wb-catalog-metadata wb-catalog-match">{snippet()}</span>}</Show>
              <span class="wb-catalog-card-meta">
                {time(item)}
                <Show when={slides() && item.size !== undefined}><span>{size(item.size)}</span></Show>
              </span>
            </span>
          </button>
        )}</For>
      }>
        <table class="wb-catalog-table" aria-label={props.label ?? t("library")}>
          <colgroup><col /><col /><col /></colgroup>
          <thead>
            <tr>
              <th scope="col">{t("librarySpaceName")}</th>
              <th scope="col">{t(slides() ? "libraryCatalogModified" : "libraryCatalogSource")}</th>
              <th scope="col">{t(slides() ? "libraryCatalogSize" : "librarySpaceRecentActivity")}</th>
            </tr>
          </thead>
          <tbody>
            <For each={props.items}>{(item) => (
              <tr onClick={() => props.onOpen(item)}>
                <td>
                  <button type="button" class="wb-catalog-name" data-item-id={item.id} data-project-directory={item.directory}
                    aria-label={item.title} title={item.title}>
                    <span class="wb-catalog-file-badge" data-icon={icon(item)} data-page={item.kind === "page" || undefined}>
                      <WorkbenchIcon name={icon(item)} size={17} />
                    </span>
                    <span class="wb-catalog-title">{item.title}</span>
                    {favorite(item)}
                  </button>
                  <Show when={item.searchMatch?.field === "content"}><span class="wb-catalog-match">{item.searchMatch?.snippet}</span></Show>
                </td>
                <Show when={slides()} fallback={
                  <>
                    <td class="wb-catalog-metadata" title={item.source}>
                      <Show when={item.source} fallback="—">{(source) => (
                        <span class="wb-catalog-source">
                          <WorkbenchIcon name="space" size={15} />
                          <span>{source()}</span>
                        </span>
                      )}</Show>
                    </td>
                    <td class="wb-catalog-metadata">{time(item, true)}</td>
                  </>
                }>
                  <td class="wb-catalog-metadata">{time(item, true)}</td>
                  <td class="wb-catalog-metadata">{size(item.size)}</td>
                </Show>
              </tr>
            )}</For>
          </tbody>
        </table>
      </Show>
    </div>
  )
}
