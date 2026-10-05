import { expect, test } from "bun:test"
import { Schema, SchemaRepresentation } from "effect"
import { HttpApiEndpoint, HttpApiGroup, OpenApi } from "effect/unstable/httpapi"
import { OpenCodeHttpApi } from "@/server/routes/instance/httpapi/api"
import { PublicApi } from "@/server/routes/instance/httpapi/public"

type Tree = { readonly children: readonly Tree[]; readonly kind: string }

function tree(name: string, kind: string): Schema.Codec<Tree> {
  const node: Schema.Codec<Tree> = Schema.suspend(() =>
    Schema.Struct({ children: Schema.Array(node), kind: Schema.Literal(kind) }),
  ).annotate({ identifier: name })
  return node
}

const cases = [false, true].flatMap((recursive) =>
  [false, true].flatMap((same) =>
    [false, true].map((reverse) => {
      const name = `Numeric${recursive ? "Recursive" : "Flat"}${same ? "Same" : "Different"}${reverse ? "Reverse" : "Forward"}`
      const first = recursive
        ? tree(`${name}Value`, "base")
        : Schema.Struct({ kind: Schema.Literal("base") }).annotate({ identifier: `${name}Value` })
      const second = recursive
        ? tree(`${name}Value2`, same ? "base" : "second")
        : Schema.Struct({ kind: Schema.Literal(same ? "base" : "second") }).annotate({ identifier: `${name}Value2` })
      const firstEnvelope = Schema.Struct({ item: first }).annotate({ identifier: `${name}Envelope` })
      const secondEnvelope = Schema.Struct({ item: second }).annotate({ identifier: `${name}Envelope2` })
      const kind = same ? "base" : "second"
      return {
        name,
        same,
        reverse,
        first: firstEnvelope,
        second: secondEnvelope,
        valid: { item: recursive ? { children: [{ children: [], kind }], kind } : { kind } },
        base: { item: recursive ? { children: [{ children: [], kind: "base" }], kind: "base" } : { kind: "base" } },
      }
    }),
  ),
)

const siblings = [false, true].map((reverse) => {
  const name = `NumericSibling${reverse ? "Reverse" : "Forward"}`
  const text = Schema.String.annotate({ identifier: `${name}Text` })
  return {
    name,
    reverse,
    first: Schema.Struct({ value: text.annotateKey({ default: "first" }) }).annotate({ identifier: `${name}Envelope` }),
    second: Schema.Struct({ value: text.annotateKey({ default: "second" }) }).annotate({
      identifier: `${name}Envelope2`,
    }),
  }
})

const constraints = [false, true].map((reverse) => {
  const name = `NumericConstraint${reverse ? "Reverse" : "Forward"}`
  const text = Schema.String.annotate({ identifier: `${name}Text` })
  return {
    name,
    reverse,
    first: Schema.Struct({ value: text.check(Schema.isMinLength(2)) }).annotate({ identifier: `${name}Envelope` }),
    second: Schema.Struct({ value: text.check(Schema.isMinLength(5)) }).annotate({ identifier: `${name}Envelope2` }),
  }
})

const aliases = [false, true].map((reverse) => {
  const name = `NumericAlias${reverse ? "Reverse" : "Forward"}`
  const first = Schema.Struct({ kind: Schema.Literal("base") }).annotate({ identifier: `${name}.value` })
  const second = Schema.Struct({ kind: Schema.Literal("second") }).annotate({ identifier: `${name}.value2` })
  return {
    name,
    reverse,
    first: Schema.Struct({ item: first }).annotate({ identifier: `${name}.envelope` }),
    second: Schema.Struct({ item: second }).annotate({ identifier: `${name}.envelope2` }),
  }
})

