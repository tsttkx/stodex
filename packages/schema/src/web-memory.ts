import { Schema } from "effect"
import { optional } from "./schema"

export interface File extends Schema.Schema.Type<typeof File> {}
export const File = Schema.Struct({
  path: Schema.String,
  type: Schema.Literals(["User", "Project", "Local", "AutoMem"]),
  exists: Schema.Boolean,
  description: optional(Schema.String),
  isNested: optional(Schema.Boolean),
}).annotate({ identifier: "WebMemory.File" })

export interface Folder extends Schema.Schema.Type<typeof Folder> {}
export const Folder = Schema.Struct({
  path: Schema.String,
  label: Schema.String,
  scope: Schema.Literals(["auto", "user", "project", "local"]),
}).annotate({ identifier: "WebMemory.Folder" })

export interface Panel extends Schema.Schema.Type<typeof Panel> {}
export const Panel = Schema.Struct({
  files: Schema.Array(File),
  folders: Schema.Array(Folder),
  autoMemoryEnabled: Schema.Boolean,
  autoMemoryLocked: Schema.Boolean,
  autoDreamEnabled: Schema.Boolean,
  lastDreamAt: Schema.Finite,
  dreamRunning: Schema.Boolean,
}).annotate({ identifier: "WebMemory.Panel" })

export interface Content extends Schema.Schema.Type<typeof Content> {}
export const Content = Schema.Struct({ path: Schema.String, exists: Schema.Boolean, content: Schema.String }).annotate({
  identifier: "WebMemory.Content",
})

export interface Listing extends Schema.Schema.Type<typeof Listing> {}
export const Listing = Schema.Struct({
  path: Schema.String,
  entries: Schema.Array(
    Schema.Struct({ path: Schema.String, name: Schema.String, type: Schema.Literals(["file", "directory"]) }),
  ),
}).annotate({ identifier: "WebMemory.Listing" })

export interface Save extends Schema.Schema.Type<typeof Save> {}
export const Save = Schema.Struct({
  path: Schema.String,
  content: Schema.String,
  expectedContent: Schema.String,
  expectedExists: Schema.Boolean,
}).annotate({ identifier: "WebMemory.Save" })

export * as WebMemory from "./web-memory"
