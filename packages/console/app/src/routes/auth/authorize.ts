import type { APIEvent } from "@solidjs/start/server"
import { AuthClient, useAuthChallenge } from "~/context/auth"

export async function GET(input: APIEvent) {
  const url = new URL(input.request.url)
  const cont = url.searchParams.get("continue") ?? ""
  const callbackUrl = new URL(`./callback${cont}`, input.request.url)
  if (
    cont &&
    (!cont.startsWith("/") ||
      cont.startsWith("//") ||
      /[\\?#\u0000-\u001f\u007f]/.test(cont) ||
      !callbackUrl.pathname.startsWith("/auth/callback/"))
  ) {
    return Response.json({ error: "Invalid continuation path" }, { status: 400 })
  }
  const result = await AuthClient.authorize(callbackUrl.toString(), "code", { pkce: true })
  const challenge = await useAuthChallenge()
  await challenge.update({ ...result.challenge, redirectURI: callbackUrl.toString() })
  return Response.redirect(result.url, 302)
}