const described = {
  name: "NumericDescribed",
  reverse: false,
  first: Schema.Struct({ value: Schema.String }).annotate({
    identifier: "NumericDescribedEnvelope",
    description: "first",
  }),
  second: Schema.Struct({ value: Schema.String }).annotate({
    identifier: "NumericDescribedEnvelope2",
    description: "second",
  }),
}
const unrelated = {
  name: "NumericUnrelated",
  reverse: false,
  first: Schema.Struct({ value: Schema.String.annotate({ identifier: "NumericUnrelatedOne" }) }).annotate({
    identifier: "NumericUnrelatedEnvelope",
  }),
  second: Schema.Struct({ value: Schema.String.annotate({ identifier: "NumericUnrelatedOther" }) }).annotate({
    identifier: "NumericUnrelatedEnvelope2",
  }),
}
const enums = [
  {
    name: "NumericEnumMerged",
    first: Schema.Union([Schema.Boolean, Schema.Literal("a"), Schema.Literal("b")]),
    second: Schema.Union([Schema.Boolean, Schema.Literals(["b", "a"]), Schema.Literal("a")]),
    merge: true,
    samples: [
      { value: "b", accepted: true },
      { value: "c", accepted: false },
    ],
  },
  {
    name: "NumericEnumMissing",
    first: Schema.Union([Schema.Boolean, Schema.Literals(["a", "b"])]),
    second: Schema.Union([Schema.Boolean, Schema.Literal("a")]),
    merge: false,
    samples: [
      { value: "a", accepted: true },
      { value: "b", accepted: false },
    ],
  },
  {
    name: "NumericEnumConstrained",
    first: Schema.Union([Schema.Literal("a"), Schema.String.check(Schema.isPattern(/^x/))]),
    second: Schema.Union([Schema.Literal("a"), Schema.String.check(Schema.isPattern(/^y/))]),
    merge: false,
    samples: [
      { value: "yellow", accepted: true },
      { value: "xray", accepted: false },
    ],
  },
  {
    name: "NumericEnumOneOf",
    first: Schema.Union([Schema.Boolean, Schema.Literal("a"), Schema.Literal("b")], { mode: "oneOf" }),
    second: Schema.Union([Schema.Boolean, Schema.Literal("a"), Schema.Literal("b"), Schema.Literals(["a", "b"])], {
      mode: "oneOf",
    }),
    merge: false,
    samples: [
      { value: true, accepted: true },
      { value: "a", accepted: false },
    ],
  },
  {
    name: "NumericEnumMetadata",
    first: Schema.Union([Schema.Boolean, Schema.Literals(["a", "b"]).annotate({ default: "a" })]),
    second: Schema.Union([Schema.Boolean, Schema.Literals(["a", "b"]).annotate({ default: "b" })]),
    merge: false,
    samples: [
      { value: "b", accepted: true },
      { value: "z", accepted: false },
    ],
  },
  {
    name: "NumericEnumData",
    first: Schema.Record(Schema.String, Schema.Unknown).annotateKey({
      default: { anyOf: [{ type: "string", enum: ["a", "b"] }] },
    }),
    second: Schema.Record(Schema.String, Schema.Unknown).annotateKey({
      default: {
        anyOf: [
          { type: "string", enum: ["a"] },
          { type: "string", enum: ["b"] },
        ],
      },
    }),
    merge: false,
    samples: [{ value: { owned: true }, accepted: true }],
  },
].map((entry) => ({
  ...entry,
  reverse: false,
  first: Schema.Struct({ value: entry.first.annotate({ identifier: `${entry.name}Value` }) }).annotate({
    identifier: `${entry.name}Envelope`,
  }),
  second: Schema.Struct({ value: entry.second.annotate({ identifier: `${entry.name}Value2` }) }).annotate({
    identifier: `${entry.name}Envelope2`,
  }),
}))
const endpoints = [...cases, ...siblings, ...constraints, ...aliases, ...enums, described, unrelated].flatMap(
  (entry) => {
    const first = HttpApiEndpoint.get(`${entry.name}First`, `/api/numeric/${entry.name}/first`, {
      success: entry.first,
    })
    const second = HttpApiEndpoint.get(`${entry.name}Second`, `/api/numeric/${entry.name}/second`, {
      success: entry.second,
    })
    return entry.reverse ? [second, first] : [first, second]
  },
)
const group = HttpApiGroup.make("numeric-reference").add(endpoints[0], ...endpoints.slice(1))
// Keep the real registered public transform and the real raw HttpApi producer.
// A single combined group also exercises comparison isolation after failed pairs.
const raw = OpenApi.fromApi(OpenCodeHttpApi.add(group))
const actual = OpenApi.fromApi(PublicApi.add(group))

