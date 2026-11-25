import { DataProvider } from "@stodex-ai/session-ui/context"
import { showToast } from "@/utils/toast"
import { base64Encode } from "@stodex-ai/core/util/encode"
import { useLocation, useNavigate, useParams, useSearchParams } from "@solidjs/router"
import {
  type Accessor,
  createEffect,
  createMemo,
  createResource,
  For,
  lazy,
  onMount,
  onCleanup,
  type ParentProps,
  Show,
  Suspense,
  useContext,
} from "solid-js"
import { createStore } from "solid-js/store"
import { Portal } from "solid-js/web"
import { isWebInterface, usePlatform } from "@/context/platform"
import { WebApplicationLoading } from "@/components/web-application-loading"
import { WorkbenchPresentation } from "@/components/workbench/presentation"
import { useLanguage } from "@/context/language"
import { LocalProvider } from "@/context/local"
import { SDKProvider } from "@/context/sdk"
import { useSync } from "@/context/sync"
import { decode64 } from "@/utils/base64"
import { Schema } from "effect"
import type { ServerConnection } from "@/context/server"
import { sessionHref } from "@/utils/session-route"
import { useServerSync } from "@/context/server-sync"
import { useSettings } from "@/context/settings"

const AgentManager = lazy(() => import("@/components/dialog-web-agent-manager"))
const Workbench = lazy(() => import("@/components/workbench/page"))

export function DirectoryDataProvider(
  props: ParentProps<{
    directory: string | Accessor<string>
    draftID?: string
    server?: Accessor<ServerConnection.Key | undefined>
  }>,
) {
  const location = useLocation()
  const navigate = useNavigate()
  const params = useParams()
  const sync = useSync()
  const serverSync = useServerSync()
  const settings = useSettings()
  const platform = usePlatform()
  const [query, setQuery] = useSearchParams<{ activity?: string; workbenchItem?: string; workbenchTable?: string; workbenchDirectory?: string; workbenchCreate?: string }>()
  const workbench = (): "workflows" | "experience" | undefined => {
    const page = query.activity
    if (page === "workflows" || page === "experience") return page
  }
  const managing = () =>
    isWebInterface(platform) && (query.activity === "agents" || !!workbench())
  const presentation = useContext(WorkbenchPresentation)
  const displayed = () => presentation ? presentation.activity() : query.activity
  const coveringChat = () => isWebInterface(platform) && ["agents", "workflows", "experience"].includes(displayed() ?? "")
  const [page, setPage] = createStore({ mount: undefined as HTMLElement | undefined })
  onMount(() => setPage("mount", document.getElementById("stodex-web-application-surface") ?? undefined))
  const directory = () => (typeof props.directory === "function" ? props.directory() : props.directory)
  const slug = createMemo(() => base64Encode(directory()))
  const href = (sessionID: string) => {
    const server = props.server?.()
    if (server) return sessionHref(server, sessionID)
    return `/${slug()}/session/${sessionID}`
  }

  createEffect(() => {
    // The new layout also redirects /:dir/session into a draft. Normalizing
    // that temporary route can race the redirect and allocate a second draft.
    if (props.draftID || props.server?.() || (!params.id && settings.general.newLayoutDesigns())) return
    const next = sync().data.path.directory
    if (!next || next === directory()) return
    const path = location.pathname.slice(slug().length + 1)
    navigate(`/${base64Encode(next)}${path}${location.search}${location.hash}`, { replace: true })
  })

  createResource(
    () => params.id,
    (id) =>
      sync()
        .session.sync(id)
        .catch(() => {}),
  )

  createEffect(() => {
    const sessionID = params.id
    if (!sessionID) return
    const sessions = serverSync().session
    sessions.pin(sessionID)
    // Cleanup belongs to the store that was pinned. Reading the reactive
    // server accessor while its route is being disposed re-enters that teardown.
    onCleanup(() => sessions.unpin(sessionID))
  })

  return (
    <Show when={directory()} keyed>
      {(directory) => {
        const workbenchPages = createMemo<("workflows" | "experience")[]>((previous = []) => {
          const current = workbench()
          return current && !previous.includes(current) ? [...previous, current] : previous
        })
        return (
          <DataProvider
            data={sync().data}
            directory={directory}
            onNavigateToSession={(sessionID: string) => navigate(href(sessionID))}
            onSessionHref={href}
          >
            <LocalProvider>
              <div
                style={{ display: "contents", visibility: coveringChat() ? "hidden" : undefined }}
                inert={coveringChat()}
                aria-hidden={coveringChat() ? "true" : undefined}
              >
                {props.children}
              </div>
              <Show when={(managing() || coveringChat() || workbenchPages().length > 0) && page.mount}>
                {(mount) => (
                  <Portal mount={mount()}>
                    <Suspense fallback={<WebApplicationLoading />}>
                      <Show when={displayed() === "agents"}>
                        <div class="web-standalone-page" inert={query.activity !== "agents"}>
                          <AgentManager
                            onClose={() => setQuery({ activity: undefined }, { scroll: false, replace: true })}
                          />
                        </div>
                      </Show>
                    </Suspense>
                    <For each={workbenchPages()}>
                      {(page) => (
                        <div class="web-standalone-page" data-workbench-page={page} style={{ display: displayed() === page ? undefined : "none" }} inert={workbench() !== page}>
                          <Suspense fallback={<WebApplicationLoading />}>
                            <Workbench
                              page={page}
                              active={workbench() === page}
                              onClose={() => setQuery({ activity: undefined, workbenchItem: undefined, workbenchTable: undefined, workbenchDirectory: undefined, workbenchCreate: undefined }, { scroll: false, replace: true })}
                            />
                          </Suspense>
                        </div>
                      )}
                    </For>
                  </Portal>
                )}
              </Show>
            </LocalProvider>
          </DataProvider>
        )
      }}
    </Show>
  )
}

export const ProjectDirString = Schema.String.pipe(Schema.brand("ProjectDirString"))
export type ProjectDirString = Schema.Schema.Type<typeof ProjectDirString>

export function decodeDirectory(dir: string): ProjectDirString | undefined {
  const decoded = decode64(dir)
  if (!decoded) return
  return ProjectDirString.make(decoded)
}

export default function Layout(props: ParentProps) {
  const params = useParams()
  const language = useLanguage()
  const navigate = useNavigate()
  let invalid = ""

  const resolved = createMemo(() => {
    if (!params.dir) return ""
    return decodeDirectory(params.dir) ?? ""
  })

  createEffect(() => {
    const dir = params.dir
    if (!dir) return
    if (resolved()) {
      invalid = ""
      return
    }
    if (invalid === dir) return
    invalid = dir
    showToast({
      variant: "error",
      title: language.t("common.requestFailed"),
      description: language.t("directory.error.invalidUrl"),
    })
    navigate("/", { replace: true })
  })

  return (
    <Show when={resolved()} keyed>
      {(resolved) => (
        <SDKProvider directory={resolved}>
          <DirectoryDataProvider directory={resolved}>{props.children}</DirectoryDataProvider>
        </SDKProvider>
      )}
    </Show>
  )
}
