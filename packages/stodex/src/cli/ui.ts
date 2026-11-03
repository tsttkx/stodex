import { Schema } from "effect"

export { Style, println, print, empty, logo, input, error, markdown } from "./ui-output"

export class CancelledError extends Schema.TaggedErrorClass<CancelledError>()("UICancelledError", {}) {}

export * as UI from "./ui"
