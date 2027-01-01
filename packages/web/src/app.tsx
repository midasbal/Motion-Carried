import { type ComponentType, lazy, Suspense, useEffect } from "react";
import { app } from "./data/app.js";
import { Footer } from "./design/footer.js";
import { Header } from "./design/header.js";
import { Notice, Page, PageHead, Placeholder, ToastProvider } from "./design/kit/index.js";
import { installPress } from "./design/press.js";
import "./design/press.css";
import { LAB_ENABLED } from "./lab/enabled.js";
import { CreatePage } from "./pages/create.js";
import { CreateResumePage } from "./pages/create-resume.js";
import { GovernPage } from "./pages/govern.js";
import { GuideBar, GuideProvider } from "./pages/guide.js";
import { InspectPage } from "./pages/inspect.js";
import { LandingPage } from "./pages/landing.js";
import { NotFoundPage } from "./pages/not-found.js";
import { PasskeyPage } from "./pages/passkey.js";
import { ProposalPageView } from "./pages/proposal.js";
import { ProposePage } from "./pages/propose.js";
import type { PageProps } from "./pages/props.js";
import { RentPage } from "./pages/rent.js";
import { TokensPage } from "./pages/tokens.js";
import { TreasuryPage } from "./pages/treasury.js";
import { VerifyRoute } from "./pages/verify-route.js";
import { findRoute, pageKey } from "./route-match.js";
import { usePath } from "./router.js";

/** A page that is given the app's configured environment. */
interface AppRoute {
  readonly path: string;
  readonly Page: ComponentType<PageProps>;
  readonly standalone?: undefined;
}

/**
 * A page that takes nothing from the app's configuration, so it is given nothing: the lab pages sign
 * and fund on the test network, and the inspect page reads the main network by itself.
 */
interface StandaloneRoute {
  readonly path: string;
  readonly Page: ComponentType;
  readonly standalone: true;
}

type Route = AppRoute | StandaloneRoute;

const DocsRoute = lazy(() => import("./pages/docs.js"));

const routes: Route[] = [
  { path: "/", Page: LandingPage },
  { path: "/treasury/:address", Page: TreasuryPage },
  { path: "/proposal/:id", Page: ProposalPageView },
  { path: "/create", Page: CreatePage },
  { path: "/create/resume", Page: CreateResumePage },
  { path: "/create/resume/:address", Page: CreateResumePage },
  { path: "/propose/:address", Page: ProposePage },
  { path: "/govern/:address", Page: GovernPage },
  { path: "/rent/:address", Page: RentPage },
  { path: "/verify", Page: VerifyRoute },
  { path: "/tokens", Page: TokensPage },
  { path: "/passkey", Page: PasskeyPage },
  { path: "/inspect", Page: InspectPage, standalone: true },
  // The docs: /docs goes to the first topic, /docs/<topic> is one topic (the page reads its own address).
  { path: "/docs", Page: DocsRoute, standalone: true },
  { path: "/docs/:slug", Page: DocsRoute, standalone: true },
  // The kit's parts in every state: unlisted, linked from nowhere, and kept out of search engines.
  { path: "/kit", Page: lazy(() => import("./pages/kit-page.js")), standalone: true },
];
if (LAB_ENABLED) {
  routes.push(
    { path: "/lab/passkeys", Page: lazy(() => import("./lab/passkeys.js")), standalone: true },
    { path: "/lab/wallet", Page: lazy(() => import("./lab/wallet.js")), standalone: true },
  );
}

export function App() {
  const path = usePath();
  // The buttons' lift, lean and press, for every button marked `data-press` (design/press.ts).
  useEffect(() => installPress(), []);
  const found = findRoute(routes, path);
  let page = <NotFoundPage />;
  if (found?.route.standalone) {
    page = <found.route.Page />;
  } else if (found && "problem" in app) {
    page = (
      <Page
        state="error"
        head={
          <PageHead
            label="Setup"
            title="Not configured"
            lead="This copy of the app was built without the addresses it reads from."
            status="Cannot read yet"
            tone="error"
          />
        }
      >
        <Notice tone="error" title="This app has no pool or network set" testId="not-configured">
          {app.problem}
        </Notice>
      </Page>
    );
  } else if (found && "env" in app) {
    const { route } = found;
    if (!route.standalone)
      page = <route.Page key={pageKey(route, found.params)} app={app.env} params={found.params} />;
  }
  return (
    <ToastProvider>
      <GuideProvider app={"env" in app ? app.env : undefined}>
        <Header />
        <GuideBar />
        <div className="page-grow">
          <Suspense
            fallback={
              <main className="pg" data-state="loading">
                <Placeholder label="Opening the page" />
              </main>
            }
          >
            {page}
          </Suspense>
        </div>
        <Footer />
      </GuideProvider>
    </ToastProvider>
  );
}
