import { render } from "solid-js/web"
import { A, Route, Router } from "@solidjs/router"
import { MetaProvider } from "@solidjs/meta"
import { LanguageProvider } from "../../../src/context/language"
import { I18nProvider } from "../../../src/context/i18n"
import BlackSubscribe from "../../../src/routes/black/subscribe/[plan]"

render(
  () => (
    <MetaProvider>
      <LanguageProvider>
        <I18nProvider>
          <Router
            root={(props) => (
              <>
                <A href="/100">Plan 100</A>
                <A href="/empty">Leave</A>
                {props.children}
              </>
            )}
          >
            <Route path="/empty" component={() => <p>Empty</p>} />
            <Route path="/:plan" component={BlackSubscribe} />
          </Router>
        </I18nProvider>
      </LanguageProvider>
    </MetaProvider>
  ),
  document.getElementById("root")!,
)
