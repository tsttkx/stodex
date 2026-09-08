import type { Schema } from "effect"
import type {
  Content,
  Context as EffectContext,
  Definition as EffectDefinition,
  SchemaType,
} from "../effect/tool.js"
import type { Registration } from "./registration.js"

export type { Content }

export type Context = EffectContext & { readonly abort: AbortSignal }

type Execute<Input extends SchemaType, Output extends SchemaType> = {
  bivarianceHack(
    input: Schema.Schema.Type<Input>,
    context: Context,
  ): Promise<Schema.Schema.Type<Output>> | Schema.Schema.Type<Output>
}["bivarianceHack"]

export interface Definition<
  Input extends SchemaType = SchemaType,
  Output extends SchemaType = SchemaType,
> extends Omit<EffectDefinition<Input, Output>, "execute"> {
  readonly execute: Execute<Input, Output>
}

export interface ToolDomain {
  readonly register: (tools: Readonly<Record<string, Definition>>) => Promise<Registration>
}

export function define<Input extends SchemaType, Output extends SchemaType>(definition: Definition<Input, Output>) {
  return definition
}
