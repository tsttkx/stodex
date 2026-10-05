import { expect, test } from "bun:test"
import { OpenApi } from "effect/unstable/httpapi"
import { PublicApi } from "@/server/routes/instance/httpapi/public"

type JsonSchema = {
  $ref?: string
  type?: string
  anyOf?: JsonSchema[]
  oneOf?: JsonSchema[]
  properties?: Record<string, JsonSchema>
  required?: string[]
}
type Spec = {
  paths: Record<
    string,
    Partial<
      Record<
        "get" | "post",
        {
          parameters?: { name: string; schema: JsonSchema }[]
          responses?: Record<string, { content?: Record<string, { schema: JsonSchema }> }>
          requestBody?: { content?: Record<string, { schema: JsonSchema }> }
        }
      >
    >
  >
  components: { schemas: Record<string, JsonSchema> }
}

const documents = [
  { name: "live", spec: OpenApi.fromApi(PublicApi) as Spec },
  {
    name: "SDK snapshot",
    spec: (await Bun.file(new URL("../../../sdk/openapi.json", import.meta.url)).json()) as Spec,
  },
]

for (const document of documents) {
  const response = (path: string, method: "get" | "post") => {
    const schema = document.spec.paths[path]?.[method]?.responses?.["200"]?.content?.["application/json"]?.schema
    expect(schema).toBeDefined()
    return resolve(schema!, document.spec)
  }

  test(`${document.name}: missing session goal is explicitly nullable`, () => {
    expect(allowsNull(response("/session/{sessionID}/goal", "get"), document.spec)).toBe(true)
  })

  for (const field of ["tokenBudget", "lastBlockReason"] as const) {
    test(`${document.name}: required goal ${field} retains its null value`, () => {
      const schema = response("/session/{sessionID}/goal", "get")
      const goal = resolve(schema.anyOf?.find((item) => item.type !== "null") ?? schema, document.spec)
      expect(goal.required).toContain(field)
      expect(allowsNull(goal.properties?.[field], document.spec)).toBe(true)
    })
  }

  test(`${document.name}: goal command result can contain no goal`, () => {
    expect(allowsNull(response("/session/{sessionID}/goal", "post").properties?.goal, document.spec)).toBe(true)
  })

  test(`${document.name}: side question result retains null`, () => {
    expect(allowsNull(response("/session/{sessionID}/btw", "post"), document.spec)).toBe(true)
  })

  test(`${document.name}: V2 context request can have null data`, () => {
    const schema = response("/api/session/{sessionID}/context/request", "get")
    expect(schema.required).toContain("data")
    expect(allowsNull(schema.properties?.data, document.spec)).toBe(true)
  })

  test(`${document.name}: optional goal replacement stays optional and nonnullable`, () => {
    const body =
      document.spec.paths["/session/{sessionID}/goal"]?.post?.requestBody?.content?.["application/json"]?.schema
    expect(body).toBeDefined()
    const schema = resolve(body!, document.spec)
    expect(schema.required).not.toContain("replace")
    expect(schema.properties?.replace?.type).toBe("number")
    expect(allowsNull(schema.properties?.replace, document.spec)).toBe(false)
  })

  test(`${document.name}: optional numeric query retains the SDK number call shape`, () => {
    const schema = document.spec.paths["/session"]?.get?.parameters?.find((item) => item.name === "start")?.schema
    expect(schema).toEqual({ type: "number" })
  })

  test(`${document.name}: omitted create-session body does not become a nullable SDK body wrapper`, () => {
    const body = document.spec.paths["/session"]?.post?.requestBody?.content?.["application/json"]?.schema
    expect(body).toBeDefined()
    const schema = resolve(body!, document.spec)
    expect(schema.type).toBe("object")
    expect(schema.properties?.title?.type).toBe("string")
    expect(allowsNull(schema, document.spec)).toBe(false)
  })
}

function resolve(schema: JsonSchema, spec: Spec): JsonSchema {
  const seen = new Set<string>()
  while (schema.$ref && !seen.has(schema.$ref)) {
    seen.add(schema.$ref)
    const target = spec.components.schemas[schema.$ref.replace("#/components/schemas/", "")]
    expect(target).toBeDefined()
    schema = target!
  }
  return schema
}

function allowsNull(schema: JsonSchema | undefined, spec: Spec): boolean {
  if (!schema) return false
  const value = resolve(schema, spec)
  return value.type === "null" || (value.anyOf ?? value.oneOf ?? []).some((item) => allowsNull(item, spec))
}
