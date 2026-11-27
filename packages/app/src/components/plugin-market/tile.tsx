import { Show } from "solid-js"
import { InterfaceIcon } from "@stodex-ai/ui/interface-icon"
import type { MarketItem } from "./catalog"
import "./tile.css"

export function Tile(props: { item: Pick<MarketItem, "color" | "icon" | "letters" | "image" | "builtin"> }) {
  return <span class="market-tile" data-color={props.item.color} aria-hidden="true">
    <span class="market-art"><Show when={props.item.letters} fallback={<InterfaceIcon name={props.item.icon} />}>{props.item.letters}</Show>
      <Show when={props.item.image}>{(url) => <img src={url()} alt="" loading="lazy" decoding="async" referrerpolicy="no-referrer" onError={e => { e.currentTarget.hidden = true }} />}</Show>
      <Show when={props.item.builtin === "computer-control"}><InterfaceIcon class="market-cursor-mark" name="mouse-pointer-2" /></Show>
    </span>
  </span>
}
