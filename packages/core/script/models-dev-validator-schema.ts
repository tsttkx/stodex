import { Schema, SchemaRepresentation } from "effect"
import { Catalog } from "../src/models-dev/schema"

export function catalogDocument() {
  const document = SchemaRepresentation.toJsonSchemaDocument(
    jsonInput(Schema.toRepresentation(Catalog)) as SchemaRepresentation.Document,
    { additionalProperties: true },
  )
  // Effect's JSON codec representation maps MutableJson to unknown. Retain its
  // recursive JSON boundary, including finite numbers, in the compiled guard.
  document.definitions.CatalogJson = {
    anyOf: [
      { type: "null" },
      { type: "boolean" },
      { type: "string" },
      { type: "number" },
      { type: "array", items: { $ref: "#/$defs/CatalogJson" } },
      { type: "object", additionalProperties: { $ref: "#/$defs/CatalogJson" } },
    ],
  }
  return document
}

function jsonInput(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(jsonInput)
  if (!value || typeof value !== "object") return value
  // Codec export normally represents undefined as null. Disk/network input is
  // already JSON; optional keys may be absent, but null must not become valid.
  if ("_tag" in value && value._tag === "Undefined") return { _tag: "Never" }
  if ("_tag" in value && value._tag === "Union" && "types" in value && Array.isArray(value.types)) {
    const types = value.types.filter((item) => !(item && typeof item === "object" && item._tag === "Undefined"))
    if (types.length === 1) return jsonInput(types[0])
    return Object.fromEntries(Object.entries({ ...value, types }).map(([key, item]) => [key, jsonInput(item)]))
  }
  if ("_tag" in value && value._tag === "Declaration") {
    if (
      "annotations" in value &&
      value.annotations &&
      typeof value.annotations === "object" &&
      "typeConstructor" in value.annotations &&
      value.annotations.typeConstructor &&
      typeof value.annotations.typeConstructor === "object" &&
      "_tag" in value.annotations.typeConstructor &&
      value.annotations.typeConstructor._tag === "effect/MutableJson"
    )
      return { _tag: "Reference", $ref: "CatalogJson" }
    throw new Error("Models.dev validator cannot compile an unknown declaration")
  }
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, jsonInput(item)]))
}
