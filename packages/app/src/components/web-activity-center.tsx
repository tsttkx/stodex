import { createEffect, createMemo, lazy, onCleanup, onMount, Show, Suspense } from "solid-js"
import { useDialog } from "@stodex-ai/ui/context/dialog"
import { Icon } from "@stodex-ai/ui/icon"
import { useGlobal } from "@/context/global"
import { useLanguage } from "@/context/language"
import { serverName, type ServerConnection } from "@/context/server"
import { WebLoading } from "./web-loading"
import "./web-activity-center.css"

const Stats = lazy(() => import("./dialog-web-stats").then((module) => ({ default: module.DialogWebStats })))
const Tasks = lazy(() => import("./web-background-tasks"))
export type ActivityPage = "usage" | "stats" | "tasks" | "session-tasks"

export default function ActivityCenter(props: {
  connection: ServerConnection.Any
  sessionID?: string
  directory?: string
  page: ActivityPage
  onPage: (page: ActivityPage) => void
  onClose: () => void
}) {
  const lang = useLanguage()
  const dialog = useDialog()
  const ctx = useGlobal().ensureServerCtx(props.connection)
  const sdk = createMemo(() => (props.directory ? ctx.sdk.ensureDirSdkContext(props.directory) : undefined))
  const tasks = () => props.page === "tasks" || props.page === "session-tasks"
  let area!: HTMLDivElement
  let back!: HTMLButtonElement
  onMount(() => {
    const previous = document.activeElement
    back.focus({ preventScroll: true })
    const escape = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing || event.key !== "Escape" || dialog.active) return
      event.preventDefault()
      props.onClose()
    }
    window.addEventListener("keydown", escape)
    onCleanup(() => {
      window.removeEventListener("keydown", escape)
      if (previous instanceof HTMLElement && previous.isConnected) previous.focus({ preventScroll: true })
    })
  })
  createEffect(() => {
    props.page
    if (area) area.scrollTop = 0
  })
  return (
    <section
      class="activity-page"
      data-page={tasks() ? "tasks" : "usage"}
      aria-label={lang.t(tasks() ? "web.activity.tasks" : "web.activity.usage")}
    >
      <header class="activity-toolbar">
        <button ref={back} onClick={props.onClose}>
          <Icon name="chevron-left" size="small" />
          {lang.t("web.activity.back")}
        </button>
        <span class="activity-server">{serverName(props.connection)}</span>
      </header>
      <div class="activity-scroll" ref={area} data-scrollable>
        <div class="activity-column" classList={{ "usage-dashboard": !tasks() }}>
          <h1>{lang.t(tasks() ? "web.activity.tasks" : "web.activity.usage")}</h1>
          <Show when={tasks()}>
            <p class="activity-page-intro">{lang.t("web.activity.tasksDescription")}</p>
          </Show>
          <Show
            when={!tasks()}
            fallback={
              <Suspense fallback={<WebLoading />}>
                <Tasks
                  server={ctx.sdk}
                  sync={ctx.sync}
                  connection={props.connection}
                  sdk={sdk()}
                  sessionID={props.sessionID}
                  scoped={props.page === "session-tasks"}
                  onPage={props.onPage}
                  onClose={props.onClose}
                />
              </Suspense>
            }
          >
            <Suspense fallback={<WebLoading />}>
              <Stats server={ctx.sdk} weeklyDefault={props.page === "stats"} />
            </Suspense>
          </Show>
        </div>
      </div>
    </section>
  )
}
