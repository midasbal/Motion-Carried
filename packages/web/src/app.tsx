import { type ComponentType, type FormEvent, lazy, Suspense, useState } from "react";
import { app } from "./data/app.js";
import { treasuryEntry } from "./data/enter.js";
import { Wordmark } from "./design/wordmark.js";
import { LAB_ENABLED } from "./lab/enabled.js";
import { CreatePage } from "./pages/create.js";
import { CreateResumePage } from "./pages/create-resume.js";
import { GovernPage } from "./pages/govern.js";
import { GuideBar, GuideProvider } from "./pages/guide.js";
import { InspectPage } from "./pages/inspect.js";
import { LandingPage } from "./pages/landing.js";
import { PasskeyPage } from "./pages/passkey.js";
import { ProposalPageView } from "./pages/proposal.js";
import { ProposePage } from "./pages/propose.js";
import type { PageProps } from "./pages/props.js";
import { RentPage } from "./pages/rent.js";
import { TokensPage } from "./pages/tokens.js";
import { TreasuryPage } from "./pages/treasury.js";
import { VerifyRoute } from "./pages/verify-route.js";
import { findRoute, pageKey } from "./route-match.js";
import { Link, navigate, usePath } from "./router.js";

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
        <Link href="/">Back to the first page</Link>
      </p>
    </main>
  );
}

/** An address box: a valid smart or classic address opens its treasury page, anything else is refused in a sentence. */
function TreasuryBox() {
  const [problem, setProblem] = useState("");
  const submit = (event: FormEvent<HTMLFormElement>): void => {
    event.preventDefault();
    const field = event.currentTarget.elements.namedItem("treasury-address") as HTMLInputElement;
    const entry = treasuryEntry(field.value);
    if ("problem" in entry) {
      setProblem(entry.problem);
      return;
    }
    setProblem("");
    field.value = "";
    navigate(entry.path);
  };
  return (
    <form onSubmit={submit} data-testid="header-address-form">
      <label>
        <span className="label-text">Open a treasury</span>{" "}
        <input
          name="treasury-address"
          type="text"
          data-testid="header-address"
          autoComplete="off"
          spellCheck={false}
          placeholder="C... or G..."
        />
      </label>{" "}
      <button
        type="button"
        data-testid="header-address-open"
        onClick={(e) => e.currentTarget.form?.requestSubmit()}
      >
        Open
      </button>
      {problem && (
        <p role="alert" data-testid="header-address-problem">
          {problem}
        </p>
      )}
    </form>
  );
}

/** Three items: where you are, a treasury you open by its address, and making one. */
function Header() {
  return (
    <header className="site-header">
      <nav>
        <Wordmark /> <Link href="/">Home</Link> {"env" in app && <TreasuryBox />}{" "}
        <Link href="/create">Create</Link>
      </nav>
    </header>
  );
}

/** The pages that are not the way in, on a short list at the foot of every page. */
function Footer() {
  return (
    <footer>
      <nav aria-label="More pages" data-testid="more-pages">
        <Link href="/verify">Verify a file</Link> <Link href="/tokens">Read tokens</Link>{" "}
        <Link href="/passkey">Register a passkey</Link>{" "}
        <Link href="/inspect">Inspect a mainnet account</Link>{" "}
        <Link href="/create/resume">Finish a creation</Link>
        {LAB_ENABLED && (
          <>
            {" "}
            <Link href="/lab/passkeys">Lab: passkeys</Link>{" "}
            <Link href="/lab/wallet">Lab: wallet</Link>
          </>
        )}
      </nav>
      {"problem" in app ? null : (
        <p>
          Network: {app.env.network.name}. Pool: {app.env.poolUrl ?? "none configured"}.
        </p>
      )}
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
    if (!route.standalone)
      page = <route.Page key={pageKey(route, found.params)} app={app.env} params={found.params} />;
  }
  return (
    <GuideProvider app={"env" in app ? app.env : undefined}>
      <Header />
      <GuideBar />
      <Suspense fallback={<main data-state="loading">Loading...</main>}>{page}</Suspense>
      <Footer />
    </GuideProvider>
  );
}
