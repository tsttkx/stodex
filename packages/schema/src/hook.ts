export * as Hook from "./hook"

import { Schema } from "effect"

export class Command extends Schema.Class<Command>("Hook.Command")({
  type: Schema.Literal("command"),
  command: Schema.String,
  if: Schema.String.pipe(Schema.optional),
  shell: Schema.Literals(["bash", "powershell"]).pipe(Schema.optional),
  timeout: Schema.Number.check(Schema.isGreaterThan(0)).pipe(Schema.optional),
  statusMessage: Schema.String.pipe(Schema.optional),
  once: Schema.Boolean.pipe(Schema.optional),
  async: Schema.Boolean.pipe(Schema.optional),
  asyncRewake: Schema.Boolean.pipe(Schema.optional),
}) {}

export class Prompt extends Schema.Class<Prompt>("Hook.Prompt")({
  type: Schema.Literal("prompt"),
  prompt: Schema.String,
  if: Schema.String.pipe(Schema.optional),
  timeout: Schema.Number.check(Schema.isGreaterThan(0)).pipe(Schema.optional),
  model: Schema.String.pipe(Schema.optional),
  statusMessage: Schema.String.pipe(Schema.optional),
  once: Schema.Boolean.pipe(Schema.optional),
}) {}

export class Http extends Schema.Class<Http>("Hook.Http")({
  type: Schema.Literal("http"),
  url: Schema.String,
  if: Schema.String.pipe(Schema.optional),
  timeout: Schema.Number.check(Schema.isGreaterThan(0)).pipe(Schema.optional),
  headers: Schema.Record(Schema.String, Schema.String).pipe(Schema.optional),
  allowedEnvVars: Schema.Array(Schema.String).pipe(Schema.optional),
  statusMessage: Schema.String.pipe(Schema.optional),
  once: Schema.Boolean.pipe(Schema.optional),
}) {}

export class Agent extends Schema.Class<Agent>("Hook.Agent")({
  type: Schema.Literal("agent"),
  prompt: Schema.String,
  if: Schema.String.pipe(Schema.optional),
  timeout: Schema.Number.check(Schema.isGreaterThan(0)).pipe(Schema.optional),
  model: Schema.String.pipe(Schema.optional),
  statusMessage: Schema.String.pipe(Schema.optional),
  once: Schema.Boolean.pipe(Schema.optional),
}) {}

export const Persisted = Schema.Union([Command, Prompt, Agent, Http])
export type Persisted = typeof Persisted.Type

export class Matcher extends Schema.Class<Matcher>("Hook.Matcher")({
  matcher: Schema.String.pipe(Schema.optional),
  hooks: Schema.Array(Persisted),
}) {}

export class Info extends Schema.Class<Info>("Hooks")({
  PreToolUse: Schema.Array(Matcher).pipe(Schema.optional),
  PostToolUse: Schema.Array(Matcher).pipe(Schema.optional),
  PostToolUseFailure: Schema.Array(Matcher).pipe(Schema.optional),
  PermissionDenied: Schema.Array(Matcher).pipe(Schema.optional),
  Notification: Schema.Array(Matcher).pipe(Schema.optional),
  UserPromptSubmit: Schema.Array(Matcher).pipe(Schema.optional),
  SessionStart: Schema.Array(Matcher).pipe(Schema.optional),
  SessionEnd: Schema.Array(Matcher).pipe(Schema.optional),
  Stop: Schema.Array(Matcher).pipe(Schema.optional),
  StopFailure: Schema.Array(Matcher).pipe(Schema.optional),
  SubagentStart: Schema.Array(Matcher).pipe(Schema.optional),
  SubagentStop: Schema.Array(Matcher).pipe(Schema.optional),
  PreCompact: Schema.Array(Matcher).pipe(Schema.optional),
  PostCompact: Schema.Array(Matcher).pipe(Schema.optional),
  PermissionRequest: Schema.Array(Matcher).pipe(Schema.optional),
  Setup: Schema.Array(Matcher).pipe(Schema.optional),
  TeammateIdle: Schema.Array(Matcher).pipe(Schema.optional),
  TaskCreated: Schema.Array(Matcher).pipe(Schema.optional),
  TaskCompleted: Schema.Array(Matcher).pipe(Schema.optional),
  Elicitation: Schema.Array(Matcher).pipe(Schema.optional),
  ElicitationResult: Schema.Array(Matcher).pipe(Schema.optional),
  ConfigChange: Schema.Array(Matcher).pipe(Schema.optional),
  WorktreeCreate: Schema.Array(Matcher).pipe(Schema.optional),
  WorktreeRemove: Schema.Array(Matcher).pipe(Schema.optional),
  InstructionsLoaded: Schema.Array(Matcher).pipe(Schema.optional),
  CwdChanged: Schema.Array(Matcher).pipe(Schema.optional),
  FileChanged: Schema.Array(Matcher).pipe(Schema.optional),
}) {}
