import { Show } from "solid-js"
import type { Workbench } from "@stodex-ai/schema/workbench"
import { useWorkbenchText } from "./copy"
import { WorkbenchIcon } from "./icon"

export default function ExperienceEditor(props: {
  value: Workbench.Save
  disabled: boolean
  onChange: (value: Partial<Workbench.Save>) => void
  onSource: () => void
}) {
  const t = useWorkbenchText()
  const data = () => props.value.data as Workbench.Experience
  const change = (next: Partial<Workbench.Experience>) => props.onChange({ data: { ...data(), ...next } })
  return (
    <div class="wb-experience-editor">
      <fieldset disabled={props.disabled}>
        <div class="wb-experience-heading">
          <span class="wb-item-icon">
            <WorkbenchIcon name="experience" />
          </span>
          <label>
            {t("title")}
            <input
              value={props.value.title}
              onInput={(event) => props.onChange({ title: event.currentTarget.value })}
            />
          </label>
        </div>
        <label>
          {t("description")}
          <textarea
            rows={2}
            value={props.value.description}
            onInput={(event) => props.onChange({ description: event.currentTarget.value })}
          />
        </label>
        <div class="wb-experience-status">
          <select
            aria-label={t("ready")}
            value={data().status}
            onChange={(event) => change({ status: event.currentTarget.value as Workbench.Experience["status"] })}
          >
            <option value="draft">{t("draft")}</option>
            <option value="ready">{t("ready")}</option>
            <option value="inactive">{t("inactive")}</option>
          </select>
          <span>{t("experienceHelp")}</span>
        </div>
        <label>
          {t("when")}
          <textarea rows={2} value={data().when} onInput={(event) => change({ when: event.currentTarget.value })} />
        </label>
        <label>
          {t("steps")}
          <textarea
            rows={5}
            aria-label={t("steps")}
            value={data().steps.join("\n")}
            onInput={(event) => change({ steps: event.currentTarget.value.split("\n") })}
          />
          <small>{t("stepsHelp")}</small>
        </label>
        <label>
          {t("exceptions")}
          <textarea
            rows={3}
            value={data().exceptions}
            onInput={(event) => change({ exceptions: event.currentTarget.value })}
          />
        </label>
        <label>
          {t("source")}
          <input value={data().source} onInput={(event) => change({ source: event.currentTarget.value })} />
        </label>
        <Show when={props.value.sourceSessionID}>
          <button class="wb-source-link" type="button" onClick={props.onSource}>
            {t("openSource")} →
          </button>
        </Show>
      </fieldset>
    </div>
  )
}
