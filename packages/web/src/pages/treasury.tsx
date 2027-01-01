import { recognise } from "@motion-carried/core";
import { type ReactNode, useEffect, useMemo, useRef, useState } from "react";
import type { BooksLedgerAsset } from "../data/books-ledger.js";
import { createRefusal, FUND_BUTTON_LABEL, FUND_NOTE, fundTreasury } from "../data/create.js";
import { recordFollowingChain } from "../data/create-resume.js";
import { browserListStore, creationLine, creationOfAccount } from "../data/creation-record.js";
import { withDeadline } from "../data/deadline.js";
import { addGuideTransactions, announceGuide } from "../data/guide.js";
import {
  loadOrders,
  type OrderPageRow,
  type SendResult,
  sendOrderPayment,
} from "../data/orders.js";
import { rememberedPasskeys } from "../data/passkey.js";
import {
  CLASSIC_REFERENCE_BOOKS_LINE,
  CLASSIC_REFERENCE_TREASURY,
  EXAMPLE_FUND_REASON,
  isExampleTreasury,
  isReferenceTreasury,
  REFERENCE_TREASURY,
} from "../data/reference.js";
import { failureLines, failureText } from "../data/text.js";
import {
  type AttentionView,
  type AuditPackFile,
  bootstrapFundReason,
  bootstrapPayoutWarning,
  isClassic,
  loadAttentionView,
  loadAuthorityView,
  loadBooksSection,
  loadBootstrapHolder,
  loadEvents,
  loadHealthView,
  loadOpenProposals,
  loadProposalList,
  type OpenProposalRow,
  type ProposalListRow,
  type SpendingFiles,
  type WaitingOn,
} from "../data/treasury.js";
import { newTreasuryReads } from "../data/treasury-read.js";
import {
  Amount,
  Asks,
  Button,
  ButtonLink,
  Confirmation,
  ConfirmStep,
  Disclosure,
  EmptyState,
  KeyValue,
  Ledger,
  Lifecycle,
  Notice,
  Page,
  PageHead,
  type PageTone,
  Placeholder,
  ShortId,
  Stamp,
  stageOf,
  TextLink,
  useToast,
} from "../design/kit/index.js";
import { Link, useLeaveGuard } from "../router.js";
import { DrillSection } from "./drill.js";
import { GuideEnd } from "./guide.js";
import { CancelOrder, NewOrderForm } from "./order-forms.js";
import { CommandNote, ExampleBanner, ExampleOff, keyed, Screen, Section } from "./parts.js";
import type { PageProps } from "./props.js";
import { type Loaded, useAsync } from "./use-async.js";
import { Retry, StillWaiting } from "./waiting.js";

export function TreasuryPage({ app, params }: PageProps) {
  const named = recognise(params.address ?? "");
  if (named.kind !== "treasury") {
    return (
      <Page
        state="error"
        head={
          <PageHead
            label="Treasury"
            title="That is not a treasury address"
            lead="A treasury is a Stellar account that starts with G, or a contract that starts with C."
            status="Nothing to read"
            tone="error"
          />
        }
      >
        <EmptyState
          title="No treasury has this address"
          testId="treasury-bad-address"
          action={
            REFERENCE_TREASURY === undefined ? undefined : (
              <ButtonLink press="line" href={`/treasury/${REFERENCE_TREASURY}`}>
                Open the example treasury
              </ButtonLink>
            )
          }
        >
          <p role="alert">That is not a treasury address (a G or a C address).</p>
        </EmptyState>
      </Page>
    );
  }
  return <Treasury app={app} address={named.address} />;
}

/** Hand the text to the browser as a file; nothing is sent anywhere. */
function download(name: string, type: string, text: string): void {
  const url = URL.createObjectURL(new Blob([text], { type }));
  const link = document.createElement("a");
  link.href = url;
  link.download = name;
  link.click();
  URL.revokeObjectURL(url);
}

/** A sentence from the data that names the Private treasuries page: the name becomes the link to it, the words stay. */
function withTokensLink(text: string): ReactNode {
  const name = "Private treasuries page";
  const at = text.indexOf(name);
  if (at < 0) return text;
  return (
    <>
      {text.slice(0, at)}
      <Link href="/tokens">{name}</Link>
      {text.slice(at + name.length)}
    </>
  );
}

/**
 * The books as a ledger: for each asset its latest movements (when, what it was in plain words, in
 * or out, the total after it) and the proof in words under them. The statement in the command
 * line's words stays behind "The full text".
 */
function BooksLedgerView({
  ledger,
  text,
}: {
  readonly ledger: readonly BooksLedgerAsset[];
  readonly text: string;
}) {
  return (
    <div data-testid="books-ledger">
      {ledger.length === 0 && (
        <p data-testid="books-ledger-empty">
          No money has moved in or out of this treasury yet, so there is nothing to list.
        </p>
      )}
      {ledger.map((a) => (
        <Ledger
          key={a.title}
          testId="books-ledger-asset"
          caption={
            a.count > a.rows.length
              ? `${a.title}: the latest ${a.rows.length} of ${a.count} movements`
              : `${a.title}: ${a.count} ${a.count === 1 ? "movement" : "movements"}`
          }
          columns={[
            { key: "when", label: "When" },
            { key: "what", label: "What it was" },
            { key: "way", label: "In or out", end: true },
            { key: "total", label: a.totalIsBalance ? "Running total" : "Read so far", end: true },
          ]}
          rows={a.rows.map((r) => ({
            id: r.id,
            cells: {
              when: r.when,
              what: r.what,
              way: `${r.way === "in" ? "In" : "Out"} ${r.amount} ${a.unit}`,
              total: `${r.total} ${a.unit}`,
            },
          }))}
          empty={<p>No movements of {a.title} have been read yet.</p>}
          foot={a.proof}
          footTone={a.agrees ? "good" : "bad"}
        />
      ))}
      <Disclosure testId="books-text" summary="The full text">
        <Screen testid="statement" text={text} />
      </Disclosure>
    </div>
  );
}

