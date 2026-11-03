export * as StructuredOutput from "./structured-output"

import { Effect, Schema } from "effect"
import { Tool } from "../tool/tool"

export const NAME = "StructuredOutput"
export const SYSTEM_PROMPT =
  "IMPORTANT: The user has requested structured output. You MUST use the StructuredOutput tool to provide your final response. Do NOT respond with plain text - you MUST call the StructuredOutput tool with your answer formatted according to the schema."
export const DEFAULT_MAX_RETRIES = 5

const Input = Schema.Record(Schema.String, Schema.Unknown)

type CreateResult = { readonly tool: Tool.AnyTool } | { readonly error: string }

const toolCache = new WeakMap<object, CreateResult>()

export function create(jsonSchema: Record<string, unknown>): CreateResult {
  const cached = toolCache.get(jsonSchema)
  if (cached) return cached

  const result = build(jsonSchema)
  toolCache.set(jsonSchema, result)
  return result
}

function build(jsonSchema: Record<string, unknown>): CreateResult {
  try {
    const { Ajv } = require("ajv") as typeof import("ajv")
    const { $schema: _, ...toolSchema } = jsonSchema
    const ajv = new Ajv({ allErrors: true })
    if (!ajv.validateSchema(toolSchema)) return { error: ajv.errorsText(ajv.errors) }
    const validate = ajv.compile(toolSchema)
    if ("$async" in validate && validate.$async === true) return { error: "Async JSON Schemas are not supported" }
    return {
      tool: Tool.make({
        description:
          "Use this tool to return your final response in the requested structured format. You MUST call this tool exactly once at the end of your response to provide the structured output.",
        inputJsonSchema: toolSchema,
        input: Input,
        output: Input,
        searchHint: "return the final response as structured JSON",
        execute: (input) => {
          if (validate(input)) return Effect.succeed(input)
          const errors = validate.errors?.map((error) => `${error.instancePath || "root"}: ${error.message}`).join(", ")
          return Effect.fail(new Tool.Failure({ message: `Output does not match required schema: ${errors}` }))
        },
        toModelOutput: () => [{ type: "text", text: "Structured output provided successfully" }],
      }),
    }
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) }
  }
}
