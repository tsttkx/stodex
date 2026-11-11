import { useLanguage } from "@/context/language"
import "./web-loading-ring.css"

export function WebLoading(props: { fill?: boolean; label?: string }) {
  const language = useLanguage()
  return (
    <span
      class="web-loading"
      data-fill={props.fill || undefined}
      data-component="web-loading"
      role="status"
      aria-label={props.label ?? language.t("common.loading")}
    >
      <span class="web-loading-ring" aria-hidden="true" />
    </span>
  )
}
