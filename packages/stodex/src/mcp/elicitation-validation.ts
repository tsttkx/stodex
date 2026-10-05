import type {
  EnumSchema,
  MultiSelectEnumSchema,
  PrimitiveSchemaDefinition,
} from "@modelcontextprotocol/sdk/types.js"
import { z } from "zod/v4"

export type ValidationResult = {
  readonly value?: string | number | boolean
  readonly isValid: boolean
  readonly error?: string
}

export const isEnumSchema = (schema: PrimitiveSchemaDefinition): schema is EnumSchema =>
  schema.type === "string" && ("enum" in schema || "oneOf" in schema)

export function isMultiSelectEnumSchema(
  schema: PrimitiveSchemaDefinition,
): schema is MultiSelectEnumSchema {
  return (
    schema.type === "array" &&
    "items" in schema &&
    typeof schema.items === "object" &&
    schema.items !== null &&
    ("enum" in schema.items || "anyOf" in schema.items)
  )
}

export function getMultiSelectValues(schema: MultiSelectEnumSchema) {
  if ("anyOf" in schema.items) return schema.items.anyOf.map((item) => item.const)
  if ("enum" in schema.items) return schema.items.enum
  return []
}

export function getMultiSelectLabels(schema: MultiSelectEnumSchema) {
  if ("anyOf" in schema.items) return schema.items.anyOf.map((item) => item.title)
  if ("enum" in schema.items) return schema.items.enum
  return []
}

export function getEnumValues(schema: EnumSchema) {
  if ("oneOf" in schema) return schema.oneOf.map((item) => item.const)
  if ("enum" in schema) return schema.enum
  return []
}

export function getEnumLabels(schema: EnumSchema) {
  if ("oneOf" in schema) return schema.oneOf.map((item) => item.title)
  if ("enum" in schema) return ("enumNames" in schema ? schema.enumNames : undefined) ?? schema.enum
  return []
}

function getZodSchema(schema: PrimitiveSchemaDefinition): z.ZodType {
  if (isEnumSchema(schema)) {
    const [first, ...rest] = getEnumValues(schema)
    if (!first) return z.never()
    return z.enum([first, ...rest])
  }
  if (schema.type === "string") {
    const minimum = schema.minLength === undefined
      ? z.string()
      : z.string().min(schema.minLength, {
          message: `Must be at least ${schema.minLength} ${schema.minLength === 1 ? "character" : "characters"}`,
        })
    const stringSchema = schema.maxLength === undefined
      ? minimum
      : minimum.max(schema.maxLength, {
          message: `Must be at most ${schema.maxLength} ${schema.maxLength === 1 ? "character" : "characters"}`,
        })
    if (schema.format === "email")
      return stringSchema.email({ message: "Must be a valid email address, e.g. user@example.com" })
    if (schema.format === "uri")
      return stringSchema.url({ message: "Must be a valid URI, e.g. https://example.com" })
    if (schema.format === "date")
      return stringSchema.date("Must be a valid date, e.g. 2024-03-15, today, next Monday")
    if (schema.format === "date-time")
      return stringSchema.datetime({
        offset: true,
        message: "Must be a valid date-time, e.g. 2024-03-15T14:30:00Z, tomorrow at 3pm",
      })
    return stringSchema
  }
  if (schema.type === "number" || schema.type === "integer") {
    const typeLabel = schema.type === "integer" ? "an integer" : "a number"
    const formatNum = (value: number) => Number.isInteger(value) && schema.type !== "integer" ? `${value}.0` : String(value)
    const rangeMessage = schema.minimum !== undefined && schema.maximum !== undefined
      ? `Must be ${typeLabel} between ${formatNum(schema.minimum)} and ${formatNum(schema.maximum)}`
      : schema.minimum !== undefined
        ? `Must be ${typeLabel} >= ${formatNum(schema.minimum)}`
        : schema.maximum !== undefined
          ? `Must be ${typeLabel} <= ${formatNum(schema.maximum)}`
          : `Must be ${typeLabel}`
    const numberSchema = schema.type === "integer"
      ? z.coerce.number({ error: rangeMessage }).int({ message: rangeMessage })
      : z.coerce.number({ error: rangeMessage })
    const minimum = schema.minimum === undefined
      ? numberSchema
      : numberSchema.min(schema.minimum, { message: rangeMessage })
    return schema.maximum === undefined
      ? minimum
      : minimum.max(schema.maximum, { message: rangeMessage })
  }
  if (schema.type === "boolean") return z.coerce.boolean()
  throw new Error(`Unsupported elicitation schema: ${JSON.stringify(schema)}`)
}

export function validateElicitationInput(
  value: string,
  schema: PrimitiveSchemaDefinition,
): ValidationResult {
  const result = getZodSchema(schema).safeParse(value)
  if (result.success)
    return {
      value: result.data as string | number | boolean,
      isValid: true,
    }
  return {
    isValid: false,
    error: result.error.issues.map((issue) => issue.message).join("; "),
  }
}
