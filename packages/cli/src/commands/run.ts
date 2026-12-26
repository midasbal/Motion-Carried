import {
  decodesOf,
  feePayerProblem,
  governanceReasons,
  PROPOSAL_ID_PATTERN,
  type Proposal,
  type ProposalView,
  parseBaseFee,
  statusWords,
  TERMINAL,
  whyText,
} from "@motion-carried/core";
import { UsageError } from "../args.js";
import type { Ctx } from "../context.js";
import { fetchProposal } from "../private-hint.js";
import { loadSigner } from "../secrets.js";
import type { Command } from "./command.js";
import { execute, executeProposal } from "./execute.js";
import { emit, screenOf, showAndConfirm } from "./shared.js";

export const DEFAULT_WAIT_SECONDS = 600;
export const MAX_WAIT_SECONDS = 86_400;

/** Everything about a decode that a person weighed when they confirmed it. */
export function findingsOf(view: ProposalView, stateFailed: boolean): string[] {
  const decodes = decodesOf(view);
  return [
    ...new Set([
      ...governanceReasons(decodes),
      ...decodes.flatMap((d) => d.warnings.map((w) => `${w.severity} warning: ${w.code}`)),
      ...(view.revalidation?.findings ?? [])
        .filter((f) => f.severity === "warning")
        .map((f) => `warning: ${f.code}`),
      ...(stateFailed ? ["the treasury's live state could not be read"] : []),
    ]),
  ];
}

export type Look = { readonly done: string } | { readonly ready: true } | { readonly why: string };

export interface Wait {
  /** One look at the proposal and the chain. A throw is a failed look: the wait goes on. */
  readonly look: () => Promise<Look>;
  readonly now: () => number;
  readonly pause: (ms: number) => Promise<void>;
  readonly seconds: number;
  readonly every: number;
  /** Told each new reason once. */
  readonly report: (why: string) => void;
}

export type Waited =
  | { readonly outcome: "ready" }
  | { readonly outcome: "done"; readonly status: string }
  | { readonly outcome: "timeout"; readonly why: string };

/** Look, then pause, until the proposal is ready, is finished some other way, or the time is up. */
export async function waitUntilReady(w: Wait): Promise<Waited> {
  const deadline = w.now() + w.seconds;
  let said = "";
  for (;;) {
    let why: string;
    try {
      const seen = await w.look();
      if ("ready" in seen) return { outcome: "ready" };
      if ("done" in seen) return { outcome: "done", status: seen.done };
      why = seen.why;
    } catch (e) {
      why = `it could not be read (${whyText(e)})`;
    }
    if (why !== said) w.report(why);
    said = why;
    const left = deadline - w.now();
    if (left <= 0) return { outcome: "timeout", why };
    await w.pause(Math.min(w.every, left) * 1000);
  }
}

function secondsOption(value: unknown, name: string, fallback: number, least: number): number {
  if (value === undefined) return fallback;
  const n = Number(value);
  if (!Number.isInteger(n) || n < least || n > MAX_WAIT_SECONDS) {
    throw new UsageError(
      `${name} is a whole number of seconds from ${least} to ${MAX_WAIT_SECONDS}.`,
    );
  }
  return n;
}

async function lookAt(ctx: Ctx, id: string, nextOnly: boolean): Promise<Look> {
  const p: Proposal = (await ctx.client(true).fetch(id)).proposal;
  if (TERMINAL.includes(p.status)) return { done: p.status };
  const { view } = await screenOf(ctx, p);
  const state = view.revalidation;
  if (!state) return { why: "the treasury could not be read from the chain" };
  if (state.expired) return { done: "expired" };
  if (state.invalid) return { done: "invalidated" };
  if (!nextOnly && state.ready) return { ready: true };
  const open = p.chunks.find((c) => c.state !== "executed");
  if (!open) return { done: "executed" };
  const chunk = state.chunks[open.index];
  if (nextOnly && chunk?.ready && !chunk.waitingForEarlier && !state.held) return { ready: true };
  const blocks = [...state.findings, ...state.chunks.flatMap((c) => c.findings)].filter(
    (f) => f.severity === "block",
  );
  const unmet = state.chunks
    .flatMap((c) => c.rules.map((r) => ({ chunk: c.index + 1, ...r })))
    .filter((r) => !r.met)
    .map((r) => `chunk ${r.chunk} has ${r.counted} of ${r.required ?? "?"} approvals`);
  const why = [...new Set([...unmet, ...blocks.map((f) => f.message)])].join("; ");
  return { why: why === "" ? "it is not ready yet" : why };
}