function response(document: OpenApi.OpenAPISpec, name: string, endpoint = "second") {
  const schema =
    document.paths[`/api/numeric/${name}/${endpoint}`]?.get?.responses["200"]?.content?.["application/json"]?.schema
  if (!schema) throw new Error(`Missing generated response for ${name}`)
  return schema
}

function imported(document: OpenApi.OpenAPISpec, name: string) {
  return SchemaRepresentation.toSchema(
    SchemaRepresentation.fromJsonSchemaDocument({
      dialect: "draft-2020-12",
      schema: response(document, name),
      definitions: Object.fromEntries(
        Object.entries(document.components.schemas).filter(([key]) => key.startsWith(name)),
      ),
    }),
  )
}

for (const entry of cases) {
  test(`${entry.name}: generated responses retain the actual nested Schema contract`, () => {
    expect(Schema.is(entry.second)(entry.valid)).toBe(true)
    expect(Schema.is(imported(raw, entry.name))(entry.valid)).toBe(true)
    expect(Schema.is(imported(actual, entry.name))(entry.valid)).toBe(true)
    expect(Schema.is(imported(actual, entry.name))(entry.base)).toBe(entry.same)
    expect(response(actual, entry.name)).toEqual({
      $ref: `#/components/schemas/${entry.name}Envelope${entry.same ? "" : "2"}`,
    })
    if (entry.same) expect(actual.components.schemas[`${entry.name}Envelope2`]).toBeUndefined()
  })
}

for (const entry of siblings) {
  test(`${entry.name}: real property-reference defaults remain distinct`, () => {
    const member = Schema.decodeUnknownSync(
      Schema.Struct({ properties: Schema.Struct({ value: Schema.Record(Schema.String, Schema.Unknown) }) }),
    )
    expect(member(raw.components.schemas[`${entry.name}Envelope2`]).properties.value).toEqual({
      allOf: [{ $ref: `#/components/schemas/${entry.name}Text` }, { default: "second" }],
    })
    expect(response(actual, entry.name)).toEqual({ $ref: `#/components/schemas/${entry.name}Envelope2` })
    expect(member(actual.components.schemas[`${entry.name}Envelope2`]).properties.value).toEqual(
      member(raw.components.schemas[`${entry.name}Envelope2`]).properties.value,
    )
  })
}

for (const entry of constraints) {
  test(`${entry.name}: actual string refinements keep their required length`, () => {
    expect(Schema.is(entry.second)({ value: "tiny" })).toBe(false)
    expect(Schema.is(imported(raw, entry.name))({ value: "tiny" })).toBe(false)
    expect(Schema.is(imported(actual, entry.name))({ value: "tiny" })).toBe(false)
    expect(Schema.is(imported(actual, entry.name))({ value: "long enough" })).toBe(true)
    expect(response(actual, entry.name)).toEqual({ $ref: `#/components/schemas/${entry.name}Envelope2` })
  })
}

for (const entry of aliases) {
  test(`${entry.name}: dotted component normalization preserves different nested values`, () => {
    const value = { item: { kind: "second" } }
    expect(Schema.is(entry.second)(value)).toBe(true)
    expect(Schema.is(imported(raw, entry.name))(value)).toBe(true)
    expect(Schema.is(imported(actual, entry.name))(value)).toBe(true)
    expect(response(actual, entry.name)).toEqual({ $ref: `#/components/schemas/${entry.name}Envelope2` })
  })
}

test("description-only differences retain the existing duplicate merge", () => {
  expect(response(actual, described.name)).toEqual({ $ref: "#/components/schemas/NumericDescribedEnvelope" })
  expect(actual.components.schemas.NumericDescribedEnvelope2).toBeUndefined()
})

