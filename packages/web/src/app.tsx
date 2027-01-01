import { type ComponentType, lazy, Suspense, useEffect } from "react";
import { app } from "./data/app.js";
import { Footer } from "./design/footer.js";
import { Header } from "./design/header.js";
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
      <main data-state="error">
        <h1>Not configured</h1>
        <p role="alert">{app.problem}</p>
      </main>
    );
  } else if (found && "env" in app) {
    const { route } = found;
    if (!route.standalone)
      page = <route.Page key={pageKey(route, found.params)} app={app.env} params={found.params} />;
  }
  return (
    <GuideProvider app={"env" in app ? app.env : undefined}>
      <Header />
      <GuideBar />
      <div className="page-grow">
        <Suspense fallback={<main data-state="loading">Loading...</main>}>{page}</Suspense>
      </div>
      <Footer />
    </GuideProvider>
  );
}
