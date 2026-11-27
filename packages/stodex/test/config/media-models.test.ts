import { expect, test } from "bun:test"
import { MediaModels } from "../../src/config/media-models"
import { tmpdir } from "../fixture/fixture"

test("only reports an explicitly configured legacy video endpoint", async () => {
  await using tmp = await tmpdir()
  expect((await MediaModels.get(tmp.path)).video).toBeUndefined()
  const profile = { mode: "local" as const, baseURL: "", model: "", voice: "" }
  await Bun.write(MediaModels.file(tmp.path), JSON.stringify({ video: profile, speech: profile, transcription: profile }))
  expect((await MediaModels.update(tmp.path, { ...profile, task: "speech", voice: "Narrator" })).video).toBeUndefined()
  const api = { mode: "api" as const, baseURL: "https://video.example/v1", model: "existing-video", voice: "" }
  await MediaModels.update(tmp.path, { ...api, task: "video", apiKey: "test-key" })
  expect((await MediaModels.get(tmp.path)).video).toEqual({ ...api, hasKey: true })
})
