import { For } from "solid-js"
import { useLanguage } from "@/context/language"
import { WebSubagentIcon } from "./web-subagent-icon"

export function WebAgentActivityLine(props: {
  agents: readonly { id: string; childID?: string; name: string }[]
  suffix: string
  prefix?: string
  onOpen: (id: string) => void
}) {
  const language = useLanguage()
  return (
    <div class="web-agent-activity-line">
      <span class="web-activity-agents">
        <For each={props.agents}>
          {(agent) => (
            <button type="button" tabindex={-1} aria-label={agent.name} onClick={() => props.onOpen(agent.childID ?? agent.id)}>
              <WebSubagentIcon seed={agent.name} inline />
            </button>
          )}
        </For>
      </span>
      <span>
        {props.prefix}
        <For each={props.agents}>
          {(agent, index) => (
            <>
              {index() > 0 && language.t("web.activity.separator")}
              <button type="button" data-action="open-activity-agent" onClick={() => props.onOpen(agent.childID ?? agent.id)}>
                <span>{agent.name}</span>
                {index() === props.agents.length - 1 && <span>{props.suffix}</span>}
              </button>
            </>
          )}
        </For>
      </span>
    </div>
  )
}
