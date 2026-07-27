import { Show } from "solid-js"
import { useTheme } from "../context/theme"
import { useKV } from "../context/kv"
import type { JSX } from "@opentui/solid"
import type { RGBA } from "@opentui/core"
import { registerOpencodeSpinner } from "./register-spinner"

registerOpencodeSpinner()

/**
 * Claude Code 式脉冲星：✻ 呼吸，替代盲文转轮。
 *
 * 帧集必须**同族同宽**。原序列开头混了 `·`(U+00B7 MIDDLE DOT)，这是两个独立问题：
 * 1. 视觉落差——它比其余 U+27xx 星号小一个量级，动画里读起来是「图标消失了一帧」，
 *    也就是所谓的闪烁；
 * 2. 宽度类别不同——U+00B7 的东亚宽度是**歧义(Ambiguous)**，在 CJK 配置的终端里按双宽
 *    渲染，而 U+2722–U+273D 是中性窄字符。于是每循环一次，这一帧比别的帧宽一格，
 *    整行跟着左右抖一格。这与操作系统、字体都无关，是帧集自身混了宽度类别。
 *
 * 所以去掉 `·`，只留同族星号做对称呼吸；节奏也放缓到 120ms（原 80ms 偏急促）。
 *
 * 另有一条硬约束：**帧字符不得属于 emoji**。原序列里的 U+2733 有 emoji 变体，终端会交给
 * emoji 字体画成彩色图形——带一块底色，也不受 fg 颜色控制，视觉上格格不入。
 * 换成同族但非 emoji 的 U+2735。判据：/\p{Extended_Pictographic}/u 为真即不可用
 * （注释里只写码位，别写字符本身，否则审计脚本会把注释也扫出来）。
 */
export const SPINNER_FRAMES = ["✢", "✵", "✶", "✻", "✽", "✻", "✶", "✵"]

export function Spinner(props: { children?: JSX.Element; color?: RGBA }) {
  const { theme } = useTheme()
  const kv = useKV()
  const color = () => props.color ?? theme.textMuted
  return (
    <Show when={kv.get("animations_enabled", true)} fallback={<text fg={color()}>⋯ {props.children}</text>}>
      <box flexDirection="row" gap={1}>
        <spinner frames={SPINNER_FRAMES} interval={120} color={color()} />
        <Show when={props.children}>
          <text fg={color()}>{props.children}</text>
        </Show>
      </box>
    </Show>
  )
}
