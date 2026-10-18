import { createMemo, For, Show } from "solid-js"
import { useQuery } from "@tanstack/solid-query"
import type { DirectorySDK } from "@/context/sdk"
import type { ServerSync } from "@/context/server-sync"
import { useLanguage } from "@/context/language"
import { sessionWorkflowRuns, workflowItems, workflowRuns } from "@/utils/web-workflow-data"
import { WebSessionCardSection } from "./web-session-card-section"
import { WebSubagentIcon } from "./web-subagent-icon"

export function createWebWorkflowQuery(props: {
  sdk: DirectorySDK
  sync: ServerSync
  sessionID: string
  enabled: () => boolean
}) {
  const query = useQuery(() => ({
    queryKey: [props.sdk.scope, props.sdk.directory, "web-workflow-card", props.sessionID],
    enabled: props.enabled(),
    queryFn: async ({ signal }) => {
      const options = { signal, throwOnError: true as const }
      const [coordinator, dynamic, children] = await Promise.all([
        props.sdk.client.experimental.coordinator.state({ sessionID: props.sessionID, history: "include" }, options),
        props.sdk.client.experimental.dynamicWorkflow.state({}, options),
        props.sdk.client.session.children({ sessionID: props.sessionID }, options),
      ])
      if (!Array.isArray(dynamic.data.runs) || !Array.isArray(children.data))
        throw new Error("Invalid Workflow response")
      return { coordinator: coordinator.data, dynamic: dynamic.data.runs, children: children.data }
    },
    refetchInterval: 3000,
    retry: false,
  }))
  const runs = createMemo(() => {
    const data = query.isSuccess ? query.data : undefined
    if (!data) return []
    const messages = {
      [props.sessionID]: (props.sync.session.data.message[props.sessionID] ?? []).map((info) => ({
        info,
        parts: props.sync.session.parts(info.id),
      })),
    }
    const requests = Object.values(props.sync.session.data.permission).flat()
    return workflowItems(
      data.coordinator,
      sessionWorkflowRuns(workflowRuns(data.dynamic), props.sessionID, data.children, messages),
      new Set(
        requests.flatMap((item) => (typeof item.metadata.workflowID === "string" ? [item.metadata.workflowID] : [])),
      ),
      new Set(requests.map((item) => item.sessionID)),
      data.children,
      messages,
      props.sync.session.data.session_status,
    )
  })
  return { query, runs }
}

export function WebWorkflowCard(props: { workflows: ReturnType<typeof createWebWorkflowQuery>; onOpen: () => void }) {
  const language = useLanguage()
  const query = props.workflows.query
  const runs = props.workflows.runs
  const active = () => runs().filter((run) => ["running", "paused", "permission"].includes(run.status)).length
  return (
    <WebSessionCardSection
      name="workflows"
      title={language.t("web.workflow.title")}
      when={runs().length > 0 || query.isLoading || !!query.error}
    >
      <button type="button" data-action="workflows-toggle" onClick={props.onOpen}>
        <span class="web-subagents-avatars" aria-hidden="true">
          <For each={runs().slice(0, 4)}>{(run) => <WebSubagentIcon seed={`workflow:${run.kind}:${run.id}`} />}</For>
        </span>
        <span>
          {query.isPending
            ? language.t("common.loading")
            : query.error
              ? language.t("web.workflow.title")
              : language.t("web.subagents.count", { active: active(), done: runs().length - active() })}
        </span>
        <Show when={runs().some((run) => run.status === "running")}>
          <span class="web-running-ring" aria-label={language.t("web.workflow.status.running")} />
        </Show>
      </button>
    </WebSessionCardSection>
  )
}
