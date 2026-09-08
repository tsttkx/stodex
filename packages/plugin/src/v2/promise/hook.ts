import type {
  AsyncOutput,
  Hooks as EffectHooks,
  Input,
  Matcher as EffectMatcher,
  PostCompactInput,
  PreCompactInput,
  SessionStartInput,
  StopInput,
  TaskCompletedInput,
  TaskCreatedInput,
  SyncOutput,
} from "../effect/hook.js"
import type { Registration } from "./registration.js"

export type { AsyncOutput, Input, PostCompactInput, PreCompactInput, SessionStartInput, StopInput, SyncOutput, TaskCompletedInput, TaskCreatedInput }

type CallbackFunction = {
  bivarianceHack(
    input: Input,
    toolUseID: string | null,
    signal: AbortSignal | undefined,
    hookIndex?: number,
  ): SyncOutput | AsyncOutput | Promise<SyncOutput | AsyncOutput>
}["bivarianceHack"]

export type Callback = {
  readonly type: "callback"
  readonly callback: CallbackFunction
  readonly timeout?: number
  readonly internal?: boolean
}

export type Matcher = Omit<EffectMatcher, "hooks"> & { readonly hooks: ReadonlyArray<Callback> }
export type Hooks = Omit<EffectHooks, "Stop" | "PreCompact" | "PostCompact" | "SessionStart"> & {
  readonly Stop?: ReadonlyArray<Matcher>
  readonly PreCompact?: ReadonlyArray<Matcher>
  readonly PostCompact?: ReadonlyArray<Matcher>
  readonly SessionStart?: ReadonlyArray<Matcher>
  readonly TaskCreated?: ReadonlyArray<Matcher>
  readonly TaskCompleted?: ReadonlyArray<Matcher>
}

export interface HookDomain {
  readonly register: (hooks: Hooks) => Promise<Registration>
}
