import type { ElicitRequestFormParams, PrimitiveSchemaDefinition } from "@modelcontextprotocol/sdk/types.js"
import {
  getEnumLabels,
  getEnumValues,
  getMultiSelectLabels,
  getMultiSelectValues,
  isEnumSchema,
  isMultiSelectEnumSchema,
  validateElicitationInput,
} from "./elicitation-validation"

export const prompts = (message: string, schema: ElicitRequestFormParams["requestedSchema"] | undefined) => {
  const entries = Object.entries(schema?.properties ?? {})
  if (entries.length === 0)
    return [
      {
        header: "MCP",
        question: message,
        options: [{ label: "Continue", description: "Continue" }],
        multiple: false,
      },
    ]
  return entries.map(([name, property]) => {
    const enumValues = isEnumSchema(property) ? getEnumValues(property) : []
    const enumLabels = isEnumSchema(property) ? getEnumLabels(property) : []
    const multiValues = isMultiSelectEnumSchema(property) ? getMultiSelectValues(property) : []
    const multiLabels = isMultiSelectEnumSchema(property) ? getMultiSelectLabels(property) : []
    const options =
      property.type === "boolean"
        ? [
            { label: "Yes", description: "true" },
            { label: "No", description: "false" },
          ]
        : enumValues
            .map((value, index) => ({ label: enumLabels[index] ?? value, description: value }))
            .concat(multiValues.map((value, index) => ({ label: multiLabels[index] ?? value, description: value })))
    return {
      header: name,
      question: typeof property.description === "string" ? property.description : `${message}\n\n${name}`,
      options,
      multiple: isMultiSelectEnumSchema(property),
      custom: options.length === 0,
    }
  })
}

export const content = (
  schema: ElicitRequestFormParams["requestedSchema"] | undefined,
  answers: ReadonlyArray<ReadonlyArray<string>>,
) => {
  const required = new Set(schema?.required ?? [])
  return Object.fromEntries(
    Object.entries(schema?.properties ?? {}).flatMap<[string, string | number | boolean | string[]]>(
      ([name, property], index) => {
        const answer = answers[index] ?? []
        if (isMultiSelectEnumSchema(property)) {
          const values = getMultiSelectValues(property)
          const labels = getMultiSelectLabels(property)
          const selected = answer.flatMap((item) => {
            const labelIndex = labels.indexOf(item)
            if (labelIndex >= 0 && values[labelIndex] !== undefined) return [values[labelIndex]]
            return values.includes(item) ? [item] : []
          })
          if (selected.length === 0 && property.default !== undefined) return [[name, property.default]]
          if (selected.length === 0 && !required.has(name)) return []
          if (selected.length === 0) throw new Error(`Missing required elicitation field: ${name}`)
          if (property.minItems !== undefined && selected.length < property.minItems)
            throw new Error(`Select at least ${property.minItems} ${property.minItems === 1 ? "item" : "items"}`)
          if (property.maxItems !== undefined && selected.length > property.maxItems)
            throw new Error(`Select at most ${property.maxItems} ${property.maxItems === 1 ? "item" : "items"}`)
          return [[name, selected]]
        }
        const raw = answer[0]
        if (raw === undefined || raw === "") {
          if (property.default !== undefined) return [[name, property.default]]
          if (!required.has(name)) return []
          throw new Error(`Missing required elicitation field: ${name}`)
        }
        if (property.type === "boolean") return [[name, raw === "Yes" || raw === "true"]]
        if (isEnumSchema(property)) {
          const values = getEnumValues(property)
          const labels = getEnumLabels(property)
          const labelIndex = labels.indexOf(raw)
          const value = labelIndex >= 0 ? values[labelIndex] : raw
          if (value !== undefined && values.includes(value)) return [[name, value]]
          throw new Error(`Invalid elicitation value for ${name}`)
        }
        const validation = validateElicitationInput(raw, property as PrimitiveSchemaDefinition)
        if (!validation.isValid) throw new Error(validation.error ?? `Invalid elicitation value for ${name}`)
        return validation.value === undefined ? [] : [[name, validation.value]]
      },
    ),
  )
}
