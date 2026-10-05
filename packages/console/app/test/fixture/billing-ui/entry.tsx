import { Dynamic, render } from "solid-js/web"
import { A, Route, Router, useParams } from "@solidjs/router"
import { LanguageProvider } from "../../../src/context/language"
import { I18nProvider } from "../../../src/context/i18n"
import { BillingSection } from "../../../src/routes/workspace/[id]/billing/billing-section"
import Workspace from "../../../src/routes/workspace/[id]/index"
import { KeySection } from "../../../src/routes/workspace/[id]/keys/key-section"
import { SettingsSection } from "../../../src/routes/workspace/[id]/settings/settings-section"
import { MemberSection } from "../../../src/routes/workspace/[id]/members/member-section"

render(
  () => (
    <LanguageProvider>
      <I18nProvider>
        <Router>
          <Route path="/done" component={() => <p>Fixture checkout destination</p>} />
          <Route path="/outside" component={() => <p>Outside billing</p>} />
          <Route
            path="/:id/:section?"
            component={() => {
              const params = useParams()
              return (
                <>
                  <A href={params.section ? `/wrk_second/${params.section}` : "/wrk_second"}>Second workspace</A>
                  <A href="/outside">Leave billing</A>
                  <Dynamic
                    component={
                      params.section === "home"
                        ? Workspace
                        : params.section === "keys"
                          ? KeySection
                          : params.section === "settings"
                            ? SettingsSection
                            : params.section === "members"
                              ? MemberSection
                              : BillingSection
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
