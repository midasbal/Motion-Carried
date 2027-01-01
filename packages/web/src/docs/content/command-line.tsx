import { Callout, CodeBlock, DocsTable, TextLink } from "../../design/kit/index.js";
import type { DocSection } from "../types.js";

/** One table of commands: the exact line the program prints as its usage, and what it does. */
function Commands({
  caption,
  rows,
  first = "Command",
}: {
  readonly caption: string;
  readonly rows: readonly (readonly [string, string])[];
  readonly first?: string;
}) {
  return (
    <DocsTable label={caption}>
      <table>
        <caption>{caption}</caption>
        <thead>
          <tr>
            <th scope="col">{first}</th>
            <th scope="col">What it does</th>
          </tr>
        </thead>
        <tbody>
          {rows.map(([command, what]) => (
            <tr key={command}>
              <td>
                <code>{command}</code>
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
    id: "running-carried",
    title: "Running carried",
    body: (
      <>
        <p>
          <code>carried</code> is the command line program of <code>packages/cli</code>. It is built
          on the same library as the web app (<code>packages/core</code>), so a proposal, a
          statement or an authority map reads the same in both. Most of what it does is also in the
          app. This page lists what only the command line does, and the last section lists the rest.
          The app names the command line only parts itself, in a closed section titled "Also on the
          command line" on the treasury, payout, create and rules pages, and titled "Sign with
          another tool, or on the command line" on the proposal page.
        </p>
        <p>
          From a clone, the repository's own script builds the program and runs it. Everything after{" "}
          <code>--</code> goes to <code>carried</code>.
        </p>
        <CodeBlock
          label="Install and ask for the help"
          code={"npm ci --ignore-scripts\nnpm run carried -- --help"}
        />
        <p>
          The script is <code>tsc -b</code> followed by{" "}
          <code>node --disable-warning=ExperimentalWarning packages/cli/dist/main.js</code>. The
          package also declares the bin name <code>carried</code> (
          <code>packages/cli/package.json</code>), which points at that same file once it is built.
          On a Node outside the supported range the program says so in one sentence and exits with
          status 2. See <TextLink href="/docs/run-it-yourself">Running it yourself</TextLink> for
          the range.
        </p>
        <h3>Asking for help</h3>
        <ul>
          <li>
            <code>carried help</code> or <code>carried --help</code> lists every command by area.
          </li>
          <li>
            <code>carried help COMMAND</code> or <code>carried COMMAND --help</code> prints that
            command's usage, its options and examples. A group name alone, such as{" "}
            <code>carried key</code> or <code>carried treasury create</code>, lists the commands in
            the group.
          </li>
          <li>
            <code>carried --version</code> prints the version.
          </li>
        </ul>
        <h3>Options every command takes</h3>
        <Commands
          caption="The global options of carried"
          first="Option"
          rows={[
            [
              "--network testnet|mainnet",
              "The network to read. The default is testnet. Signing is testnet only.",
            ],
            [
              "--pool URL",
              "The signature pool. The default is the environment variable CARRIED_POOL, else the hosted pool of the test network. There is no default on mainnet.",
            ],
            [
              "--passkey-origin URL",
              "A site that passkey approvals are also accepted from, for a self hosted web app. Repeatable. The environment variable MOTION_CARRIED_PASSKEY_ORIGINS takes a comma separated list. The product's own sites are always accepted.",
            ],
            ["--json", "Print one JSON object instead of text, for scripts."],
            [
              "--offline",
              "Do not touch the network. Commands that need it refuse (see the next section).",
            ],
            ["--help, -h", "Show the help of this command."],
          ]}
        />
        <Callout tone="limit">
          Signing and submitting work on the test network only. On the main network the program
          reads and never writes.
        </Callout>
      </>
    ),
  },
  {
    id: "output-and-exit-codes",
    title: "Output, exit codes and keys",
    body: (
      <>
        <h3>Exit codes</h3>
        <Commands
          caption="The exit status of carried"
          first="Status"
          rows={[
            ["0", "Done."],
            [
              "1",
              "Failed or declined. Also the status of carried execute --next when nothing ran, and of carried run when the proposal was not executed.",
            ],
            ["2", "Misuse: a usage error, a refused input, or an unsupported Node."],
            [
              "3",
              "The books or an audit pack could not be proved or checked against the chain. Neither a pass nor a failure.",
            ],
            ["5", "Only carried attention --exit-code: something needs attention."],
          ]}
        />
        <h3>Output</h3>
        <ul>
          <li>
            Text goes to standard output. With <code>--json</code> a command prints one JSON object,
            and a failure is also one object,{" "}
            <code>{'{"error":{"code":"...","message":"..."}}'}</code>, so a script can tell a
            refusal from a crash.
          </li>
          <li>
            A command that talks to a pool says which one once, on standard error, as{" "}
            <code>Pool: URL (network)</code>.
          </li>
          <li>
            A file the program writes (an export, a signature file, a statement, a checkpoint, an
            audit pack) is created new, with mode 600, and never replaces a file or follows a link.
            If the path exists the command stops and nothing is overwritten.
          </li>
        </ul>
        <h3>Confirmations</h3>
        <p>
          A command that changes something shows a plan first. <code>--yes</code> answers a plain
          yes or no question, and is refused when the decode has a warning, and for governance and
          execute. <code>--expect ID</code> is the unattended form: the short code the command must
          be about, printed by the plan or the proposal. It is a speed bump against acting on the
          wrong proposal or plan, not a review.
        </p>
        <h3>Keys and passphrases</h3>
        <p>
          A secret key is never taken from an argument or from an environment variable.{" "}
          <code>--key NAME</code> uses a key of the keystore, asking for its passphrase without
          echo; <code>--key-stdin</code> reads a one time testnet key from the first line of
          standard input and never saves it; <code>--passphrase-stdin</code> reads the passphrase
          from standard input; <code>--keys-dir DIR</code> names the keystore folder. How the
          keystore seals a key is in <TextLink href="/docs/security-model">Security model</TextLink>
          .
        </p>
        <h3>Where it keeps things</h3>
        <p>These environment variables name the folders and the pool (names only, all optional).</p>
        <ul>
          <li>
            <code>CARRIED_KEYS_DIR</code>: the keystore. The default is{" "}
            <code>~/.config/motion-carried/keys</code>.
          </li>
          <li>
            <code>CARRIED_PAYEES_DIR</code>: the payee books and the list of treasuries. The default
            is <code>~/.config/motion-carried/payees</code>.
          </li>
          <li>
            <code>CARRIED_STATE_DIR</code>: notes of sent transactions and read tokens. The default
            is <code>~/.local/state/motion-carried</code>.
          </li>
          <li>
            <code>CARRIED_POOL</code> and <code>MOTION_CARRIED_PASSKEY_ORIGINS</code>, as above.
          </li>
        </ul>
        <h3>Without a network</h3>
        <p>
          These work with <code>--offline</code>: <code>verify</code>, <code>inspect</code>,{" "}
          <code>sign</code>, <code>treasury list</code>, <code>payee add</code>,{" "}
          <code>payee list</code>, <code>payee remove</code>, <code>key new</code> (not with{" "}
          <code>--fund</code>), <code>key import</code>, <code>key list</code>,{" "}
          <code>key show</code> and <code>key remove</code>. Every other command is refused under{" "}
          <code>--offline</code> with one sentence.
        </p>
      </>
    ),
  },
  {
    id: "keys-and-signing",
    title: "Keys and signing",
    body: (
      <>
        <p>
          The web app signs with passkeys. These commands are how a key kept on a machine signs, and
          how a proposal travels to a key that never touches a network. They are command line only.
        </p>
        <Commands
          caption="The keystore commands"
          rows={[
            [
              "carried key new NAME [--fund]",
              "Make a key, sealed with a passphrase, in the local keystore. --fund asks the test network's faucet to fund it.",
            ],
            [
              "carried key import NAME",
              "Put an existing secret key into the keystore, sealed with a passphrase.",
            ],
            ["carried key list", "List the keys by name and public address."],
            ["carried key show NAME", "Print a key's public address. Never the secret."],
            ["carried key remove NAME", "Delete a key file from the keystore."],
          ]}
        />
        <Commands
          caption="Approving, signing offline and moving a proposal"
          rows={[
            [
              "carried approve PROPOSAL-ID --key NAME",
              "Fetch the proposal, verify it here, show the decode, confirm, sign every chunk with the key and post the signatures as one approval. It runs the independent check when the checker is built and refuses to sign if it disagrees. --require-independent also refuses when the check could not run.",
            ],
            [
              "carried approve PROPOSAL-ID --signature-file FILE",
              "Post signatures made earlier with carried sign, after checking them against the proposal.",
            ],
            [
              "carried approve PROPOSAL-ID --signed-xdr FILE",
              "Classic treasuries: post the signatures found in transactions signed in a wallet or in Lab, one file per chunk.",
            ],
            [
              "carried approve PROPOSAL-ID --as-member G... --member-key NAME",
              "Smart treasuries: approve as a classic multisig account that is a delegated signer. --member-key is repeatable, and the keys together must reach the account's medium threshold, which is read from the chain before anything is signed.",
            ],
            [
              "carried sign PROPOSAL-FILE --key NAME --out FILE",
              "Sign a proposal file offline: a file in, a signature file out, no network. What depends on the live chain is not shown, and it says so.",
            ],
            [
              "carried export PROPOSAL-ID --out FILE",
              "Write a proposal and its approvals to one file, for another pool or for offline signing. Anyone can verify the file with carried verify FILE.",
            ],
            [
              "carried import PROPOSAL-FILE",
              "Load a proposal file into a pool with its approvals. The pool checks the creator's proof and each approval again. A proposal that has started to execute is refused.",
            ],
            [
              "carried sep7 PROPOSAL-ID|PROPOSAL-FILE [--chunk N] [--signer G...]",
              "Print a SEP-7 link, web+stellar:tx, for each chunk of a classic proposal that has not run. The link has no callback, and it is made only where one signature cannot reach the threshold, so a wallet that submits it is refused by the network and nothing moves. Save the signed transaction and post it with carried approve --signed-xdr.",
            ],
          ]}
        />
        <Commands
          caption="Carrying a proposal out"
          rows={[
            [
              "carried execute PROPOSAL-ID --key NAME",
              "Submit a ready proposal chunk by chunk, paying the fees with the key. Classic: --fee-payer NAME pays the fee bump from another key, --no-bump sends the transaction as signed, --fee STROOPS sets the bump's offer. Smart: --next runs only the next ready chunk. The page does the same with a key made in the browser.",
            ],
            [
              "carried run PROPOSAL-ID --when-ready --key NAME [--timeout SECONDS]",
              "Only here. Show the proposal and ask first, as execute does, then wait until the approvals are in and every chunk can run, and execute it. The wait is bounded (600 seconds by default, at most 86400) and stops without sending if the time is up, the proposal expires or becomes invalid, or a finding appears that was not there when you confirmed. It waits on this machine, so the machine has to stay on.",
            ],
          ]}
        />
        <CodeBlock
          label="Approve on a machine that never sees the network"
          code={
            "carried export 3f9a...e1c0 --out payout.json\n" +
            "carried sign payout.json --key cold-1 --out payout.cold-1.sig.json\n" +
            "carried approve 3f9a...e1c0 --signature-file payout.cold-1.sig.json"
          }
        />
        <Callout tone="note">
          A SEP-7 link has no callback, so nothing is sent for you. A transaction signed in a wallet
          is checked against the proposal before its signature is posted.
        </Callout>
      </>
    ),
  },
  {
    id: "treasuries-and-classic",
    title: "Treasuries and classic accounts",
    body: (
      <>
        <p>
          The app makes smart treasuries with passkey signers. The command line makes them with key
          signers as well, and is the only place that creates or governs a classic multisig account.
          A plan is shown first in every case, and a typed code or <code>--expect</code> confirms
          it. A plan that would lock the signers out carries a critical finding, and then{" "}
          <code>--yes</code> and <code>--expect</code> are refused.
        </p>
        <Commands
          caption="Making and changing treasuries, command line only"
          rows={[
            [
              "carried treasury create smart --signer NAME ... --limit AMOUNT --key NAME [--name TEXT] [--file treasury.json]",
              "Create a smart treasury from the safe template, with its rules, and register its books. A signer is a key name, ed25519:G..., delegated:G... or the passkey:... line of the passkey page. Also --signer-classic G... (a classic multisig account as one signer), --member-key, --governance-threshold, --payout-threshold, --token, --token-label, --period day|week|N, --batch, --days N, --no-extend, --no-register. Without a machine that holds enough keys it stops in handover mode, with the treasury not safe to fund.",
            ],
            [
              "carried treasury create classic --key NAME --signer NAME:WEIGHT|G...:WEIGHT ... [--medium N] [--high N] [--low N] [--master-weight N]",
              "Turn a funded single key account into an M of N multisig treasury, in one transaction, after a plan and a typed confirmation. Also --file, --name, --fee STROOPS, --dry-run. It refuses thresholds the signers cannot reach, a repeated signer and an account that is already a multisig.",
            ],
            [
              "carried govern classic ADDRESS [--add-signer G...:WEIGHT] [--remove-signer G...] [--set-weight G...:WEIGHT] [--low N] [--medium N] [--high N] [--master-weight N] --key NAME",
              "Change the signers or thresholds of a classic treasury as one proposal, with a preview of the lockout check and of which open proposals it kills. Also --after-open, --dry-run, --label TEXT, --fee STROOPS. Governance needs the typed change id, or --expect CHANGEID.",
            ],
            [
              "carried treasury add ADDRESS [--name NAME] [--yes]",
              "Show the account's check first, then remember the treasury on this machine.",
            ],
            [
              "carried treasury list [--network testnet|mainnet]",
              "List the treasuries remembered on this machine and mark any that is not safe to fund. Works offline.",
            ],
            [
              "carried treasury carryover G-ADDRESS [--network testnet|mainnet]",
              "A dry run: what stays and what cannot carry over when a classic multisig account becomes a member of a smart treasury.",
            ],
            [
              "carried treasury register ADDRESS [--creation-tx HASH] [--from-ledger N] [--key NAME]",
              "Ask the pool to keep a treasury's books from now on. The treasury page points here when a treasury has no books.",
            ],
            [
              "carried check ACCOUNT --fix [N|all] [--dry-run] [--key NAME] [--expect CHANGEID]",
              "Classic accounts on the test network: list the fixable findings of the check, or draft one (or all) as a governance proposal.",
            ],
          ]}
        />
        <CodeBlock
          label="A classic treasury, four signers, from a funded key"
          code={
            "carried treasury create classic --key ops --signer ana --signer GBOB... --signer GCARL... --signer GBACKUP... --dry-run\n" +
            "carried treasury create classic --key ops --signer ana --signer GBOB... --signer GCARL... --signer GBACKUP... --expect CODE"
          }
        />
        <p>
          The changes of a smart treasury's rules, signers, thresholds and limits, and its standing
          orders, are also in the app. Their commands are in the last section.
        </p>
      </>
    ),
  },
  {
    id: "payouts",
    title: "Payouts and proposals",
    body: (
      <>
        <p>
          Drafting a payout is in the app as well, with the same checks. These are the parts of it
          that only the command line has.
        </p>
        <Commands
          caption="Drafting payouts, command line only"
          rows={[
            [
              "carried rerun PROPOSAL-ID --key NAME",
              "Draft a new payout from an earlier proposal's payees, then check everything afresh.",
            ],
            [
              "carried adopt XDR-FILE|XDR --treasury ADDRESS --key NAME",
              "Take an unsigned classic transaction made elsewhere into a proposal, with its decode and checks.",
            ],
            [
              "carried revoke PROPOSAL-ID --key NAME",
              "Propose a revocation of a pending classic proposal. It consumes the proposal's sequence number.",
            ],
            [
              "carried slots --treasury ADDRESS",
              "Show the sequence slots the open proposals of a classic treasury sit on, and what each waits on.",
            ],
            [
              "carried preflight smart|classic --treasury ADDRESS --payees-file FILE.csv",
              "Check a payee list against the chain, line by line, without creating anything. The app runs the same check inside its payout page.",
            ],
            [
              "carried payee add ADDRESS --treasury ADDRESS --name NAME",
              "Give a payee a name, kept only on this machine. The app keeps no payee book.",
            ],
            [
              "carried payee list --treasury ADDRESS",
              "List the payees remembered on this machine for a treasury.",
            ],
            ["carried payee remove ADDRESS --treasury ADDRESS", "Forget a payee on this machine."],
          ]}
        />
        <p>
          <code>carried propose</code> is also in the app:
        </p>
        <CodeBlock
          label="Draft a payout"
          code={
            "carried propose classic --treasury GABC... --payee GXYZ...:10.5 --payee GDEF...:3 --key ops\n" +
            "carried propose smart --treasury CABC... --rule 1 --payees-file payees.csv --key ops"
          }
        />
        <p>
          A payees file is a CSV with the columns <code>address,amount[,asset[,memo]]</code>. Other
          options are <code>--asset XLM|CODE:ISSUER</code>, <code>--token CONTRACT</code> with{" "}
          <code>--decimals N</code> for a smart treasury, <code>--create-accounts</code> for a
          classic one, <code>--lookalike HEAD,TAIL</code>, <code>--label TEXT</code> and{" "}
          <code>--from PROPOSAL</code>. Cancelling a proposal (
          <code>carried cancel PROPOSAL-ID --key NAME</code>) and withdrawing one's own approval (
          <code>carried withdraw PROPOSAL-ID --key NAME</code>) are also on the proposal page.
        </p>
      </>
    ),
  },
  {
    id: "books-events-webhooks",
    title: "Books, events and webhooks",
    body: (
      <>
        <Commands
          caption="Books, events and notifications, command line only"
          rows={[
            [
              "carried books export TREASURY [--out FILE] [--opening-file FILE] [--direct] [--rpc URL]",
              "The statement as a CSV file, with one row per movement and columns that never change order. A text cell that starts with =, +, - or @, or a tab or return, gets a leading apostrophe so a spreadsheet shows it as text. Without --out the CSV goes to standard output.",
            ],
            [
              "carried books checkpoint TREASURY --out FILE [--token ASSET ...] [--rpc URL]",
              "Write today's balances as an opening checkpoint, for a treasury the pool did not see created. Pass it back with --opening-file.",
            ],
            [
              "carried watch TREASURY-ADDRESS [--once] [--interval SECONDS]",
              "Poll the pool's event log and print each new event, oldest first, so none is missed. The interval is 15 seconds by default, at least 5. Events carry short ids, counts and transaction links, never payees, amounts or labels.",
            ],
            [
              "carried webhook add TREASURY --format discord|slack|json --key NAME [--url-file FILE]",
              "Register a webhook for a treasury's events. The URL is a bearer secret, so it is asked for without echo or read from --url-file, never taken from the command line. Also --events a,b and --labels. A json webhook is signed, and its secret is printed once.",
            ],
            [
              "carried webhook list TREASURY",
              "List a treasury's webhooks: id, host, format, status, last delivery. Never a URL or a secret.",
            ],
            [
              "carried webhook remove TREASURY WEBHOOK-ID --key NAME",
              "Remove a webhook. Any current signer can, and the URL is not needed.",
            ],
          ]}
        />
        <h3>Receiving a signed webhook</h3>
        <p>
          The pool posts a json webhook with the headers <code>x-mc-event-id</code>,{" "}
          <code>x-mc-event-type</code>, <code>x-mc-delivery-attempt</code>,{" "}
          <code>x-mc-timestamp</code> and <code>x-mc-signature</code>. The signature is{" "}
          <code>v1=</code> followed by the hex HMAC SHA-256, keyed with the secret, of the
          timestamp, a full stop and the exact body (<code>signBody</code> in{" "}
          <code>packages/pool/src/deliver.ts</code>). A receiver checks it with{" "}
          <code>verifyWebhookSignature</code> from <code>@motion-carried/core</code>. The repository
          has a small receiver that does so, takes each event once, and prints it or forwards it:
        </p>
        <CodeBlock
          label="The signed webhook receiver"
          code={"npm run webhook:receive -- --secret-file FILE"}
        />
        <p>
          The statement, the spending report and the audit pack are in the app too:{" "}
          <code>carried books</code>, <code>carried books report</code>,{" "}
          <code>carried audit pack TREASURY --out FILE</code>,{" "}
          <code>carried audit verify FILE</code> and{" "}
          <code>carried audit attest FILE --key NAME --out FILE</code>. A pack written by either is
          checked by either. See{" "}
          <TextLink href="/docs/books-and-audit-packs">The books and audit packs</TextLink>.
        </p>
      </>
    ),
  },
  {
    id: "also-in-the-app",
    title: "The same function in the app",
    body: (
      <>
        <p>
          These commands call the same function as a page of the app, so what they print is what the
          page shows. They are listed so that nothing on the command line is missing from this page.
        </p>
        <Commands
          caption="Commands that the app also has"
          first="Command"
          rows={[
            [
              "carried verify PROPOSAL-ID|PROPOSAL-FILE [--full] [--require-independent] [--xdr]",
              "Recompute a proposal from its raw data and show everything a signer approves. Verify page and proposal page. --xdr prints the raw material to paste into Lab or a wallet, which only the command line does.",
            ],
            [
              "carried inspect PROPOSAL-ID|PROPOSAL-FILE",
              "A proposal's status, decode and approvals, with no independent check.",
            ],
            [
              "carried check ACCOUNT [--network testnet|mainnet]",
              "Read an account and say in plain words who controls it and what is risky. The Inspect page does it for the main network.",
            ],
            [
              "carried authority TREASURY",
              "Who can do what: the rules, the signers and what each key means. Treasury page.",
            ],
            [
              "carried drill TREASURY --lose KEY [--replace KEY:WEIGHT] | carried drill TREASURY --each",
              "If these keys were lost: what still works, what is gone and how to recover. Read only. Treasury page.",
            ],
            [
              "carried attention TREASURY [--key NAME] [--exit-code]",
              "What needs a signer now. Treasury page. --exit-code, for a script, is command line only.",
            ],
            [
              "carried health TREASURY [--days N] [--rpc URL] [--token ASSET] [--pool-tokens]",
              "How long a treasury's contracts will live. Rent page.",
            ],
            [
              "carried extend TREASURY [--days N] --key NAME [--dry-run] [--expect CODE] [--max-price STROOPS]",
              "Extend the rent of every entry a treasury depends on, in as few transactions as possible. Test network only. Rent page.",
            ],
            [
              "carried restore TREASURY|CONTRACT --key NAME [--dry-run] [--expect CODE]",
              "Bring back archived entries. Test network only. Rent page. --ledger-key XDR, for a single entry, is command line only.",
            ],
            [
              "carried govern add-signer TREASURY --signer SIGNER [--rule RULE ...] [--threshold RULE=N ...] --key NAME",
              "Add a signer to a smart treasury's rules, with a preview and --dry-run. Rules page. remove-signer takes the same options.",
            ],
            [
              "carried govern threshold TREASURY --rule RULE --to N --key NAME",
              "Change how many approvals a rule needs, with a preview. Rules page.",
            ],
            [
              "carried govern limit TREASURY --rule RULE --amount AMOUNT --key NAME",
              "Change a rule's spending limit, with a preview. Rules page.",
            ],
            [
              "carried govern expiry TREASURY --rule RULE (--until-days N | --until-ledger N | --none) --key NAME",
              "Set, renew or remove the end of a rule, with a preview. Rules page.",
            ],
            [
              "carried govern remove-rule TREASURY --rule RULE --key NAME",
              "Remove a rule, for example the setup rule 0, with a preview. Rules page.",
            ],
            [
              "carried order create TREASURY --token native|C... --to PAYEE --amount AMOUNT --every 30d --payments N (--first DATE | --first-in 7d) --key NAME",
              "Propose a standing order. Treasury page.",
            ],
            [
              "carried order list TREASURY | order trigger TREASURY --rule NAME_OR_ID (--key NAME | --dry-run) | order cancel TREASURY --rule NAME_OR_ID --key NAME",
              "List the orders, send a due payment (anyone may), propose cancelling one. Treasury page.",
            ],
            [
              "carried treasury private on|off TREASURY --key NAME",
              "Turn private reads on or off (a current signer signs). Treasury page.",
            ],
            [
              "carried treasury read-token issue TREASURY --key NAME [--feed] [--days N] | read-token list TREASURY | read-token revoke TREASURY TOKEN-ID --key NAME | read-token save TREASURY [--token-stdin]",
              "Issue (30 days by default, at most 90), list, revoke and save read tokens. The Private treasuries page holds the tokens a browser uses.",
            ],
          ]}
        />
        <p>
          <TextLink href="/docs/private-treasuries">Private treasuries</TextLink> and{" "}
          <TextLink href="/docs/rent">Rent</TextLink> describe what these do in the app.
        </p>
      </>
    ),
  },
];
