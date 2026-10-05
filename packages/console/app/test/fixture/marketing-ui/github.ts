import { query } from "@solidjs/router"
export const github = query(
  async () => ({ stars: 100, contributors: 1, release: { name: "fixture", tag_name: "fixture", url: "/fixture" } }),
  "fixture.github",
)
