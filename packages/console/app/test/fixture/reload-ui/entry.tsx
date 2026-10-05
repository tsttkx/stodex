import { Dynamic, render } from "solid-js/web"
import { A, Route, Router, useParams } from "@solidjs/router"
import { LanguageProvider } from "../../../src/context/language"
import { I18nProvider } from "../../../src/context/i18n"
import { ReloadSection } from "../../../src/routes/workspace/[id]/billing/reload-section"
import { MonthlyLimitSection } from "../../../src/routes/workspace/[id]/billing/monthly-limit-section"
import { RedeemSection } from "../../../src/routes/workspace/[id]/billing/redeem-section"

render(
  () => (
    <LanguageProvider>
      <I18nProvider>
        <Router>
          <Route
            path="/:id/:section?"
            component={() => {
              const params = useParams()
              return (
                <>
                  <A href={`/wrk_second/${params.section ?? ""}`}>Second workspace</A>
                  <Dynamic
                    component={
                      params.section === "limit"
                        ? MonthlyLimitSection
                        : params.section === "redeem"
                          ? RedeemSection
                          : ReloadSection
                    }
                  />
                </>
              )
            }}
          />
        </Router>
      </I18nProvider>
    </LanguageProvider>
  ),
  document.getElementById("root")!,
)
