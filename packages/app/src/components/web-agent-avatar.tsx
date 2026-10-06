import { createMemo, Show } from "solid-js"
import type { AgentViewInfo } from "@stodex-ai/sdk/v2"
import "./web-agent-avatar.css"

// CodeBuddy 2.155.0 $R/nz/rz/az/oz/sz; React rendering translated to Solid.
const appearances = [
  {
    primary: "#36C6A4",
    accent: "#168F7A",
    eye: "#FFFFFF",
    eyeCenterX: 19,
    eyeY: 19,
    eyeGap: 7.6,
    highlight: "M10.5 14.2c1-2 2.5-3.1 4.4-3.5",
  },
  {
    primary: "#FF6B6B",
    eye: "#FFFFFF",
    eyeCenterX: 20,
    eyeY: 20,
    eyeGap: 7.8,
    highlight: "M13.2 13.8c1.5-1.2 3.1-1.8 4.8-1.9",
  },
  { primary: "#FFB52E", eye: "#31230A", eyeCenterX: 20, eyeY: 22, eyeGap: 7.4, highlight: "m13.2 21 2.3-4.2" },
  {
    primary: "#8B6EF3",
    eye: "#FFFFFF",
    eyeCenterX: 20,
    eyeY: 20,
    eyeGap: 7.6,
    highlight: "M12.5 15.2c1.4-1.4 3-2.1 4.8-2.3",
    transform: "rotate(-7 20 20)",
  },
  {
    primary: "#3B82F6",
    eye: "#FFFFFF",
    eyeCenterX: 20,
    eyeY: 19.5,
    eyeGap: 7.2,
    highlight: "M14 11.5c1.1-1 2.4-1.5 3.9-1.7",
  },
  { primary: "#EC4899", eye: "#FFFFFF", eyeCenterX: 20, eyeY: 20.5, eyeGap: 7.2, highlight: "m12.2 19.2 3.3-3.3" },
  {
    primary: "#A3E635",
    accent: "#65A30D",
    eye: "#21310A",
    eyeCenterX: 18.5,
    eyeY: 24,
    eyeGap: 7.2,
    highlight: "M16.5 9.8c1.1-.9 2.4-1.3 3.8-1.2",
  },
  {
    primary: "#F97316",
    accent: "#4F72F2",
    eye: "#FFFFFF",
    eyeCenterX: 15.5,
    eyeY: 22,
    eyeGap: 6.8,
    highlight: "M9.6 17.6c.8-1.5 2-2.6 3.5-3.2",
  },
]
const shapes = [
  "",
  "M7.7 17 9.6 7.2l7 5.4a15 15 0 0 1 6.8 0l7-5.4 1.9 9.8A14.2 14.2 0 0 1 34.5 25c0 7.2-6.5 11-14.5 11S5.5 32.2 5.5 25a14.2 14.2 0 0 1 2.2-8Z",
  "M17.1 6.3a4.1 4.1 0 0 1 5.8 0l13 21.9c1.9 3.2-.4 7.3-4.1 7.3H8.2c-3.7 0-6-4.1-4.1-7.3Z",
  "M6.8 16 9 7.5l6.7 5.1a16 16 0 0 1 8.6 0L31 7.5l2.2 8.5c1.1 1.8 1.6 4 1.4 6.1l-.6 6.5c-.4 4.5-3.8 7-8.3 7H14.3c-4.5 0-7.9-2.5-8.3-7l-.6-6.5c-.2-2.1.3-4.3 1.4-6.1Z",
  "",
  "M16.7 4.6a4.7 4.7 0 0 1 6.6 0l12.1 12.1a4.7 4.7 0 0 1 0 6.6L23.3 35.4a4.7 4.7 0 0 1-6.6 0L4.6 23.3a4.7 4.7 0 0 1 0-6.6Z",
  "M20.5 3.8c5.5 0 9.5 4.1 9.2 9.2 4.1 2.8 6 7.9 4.3 12.8C31.8 32.3 25.2 36 18 36 10.2 36 5 31.4 5 24.7c0-4.7 2.5-8.5 6.4-10.7-.3-5.6 3.4-10.2 9.1-10.2Z",
  "M11.2 7.4C17 3.8 25.7 4.4 31 9.7c5.8 5.8 5.3 15.8-1 21.3-6.7 5.8-17.6 5.9-23.1-.6-5.6-6.6-3-17.9 4.3-23Z",
]

