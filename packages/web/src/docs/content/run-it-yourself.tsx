import { Callout, CodeBlock, DocsTable, TextLink } from "../../design/kit/index.js";
import type { DocSection } from "../types.js";

/** A table of names and what each is for. */
function Names({
  caption,
  first,
  rows,
}: {
  readonly caption: string;
  readonly first: string;
  readonly rows: readonly (readonly [string, string])[];
}) {
  return (
    <DocsTable label={caption}>
      <table>
        <caption>{caption}</caption>
        <thead>
          <tr>
            <th scope="col">{first}</th>
            <th scope="col">What it is for</th>
          </tr>
        </thead>
        <tbody>
          {rows.map(([name, what]) => (
            <tr key={name}>
              <td>
                <code>{name}</code>
              </td>
              <td>{what}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </DocsTable>
  );
}

export const sections: readonly DocSection[] = [
  {
    id: "before-you-start",
    title: "Before you start",
    body: (
      <>
        <p>
          You need the repository on your machine, Node, and internet access, because the product
          reads the Stellar test network and nothing in it is mocked. Clone the repository with git,
          then run every command below from its folder.
        </p>
        <ul>
          <li>
            <strong>Node.</strong> <code>package.json</code> states{" "}
            <code>"node": "^22.13.0 || ^24.0.0 || ^26.0.0"</code> and{" "}
            <code>"npm": "&gt;=10.9"</code>: Node 22.13 or newer in the 22 line, Node 24 or Node 26.{" "}
            <code>.nvmrc</code> names 22. With several Node versions installed,{" "}
            <code>node --version</code> must show one of these before you start.{" "}
            <code>npm run app</code>, <code>carried</code> and the demo refuse any other Node in one
            sentence, with exit status 2.
          </li>
          <li>
            <strong>Rust</strong> is optional. Only the independent checker and the contracts use
            it. Without it the checker says it is not built, and the claims that need it are
            skipped, never passed.
          </li>
          <li>
            <strong>Chrome</strong> is needed only by the live sets that drive a browser. They look
            for the file named by <code>CHROME_PATH</code>, else the newest Chrome in the puppeteer
            cache, and skip with the reason when there is none. Nothing is downloaded for you.
          </li>
        </ul>
        <CodeBlock label="Install" code={"node --version\nnpm ci --ignore-scripts"} />
        <p>
          <code>--ignore-scripts</code> is the repository's own way: no dependency runs an install
          script. The hosted site is installed the same way (<code>vercel.json</code>).
        </p>
      </>
    ),
  },
  {
    id: "the-whole-product",
    title: "The whole product on one machine",
    body: (
      <>
        <CodeBlock label="Start everything" code={"npm run app"} />
        <p>
          <code>scripts/app.ts</code> starts a pool on 127.0.0.1 with its own SQLite file (
          <code>.motion-carried/app/pool.sqlite</code>, kept between runs), builds the web app for
          that pool, and serves it the way the hosted site is served, with the same content security
          policy, on the test network. It prints the address to open,{" "}
          <code>http://localhost:4173</code> when that port is free and another free port otherwise.
          A passkey belongs to a host name, so open it as <code>localhost</code>, not as an address
          of numbers. It needs no key, no secret and no setting. Ctrl+C stops both.
        </p>
        <p>
          The same run from the command line, from creating a treasury to proving its books, is the
          story:
        </p>
        <CodeBlock label="One treasury from creation to an audit pack" code={"npm run story"} />
        <p>
          It takes a few minutes, asks the test network's faucet for funds, and builds the
          independent checker first when Rust is installed.
        </p>
        <h3>Working on the web app</h3>
        <p>
          The development server is Vite on port 5173, and it stops rather than pick another port.
          By default the app asks the hosted pool of the test network. To use your own pool, start
          one in a second terminal and point the app at it.
        </p>
        <CodeBlock
          label="Two terminals"
          code={"npm run pool\n" + "VITE_POOL_URL=http://127.0.0.1:8787 npm run dev:web"}
        />
        <p>
          <code>npm run pool</code> listens on 127.0.0.1:8787, and the pool's default allowed
          origins include <code>http://localhost:5173</code> and <code>http://localhost:4173</code>{" "}
          (and 127.0.0.1 on the same ports), so a browser write from the dev server is accepted.
        </p>
      </>
    ),
  },
  {
    id: "the-pool",
    title: "The pool and its store",
    body: (
      <>
        <CodeBlock
          label="Start a pool"
          code={
            "npm run pool                 # builds first, then starts\n" +
            "npm run build:pool           # builds the pool only\n" +
            "npm run pool:start           # starts an already built pool"
          }
        />
        <p>
          Every setting is an environment variable, and all are optional. With none it serves the
          test network on 127.0.0.1:8787 and keeps its data in{" "}
          <code>.motion-carried/pool.sqlite</code>. A file named <code>.env</code> is not read by
          any command: <code>.env.example</code> lists every setting with its default and a line of
          explanation, and you export the lines you want in your shell first.
        </p>
        <h3>The two stores</h3>
        <ul>
          <li>
            <strong>SQLite</strong> is the default: one file through Node's built in{" "}
            <code>node:sqlite</code>, named by <code>POOL_DB</code>. The store also accepts{" "}
            <code>:memory:</code>, which lasts only as long as the process. It is meant for one
            machine.
          </li>
          <li>
            <strong>Postgres</strong> is used when <code>DATABASE_URL</code> is set.{" "}
            <code>POOL_SECRET_KEY</code>, 64 hexadecimal characters, is then required: it seals the
            webhook addresses and secrets the database holds. <code>POOL_DB_CONNECTIONS</code> sets
            the size of the connection pool.
          </li>
        </ul>
        <p>
          The pool's schema is versioned in <code>packages/pool/src/schema.ts</code> and migrates
          forward only, inside one transaction that holds a lock, so two processes starting on one
          database cannot collide.
        </p>
        <Names
          caption="The pool's settings, by name"
          first="Name"
          rows={[
            ["PORT or POOL_PORT", "The port. The default is 8787. Most hosts set PORT."],
            [
              "POOL_HOST",
              "The address it listens on. The default is 127.0.0.1, or 0.0.0.0 when PORT is set by a host.",
            ],
            [
              "POOL_NETWORK",
              "testnet (the default) or mainnet. On mainnet the pool serves classic treasuries only.",
            ],
            ["DATABASE_URL", "A Postgres URL. Without it, a SQLite file."],
            ["POOL_DB", "The SQLite file. The default is .motion-carried/pool.sqlite."],
            ["POOL_DB_CONNECTIONS", "The size of the Postgres connection pool."],
            [
              "POOL_SECRET_KEY",
              "Seals webhook addresses and secrets. Required with DATABASE_URL, optional on SQLite.",
            ],
            [
              "POOL_REGISTRANT_SALT",
              "Keys the per address limit on books so that it survives restarts.",
            ],
            [
              "POOL_ALLOWED_ORIGINS",
              "Comma separated web origins that may write from a browser, and the only sites a passkey approval may come from. When set it replaces the default.",
            ],
            [
              "POOL_TRUSTED_HOPS, POOL_CLIENT_IP_HEADER",
              "Behind a reverse proxy: how many proxies sit in front, or the header that names the client.",
            ],
            [
              "POOL_RPC_URL, POOL_RPC_URL_2, POOL_HORIZON_URL",
              "Where the books read from, and a second RPC they are compared with.",
            ],
            [
              "POOL_VERIFIED_TOKENS",
              "Token contract ids whose balances the books prove, besides Stellar Asset Contracts.",
            ],
            ["POOL_MAX_TREASURIES, POOL_MAX_PRIVATE_TREASURIES, POOL_MAX_DATABASE_MB", "Limits."],
            [
              "POOL_RETENTION_DAYS, POOL_IDLE_BOOK_DAYS",
              "How long ended proposals and unused books are kept.",
            ],
            [
              "POOL_LINK_TEMPLATE, POOL_PUBLIC_URL",
              "The links in notifications and in the Atom feed.",
            ],
          ]}
        />
        <Callout tone="note">
          The pool holds no key. It stores and relays proposals and approvals, keeps books and sends
          notifications, and no client trusts its answers. The HTTP interface is in{" "}
          <TextLink href="/docs/pool-api">The pool's API</TextLink>.
        </Callout>
      </>
    ),
  },
  {
    id: "the-web-build",
    title: "Building the web app",
    body: (
      <>
        <CodeBlock
          label="Build, and check the policy against the build"
          code={"npm run build:web"}
        />
        <p>
          <code>npm run build:web</code> is <code>tsc -b</code>, the Vite build of{" "}
          <code>packages/web</code> into <code>packages/web/dist</code>, and{" "}
          <code>npm run check:web</code>. The check compares the content security policy in{" "}
          <code>vercel.json</code> with what the build calls, and the independent checker file with
          its record, and fails if they disagree. A new origin the app calls is a new{" "}
          <code>connect-src</code> entry in <code>vercel.json</code> and in{" "}
          <code>scripts/web-config.ts</code>. The hosted site is built with{" "}
          <code>VITE_LAB=off npm run build:web</code>.
        </p>
        <p>
          The build reads these names from the environment. All are optional, and none is a secret.
        </p>
        <Names
          caption="The web build's settings, by name"
          first="Name"
          rows={[
            ["VITE_NETWORK", "testnet (the default) or mainnet."],
            [
              "VITE_POOL_URL",
              "The pool the app asks. The default is the project's pool on the test network. There is none on mainnet.",
            ],
            [
              "VITE_RPC_URL",
              "A Soroban RPC. The default is the network's public one. Mainnet has no default.",
            ],
            ["VITE_HORIZON_URL", "A Horizon server. The default is the network's public one."],
            [
              "VITE_PASSKEY_ORIGINS",
              "Sites a self hosted copy accepts passkeys on, comma separated. The pool and the command line must be told the same site. A build on Vercel with any entry fails its check.",
            ],
            [
              "VITE_LAB",
              "on puts the developer lab pages, a test page that holds a signer key in memory, into the build, for npm run live:browser only. Never deploy a build made with on.",
            ],
          ]}
        />
        <p>
          A self hosted copy that uses passkeys needs the same site named three times: the build (
          <code>VITE_PASSKEY_ORIGINS</code>), the pool (<code>POOL_ALLOWED_ORIGINS</code>) and the
          command line (<code>--passkey-origin</code> or <code>MOTION_CARRIED_PASSKEY_ORIGINS</code>
          ). The command line's own settings are in{" "}
          <TextLink href="/docs/command-line">The command line</TextLink>.
        </p>
      </>
    ),
  },
  {
    id: "tests",
    title: "Tests and checks",
    body: (
      <>
        <CodeBlock
          label="The checks that need no key and send nothing"
          code={"npm run build\n" + "npm test\n" + "npm run lint\n" + "npm run contracts:test"}
        />
        <ul>
          <li>
            <code>npm test</code> builds and runs the unit tests with a home folder of their own,
            and fails if a test wrote anywhere in it. Arguments after <code>--</code> go to Node's
            test runner. Tests that need Chrome or the compiled checker skip with a reason when they
            are missing.
          </li>
          <li>
            <code>npm run lint</code> runs Biome. <code>npm run format</code> formats.
          </li>
          <li>
            <code>npm run contracts:test</code> runs the Rust tests of the contracts and the checker
            (<code>cd contracts &amp;&amp; cargo test</code>).
          </li>
          <li>
            <code>npm run vectors</code> regenerates the published checker vectors from their seed,
            and <code>npm run digest:wasm</code> rebuilds the checker's WebAssembly file. See{" "}
            <TextLink href="/docs/independent-checker">The independent checker</TextLink>.
          </li>
        </ul>
        <p>
          The pool's tests run their Postgres cases on PGlite, which needs nothing installed. Set{" "}
          <code>POOL_TEST_DATABASE_URL</code> to run them on a real Postgres instead, and make it a
          database that no pool uses, because every table in its public schema is dropped between
          cases.
        </p>
        <p>
          The repository's own CI (<code>.github/workflows/ci.yml</code>) runs the install,{" "}
          <code>npx tsc -b</code>, the web typecheck, <code>npx biome check .</code>,{" "}
          <code>npm test</code> and <code>npm run build:web</code>, and the contract tests. It sends
          nothing to the test network.
        </p>
      </>
    ),
  },
  {
    id: "the-live-checks",
    title: "The demo and the live sets",
    body: (
      <>
        <Callout tone="limit">
          These send real transactions on the Stellar test network and ask its faucet for test
          coins: a set that sends makes throwaway accounts at run time and funds them from the
          faucet. The main network is only ever read.
        </Callout>
        <p>
          The live checks under <code>scripts/live</code> are claims, each ending in PASS, FAIL,
          OBSERVED or SKIP with its evidence. The demo runs them in order and prints one table.
        </p>
        <CodeBlock
          label="The demo"
          code={
            "npm run demo -- --list                 # the sets, and stop\n" +
            "npm run demo -- --only story           # the short run\n" +
            "npm run demo -- --only govern,orders   # just these sets\n" +
            "npm run demo -- --from health          # this set and every one after it\n" +
            "npm run demo -- --no-digest-build      # do not build the checker; its claims are SKIP\n" +
            "npm run demo -- --help\n" +
            "npm run demo                           # every claim, and it is long"
          }
        />
        <p>
          The demo's exit status is 0 when it is well, 1 when a claim failed, 2 for a usage error or
          an old Node, 3 when the network is unreachable, and 4 when the shared contracts are
          missing or cannot be restored. It needs Friendbot, the Soroban RPC and Horizon to be
          reachable, and checks that first. The story and the fee bump sets run only with{" "}
          <code>--only</code>.
        </p>
        <p>
          Each set also has its own script, <code>npm run live:NAME</code>. The names in{" "}
          <code>package.json</code> are:
        </p>
        <ul>
          <li>
            Payments and proposals: <code>live:transfers</code>, <code>live:mixed</code>,{" "}
            <code>live:safe</code>, <code>live:wallet</code>, <code>live:proposals</code>,{" "}
            <code>live:proposals-classic</code>, <code>live:classic-delegate</code>,{" "}
            <code>live:hardening</code>, <code>live:batch</code>, <code>live:payouts</code>,{" "}
            <code>live:fee-bump</code>.
          </li>
          <li>
            The pool, the command line and the books: <code>live:pool</code>, <code>live:cli</code>,{" "}
            <code>live:books</code>, <code>live:artifacts</code>, <code>live:attend</code>.
          </li>
          <li>
            Treasuries and rules: <code>live:govern</code>, <code>live:orders</code>,{" "}
            <code>live:checkfix</code>, <code>live:authority</code>, <code>live:health</code>.
          </li>
          <li>
            The web app, which drive a headless Chrome: <code>live:web</code>,{" "}
            <code>live:web-sign</code>, <code>live:web-walk</code>, <code>live:web-propose</code>,{" "}
            <code>live:web-create</code>, <code>live:web-govern</code>, <code>live:web-orders</code>{" "}
            and <code>live:browser</code>.
          </li>
          <li>
            <code>live:mainnet</code> reads the main network and writes nothing.
          </li>
        </ul>
        <p>
          The web sets serve the app on <code>localhost</code>, start a pool of their own, and use a
          virtual WebAuthn authenticator in Chrome, so they sign with software passkeys. That is
          stated plainly in the repository: no real wallet extension has been used in any test.
        </p>
        <p>
          One more script is not a check: <code>npm run webhook:receive -- --secret-file FILE</code>{" "}
          runs the repository's small receiver for signed webhooks.
        </p>
      </>
    ),
  },
];