test("equal schemas behind unrelated reference names do not expand the existing alias policy", () => {
  expect(Schema.is(imported(actual, unrelated.name))({ value: "owned" })).toBe(true)
  expect(response(actual, unrelated.name)).toEqual({ $ref: "#/components/schemas/NumericUnrelatedEnvelope2" })
})

for (const entry of enums) {
  test(`${entry.name}: string-enum anyOf compatibility preserves neighboring contracts`, () => {
    if (entry.name === "NumericEnumData") {
      expect(raw.components.schemas.NumericEnumDataEnvelope2).toMatchObject({
        properties: {
          value: {
            allOf: [
              { $ref: expect.any(String) },
              {
                default: {
                  anyOf: [
                    { type: "string", enum: ["a"] },
                    { type: "string", enum: ["b"] },
                  ],
                },
              },
            ],
          },
        },
      })
    }
    for (const sample of entry.samples) {
      expect(Schema.is(entry.second)({ value: sample.value })).toBe(sample.accepted)
      expect(Schema.is(imported(raw, entry.name))({ value: sample.value })).toBe(sample.accepted)
      expect(Schema.is(imported(actual, entry.name))({ value: sample.value })).toBe(sample.accepted)
    }
    expect(response(actual, entry.name)).toEqual({
      $ref: `#/components/schemas/${entry.name}Envelope${entry.merge ? "" : "2"}`,
    })
    if (entry.merge) expect(actual.components.schemas[`${entry.name}Value2`]).toBeDefined()
  })
}

test("current shell event aliases retain their accepted values without a duplicate SDK event type", () => {
  const raw = OpenApi.fromApi(OpenCodeHttpApi)
  const actual = OpenApi.fromApi(PublicApi)
  const shell = Schema.decodeUnknownSync(
    Schema.Struct({ properties: Schema.Struct({ exitCode: Schema.Record(Schema.String, Schema.Unknown) }) }),
  )
  for (const schema of [
    raw.components.schemas["Session.Message.Shell"],
    raw.components.schemas["Session.Message.Shell1"],
    actual.components.schemas.SessionMessageShell,
  ]) {
    const imported = SchemaRepresentation.toSchema(
      SchemaRepresentation.fromJsonSchemaDocument({
        dialect: "draft-2020-12",
        schema: shell(schema).properties.exitCode,
        definitions: {},
      }),
    )
    for (const value of [0, "NaN", "Infinity", "-Infinity"]) expect(Schema.is(imported)(value)).toBe(true)
    for (const value of [null, "other"]) expect(Schema.is(imported)(value)).toBe(false)
  }
  expect(actual.components.schemas.SessionNextMessageCopied1).toBeUndefined()
  expect(actual.components.schemas.SessionMessageShell1).toBeDefined()
}, 30_000)

for (const field of ["description", "$ref"]) {
  test(`a real property named ${field} retains its actual value schema`, () => {
    const name = field === "$ref" ? "NumericReferenceField" : "NumericDescriptionField"
    const first = Schema.Struct({ [field]: Schema.String }).annotate({ identifier: `${name}Envelope` })
    const second = Schema.Struct({ [field]: Schema.Number }).annotate({ identifier: `${name}Envelope2` })
    const group = HttpApiGroup.make(name).add(
      HttpApiEndpoint.get("first", `/api/numeric/${name}/first`, { success: first }),
      HttpApiEndpoint.get("second", `/api/numeric/${name}/second`, { success: second }),
    )
    const raw = OpenApi.fromApi(OpenCodeHttpApi.add(group))
    expect(Schema.is(second)({ [field]: 12 })).toBe(true)
    expect(Schema.is(second)({ [field]: "text" })).toBe(false)
    expect(Schema.is(imported(raw, name))({ [field]: 12 })).toBe(true)
    expect(Schema.is(imported(raw, name))({ [field]: "text" })).toBe(false)
    // Keep generation inside this test: a malformed reference interpretation must not hide other cases.
    const actual = OpenApi.fromApi(PublicApi.add(group))
    expect(Schema.is(imported(actual, name))({ [field]: 12 })).toBe(true)
    expect(Schema.is(imported(actual, name))({ [field]: "text" })).toBe(false)
  }, 30_000)
}