export const run: Command = {
  name: "run",
  summary: "Wait until a proposal has its approvals, then execute it, as confirmed beforehand",
  usage: "carried run <proposal-id> --when-ready --key NAME [--timeout SECONDS]",
  description: [
    "carried execute, later: it shows the proposal and asks first, as execute does (the short id typed, or --expect ID), and opens the keys, so nothing is asked after you leave. Then it waits, looking at the pool and the chain every few seconds, until the approvals are in and every chunk can run (--next: the next chunk), and runs it with execute's own checks. It runs only the proposal you named and confirmed.",
    `The wait is bounded: --timeout seconds (${DEFAULT_WAIT_SECONDS} by default, at most ${MAX_WAIT_SECONDS}). It stops without sending when the time is up, when the proposal expires or becomes invalid, or when the decode shows a finding that was not there when you confirmed. It says how it ended: exit status 0 when the proposal is executed, 1 otherwise. It waits on this machine, so the machine has to stay on.`,
  ].join("\n\n"),
  positionals: [{ name: "proposal", help: "proposal id" }],
  options: {
    "when-ready": { type: "boolean", help: "wait for the approvals, then execute (required)" },
    timeout: {
      type: "string",
      value: "SECONDS",
      help: `how long to wait at most (default ${DEFAULT_WAIT_SECONDS})`,
    },
    every: { type: "string", value: "SECONDS", help: "how often to look (default 10)" },
    ...execute.options,
  },
  examples: [
    "carried run 3f9a...e1c0 --when-ready --key ops",
    "carried run 3f9a...e1c0 --when-ready --key ops --timeout 3600 --expect 3f9a1b2c3d4e",
  ],
  async run(args, ctx) {
    const id = args.positionals[0];
    if (!id || !PROPOSAL_ID_PATTERN.test(id))
      throw new UsageError("Give the proposal id (64 hex characters).");
    if (args.options["when-ready"] !== true) {
      throw new UsageError(
        "carried run needs --when-ready. To execute a proposal that is ready now, use carried execute.",
      );
    }
    const seconds = secondsOption(args.options.timeout, "--timeout", DEFAULT_WAIT_SECONDS, 0);
    const every = secondsOption(args.options.every, "--every", 10, 2);
    const nextOnly = args.options.next === true;
    const p = (await fetchProposal(ctx, ctx.client(true), id)).proposal;
    if (TERMINAL.includes(p.status)) {
      emit(ctx, `The proposal is already ${statusWords(p)}. Nothing was sent.`, {
        outcome: "done",
        status: p.status,
      });
      return p.status === "executed" ? 0 : 1;
    }
    const view = await showAndConfirm(
      ctx,
      p,
      {
        verb: "execute",
        question: `Wait until proposal ${id.slice(0, 12)} has its approvals, then send its transactions to the ${ctx.network.name}?`,
        alwaysGovernance: true,
        reasons: ["execute sends transactions that move funds"],
      },
      args.options,
    );
    const confirmed = new Set(findingsOf(view, view.revalidation === undefined));
    // Keys are opened now, while the person is here; a wrong passphrase must not wait for hours.
    const keyName = args.options["fee-payer"] as string | undefined;
    const opened = new Map<string, Awaited<ReturnType<typeof loadSigner>>>();
    const load: typeof loadSigner = async (o, network, io) => {
      const name = o["key-stdin"] ? "stdin" : String(o.key);
      const held = opened.get(name) ?? (await loadSigner(o, network, io));
      opened.set(name, held);
      return held;
    };
    const needsKey = p.kind === "smart" || args.options["no-bump"] !== true;
    if (needsKey) {
      const signer = await load(
        p.kind === "classic" && keyName
          ? { ...args.options, key: keyName, "key-stdin": false }
          : args.options,
        ctx.network,
        ctx.io,
      );
      if (p.kind === "classic") {
        const fee = args.options.fee as string | undefined;
        const problem = await feePayerProblem(
          ctx.horizon(),
          ctx.network,
          p,
          signer.keypair.publicKey(),
          fee === undefined ? undefined : parseBaseFee(fee),
        );
        if (problem) throw new UsageError(problem);
      }
    }
    ctx.io.err(`Waiting at most ${seconds} s for proposal ${id.slice(0, 12)} to be ready.\n`);
    const waited = await waitUntilReady({
      look: () => lookAt(ctx, id, nextOnly),
      now: ctx.now,
      pause: ctx.pause,
      seconds,
      every,
      report: (why) => ctx.io.err(`Not ready: ${why}\n`),
    });
    if (waited.outcome === "done") {
      emit(ctx, `The proposal is ${statusWords(waited)}. This command sent nothing.`, {
        outcome: "done",
        status: waited.status,
      });
      return waited.status === "executed" ? 0 : 1;
    }
    if (waited.outcome === "timeout") {
      emit(ctx, `Not ready after ${seconds} s: ${waited.why}. Nothing was sent.`, {
        outcome: "timeout",
        why: waited.why,
      });
      return 1;
    }
    ctx.io.err("Ready.\n");
    return executeProposal(args, ctx, {
      load,
      confirm: async (at, now) => {
        const { view: fresh, stateFailed } = await screenOf(at, now);
        const added = findingsOf(fresh, stateFailed).filter((f) => !confirmed.has(f));
        if (added.length > 0) {
          throw new Error(
            `Nothing was sent: since you confirmed, the proposal shows ${added.join("; ")}. Run the command again to read the new decode.`,
          );
        }
        return fresh;
      },
    });
  },
};
