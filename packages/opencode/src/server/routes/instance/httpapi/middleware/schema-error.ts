import { Effect, Option, Redacted, SchemaIssue } from "effect"
import { HttpServerResponse } from "effect/unstable/http"
import { HttpApiMiddleware } from "effect/unstable/httpapi"
import { InvalidRequestError } from "../errors"

// Redact values before formatting: truncation alone leaks short secrets and
// still formats arbitrarily large rejected inputs before dropping their tails.
const formatReason = SchemaIssue.makeFormatterDefault()
const REASON_LIMIT = 1024
function truncateReason(reason: string) {
  if (reason.length <= REASON_LIMIT) return reason
  return reason.slice(0, REASON_LIMIT) + `… (${reason.length - REASON_LIMIT} more chars)`
}

// Default Respondable returns an empty 400 body. Match the NamedError shape
// used by other 4xx/5xx so the SDK's `wrapClientError` extracts `.data.message`.
export class SchemaErrorMiddleware extends HttpApiMiddleware.Service<SchemaErrorMiddleware>()(
  "@opencode/HttpApiSchemaError",
  {
    error: InvalidRequestError,
  },
) {}

export const schemaErrorLayer = HttpApiMiddleware.layerSchemaErrorTransform(SchemaErrorMiddleware, (error, context) => {
  const reason = truncateReason(formatReason(redactIssue(error.cause.issue)))
  const response = context.endpoint.path.startsWith("/api/")
    ? Effect.fail(
        new InvalidRequestError({
          message: reason,
          kind: error.kind,
        }),
      )
    : Effect.succeed(
        HttpServerResponse.jsonUnsafe(
          { name: "BadRequest", data: { message: reason, kind: error.kind } },
          { status: 400 },
        ),
      )
  return Effect.logWarning("schema rejection", { kind: error.kind, reason }).pipe(Effect.andThen(response))
})

function redactIssue(issue: SchemaIssue.Issue): SchemaIssue.Issue {
  switch (issue._tag) {
    case "MissingKey":
      return issue
    case "Pointer":
      return new SchemaIssue.Pointer(issue.path, redactIssue(issue.issue))
    case "Filter":
      return new SchemaIssue.Filter(Redacted.make(issue.actual), issue.filter, redactIssue(issue.issue))
    case "Encoding":
      return new SchemaIssue.Encoding(issue.ast, Option.map(issue.actual, Redacted.make), redactIssue(issue.issue))
    case "Composite":
      return new SchemaIssue.Composite(issue.ast, Option.map(issue.actual, Redacted.make), [
        redactIssue(issue.issues[0]),
        ...issue.issues.slice(1).map(redactIssue),
      ])
    case "AnyOf":
      return new SchemaIssue.AnyOf(issue.ast, Redacted.make(issue.actual), issue.issues.map(redactIssue))
    case "OneOf":
      return new SchemaIssue.OneOf(issue.ast, Redacted.make(issue.actual), issue.successes)
    case "InvalidType":
      return new SchemaIssue.InvalidType(issue.ast, Option.map(issue.actual, Redacted.make))
    case "InvalidValue":
      return new SchemaIssue.InvalidValue(Option.map(issue.actual, Redacted.make), issue.annotations)
    case "UnexpectedKey":
      return new SchemaIssue.UnexpectedKey(issue.ast, Redacted.make(issue.actual))
    case "Forbidden":
      return new SchemaIssue.Forbidden(Option.map(issue.actual, Redacted.make), issue.annotations)
  }
}