/** The look-alike sentences, which come after the statement and are not part of its proof. */
function LookAlikes({ pending }: { pending: Promise<readonly string[]> }) {
  const [notes, setNotes] = useState<readonly string[] | undefined>();
  useEffect(() => {
    let live = true;
    setNotes(undefined);
    void pending.then((n) => {
      if (live) setNotes(n);
    });
    return () => {
      live = false;
    };
  }, [pending]);
  if (notes === undefined) {
    return (
      <p data-testid="lookalike-checking">
        Checking the senders of small transfers against the payees this treasury has paid, for
        look-alike addresses. The statement above does not wait for it.
      </p>
    );
  }
  return notes.length === 0 ? null : <Screen testid="lookalike" text={notes.join("\n")} />;
}

/** Make the audit pack of these books and hand it over as a file; the pack is checked again on Verify or with `carried audit verify`. */
function AuditPackPart({ make }: { make: (alive?: () => void) => Promise<AuditPackFile> }) {
  const [phase, setPhase] = useState<"idle" | "working" | "done" | "error">("idle");
  const [made, setMade] = useState<AuditPackFile | undefined>();
  const [message, setMessage] = useState("");
  const call = useRef(0);
  const toast = useToast();
  async function build(): Promise<void> {
    const mine = ++call.current;
    setPhase("working");
    setMessage("");
    setMade(undefined);
    try {
      const file = await withDeadline("the pool", (alive) => make(alive));
      if (mine !== call.current) return;
      setMade(file);
      setPhase("done");
      toast({
        tone: "success",
        title: "Audit pack made",
        text: "Download it, then check it on Verify.",
      });
    } catch (e) {
      if (mine !== call.current) return;
      setMessage(failureText(e));
      setPhase("error");
    }
  }
  return (
    <section className="pg-sec" data-testid="audit-pack" data-state={phase}>
      <h3 className="pg-sec-title">Audit pack</h3>
      <p>
        One file for an auditor: the statement and its proof, the proposals behind the payments in
        the same signed format as an export, who approved each payment, and what no pack can
        establish. Anyone can check it again against the chain on <Link href="/verify">Verify</Link>{" "}
        or with <code>carried audit verify</code>; a current signer can attest it there with a
        passkey.
      </p>
      <Asks asks={["read"]} />
      <p className="pg-band-note">
        Builds one file from the pool and Stellar. Nothing is signed or sent, and you can make it as
        often as you like.
      </p>
      <div>
        <Button
          press="line"
          data-testid="audit-pack-make"
          disabled={phase === "working"}
          onClick={() => void build()}
        >
          {phase === "working"
            ? "Fetching the proposals behind each payment..."
            : "Make the audit pack"}
        </Button>
      </div>
      <StillWaiting
        active={phase === "working"}
        what="the proposals behind the payments from the pool"
        onRetry={() => void build()}
      />
      {phase === "error" && (
        <>
          <p role="alert">{message}</p>
          <p>
            <Retry onRetry={() => void build()} />
          </p>
        </>
      )}
      {made && (
        <Notice tone="success" title="Audit pack made" testId="audit-pack-done">
          <p>
            Made the audit pack: {made.summary} Its digest is {made.digest}.
          </p>
          <p>
            <Button
              press="line"
              size="s"
              data-testid="audit-pack-download"
              onClick={() => download(made.name, "application/json", made.file)}
            >
              Download {made.name}
            </Button>
          </p>
          <p>
            Next: check it on <Link href="/verify">Verify</Link>, or any time with{" "}
            <code>carried audit verify {made.name}</code>.
          </p>
        </Notice>
      )}
    </section>
  );
}

function Spending({ files, treasury }: { files: readonly SpendingFiles[]; treasury: string }) {
  const [by, setBy] = useState("month");
  const shown = files.find((f) => f.by === by);
  if (!shown) return null;
  const name = `spending-${treasury.slice(0, 8)}-by-${shown.by}`;
  return (
    <section className="pg-sec" data-testid="spending">
      <h3 className="pg-sec-title">Spending by payee</h3>
      <p>
        <label>
          Period{" "}
          <select name="period" value={by} onChange={(e) => setBy(e.currentTarget.value)}>
            {files.map((f) => (
              <option key={f.by} value={f.by}>
                {f.by}
              </option>
            ))}
          </select>
        </label>
      </p>
      <p className="pg-band-note">Reads only: the files are made here from the proved books.</p>
      <div className="pg-row-at">
        <Button
          press="line"
          size="s"
          data-testid="spending-csv"
          onClick={() => download(`${name}.csv`, "text/csv", shown.csv)}
        >
          Download CSV
        </Button>
        <Button
          press="line"
          size="s"
          data-testid="spending-json"
          onClick={() => download(`${name}.json`, "application/json", shown.json)}
        >
          Download JSON
        </Button>
      </div>
      <Screen testid="spending-text" text={shown.text} />
    </section>
  );
}

