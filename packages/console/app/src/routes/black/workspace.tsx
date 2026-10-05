import { Navigate } from "@solidjs/router"
import { useLanguage } from "~/context/language"

export default function BlackWorkspace() {
  const language = useLanguage()
  return <Navigate href={language.route("/black")} />
}
