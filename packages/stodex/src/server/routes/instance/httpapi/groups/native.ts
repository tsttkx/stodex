import { Schema } from "effect"
import { HttpApi, HttpApiEndpoint, HttpApiGroup, OpenApi } from "effect/unstable/httpapi"

export const DirectoryPickerInput = Schema.Struct({
  title: Schema.optional(Schema.String.check(Schema.isMaxLength(256))),
  start: Schema.optional(Schema.String.check(Schema.isMaxLength(32767))),
  multiple: Schema.optional(Schema.Boolean),
})

export class NativePickerForbidden extends Schema.ErrorClass<NativePickerForbidden>("NativePickerForbidden")(
  { message: Schema.String },
  { httpApiStatus: 403 },
) {}
export class NativePickerBusy extends Schema.ErrorClass<NativePickerBusy>("NativePickerBusy")(
  { message: Schema.String },
  { httpApiStatus: 409 },
) {}
export class NativePickerUnavailable extends Schema.ErrorClass<NativePickerUnavailable>("NativePickerUnavailable")(
  { message: Schema.String },
  { httpApiStatus: 503 },
) {}

export class NativeFileInvalid extends Schema.ErrorClass<NativeFileInvalid>("NativeFileInvalid")(
  { message: Schema.String },
  { httpApiStatus: 400 },
) {}
export class NativeFileNotFound extends Schema.ErrorClass<NativeFileNotFound>("NativeFileNotFound")(
  { message: Schema.String },
  { httpApiStatus: 404 },
) {}

export const NativeApi = HttpApi.make("native").add(
  HttpApiGroup.make("native").add(
    HttpApiEndpoint.get("browser", "/native/browser", {
      success: Schema.Boolean,
      error: [NativePickerForbidden, NativePickerUnavailable],
    }).annotateMerge(
      OpenApi.annotations({
        identifier: "native.browser",
        summary: "Connect an interactive sidebar browser over WebSocket",
      }),
    ),
    HttpApiEndpoint.post("fileOpen", "/native/file/open", {
      payload: Schema.Struct({
        path: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(32767)),
        action: Schema.Literals(["open", "reveal"]),
      }),
      success: Schema.Boolean,
      error: [NativeFileInvalid, NativeFileNotFound, NativePickerForbidden, NativePickerUnavailable],
    }).annotateMerge(
      OpenApi.annotations({
        identifier: "native.file.open",
        summary: "Open a local file in its default application or open its containing folder",
      }),
    ),
    HttpApiEndpoint.get("directoryPickerAvailable", "/native/directory-picker", {
      success: Schema.Struct({ available: Schema.Boolean }),
      error: NativePickerForbidden,
    }).annotateMerge(
      OpenApi.annotations({
        identifier: "native.directoryPicker.available",
        summary: "Check local system folder picker availability",
      }),
    ),
    HttpApiEndpoint.post("directoryPickerOpen", "/native/directory-picker", {
      payload: DirectoryPickerInput,
      success: Schema.Struct({ paths: Schema.NullOr(Schema.Array(Schema.String)) }),
      error: [NativePickerForbidden, NativePickerBusy, NativePickerUnavailable],
    }).annotateMerge(
      OpenApi.annotations({
        identifier: "native.directoryPicker.open",
        summary: "Select a folder using the local operating system",
      }),
    ),
  ),
)