/** One standing order and, on the test network, the button that sends its next payment. */
function OrderItem({
  app,
  treasury,
  row,
  canSend,
  onDone,
}: {
  app: PageProps["app"];
  treasury: string;
  row: OrderPageRow;
  canSend: boolean;
  /** Read the orders again: whatever the press found, the page then shows the order as it stands. */
  onDone: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const [notes, setNotes] = useState<string[]>([]);
  const [result, setResult] = useState<SendResult | undefined>();
  const toast = useToast();
  useLeaveGuard(
    busy,
    "A standing order payment is being sent from this page. If you leave now, it may still reach the network with nothing on screen to show whether it did; read the order's status on the treasury page afterwards.",
  );
  async function press(): Promise<void> {
    setBusy(true);
    setNotes([]);
    setResult(undefined);
    const done = await sendOrderPayment(app, treasury, row.rule, (line) =>
      setNotes((n) => [...n, line]),
    );
    setResult(done);
    setBusy(false);
    if (done.kind === "sent") {
      toast({ tone: "success", title: "Payment sent", text: done.sent.sentence });
    }
    onDone();
  }
  return (
    <li className="pg-row" data-testid={`order-${row.rule}`} data-status={row.status}>
      <p className="pg-row-line">
        Rule {row.rule} "{row.name}": <strong data-testid="order-status">{row.statusText}</strong>
      </p>
      <p className="pg-row-line">{row.sentence}.</p>
      <ul>
        <li>Payee: {row.payee}</li>
        <li>Amount: {row.amount} each time</li>
        <li>Every: {row.every}</li>
        <li>
          Payments left: {row.paymentsLeft} of {row.payments}
        </li>
        <li>Next due: {row.nextDue === "" ? "none" : row.nextDue}</li>
      </ul>
      {canSend && (row.status === "due" || row.status === "overdue") && (
        <ConfirmStep
          title={`Send this payment of ${row.amount}`}
          asks={["faucet", "chain"]}
          undo="Once sent it cannot be undone. Anyone may send a payment that is due, and it goes only to the payee below."
          facts={[
            { key: "Payee", value: row.payee },
            { key: "Amount", value: row.amount },
            { key: "Payments left after this", value: String(Math.max(0, row.paymentsLeft - 1)) },
            {
              key: "Fee key",
              value:
                "Made for this one payment, in memory, funded by the faucet, never saved, never a signer",
            },
          ]}
          action={
            <Button
              press="line"
              data-testid="order-send"
              disabled={busy}
              onClick={() => void press()}
            >
              {busy ? "Sending this payment..." : "Send this payment"}
            </Button>
          }
        />
      )}
      <CancelOrder app={app} address={treasury} rule={row.rule} />
      {busy && (
        <p role="status" data-testid="order-progress">
          {notes.length > 0 ? notes[notes.length - 1] : "Asking the faucet for a fee key..."}
        </p>
      )}
      {result?.kind === "refused" && (
        <p role="alert" data-testid="order-refused">
          {result.text}
        </p>
      )}
      {result?.kind === "sent" && (
        <Confirmation
          tone="success"
          title="Payment sent"
          testId="order-sent"
          next="read the order above: it shows the payments left."
        >
          <p>{result.sent.sentence}</p>
          {result.sent.payeeCheck !== "" && (
            <Screen testid="order-payee-check" text={result.sent.payeeCheck} />
          )}
          <p>
            Transaction{" "}
            <a href={result.sent.explorer} target="_blank" rel="noreferrer noopener">
              {result.sent.hash}
            </a>
          </p>
        </Confirmation>
      )}
    </li>
  );
}

/** The standing order form, shown when a person asks for it: it reads the treasury's signers again to say who can propose. */
function NewOrder({ app, address }: { app: PageProps["app"]; address: string }) {
  // The guided route's preview link opens the form: nothing is posted by opening it.
  const [open, setOpen] = useState(
    () => new URLSearchParams(window.location.search).get("step") === "orders",
  );
  if (isExampleTreasury(address)) {
    // The example's passkeys were discarded, so proposing is off. On the reference smart treasury the
    // form can still be opened to draft an order and read what it would do: the page never posts it.
    return (
      <div data-testid="new-order">
        <p>
          <ExampleOff testid="order-new" label="Propose a standing order" />
        </p>
        {isReferenceTreasury(address) &&
          (open ? (
            <NewOrderForm app={app} address={address} />
          ) : (
            <p>
              <Button
                press="line"
                size="s"
                data-testid="order-preview"
                onClick={() => setOpen(true)}
              >
                Preview a standing order
              </Button>{" "}
              <small>Drafted and read here, never posted.</small>
            </p>
          ))}
      </div>
    );
  }
  return (
    <div data-testid="new-order">
      {!open ? (
        <div>
          <p className="pg-band-note">
            Drafts the change and checks it against Stellar (reads only); posting it later asks your
            passkey to sign. Nothing changes until the signers approve it.
          </p>
          <Button press="line" data-testid="order-new" onClick={() => setOpen(true)}>
            Propose a standing order
          </Button>
        </div>
      ) : (
        <NewOrderForm app={app} address={address} />
      )}
    </div>
  );
}

/**
 * On the test network, the button that asks the faucet for test lumens for this treasury. It signs
 * nothing. `main` makes it the page's one main action (a treasury that holds nothing yet).
 */
function FundTreasury({
  app,
  address,
  bootstrapHolder,
  main,
}: {
  app: PageProps["app"];
  address: string;
  /** Who still holds the setup rule 0 outside the team's rules; funding is off while somebody does. */
  bootstrapHolder?: string | undefined;
  main: boolean;
}) {
  const [text, setText] = useState("");
  const [ok, setOk] = useState(true);
  const [busy, setBusy] = useState(false);
  const [progress, setProgress] = useState("");
  const toast = useToast();
  useLeaveGuard(
    busy,
    "The treasury is being funded from this page. If you leave now, the funding may still go through with nothing on screen to show whether it did; read the treasury's balances afterwards.",
  );
  if (createRefusal(app) !== undefined || isClassic(address)) return null;
  if (isExampleTreasury(address)) {
    return (
      <p>
        <ExampleOff
          testid="treasury-fund"
          label="Fund it from the test network's faucet"
          reason={EXAMPLE_FUND_REASON}
        />
      </p>
    );
  }
  if (bootstrapHolder !== undefined) {
    return (
      <p>
        <ExampleOff
          testid="treasury-fund"
          label="Fund it from the test network's faucet"
          reason={bootstrapFundReason(bootstrapHolder)}
        />
      </p>
    );
  }
  async function fund(): Promise<void> {
    setBusy(true);
    setText("");
    setProgress("Asking the faucet for free test coins...");
    try {
      const made = await fundTreasury(app, address, setProgress);
      setOk(true);
      setText(made.text);
      addGuideTransactions(browserListStore(), app.network.name, made.transactions, app.now());
      announceGuide();
      toast({
        tone: "success",
        title: "Funded with free test coins",
        text: "Its balance entry now lives 90 days. Next: propose a payout.",
      });
    } catch (e) {
      setOk(false);
      setText(failureLines(e));
      toast({
        tone: "error",
        title: "Funding stopped",
        text: "Nothing more was sent. Read the treasury's balance, then try again in a minute.",
      });
    }
    setProgress("");
    setBusy(false);
  }
  return (
    <div className="pg-band-part">
      <ConfirmStep
        testId="treasury-fund-step"
        title="Fund this treasury with free test coins"
        asks={["faucet", "chain"]}
        undo="It cannot be undone: free test coins cannot be returned. Nothing else changes."
        facts={[
          { key: "From", value: "The test network's faucet (2 requests)" },
          { key: "Sent to Stellar", value: "One rent extension, so the balance lives 90 days" },
          { key: "Paid by", value: "A key this page makes for fees: in memory, never saved" },
        ]}
        action={
          <Button
            press={main ? "solid" : "line"}
            data-testid="treasury-fund"
            disabled={busy}
            onClick={() => void fund()}
          >
            {busy ? "Funding..." : FUND_BUTTON_LABEL}
          </Button>
        }
      >
        <p className="pg-band-note" data-testid="treasury-fund-note">
          {FUND_NOTE}
        </p>
      </ConfirmStep>
      {busy && progress !== "" && (
        <p role="status" data-testid="treasury-fund-progress">
          {progress}
        </p>
      )}
      <div data-testid="treasury-fund-result" role="status">
        {text !== "" && (
          <Confirmation
            tone={ok ? "success" : "error"}
            title={ok ? "Funded with free test coins" : "Funding stopped"}
            next={
              ok
                ? "propose a payout once the balance above shows it."
                : "read the balance above, then press Fund again in a minute. Nothing more was sent."
            }
          >
            <span className="pg-result">{text}</span>
          </Confirmation>
        )}
      </div>
    </div>
  );
}

/** One payout in the list: what it does, where it stands, and how many approvals it has. */
function PayoutRow({
  id,
  shortId,
  number,
  sentence,
  status,
  label,
  waiting,
}: {
  id: string;
  shortId: string;
  number?: number | undefined;
  sentence: string;
  status: string;
  label?: string | undefined;
  waiting?: WaitingOn | undefined;
}) {
  const first = status.split(/[ (]/)[0] ?? status;
  const stage = stageOf(first, status.includes("cancelled") ? "cancelled" : undefined);
  let approvals: string | undefined;
  if (waiting?.carry) approvals = "Has its approvals: waiting to be carried out";
  else if (waiting?.have !== undefined && waiting.need !== undefined)
    approvals = `${waiting.have} of ${waiting.need} approvals${waiting.yours ? ", waiting for yours" : ""}`;
  return (
    <li className="pg-row" data-testid="proposal-row">
      <p className="pg-row-line">
        {number === undefined ? "" : `#${number} `}
        {sentence} <Link href={`/proposal/${id}`}>{shortId}</Link>
      </p>
      <div className="pg-row-at">
        <Lifecycle stage={stage} />
        {approvals !== undefined && <p>{approvals}</p>}
        {label !== undefined && label !== "" && <p>Label: {label}</p>}
      </div>
    </li>
  );
}

function Treasury({ app, address }: { app: PageProps["app"]; address: string }) {
  // One read of the treasury per page load: the sections below draw on it instead of reading again.
  const reads = useMemo(() => newTreasuryReads(app, address), [app, address]);
  const attention = useAsync(`attention:${address}`, () => loadAttentionView(app, address, reads));
  const open = useAsync(`open:${address}`, (control) => loadOpenProposals(app, address, control));
  const list = useAsync(`proposals:${address}`, (control) =>
    loadProposalList(app, address, control),
  );
  const authority = useAsync(`authority:${address}`, () => loadAuthorityView(app, reads));
  const health = useAsync(`health:${address}`, () => loadHealthView(reads));
  const bootstrapHolder = useAsync(`bootstrap:${address}`, () => loadBootstrapHolder(app, reads));
  // The classic reference account was never registered with the pool, which keeps no books for it: the section says so.
  const books = useAsync(`books:${address}`, (control) =>
    address === CLASSIC_REFERENCE_TREASURY
      ? Promise.resolve(undefined)
      : loadBooksSection(app, address, control),
  );
  const events = useAsync(`events:${address}`, () => loadEvents(app, address));
  // Standing orders are a smart account's: a classic multisig has none.
  const orders = useAsync(`orders:${address}`, () =>
    isClassic(address) ? Promise.resolve(undefined) : loadOrders(app, address, reads),
  );
  // Reading the orders again reads the chain again, never the page's first read.
  const reloadOrders = (): void => {
    reads.renew();
    orders.reload();
  };
  const ordersNow = orders.phase === "ready" ? orders.value : undefined;
  // One timer for the page: when the soonest waiting order is due on the chain's own clock, read
  // the orders again, so the order shows as due and can be sent without a reload. Cleared on leave.
  // biome-ignore lint/correctness/useExhaustiveDependencies: the timer is named by what the orders read said; reload only starts a new read.
  useEffect(() => {
    if (ordersNow === undefined) return;
    const soonest = Math.min(
      ...ordersNow.rows.flatMap((r) => (r.dueIn === undefined ? [] : [r.dueIn])),
    );
    if (!Number.isFinite(soonest)) return;
    const gone = performance.now() - ordersNow.readAt;
    // A moment after the due time, so the chain's latest ledger has passed it; never sooner than
    // two seconds, so a node that is behind is not asked in a loop; never later than a day.
    const wait = Math.min(Math.max(soonest * 1000 - gone + 1500, 2000), 86_400_000);
    const timer = setTimeout(() => {
      reads.renew();
      orders.reload();
    }, wait);
    return () => clearTimeout(timer);
  }, [ordersNow, reads]);
  const example = isExampleTreasury(address);
  const classic = isClassic(address);
  const keptStore = browserListStore();
  const [made, setMade] = useState(() =>
    keptStore ? creationOfAccount(keptStore, app.network.name, address) : undefined,
  );
  // The record this browser kept of a creation follows the chain: a handover that was finished by a
  // governance proposal (approved and run anywhere) is marked finished, and the warning goes.
  // biome-ignore lint/correctness/useExhaustiveDependencies: the chain is asked once per treasury shown.
  useEffect(() => {
    if (!keptStore || made === undefined || made.stage === "finished") return;
    let live = true;
    void recordFollowingChain(
      app,
      keptStore,
      rememberedPasskeys(keptStore, window.location.hostname),
      address,
    ).then((r) => {
      if (live && r !== undefined) setMade(r);
    });
    return () => {
      live = false;
    };
  }, [address]);
  // The page is usable when every section but the books has answered; a section that could not be
  // read says so itself. The books read the whole history of the treasury and prove it against the
  // chain, which takes much longer on a treasury the pool has only just started to keep, so they
  // settle on their own and show their own syncing line until they do.
  const settled = [attention, open, list, authority, health, events, orders, bootstrapHolder].every(
    (s) => s.phase !== "loading",
  );
  // A smart treasury on the main network cannot be read through the chain: each part that reads
  // it says so, and the page says it once instead of part by part.
  const wrongNetwork = !classic && app.network.name !== "testnet";
  const refused = (l: Loaded<unknown>): boolean =>
    wrongNetwork && l.phase === "error" && /test network only/.test(l.error);
  const parts: readonly Loaded<unknown>[] = [
    attention,
    open,
    list,
    authority,
    health,
    events,
    bootstrapHolder,
    books,
    ...(classic ? [] : [orders]),
  ];
  const unread = parts.filter((p) => p.phase === "error" && !refused(p)).length;

  const view: AttentionView | undefined = attention.phase === "ready" ? attention.value : undefined;
  const holder = bootstrapHolder.phase === "ready" ? bootstrapHolder.value : undefined;
  const booksNow = books.phase === "ready" ? books.value : undefined;
  const balances = booksNow?.balances ?? [];
  const holdsNothing = booksNow !== undefined && balances.every((b) => /^0(\.0*)?$/.test(b.value));
  // The one next action: a payout that waits for a hand, else funding a treasury that holds
  // nothing (or that this browser just made and has not seen funded), else proposing a payout.
  let waitingId: string | undefined;
  let waitingKind: "approve" | "carry" | undefined;
  for (const [id, w] of view?.byProposal ?? []) {
    if (w.yours || (waitingId === undefined && !w.carry)) {
      waitingId = id;
      waitingKind = "approve";
    } else if (waitingId === undefined && w.carry) {
      waitingId = id;
      waitingKind = "carry";
    }
  }
  const fundFirst =
    !example &&
    !classic &&
    holder === undefined &&
    (holdsNothing || (booksNow === undefined && made !== undefined && made.stage === "finished"));
  const next: "waiting" | "fund" | "propose" =
    waitingId !== undefined && !example ? "waiting" : fundFirst ? "fund" : "propose";

  const name = made?.name;
  const label =
    address === CLASSIC_REFERENCE_TREASURY
      ? "Classic reference"
      : example
        ? "Example treasury"
        : classic
          ? "Classic treasury"
          : "Treasury";
  const netWords = app.network.name === "testnet" ? "test network" : "main network";
  const lead = classic
    ? `A classic multisig account on Stellar's ${netWords}: payouts need enough of its signing keys.`
    : `A shared treasury on Stellar's ${netWords}: payouts need approval from its signers' passkeys.`;
  let status: string;
  let tone: PageTone;
  if (example) {
    status = "Read only example";
    tone = "info";
  } else if (wrongNetwork) {
    status = "Test network only";
    tone = "warning";
  } else if (holder !== undefined) {
    status = "Not safe to fund yet";
    tone = "warning";
  } else if (!settled) {
    status = "Reading the treasury";
    tone = "info";
  } else if (view !== undefined && view.waitingNow > 0) {
    status = `Needs attention: ${view.waitingNow}`;
    tone = "warning";
  } else {
    status = "Ready";
    tone = "success";
  }

  // The payouts: the open ones first (their own read), then the others from the list; each proposal once.
  const byId = new Map<string, ProposalListRow>();
  if (list.phase === "ready") for (const r of list.value.rows) byId.set(r.id, r);
  const openRows: readonly OpenProposalRow[] = open.phase === "ready" ? open.value.rows : [];
  const openIds = new Set(openRows.map((r) => r.id));
  const earlier: readonly ProposalListRow[] =
    list.phase === "ready" ? list.value.rows.filter((r) => !r.open && !openIds.has(r.id)) : [];
  const listEmpty = list.phase === "ready" && list.value.rows.length === 0;
  const openSentences = (open.phase === "ready" ? (open.value.empty ?? "") : "").split(/(?<=\.) /);

  const proposeButton = example ? (
    <ExampleOff testid="propose-link" label="Propose a payout" address={address} />
  ) : (
    <ButtonLink
      press={next === "propose" ? "solid" : "line"}
      href={`/propose/${address}`}
      data-testid="propose-link"
    >
      Propose a payout
    </ButtonLink>
  );

  const authorityEl = (
    <Section
      title="Who can do what"
      lead="The rules: who may approve, how many approvals each needs, and any limit."
      from="the Soroban RPC"
      testid="authority"
      load={authority}
    >
      {(v) => (
        <>
          <KeyValue
            testId="authority-rules"
            items={[
              ...v.rules.map((r) => ({ key: r.title, value: r.says })),
              ...(v.signers.length === 0
                ? []
                : [{ key: classic ? "Signing keys" : "Signers", value: v.signers.join(", ") }]),
            ]}
          />
          <Disclosure summary="The full text">
            <Screen text={v.text} />
          </Disclosure>
          {!classic && (
            <div>
              {example ? (
                <ExampleOff testid="govern-open" label="Change how many approvals a rule needs" />
              ) : (
                <ButtonLink press="line" href={`/govern/${address}`} data-testid="govern-open">
                  Change how many approvals a rule needs
                </ButtonLink>
              )}
            </div>
          )}
        </>
      )}
    </Section>
  );
  const healthEl = (
    <Section
      title="Rent"
      lead="Stellar keeps each part of a contract only while its rent is paid. Anyone can pay it."
      from="the Soroban RPC"
      testid="health"
      load={health}
    >
      {(v) => (
        <>
          <p className="pg-row-line" data-testid="health-verdict">
            <strong>{v.verdict}</strong>
          </p>
          <Disclosure summary="The full text">
            <Screen text={v.text} />
          </Disclosure>
          {!classic && (
            <div>
              <ButtonLink press="line" href={`/rent/${address}`} data-testid="rent-open">
                Extend or restore rent
              </ButtonLink>
            </div>
          )}
        </>
      )}
    </Section>
  );
  const attentionEl = (
    <Section
      title="Needs attention"
      lead="What waits for a person now, what is coming, and what could not be checked."
      testid="attention"
      load={attention}
    >
      {(v) => {
        const groups = (
          [
            ["now", "Waiting now"],
            ["soon", "Coming up"],
            ["risk", "How it is set up"],
          ] as const
        )
          .map(([urgency, key]) => ({
            key,
            lines: v.lines.filter((l) => l.urgency === urgency),
          }))
          .filter((g) => g.lines.length > 0);
        return (
          <>
            {groups.length === 0 && v.notCheckedWhy.length === 0 && (
              <p data-testid="attention-clear">Nothing waits for a person on this treasury.</p>
            )}
            {groups.length > 0 && (
              <KeyValue
                testId="attention-items"
                items={groups.map((g) => ({
                  key: g.key,
                  value: (
                    <ul>
                      {g.lines.map((l) => (
                        <li key={l.text}>{l.text}</li>
                      ))}
                    </ul>
                  ),
                }))}
              />
            )}
            {v.notCheckedWhy.length > 0 && (
              <Notice
                tone="warning"
                title="Some checks could not be made"
                testId="attention-unchecked"
              >
                <ul>
                  {v.notCheckedWhy.map((why) => (
                    <li key={why}>{why}</li>
                  ))}
                </ul>
              </Notice>
            )}
            <Disclosure summary="The full text">
              <Screen text={v.text} />
            </Disclosure>
          </>
        );
      }}
    </Section>
  );
  const ordersEl = classic ? null : (
    <Section
      title="Standing orders"
      lead="Payments that repeat on a schedule once the signers have approved them."
      from="the Soroban RPC"
      testid="orders"
      load={orders}
    >
      {(v) =>
        v === undefined ? null : (
          <>
            {v.rows.length === 0 ? (
              <p>{v.empty}</p>
            ) : (
              <>
                {v.sendRefusal && <p data-testid="orders-send-refusal">{v.sendRefusal}</p>}
                <ul className="pg-rows">
                  {v.rows.map((r) => (
                    <OrderItem
                      key={r.rule}
                      app={app}
                      treasury={address}
                      row={r}
                      canSend={v.sendRefusal === undefined}
                      onDone={reloadOrders}
                    />
                  ))}
                </ul>
              </>
            )}
            <NewOrder app={app} address={address} />
          </>
        )
      }
    </Section>
  );
  const eventsEl = (
    <Section
      title="Recent events"
      lead="The last things the pool recorded for this treasury."
      from="the pool"
      testid="events"
      load={events}
    >
      {(v) =>
        v.rows.length === 0 ? (
          <p>{v.empty}</p>
        ) : (
          <ul className="pg-rows">
            {v.rows.map((e) => (
              <li className="pg-row" key={e.seq}>
                <p className="pg-row-line">
                  {e.at}: {e.type}, {e.text}
                </p>
              </li>
            ))}
          </ul>
        )
      }
    </Section>
  );

  // The payouts: one list, the open ones first. Each group reads on its own and says so.
  const payoutsEl = (
    <section className="pg-sec" data-testid="proposals" data-state={list.phase}>
      <div className="pg-sec-head">
        <h2 className="pg-sec-title">Payouts</h2>
        <p className="pg-sec-lead">
          Open ones first, then the ones that are finished. Each opens its own page.
        </p>
      </div>
      <div data-testid="open-proposals" data-state={open.phase}>
        {open.phase === "loading" && <Placeholder label="Reading the open payouts from the pool" />}
        {open.phase === "loading" && (
          <StillWaiting active what="the open payouts from the pool" onRetry={open.retry} />
        )}
        {open.phase === "error" && (
          <>
            <p role="alert">{open.error.replace(/ Try again\.$/, "")}</p>
            <p>
              <Retry onRetry={open.retry} />
            </p>
          </>
        )}
        {open.phase === "ready" && open.value.rows.length === 0 && (
          <EmptyState
            title={openSentences[0] || "No open proposals."}
            action={
              listEmpty && !example && !classic ? (
                <ButtonLink press="line" href={`/propose/${address}`}>
                  Propose the first payout
                </ButtonLink>
              ) : undefined
            }
          >
            {openSentences.length > 1 && <p>{withTokensLink(openSentences.slice(1).join(" "))}</p>}
          </EmptyState>
        )}
        {open.phase === "ready" && open.value.rows.length > 0 && (
          <>
            <ul className="pg-rows">
              {open.value.rows.map((r) => {
                const known = byId.get(r.id);
                return (
                  <PayoutRow
                    key={r.id}
                    id={r.id}
                    shortId={r.shortId}
                    number={known?.number}
                    sentence={known?.sentence ?? `Payout ${r.shortId}`}
                    status={r.status}
                    label={r.label}
                    waiting={view?.byProposal.get(r.id)}
                  />
                );
              })}
            </ul>
            {open.value.cut && <p>More proposals are open than are shown here.</p>}
          </>
        )}
      </div>
      {list.phase === "loading" && <Placeholder label="Reading the payouts from the pool" />}
      {list.phase === "loading" && (
        <StillWaiting active what="the payouts from the pool" onRetry={list.retry} />
      )}
      {list.phase === "error" && (
        <>
          <p role="alert">{list.error.replace(/ Try again\.$/, "")}</p>
          <p>
            <Retry onRetry={list.retry} />
          </p>
        </>
      )}
      {earlier.length > 0 && (
        <>
          <h3 className="pg-sec-title">Finished and stopped</h3>
          <ul className="pg-rows">
            {earlier.map((r) => (
              <PayoutRow
                key={r.id}
                id={r.id}
                shortId={r.shortId}
                number={r.number}
                sentence={r.sentence}
                status={r.status}
              />
            ))}
          </ul>
        </>
      )}
      {list.phase === "ready" && list.value.cut && (
        <p>More proposals exist than are listed here.</p>
      )}
    </section>
  );

  // The books: the proved line first; on the example the statement, spending and pack are folded under it.
  const booksEl = (
    <section className="pg-sec" data-testid="books" data-state={books.phase}>
      <div className="pg-sec-head">
        <h2 className="pg-sec-title">Books</h2>
        <p className="pg-sec-lead">
          Every movement of money in and out, proved against what Stellar reports.
        </p>
      </div>
      {books.phase === "loading" && (
        <Notice
          tone="info"
          busy
          title="Syncing the books"
          testId="books-syncing"
          action={
            <Button press="line" size="s" onClick={books.stop}>
              Stop
            </Button>
          }
        >
          The pool and the chain are being read for every movement and balance, then checked against
          each other. The rest of this page is ready to use while this goes on.{" "}
          {books.progress ?? ""}
        </Notice>
      )}
      {books.phase === "loading" && (
        <StillWaiting
          active
          what="the books from the pool and the Soroban RPC"
          onRetry={books.retry}
        />
      )}
      {books.phase === "error" && refused(books) && (
        <p data-testid="books-refused">
          The books of a smart treasury are not read on this network: see the note at the top.
        </p>
      )}
      {books.phase === "error" && /keeps no books for this treasury/.test(books.error) && (
        <Notice
          tone="warning"
          title="The pool keeps no books for this treasury yet"
          testId="books-not-registered"
        >
          <p>
            Treasuries made on this site are registered with the pool when they are created. This
            one is not registered, so there are no movements to read or prove, and reading again
            will not change that.
          </p>
          <p>
            The one fix is to ask the pool to register it, on the command line, with the hash of the
            transaction that created it:{" "}
            <code>carried treasury register {address} --creation-tx HASH</code>. Then reload this
            page.
          </p>
        </Notice>
      )}
      {books.phase === "error" &&
        !refused(books) &&
        !/keeps no books for this treasury/.test(books.error) && (
          <>
            <p role="alert">{books.error.replace(/ Try again\.$/, "")}</p>
            <p>
              <Retry onRetry={books.retry} />
            </p>
          </>
        )}
      {books.phase === "ready" && books.value === undefined && (
        <p data-testid="books-none">{CLASSIC_REFERENCE_BOOKS_LINE}</p>
      )}
      {books.phase === "ready" && books.value !== undefined && (
        <>
          <p data-testid="proof">{books.value.headline}</p>
          {!example && <GuideEnd app={app} treasury={address} booksProved={books.value.proven} />}
          <ul>
            {keyed(books.value.proofs).map(({ key, line }) => (
              <li key={key}>{line}</li>
            ))}
          </ul>
          <p className="pg-band-note">Read from {books.value.source}.</p>
          <BooksLedgerView ledger={books.value.ledger} text={books.value.statement} />
          {example ? (
            <Disclosure testId="books-more" summary="Spending by payee and the audit pack">
              <LookAlikes pending={books.value.lookAlikes} />
              <Spending files={books.value.spending} treasury={address} />
              <AuditPackPart make={books.value.makeAuditPack} />
            </Disclosure>
          ) : (
            <>
              <LookAlikes pending={books.value.lookAlikes} />
              <Spending files={books.value.spending} treasury={address} />
              <AuditPackPart make={books.value.makeAuditPack} />
            </>
          )}
        </>
      )}
    </section>
  );

  // The summary band: what it holds, whether that is proved, and the one thing to do next.
  const bandEl = (
    <div className="pg-band" data-testid="treasury-summary" data-next={next}>
      <div className="pg-band-part">
        <p className="pg-band-k">It holds</p>
        {books.phase === "loading" && <Placeholder label="Reading the balance" lines={1} />}
        {books.phase === "error" && (
          <p className="pg-band-note">The balance could not be read. See Books below.</p>
        )}
        {books.phase === "ready" && booksNow === undefined && (
          <p className="pg-band-note">The pool keeps no books for this account.</p>
        )}
        {booksNow !== undefined && balances.length === 0 && (
          <p className="pg-band-note">Nothing yet.</p>
        )}
        {booksNow !== undefined && balances.length > 0 && (
          <p className="pg-band-big" data-testid="treasury-balances">
            {balances.map((b) => (
              <Amount key={b.unit} value={b.value} unit={b.unit} size="l" />
            ))}
          </p>
        )}
        <p>
          {booksNow !== undefined && (
            <Stamp tone={booksNow.proven ? "success" : "critical"}>
              {booksNow.proven ? "Proved against Stellar" : "Not proved"}
            </Stamp>
          )}
          {books.phase === "error" && <Stamp tone="critical">Not proved</Stamp>}
          {books.phase === "ready" && booksNow === undefined && <Stamp>No books kept</Stamp>}
        </p>
      </div>
      <div className="pg-band-part">
        <p className="pg-band-k">Next</p>
        {next === "waiting" && waitingId !== undefined && (
          <>
            <Asks asks={["read"]} />
            <p className="pg-band-note">
              Opens the payout to read what it does. Approving it is a separate step that asks your
              passkey.
            </p>
            <div>
              <ButtonLink href={`/proposal/${waitingId}`} data-testid="treasury-next">
                {waitingKind === "carry"
                  ? "Carry out the approved payout"
                  : "Approve the waiting payout"}
              </ButtonLink>
            </div>
          </>
        )}
        {next === "fund" && (
          <FundTreasury app={app} address={address} bootstrapHolder={holder} main />
        )}
        {next === "propose" && (
          <>
            <Asks asks={["read"]} />
            <p className="pg-band-note">
              Opens the form to propose a payout. Nothing is sent until you sign it.
            </p>
            <div>{proposeButton}</div>
          </>
        )}
        {next !== "propose" && <div>{proposeButton}</div>}
        {holder !== undefined && (
          <p className="pg-band-note" data-testid="propose-bootstrap-warning">
            {bootstrapPayoutWarning(holder)}
          </p>
        )}
      </div>
    </div>
  );

  const factsEl = (
    <KeyValue
      testId="treasury-facts"
      items={[
        // The title already shows the address when the treasury has no name.
        ...(name === undefined
          ? []
          : [{ key: "Address", value: <ShortId value={address} label="treasury address" /> }]),
        {
          key: "Kind",
          value: classic ? "Classic multisig account" : "Smart treasury (a contract)",
        },
        { key: "Network", value: app.network.name === "testnet" ? "Test network" : "Main network" },
        ...(name === undefined ? [] : [{ key: "Named", value: name }]),
      ]}
    />
  );

  return (
    <Page
      state={settled ? "ready" : "loading"}
      head={
        <PageHead
          label={label}
          title={
            name !== undefined ? (
              name
            ) : (
              <>
                Treasury <ShortId value={address} label="treasury address" />
              </>
            )
          }
          lead={lead}
          status={status}
          tone={tone}
        />
      }
      side={
        <>
          {factsEl}
          <p className="pg-band-k">Also</p>
          <div className="pg-also">
            <p>
              <TextLink href="/tokens">Private treasuries: read tokens</TextLink>
            </p>
            <p>
              <TextLink href="/verify">Verify an audit pack</TextLink>
            </p>
            {!classic && (
              <p>
                <TextLink href={`/rent/${address}`}>Rent of this treasury</TextLink>
              </p>
            )}
          </div>
        </>
      }
    >
      {wrongNetwork && (
        <Notice
          tone="warning"
          title="A smart treasury can be read on the test network only"
          testId="treasury-wrong-network"
          action={
            REFERENCE_TREASURY === undefined ? undefined : (
              <ButtonLink press="line" size="s" href={`/treasury/${REFERENCE_TREASURY}`}>
                Open the example treasury
              </ButtonLink>
            )
          }
        >
          This app is set to the main network, where the product keeps no registry of policy
          contracts. Its rules, rent, standing orders and attention list cannot be read here, so
          they are left out below. A classic account (a G address) can be read on either network.
        </Notice>
      )}
      {unread > 0 && (
        <Notice
          tone="warning"
          title={`${unread} of ${parts.length} parts could not be read`}
          testId="treasury-unread"
        >
          Each part that failed says why below and has its own Try again. The others are unaffected.
        </Notice>
      )}
      {made && (
        <Notice tone="info" testId="treasury-creation-record">
          {creationLine(made)} (Kept in this browser as public data only.)
        </Notice>
      )}
      {example && <ExampleBanner address={address} />}
      {bandEl}
      {next !== "fund" && !classic && !example && (
        <section className="pg-sec" data-testid="treasury-fund-section">
          <div className="pg-sec-head">
            <h2 className="pg-sec-title">Free test coins</h2>
            <p className="pg-sec-lead">
              Put test coins into this treasury from the test network's faucet.
            </p>
          </div>
          <FundTreasury app={app} address={address} bootstrapHolder={holder} main={false} />
        </section>
      )}
      {example && (
        <FundTreasury app={app} address={address} bootstrapHolder={holder} main={false} />
      )}
      {!example && !refused(attention) && attentionEl}
      {example && booksEl}
      {payoutsEl}
      {!example && !refused(orders) && ordersEl}
      {!refused(authority) && authorityEl}
      {!refused(health) && healthEl}
      {!example && !wrongNetwork && <DrillSection app={app} address={address} reads={reads} />}
      {!example && booksEl}
      {!example && eventsEl}
      {example && (
        <Disclosure
          testId="example-more"
          open={new URLSearchParams(window.location.search).get("step") === "orders"}
          summary="More about this treasury: what needs attention, standing orders, the signer-loss drill and recent events"
        >
          {attentionEl}
          {ordersEl}
          <DrillSection app={app} address={address} reads={reads} />
          {eventsEl}
        </Disclosure>
      )}
      <Disclosure summary="Also on the command line">
        <CommandNote>
          keys kept on your machine (<code>carried key</code>), classic multisig treasuries (
          <code>carried treasury create classic</code>, <code>carried govern classic</code>), runs
          that wait for approvals (<code>carried run</code>), watching events (
          <code>carried watch</code>), webhooks (<code>carried webhook add</code>), a CSV statement
          (<code>carried books export</code>), and a list of treasuries on this machine (
          <code>carried treasury list</code>).
        </CommandNote>
      </Disclosure>
    </Page>
  );
}
