import { recognise } from "@motion-carried/core";
import { useEffect, useMemo, useRef, useState } from "react";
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
} from "../data/reference.js";
import { failureLines, failureText } from "../data/text.js";
import {
  type AuditPackFile,
  bootstrapFundReason,
  bootstrapPayoutWarning,
  isClassic,
  loadAttention,
  loadAuthority,
  loadBooksSection,
  loadBootstrapHolder,
  loadEvents,
  loadHealth,
  loadOpenProposals,
  loadProposalList,
  type SpendingFiles,
} from "../data/treasury.js";
import { newTreasuryReads } from "../data/treasury-read.js";
import { Link, useLeaveGuard } from "../router.js";
import { DrillSection } from "./drill.js";
import { GuideEnd } from "./guide.js";
import { CancelOrder, NewOrderForm } from "./order-forms.js";
import { CommandNote, ExampleBanner, ExampleOff, keyed, Screen, Section } from "./parts.js";
import type { PageProps } from "./props.js";
import { useAsync } from "./use-async.js";
import { Retry, StillWaiting } from "./waiting.js";

export function TreasuryPage({ app, params }: PageProps) {
  const named = recognise(params.address ?? "");
  if (named.kind !== "treasury") {
    return (
      <main data-state="error">
        <h1>Treasury</h1>
        <p role="alert">That is not a treasury address (a G or a C address).</p>
      </main>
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

/** Make the audit pack of these books and hand it over as a file; the pack is checked again with Verify or `carried audit verify`. */
function AuditPackPart({ make }: { make: (alive?: () => void) => Promise<AuditPackFile> }) {
  const [phase, setPhase] = useState<"idle" | "working" | "done" | "error">("idle");
  const [made, setMade] = useState<AuditPackFile | undefined>();
  const [message, setMessage] = useState("");
  const call = useRef(0);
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
    } catch (e) {
      if (mine !== call.current) return;
      setMessage(failureText(e));
      setPhase("error");
    }
  }
  return (
    <section data-testid="audit-pack" data-state={phase}>
      <h3>Audit pack</h3>
      <p>
        One file for an auditor: the statement and its proof, the proposals behind the payments in
        the same signed format as an export, who approved each payment, and what no pack can
        establish. Anyone can check it again against the chain on the{" "}
        <Link href="/verify">Verify page</Link> or with <code>carried audit verify</code>; a current
        signer can attest it there with a passkey.
      </p>
      <p>
        <button
          type="button"
          data-testid="audit-pack-make"
          disabled={phase === "working"}
          onClick={() => void build()}
        >
          Make the audit pack
        </button>
      </p>
      <StillWaiting
        active={phase === "working"}
        what="the pool for the proposals behind the payments"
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
        <p data-testid="audit-pack-done">
          Made the audit pack: {made.summary} Its digest is {made.digest}.{" "}
          <button
            type="button"
            data-testid="audit-pack-download"
            onClick={() => download(made.name, "application/json", made.file)}
          >
            Download {made.name}
          </button>{" "}
          Check it again any time with <code>carried audit verify {made.name}</code> or{" "}
          <Link href="/">on the first page</Link>.
        </p>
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
    <section data-testid="spending">
      <h3>Spending by payee</h3>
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
        </label>{" "}
        <button
          type="button"
          data-testid="spending-csv"
          onClick={() => download(`${name}.csv`, "text/csv", shown.csv)}
        >
          Download CSV
        </button>{" "}
        <button
          type="button"
          data-testid="spending-json"
          onClick={() => download(`${name}.json`, "application/json", shown.json)}
        >
          Download JSON
        </button>
      </p>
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
    onDone();
  }
  return (
    <li data-testid={`order-${row.rule}`} data-status={row.status}>
      <p>
        Rule {row.rule} "{row.name}": <strong data-testid="order-status">{row.statusText}</strong>
      </p>
      <p>{row.sentence}.</p>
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
        <p>
          <button
            type="button"
            data-testid="order-send"
            disabled={busy}
            onClick={() => void press()}
          >
            Send this payment
          </button>{" "}
          Anyone may send it, and it goes only to the payee above. This page makes a key for this
          one payment, in memory, funded from the test network's faucet; it is never saved and never
          a signer.
        </p>
      )}
      <CancelOrder app={app} address={treasury} rule={row.rule} />
      {busy && notes.length > 0 && <p data-testid="order-progress">{notes[notes.length - 1]}</p>}
      {result?.kind === "refused" && (
        <p role="alert" data-testid="order-refused">
          {result.text}
        </p>
      )}
      {result?.kind === "sent" && (
        <div data-testid="order-sent">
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
        </div>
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
              <button type="button" data-testid="order-preview" onClick={() => setOpen(true)}>
                Preview a standing order
              </button>{" "}
              <small>Drafted and read here, never posted.</small>
            </p>
          ))}
      </div>
    );
  }
  return (
    <div data-testid="new-order">
      {!open ? (
        <p>
          <button type="button" data-testid="order-new" onClick={() => setOpen(true)}>
            Propose a standing order
          </button>
        </p>
      ) : (
        <NewOrderForm app={app} address={address} />
      )}
    </div>
  );
}

