import { usePlatform } from "@/context/platform"
import { ButtonV2 } from "@stodex-ai/ui/v2/button-v2"
import { useDialog } from "@stodex-ai/ui/context/dialog"
import { Dialog, DialogFooter, DialogHeader, DialogTitleGroup } from "@stodex-ai/ui/v2/dialog-v2"
import { useLanguage } from "@/context/language"
import { JSX } from "solid-js"
import "./management-dialog.css"

export type DialogGoUpsellProps = {
  title: string
  description: JSX.Element
  link?: string
  actionLabel: string
  onClose?: (dontShowAgain?: boolean) => void
}

export function DialogUsageExceeded(props: DialogGoUpsellProps) {
  const dialog = useDialog()
  const platform = usePlatform()
  const language = useLanguage()

  const runAction = () => {
    if (props.link) platform.openLink(props.link)
    props.onClose?.()
    dialog.close()
  }

  const dismiss = () => {
    props.onClose?.(true)
    dialog.close()
  }

  return (
    <Dialog fit class="management-dialog-v2">
      <DialogHeader closeLabel={language.t("common.close")}>
        <DialogTitleGroup title={props.title} description={props.description} />
      </DialogHeader>
        <DialogFooter>
          <ButtonV2 variant="neutral" onClick={dismiss}>
            {language.locale().startsWith("zh") ? "不再显示" : "Don't show again"}
          </ButtonV2>
          <ButtonV2 variant="contrast" onClick={runAction}>
            {props.actionLabel}
          </ButtonV2>
        </DialogFooter>
    </Dialog>
  )
}
