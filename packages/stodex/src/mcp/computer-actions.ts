import { z } from "zod"

export type DesktopActionStep =
  | { type: "hover_point"; x: number; y: number }
  | { type: "click_point"; x: number; y: number; button: "left" | "right"; clicks: number }
  | { type: "drag_pointer"; x: number; y: number; toX: number; toY: number }
  | { type: "scroll_window"; x: number; y: number; steps: number }
  | { type: "press_key"; control: string; key: string; modifiers: ("Control" | "Shift" | "Alt")[] }
  | { type: "click_control"; control: string }
  | { type: "set_text"; control: string; text: string }

export interface DesktopActionsInput {
  window: string
  capture: string
  actions: DesktopActionStep[]
}

export function createDesktopActionsInput() {
  const point = { x: z.number().int().nonnegative(), y: z.number().int().nonnegative() }
  const control = z.string().regex(/^-?\d+(?:\.-?\d+)*$/)
  return z.strictObject({
    window: z.string().regex(/^\d+:-?\d+$/),
    capture: z.uuid(),
    actions: z.array(z.discriminatedUnion("type", [
      z.strictObject({ type: z.literal("hover_point"), ...point }),
      z.strictObject({ type: z.literal("click_point"), ...point, button: z.enum(["left", "right"]).default("left"), clicks: z.number().int().min(1).max(2).default(1) }),
      z.strictObject({ type: z.literal("drag_pointer"), ...point, toX: point.x, toY: point.y }),
      z.strictObject({ type: z.literal("scroll_window"), ...point, steps: z.number().int().min(-12).max(12).refine(value => value !== 0) }),
      z.strictObject({ type: z.literal("press_key"), control, key: z.enum(["Enter", "Escape", "Tab", "Space", "Backspace", "Delete", "Home", "End", "PageUp", "PageDown", "ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown", ..."ABCDEFGHIJKLMNOPQRSTUVWXYZ".split("")]), modifiers: z.array(z.enum(["Control", "Shift", "Alt"])).max(3).default([]) }),
      z.strictObject({ type: z.literal("click_control"), control }),
      z.strictObject({ type: z.literal("set_text"), control, text: z.string().max(256) }),
    ])).min(1).max(8),
  }).superRefine((input, context) => {
    if (input.actions.reduce((total, step) => total + (step.type === "set_text" ? step.text.length : 0), 0) > 256)
      context.addIssue({ code: "custom", path: ["actions"], message: "An action sequence accepts at most 256 text characters. Use set_text for longer input." })
  })
}