/** On the test network, a button that asks the faucet for test lumens for this treasury. It signs nothing. */
function FundTreasury({
  app,
  address,
  bootstrapHolder,
}: {
  app: PageProps["app"];
  address: string;
  /** Who still holds the setup rule 0 outside the team's rules; funding is off while somebody does. */
  bootstrapHolder?: string | undefined;
}) {
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const [progress, setProgress] = useState("");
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
    setProgress("");
    try {
      const made = await fundTreasury(app, address, setProgress);
      setText(made.text);
      addGuideTransactions(browserListStore(), app.network.name, made.transactions, app.now());
      announceGuide();
    } catch (e) {
      setText(failureLines(e));
    }
    setProgress("");
    setBusy(false);
  }
  return (
    <>
      <p>
        <button
          type="button"
          data-testid="treasury-fund"
          disabled={busy}
          onClick={() => void fund()}
        >
          {FUND_BUTTON_LABEL}
        </button>{" "}
        <span data-testid="treasury-fund-result">{text}</span>
      </p>
      {busy && progress !== "" && <p data-testid="treasury-fund-progress">{progress}</p>}
      <p>
        <small data-testid="treasury-fund-note">{FUND_NOTE}</small>
      </p>
    </>
  );
}

function Treasury({ app, address }: { app: PageProps["app"]; address: string }) {
  // One read of the treasury per page load: the sections below draw on it instead of reading again.
  const reads = useMemo(() => newTreasuryReads(app, address), [app, address]);
  const attention = useAsync(`attention:${address}`, () => loadAttention(app, address, reads));
  const open = useAsync(`open:${address}`, (control) => loadOpenProposals(app, address, control));
  const list = useAsync(`proposals:${address}`, (control) =>
    loadProposalList(app, address, control),
  );
  const authority = useAsync(`authority:${address}`, () => loadAuthority(app, reads));
  const health = useAsync(`health:${address}`, () => loadHealth(reads));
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
  // settle on their own (`data-books`) and show their own syncing line until they do.
  const settled = [attention, open, list, authority, health, events, orders, bootstrapHolder].every(
    (s) => s.phase !== "loading",
  );
  // The books: the proved line first; on the example the statement, spending and pack are folded under it.
  const booksEl = (
    <section data-testid="books" data-state={books.phase}>
      <h2>Books</h2>
      {books.phase === "loading" && (
        <p data-testid="books-syncing">
          Syncing the books: the pool and the chain are being read for every movement and balance,
          then checked against each other. The rest of this page is ready to use while this goes on.{" "}
          {books.progress ?? ""}{" "}
          <button type="button" onClick={books.stop}>
            Stop
          </button>
        </p>
      )}
      {books.phase === "loading" && (
        <StillWaiting
          active
          what="the books from the pool and the Soroban RPC"
          onRetry={books.retry}
        />
      )}
      {books.phase === "error" && (
        <>
          <p role="alert">{books.error}</p>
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
          <p>Read from {books.value.source}.</p>
          {example ? (
            <details data-testid="books-more">
              <summary>The statement, spending by payee and the audit pack</summary>
              <Screen testid="statement" text={books.value.statement} />
              <LookAlikes pending={books.value.lookAlikes} />
              <Spending files={books.value.spending} treasury={address} />
              <AuditPackPart make={books.value.makeAuditPack} />
            </details>
          ) : (
            <>
              <Screen testid="statement" text={books.value.statement} />
              <LookAlikes pending={books.value.lookAlikes} />
              <Spending files={books.value.spending} treasury={address} />
              <AuditPackPart make={books.value.makeAuditPack} />
            </>
          )}
        </>
      )}
    </section>
  );
  // Every proposal the pool lists for the treasury, one line each: open ones first, then the executed and cancelled.
  const proposalsEl = (
    <Section title="Proposals" from="the pool" testid="proposals" load={list}>
      {(v) =>
        v.rows.length === 0 ? (
          <p>{v.empty}</p>
        ) : (
          <>
            <ul>
              {v.rows.map((r) => (
                <li key={r.id} data-testid="proposal-row">
                  {r.number === undefined ? "" : `#${r.number} `}
                  {r.sentence} ({r.status}) <Link href={`/proposal/${r.id}`}>{r.shortId}</Link>
                </li>
              ))}
            </ul>
            {v.cut && <p>More proposals exist than are listed here.</p>}
          </>
        )
      }
    </Section>
  );
  const openEl = (
    <Section title="Open proposals" from="the pool" testid="open-proposals" load={open}>
      {(v) =>
        v.rows.length === 0 ? (
          <p>{v.empty}</p>
        ) : (
          <>
            <ul>
              {v.rows.map((r) => (
                <li key={r.id}>
                  <Link href={`/proposal/${r.id}`}>{r.shortId}</Link> {r.status}, {r.chunks} chunk
                  {r.chunks === 1 ? "" : "s"}, created {r.createdAt}
                  {r.label ? `, label: ${r.label}` : ""}
                </li>
              ))}
            </ul>
            {v.cut && <p>More proposals are open than are shown here.</p>}
          </>
        )
      }
    </Section>
  );
  const attentionEl = (
    <Section title="Needs attention" testid="attention" load={attention}>
      {(text) => <Screen text={text} />}
    </Section>
  );
  const ordersEl = isClassic(address) ? null : (
    <Section title="Standing orders" from="the Soroban RPC" testid="orders" load={orders}>
      {(v) =>
        v === undefined ? null : (
          <>
            {v.rows.length === 0 ? (
              <p>{v.empty}</p>
            ) : (
              <>
                {v.sendRefusal && <p data-testid="orders-send-refusal">{v.sendRefusal}</p>}
                <ul>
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
    <Section title="Recent events" from="the pool" testid="events" load={events}>
      {(v) =>
        v.rows.length === 0 ? (
          <p>{v.empty}</p>
        ) : (
          <ul>
            {v.rows.map((e) => (
              <li key={e.seq}>
                {e.at}: {e.type}, {e.text}
              </li>
            ))}
          </ul>
        )
      }
    </Section>
  );
  return (
    <main data-state={settled ? "ready" : "loading"} data-books={books.phase}>
      <h1>Treasury {address}</h1>
      {made && (
        <p data-testid="treasury-creation-record">
          {creationLine(made)} (Kept in this browser as public data only.)
        </p>
      )}
      {example && <ExampleBanner address={address} />}
      {example && booksEl}
      {example && proposalsEl}
      <p>
        {example ? (
          <ExampleOff testid="propose-link" label="Propose a payout" address={address} />
        ) : (
          <Link href={`/propose/${address}`} data-testid="propose-link">
            Propose a payout
          </Link>
        )}
        {bootstrapHolder.phase === "ready" && bootstrapHolder.value !== undefined && (
          <>
            {" "}
            <small data-testid="propose-bootstrap-warning">
              {bootstrapPayoutWarning(bootstrapHolder.value)}
            </small>
          </>
        )}
      </p>
      <FundTreasury
        app={app}
        address={address}
        bootstrapHolder={bootstrapHolder.phase === "ready" ? bootstrapHolder.value : undefined}
      />
      {!example && attentionEl}
      {!example && openEl}
      {!example && proposalsEl}
      {!example && ordersEl}
      <Section title="Who can do what" from="the Soroban RPC" testid="authority" load={authority}>
        {(text) => (
          <>
            <Screen text={text} />
            {!isClassic(address) && (
              <p>
                {example ? (
                  <ExampleOff testid="govern-open" label="Change how many approvals a rule needs" />
                ) : (
                  <Link href={`/govern/${address}`} data-testid="govern-open">
                    Change how many approvals a rule needs
                  </Link>
                )}
              </p>
            )}
          </>
        )}
      </Section>
      <Section title="Rent" from="the Soroban RPC" testid="health" load={health}>
        {(text) => (
          <>
            <Screen text={text} />
            {!isClassic(address) && (
              <p>
                <Link href={`/rent/${address}`} data-testid="rent-open">
                  Extend or restore rent
                </Link>
              </p>
            )}
          </>
        )}
      </Section>
      {!example && <DrillSection app={app} address={address} reads={reads} />}
      {!example && booksEl}
      <CommandNote>
        keys kept on your machine (<code>carried key</code>), classic multisig treasuries (
        <code>carried treasury create classic</code>, <code>carried govern classic</code>), runs
        that wait for approvals (<code>carried run</code>), watching events (
        <code>carried watch</code>), webhooks (<code>carried webhook add</code>), a CSV statement (
        <code>carried books export</code>), and a list of treasuries on this machine (
        <code>carried treasury list</code>).
      </CommandNote>
      {!example && eventsEl}
      {example && (
        <details
          data-testid="example-more"
          open={new URLSearchParams(window.location.search).get("step") === "orders"}
        >
          <summary>
            More about this treasury: open proposals, what needs attention, standing orders, the
            signer-loss drill and recent events
          </summary>
          {openEl}
          {attentionEl}
          {ordersEl}
          <DrillSection app={app} address={address} reads={reads} />
          {eventsEl}
        </details>
      )}
    </main>
  );
}