function hash(seed: string) {
  let value = 2166136261
  for (let index = 0; index < seed.length; index++) value = Math.imul(value ^ seed.charCodeAt(index), 16777619)
  return value >>> 0
}

export function WebAgentAvatar(props: { seed: string; primary?: boolean; status?: AgentViewInfo["status"] }) {
  const index = createMemo(() => (props.primary ? 0 : 1 + (hash(props.seed) % (appearances.length - 1))))
  const appearance = () => appearances[index()]
  const mood = () => (props.status === "needs_input" ? "ping" : props.status === "working" ? "busy" : "idle")
  const width = () => (mood() === "ping" ? 4.3 : 3.5)
  const height = () => (mood() === "ping" ? 6.2 : 5.3)
  return (
    <span
      class="cb-bot-avatar"
      data-mood={mood()}
      data-variant={index()}
      aria-hidden="true"
      style={{
        width: "36px",
        height: "36px",
        "--cb-bot-avatar-stage-delay": `${-(hash(`${props.seed}:stage`) % 1800)}ms`,
        "--cb-bot-avatar-head-delay": `${-(hash(`${props.seed}:head`) % 10800)}ms`,
        "--cb-bot-avatar-look-delay": `${-(hash(`${props.seed}:look`) % 8400)}ms`,
        "--cb-bot-avatar-blink-delay": `${-(hash(`${props.seed}:blink`) % 6200)}ms`,
      }}
    >
      <svg viewBox="0 0 40 40" class="cb-bot-avatar-canvas" aria-hidden="true">
        <g class="cb-bot-avatar-stage">
          <g
            class="cb-bot-avatar-ping-marks"
            fill="none"
            stroke={appearance().eye}
            stroke-linecap="round"
            stroke-width="1.8"
          >
            <path d="M8.8 6.2 11 9.1" />
            <path d="m31.2 6.2-2.2 2.9" />
          </g>
          <g class="cb-bot-avatar-head-turn">
            <g transform={appearance().transform}>
              <g class="cb-bot-avatar-shell">
                <Show when={index() === 0}>
                  <rect
                    class="cb-bot-avatar-body"
                    x="5"
                    y="6"
                    width="30"
                    height="29"
                    rx="12"
                    fill={appearance().primary}
                  />
                  <circle class="cb-bot-avatar-accent" cx="29.5" cy="12" r="3.2" fill={appearance().accent} />
                </Show>
                <Show when={index() === 4}>
                  <rect
                    class="cb-bot-avatar-body"
                    x="8"
                    y="3.5"
                    width="24"
                    height="33"
                    rx="12"
                    fill={appearance().primary}
                  />
                </Show>
                <Show when={index() !== 0 && index() !== 4}>
                  <path class="cb-bot-avatar-body" d={shapes[index()]} fill={appearance().primary} />
                </Show>
                <Show when={index() === 6}>
                  <ellipse
                    class="cb-bot-avatar-accent"
                    cx="21"
                    cy="11.5"
                    rx="4.6"
                    ry="3.5"
                    fill={appearance().accent}
                  />
                </Show>
                <Show when={index() === 7}>
                  <path
                    class="cb-bot-avatar-accent"
                    d="M23.8 9.2c4.6.7 7.8 4.3 8.1 8.5.2 2.4-.5 4.5-1.8 6.2-1.7-4.6-5.4-8.3-10.1-10.3.8-2.2 2-3.7 3.8-4.4Z"
                    fill={appearance().accent}
                  />
                </Show>
              </g>
              <path class="cb-bot-avatar-highlight" d={appearance().highlight} />
              <g class="cb-bot-avatar-eyes-look">
                <g class="cb-bot-avatar-eyes-blink" fill={appearance().eye}>
                  <rect
                    x={appearance().eyeCenterX - appearance().eyeGap / 2 - width() / 2}
                    y={appearance().eyeY - height() / 2}
                    width={width()}
                    height={height()}
                    rx={width() / 2}
                  />
                  <rect
                    x={appearance().eyeCenterX + appearance().eyeGap / 2 - width() / 2}
                    y={appearance().eyeY - height() / 2}
                    width={width()}
                    height={height()}
                    rx={width() / 2}
                  />
                </g>
              </g>
            </g>
          </g>
        </g>
      </svg>
      <Show when={props.status && ["working", "needs_input", "failed"].includes(props.status)}>
        <span class="cb-bot-avatar-dot" data-state={props.status} />
      </Show>
    </span>
  )
}
