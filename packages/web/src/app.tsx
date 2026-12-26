import { type ComponentType, lazy, Suspense } from "react";
import { app } from "./data/app.js";
import { LAB_ENABLED } from "./lab/enabled.js";
import { CreatePage } from "./pages/create.js";
import { CreateResumePage } from "./pages/create-resume.js";
import { GovernPage } from "./pages/govern.js";
import { InspectPage } from "./pages/inspect.js";
import { PasskeyPage } from "./pages/passkey.js";
import { ProposalPageView } from "./pages/proposal.js";
import { ProposePage } from "./pages/propose.js";
import type { PageProps } from "./pages/props.js";
import { RentPage } from "./pages/rent.js";
import { TokensPage } from "./pages/tokens.js";
import { TreasuryPage } from "./pages/treasury.js";
import { VerifyPage } from "./pages/verify.js";
import { findRoute } from "./route-match.js";
import { Link, usePath } from "./router.js";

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
  { path: "/", Page: VerifyPage },
  { path: "/treasury/:address", Page: TreasuryPage },
  { path: "/proposal/:id", Page: ProposalPageView },
  { path: "/create", Page: CreatePage },
  { path: "/create/resume", Page: CreateResumePage },
  { path: "/create/resume/:address", Page: CreateResumePage },
  { path: "/propose/:address", Page: ProposePage },
  { path: "/govern/:address", Page: GovernPage },
  { path: "/rent/:address", Page: RentPage },
  { path: "/tokens", Page: TokensPage },
  { path: "/passkey", Page: PasskeyPage },
  { path: "/inspect", Page: InspectPage, standalone: true },
];
if (LAB_ENABLED) {
  routes.push(
    { path: "/lab/passkeys", Page: lazy(() => import("./lab/passkeys.js")), standalone: true },
    { path: "/lab/wallet", Page: lazy(() => import("./lab/wallet.js")), standalone: true },
  );
}

function NotFound() {
  return (
    <main data-state="error">
      <h1>Page not found</h1>
      <p>
        <Link href="/">Back to verify</Link>
      </p>
    </main>
  );
}

function Header() {
  return (
    <header>
      <nav>
        <strong>Motion Carried</strong> <Link href="/">Verify</Link>{" "}
        <Link href="/tokens">Read tokens</Link> <Link href="/passkey">Register a passkey</Link>{" "}
        <Link href="/create">Create a treasury</Link>{" "}
        <Link href="/inspect">Inspect a mainnet account</Link>
        {LAB_ENABLED && (
          <>
            {" "}
            <Link href="/lab/passkeys">Lab: passkeys</Link>{" "}
            <Link href="/lab/wallet">Lab: wallet</Link>
          </>
        )}
      </nav>
    </header>
  );
}

function Footer() {
  if ("problem" in app) return null;
  const { network, poolUrl } = app.env;
  return (
    <footer>
      <p>
        Network: {network.name}. Pool: {poolUrl ?? "none configured"}.
      </p>
    </footer>
  );
}

export function App() {
  const path = usePath();
  const found = findRoute(routes, path);
  let page = <NotFound />;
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
    if (!route.standalone) page = <route.Page app={app.env} params={found.params} />;
  }
  return (
    <>
      <Header />
      <Suspense fallback={<main data-state="loading">Loading...</main>}>{page}</Suspense>
      <Footer />
    </>
  );
}
