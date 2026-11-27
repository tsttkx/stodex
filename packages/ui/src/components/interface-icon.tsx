import { splitProps, type ComponentProps } from "solid-js"
import { interfaceGlyphs, type InterfaceGlyph } from "./interface-glyphs"

export function InterfaceIcon(props: Omit<ComponentProps<"svg">, "name"> & { name: InterfaceGlyph; size?: number }) {
  const [icon, rest] = splitProps(props, ["name", "size"])
  return <svg width={icon.size ?? 16} height={icon.size ?? 16} viewBox="0 0 24 24" fill="none"
    stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"
    aria-hidden="true" {...rest} innerHTML={interfaceGlyphs[icon.name]} />
}

// The contenteditable composer creates its non-editable reference chips with DOM APIs.
export function interfaceIconMarkup(name: InterfaceGlyph, size: number) {
  return `<svg width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${interfaceGlyphs[name]}</svg>`
}
