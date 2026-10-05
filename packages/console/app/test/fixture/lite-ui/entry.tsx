import { render } from "solid-js/web"
import { A, Route, Router, createAsync } from "@solidjs/router"
import { LanguageProvider, useLanguage } from "../../../src/context/language"
import { parseLocale } from "../../../src/lib/language"
import { I18nProvider } from "../../../src/context/i18n"
import { LiteSection, queryLiteSubscription } from "../../../src/routes/workspace/[id]/go/lite-section"
import { useParams } from "@solidjs/router"

function Page() {
  const params = useParams()
  const language = useLanguage()
  const lite = createAsync(() => queryLiteSubscription(params.id!))
  return (
    <>
      <A href="/wrk_second">Second workspace</A>
      <select
        aria-label="Fixture language"
        value={language.locale()}
        onChange={(event) => {
          const locale = parseLocale(event.currentTarget.value)
          if (locale) language.setLocale(locale)
        }}
      >
        {language.locales.map((locale) => (
          <option value={locale}>{language.label(locale)}</option>
        ))}
      </select>
      <LiteSection lite={lite()} />
    </>
  )
}

render(
  () => (
    <LanguageProvider>
      <I18nProvider>
        <Router>
          <Route path="/:id" component={Page} />
        </Router>
      </I18nProvider>
    </LanguageProvider>
  ),
  document.getElementById("root")!,
)
