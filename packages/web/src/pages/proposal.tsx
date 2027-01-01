import { type ReactNode, useEffect, useRef, useState } from "react";
import { announceGuide } from "../data/guide.js";
import { type LaterStatus, loadProposal, statusShown } from "../data/proposal.js";
import { BAD_ID_TEXT, isProposalId } from "../data/proposal-words.js";
import {
  ButtonLink,
  EmptyState,
  Page,
  PageHead,
  Placeholder,
  TextLink,
  useToast,
} from "../design/kit/index.js";
import { ProposalBody } from "./proposal-view.js";
import type { PageProps } from "./props.js";
import { useAsync } from "./use-async.js";
import { Retry, StillWaiting } from "./waiting.js";

/** Whether the part of the page with this test id is out of the window: a result there lands where nobody is looking. */
function outOfView(testid: string): boolean {
  const box = document.querySelector(`[data-testid="${testid}"]`)?.getBoundingClientRect();
  return box === undefined || box.bottom < 0 || box.top > window.innerHeight;
}

/** The pool's sentence with the name of the tokens page turned into the link to it; the words stay. */
function linked(message: string): ReactNode {
  const name = "Private treasuries page";
  const at = message.indexOf(name);
  if (at < 0) return message;
  return (
    <>
      {message.slice(0, at)}
      <TextLink href="/tokens">{name}</TextLink>
      {message.slice(at + name.length)}
    </>
  );
}

export function ProposalPageView({ app, params }: PageProps) {
  const id = params.id ?? "";
  const valid = isProposalId(id);
  const load = useAsync(`proposal:${id}`, () =>
    valid
      ? loadProposal(app, id)
      : Promise.resolve({ found: false as const, message: BAD_ID_TEXT }),
  );
  const [later, setLater] = useState<LaterStatus | undefined>();
  const toast = useToast();
  const shown = load.phase === "ready" && load.value.found ? load.value.page : undefined;
  // A payout carried out from this page lands seconds after the press: the person may be elsewhere.
  const acted = useRef(false);
  const before = useRef<string | undefined>(undefined);
  const nowStatus = shown === undefined ? undefined : statusShown(shown, later);
  const purpose = shown?.purpose;
  useEffect(() => {
    if (nowStatus === undefined) return;
    if (acted.current && nowStatus === "executed" && before.current !== "executed") {
      toast({
        tone: "success",
        title: purpose === "governance" ? "The change was made" : "Paid",
        text: "See it on Stellar's record and in the treasury's books.",
      });
    }
    before.current = nowStatus;
  }, [nowStatus, purpose, toast]);

  if (load.phase === "ready" && load.value.found) {
    return (
      <ProposalBody
        page={load.value.page}
        state={load.phase}
        signing={{
          app,
          ...(later === undefined ? {} : { later }),
          onChanged: (status) => {
            acted.current = true;
            if (status !== undefined && shown !== undefined) {
              setLater({ status, on: shown });
              if (outOfView("approve")) {
                toast({
                  tone: "success",
                  title: "Your approval was added",
                  text:
                    status === "ready"
                      ? "Next: it has every approval, so anyone may carry it out."
                      : "Next: the other signers approve it.",
                });
              }
            }
            load.reload();
            announceGuide();
          },
        }}
      />
    );
  }
  const missing = load.phase === "ready" && !load.value.found;
  return (
    <Page
      state={load.phase}
      head={
        <PageHead
          label="Payout"
          title={valid ? "Looking for a proposal" : "That is not a proposal id"}
          lead={
            missing
              ? "No proposal was found for this id."
              : valid
                ? "The pool holds each proposal by its fingerprint; this device checks what it sends back."
                : "A proposal is named by its fingerprint."
          }
          status={
            load.phase === "loading"
              ? "Reading"
              : load.phase === "error"
                ? "Could not read"
                : "Not found"
          }
          tone={load.phase === "loading" ? "info" : "error"}
        />
      }
    >
      {load.phase === "loading" && (
        <>
          <Placeholder label="Reading the proposal from the pool" lines={4} />
          <StillWaiting active what="the proposal from the pool" onRetry={load.retry} />
        </>
      )}
      {load.phase === "error" && (
        <>
          <p role="alert">{load.error.replace(/ Try again\.$/, "")}</p>
          <p>
            <Retry onRetry={load.retry} />
          </p>
        </>
      )}
      {missing && (
        <EmptyState
          testId="proposal-missing"
          title={valid ? "No proposal has this id" : "Nothing to look up"}
          action={
            <>
              <ButtonLink href="/verify">Check a proposal on Verify</ButtonLink>{" "}
              <TextLink href="/tokens">Private treasuries</TextLink>
            </>
          }
        >
          <p role="alert">
            {load.value.found ? "" : valid ? linked(load.value.message) : BAD_ID_TEXT}
          </p>
        </EmptyState>
      )}
    </Page>
  );
}
