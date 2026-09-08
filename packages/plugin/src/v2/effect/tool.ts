import type { Effect, Schema, Scope } from "effect"
import type { Registration } from "./registration.js"

export type Content =
  | { readonly type: "text"; readonly text: string }
  | { readonly type: "file"; readonly data: string; readonly mime: string; readonly name?: string }

export type Context = {
  readonly sessionID: string
  readonly messageID: string
  readonly agent: string
  readonly directory: string
  readonly worktree: string
}

export type SchemaType<A = unknown> = Schema.Codec<A, unknown, never, never>

type Execute<Input extends SchemaType, Output extends SchemaType> = {
  bivarianceHack(
    input: Schema.Schema.Type<Input>,
    context: Context,
  ): Effect.Effect<Schema.Schema.Type<Output>, unknown>
}["bivarianceHack"]

type ModelOutput<Input extends SchemaType, Output extends SchemaType> = {
  bivarianceHack(input: {
    readonly input: Schema.Schema.Type<Input>
    readonly output: Output["Encoded"]
  }): ReadonlyArray<Content>
}["bivarianceHack"]

export interface Definition<
  Input extends SchemaType = SchemaType,
  Output extends SchemaType = SchemaType,
> {
  readonly description: string
  readonly input: Input
  readonly output: Output
  readonly execute: Execute<Input, Output>
  readonly toModelOutput?: ModelOutput<Input, Output>
  readonly searchHint?: string
  readonly shouldDefer?: boolean
  readonly alwaysLoad?: boolean
}

export interface ToolDomain {
  readonly register: (
    tools: Readonly<Record<string, Definition>>,
  ) => Effect.Effect<Registration, never, Scope.Scope>
}

export function define<Input extends SchemaType, Output extends SchemaType>(definition: Definition<Input, Output>) {
  return definition
}
