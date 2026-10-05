import { render } from "solid-js/web"
import { A, Route, Router } from "@solidjs/router"
import { MetaProvider } from "@solidjs/meta"
import { LanguageProvider } from "../../../src/context/language"
import { I18nProvider } from "../../../src/context/i18n"
import Home from "../../../src/routes/index"
import Download from "../../../src/routes/download/index"
import Temp from "../../../src/routes/temp"
import Brand from "../../../src/routes/brand/index"
import BlackWorkspace from "../../../src/routes/black/workspace"

render(
  () => (
    <MetaProvider>
      <LanguageProvider>
        <I18nProvider>
          <Router
            root={(props) => (
              <>
                <A id="leave" href="/empty">
                  Leave
                </A>
                {props.children}
              </>
            )}
          >
            <Route path="/" component={Home} />
            <Route path="/download" component={Download} />
            <Route path="/temp" component={Temp} />
            <Route path="/brand" component={Brand} />
            <Route path="/black/workspace" component={BlackWorkspace} />
            <Route path={["/black", "/:locale/black"]} component={() => <p>Existing plan entry</p>} />
            <Route path="/empty" component={() => <div>Empty</div>} />
          </Router>
        </I18nProvider>
      </LanguageProvider>
    </MetaProvider>
  ),
  document.getElementById("root")!,
)
