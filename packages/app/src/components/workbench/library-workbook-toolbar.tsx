import { For } from "solid-js"
import { Icon } from "@stodex-ai/ui/icon"
import { MenuV2 } from "@stodex-ai/ui/v2/menu-v2"
import { useWorkbenchText } from "./copy"
import { workbookNumberFormats, type CellFormat } from "./library-workbook-format"
import type { SheetShift } from "./library-workbook-shift"

const alignments = [
  ["general", "libraryNumberGeneral"], ["left", "librarySlideAlignLeft"], ["center", "librarySlideAlignCenter"], ["right", "librarySlideAlignRight"],
] as const

export function LibraryWorkbookToolbar(props: {
  address: string
  format: CellFormat
  disabled: boolean
  structureEditable: boolean
  change: (patch: Partial<CellFormat>) => void
  shift: (axis: SheetShift["axis"], delta: 1 | -1, after?: boolean) => void
}) {
  const t = useWorkbenchText()
  const selector = (label: string, value: string, options: readonly string[], change: (value: string) => void) => (
    <MenuV2 placement="bottom-start" gutter={5}>
      <MenuV2.Trigger type="button" disabled={props.disabled} aria-label={label} title={label}>
        {value}<Icon name="chevron-down" size="small" />
      </MenuV2.Trigger>
      <MenuV2.Portal><MenuV2.Content class="web-file-actions-menu wb-library-menu">
        <MenuV2.RadioGroup value={value} onChange={change}>
          <For each={options}>{(item) => <MenuV2.RadioItem closeOnSelect value={item}>{item}</MenuV2.RadioItem>}</For>
        </MenuV2.RadioGroup>
      </MenuV2.Content></MenuV2.Portal>
    </MenuV2>
  )
  return <div class="wb-workbook-formatbar" role="toolbar" aria-label={t("libraryCellFormat")}>
    <span class="wb-cell-address">{props.address}</span>
    {selector(t("librarySlideFont"), props.format.font, ["Arial", "Aptos", "Calibri", "Georgia", "Microsoft YaHei", "Noto Sans CJK SC", "Times New Roman", "Verdana"], (font) => props.change({ font }))}
    {selector(t("libraryFontSize"), String(props.format.size), ["8","9","10","11","12","14","16","18","20","24","28","32","36","48","72"], (size) => props.change({ size: Number(size) }))}
    <button type="button" aria-label={t("libraryBold")} title={t("libraryBold")} disabled={props.disabled}
      aria-pressed={props.format.bold} onClick={() => props.change({ bold: !props.format.bold })}><b>B</b></button>
    {selector(t("librarySlideAlign"), t(alignments.find(([value]) => props.format.align === value)?.[1] ?? "libraryNumberGeneral"),
      alignments.map(([, label]) => t(label)), (label) => props.change({ align: alignments.find((item) => t(item[1]) === label)![0] }))}
    <MenuV2 placement="bottom-start" gutter={5}>
      <MenuV2.Trigger type="button" aria-label={t("libraryCellFill")} title={t("libraryCellFill")} disabled={props.disabled}>
        <span class="wb-fill-swatch" style={{background: props.format.fill || undefined}} /> <Icon name="chevron-down" size="small" />
      </MenuV2.Trigger>
      <MenuV2.Portal><MenuV2.Content class="web-file-actions-menu wb-library-menu">
        <MenuV2.Item onSelect={() => props.change({ fill: "" })}>{t("libraryNoFill")}</MenuV2.Item>
        <div class="wb-fill-palette">
          <For each={["#ffffff","#e5e7eb","#fca5a5","#fed7aa","#fef08a","#bbf7d0","#bfdbfe","#ddd6fe"]}>{(fill) =>
            <MenuV2.Item aria-label={fill} title={fill} onSelect={() => props.change({ fill })}><span class="wb-fill-swatch" style={{background: fill}} /></MenuV2.Item>
          }</For>
        </div>
      </MenuV2.Content></MenuV2.Portal>
    </MenuV2>
    <button type="button" aria-label={t("libraryCellBorder")} title={t("libraryCellBorder")}
      disabled={props.disabled} aria-pressed={props.format.border} onClick={() => props.change({ border: !props.format.border })}>
      <span class="wb-border-glyph" aria-hidden="true" />
    </button>
    {selector(t("libraryNumberFormat"), t(workbookNumberFormats.find((item) => item.id === props.format.number)?.label ?? "libraryNumberCustom"),
      workbookNumberFormats.map((item) => t(item.label)), (label) => props.change({ number: workbookNumberFormats.find((item) => t(item.label) === label)!.id }))}
    <MenuV2 placement="bottom-end" gutter={5}>
      <MenuV2.Trigger type="button" disabled={props.disabled || !props.structureEditable}
        title={t(props.structureEditable ? "libraryRowsColumns" : "libraryStructureLocked")}>{t("libraryRowsColumns")}<Icon name="chevron-down" size="small" /></MenuV2.Trigger>
      <MenuV2.Portal><MenuV2.Content class="web-file-actions-menu wb-library-menu">
        <MenuV2.Item onSelect={() => props.shift("row", 1)}>{t("libraryTableRowAbove")}</MenuV2.Item>
        <MenuV2.Item onSelect={() => props.shift("row", 1, true)}>{t("libraryTableRowBelow")}</MenuV2.Item>
        <MenuV2.Item onSelect={() => props.shift("col", 1)}>{t("libraryTableColumnBefore")}</MenuV2.Item>
        <MenuV2.Item onSelect={() => props.shift("col", 1, true)}>{t("libraryTableColumnAfter")}</MenuV2.Item>
        <MenuV2.Separator />
        <MenuV2.Item onSelect={() => props.shift("row", -1)}>{t("libraryTableRowDelete")}</MenuV2.Item>
        <MenuV2.Item onSelect={() => props.shift("col", -1)}>{t("libraryTableColumnDelete")}</MenuV2.Item>
      </MenuV2.Content></MenuV2.Portal>
    </MenuV2>
  </div>
}
