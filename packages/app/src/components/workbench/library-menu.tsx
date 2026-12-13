import { Show } from "solid-js"
import { MenuV2 } from "@stodex-ai/ui/v2/menu-v2"
import { useWorkbenchText } from "./copy"
import { WorkbenchIcon } from "./icon"

export type LibraryAction = "favorite" | "history" | "move" | "trash"

export function LibraryMenu(props: {
  saved: boolean
  favorite: boolean
  rootOnly?: boolean
  disabled?: boolean
  onAction: (action: LibraryAction) => void
}) {
  const t = useWorkbenchText()
  return (
    <>
      <MenuV2.Item disabled={props.disabled} onSelect={() => props.onAction("favorite")}>
        <WorkbenchIcon name="star" size={16} />{t(props.favorite ? "favoriteRemove" : "favoriteAdd")}
      </MenuV2.Item>
      <Show when={props.saved}>
        <MenuV2.Item disabled={props.disabled} onSelect={() => props.onAction("history")}>
          <WorkbenchIcon name="history" size={16} />{t("libraryHistory")}
        </MenuV2.Item>
        <Show when={!props.rootOnly}>
          <MenuV2.Item disabled={props.disabled} onSelect={() => props.onAction("move")}>
            <WorkbenchIcon name="folder" size={16} />{t("libraryMove")}
          </MenuV2.Item>
        </Show>
        <MenuV2.Separator />
        <MenuV2.Item disabled={props.disabled} onSelect={() => props.onAction("trash")}>
          <WorkbenchIcon name="trash" size={16} />{t(props.rootOnly ? "libraryDeleteSpace" : "libraryTrashItem")}
        </MenuV2.Item>
      </Show>
    </>
  )
}
