import type { ParentProps } from "solid-js"
import { DialogV2, DialogBody, DialogHeader, DialogTitle } from "@stodex-ai/ui/v2/dialog-v2"
import { useLanguage } from "@/context/language"
import "./web-command-dialog.css"

export function WebCommandDialog(props: ParentProps<{ title: string; size?: "normal" | "large" | "x-large" }>) {
  const language = useLanguage()
  return (
    <DialogV2 size={props.size} class="web-command-dialog">
      <DialogHeader closeLabel={language.t("common.close")}>
        <DialogTitle>{props.title}</DialogTitle>
      </DialogHeader>
      <DialogBody class="web-command-dialog-body">{props.children}</DialogBody>
    </DialogV2>
  )
}
