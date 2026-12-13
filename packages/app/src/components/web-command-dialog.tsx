import type { ParentProps } from "solid-js"
import { DialogV2, DialogBody, DialogHeader, DialogTitleGroup } from "@stodex-ai/ui/v2/dialog-v2"
import { useLanguage } from "@/context/language"
import "./management-dialog.css"
import "./web-command-dialog.css"

export function WebCommandDialog(props: ParentProps<{ title: string; size?: "normal" | "large" | "x-large" }>) {
  const language = useLanguage()
  return (
    <DialogV2 size={props.size} class="management-dialog-v2 web-command-dialog">
      <DialogHeader closeLabel={language.t("common.close")}>
        <DialogTitleGroup title={props.title} description={undefined} />
      </DialogHeader>
      <DialogBody class="web-command-dialog-body">{props.children}</DialogBody>
    </DialogV2>
  )
}
