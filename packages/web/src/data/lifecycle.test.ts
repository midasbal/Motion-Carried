import assert from "node:assert/strict";
import { test } from "node:test";
import {
  type ConfirmationPlan,
  cancelMessage,
  ownApprovalOf,
  type Proposal,
  signAction,
  toHex,
  withdrawMessage,
} from "@motion-carried/core";
import {
  type Actor,
  defaultActor,
  type LifecycleView,
  NO_SIGNER_HERE,
  offersFor,
  prepareAction,
  proveAction,
  sendAction,
} from "./lifecycle.js";
import { classicTreasury, fakePool, testApp } from "./test-support.js";

const plan = {
  kind: "yes",
  token: "x",
  reasons: [],
  warnings: [],
  firstPayees: [],
} as unknown as ConfirmationPlan;

function setup() {
  const { proposal, signers } = classicTreasury();
  const [alice] = signers;
  const actor: Actor = {
    signer: { kind: "g-key", address: alice?.publicKey() as string },
    label: "alice",
    approval: alice?.publicKey() as string,
    why: "signer",
    heldHere: false,
  };
  const view: LifecycleView = { proposal, actors: [actor], plan, facts: [] };
  return { proposal, alice: alice as NonNullable<typeof alice>, actor, view };
}

test("the message to sign is the one the command line signs, with the time fixed when the page prepared it", () => {
  const { proposal, alice, actor, view } = setup();
  const app = testApp(fakePool({}));
  const target = {
    id: proposal.id,
    network: proposal.network,
    treasury: proposal.treasury,
    at: 1000,
  };
  const cancel = prepareAction(app, view, "cancel", actor, "  not needed  ");
  assert.equal(cancel.message, cancelMessage(target));
  assert.equal(cancel.reason, "not needed");
  assert.equal(prepareAction(app, view, "cancel", actor, "   ").reason, undefined);
  assert.equal(prepareAction(app, view, "withdraw", actor).message, withdrawMessage(target));
  // the proof the command line makes for the same message is the one the page's paste path accepts
  assert.equal(signAction("cancel", target, alice).publicKey, alice.publicKey());
});

test("a withdrawal needs an approval of that signer on the proposal", () => {
  const { view, actor } = setup();
  const app = testApp(fakePool({}));
  const { approval: _gone, ...without } = actor;
  assert.throws(() => prepareAction(app, view, "withdraw", without), /nothing to withdraw/);
  assert.doesNotThrow(() => prepareAction(app, view, "cancel", without));
});

test("a pasted signature is checked here: the right key's passes, another's is refused before the pool is asked", async () => {
  const { proposal, alice, actor, view } = setup();
  const app = testApp(fakePool({}));
  const action = prepareAction(app, view, "cancel", actor);
  const target = {
    id: proposal.id,
    network: proposal.network,
    treasury: proposal.treasury,
    at: action.at,
  };
  const good = signAction("cancel", target, alice);
  const proof = await proveAction(app, action, { kind: "paste", signature: good.signature });
  assert.deepEqual(proof, good);
  const other = classicTreasury().signers[0];
  const bad = signAction("cancel", target, other as NonNullable<typeof other>);
  await assert.rejects(
    proveAction(app, action, { kind: "paste", signature: bad.signature }),
    /proof does not hold/,
  );
  // a withdraw signature is not a cancel signature
  const swapped = signAction("withdraw", target, alice);
  await assert.rejects(
    proveAction(app, action, { kind: "paste", signature: swapped.signature }),
    /proof does not hold/,
  );
  await assert.rejects(proveAction(app, action, { kind: "paste", signature: "AAAA" }), /64 bytes/);
});

test("a passkey cannot be asked for a G key's action, and a wallet not for a passkey's", async () => {
  const { actor, view } = setup();
  const app = testApp(fakePool({}));
  const action = prepareAction(app, view, "cancel", actor);
  await assert.rejects(
    proveAction(app, action, { kind: "passkey", kit: {} as never }),
    /not a passkey/,
  );
  const passkeyActor: Actor = {
    ...actor,
    signer: {
      kind: "passkey",
      passkey: { verifier: "C", keyDataHex: "00", credentialId: new Uint8Array(1) } as never,
    },
  };
  const pAction = prepareAction(app, { ...view, actors: [passkeyActor] }, "cancel", passkeyActor);
  await assert.rejects(
    proveAction(app, pAction, { kind: "wallet", kit: {} as never }),
    /is a passkey/,
  );
});

test("the pool is asked as the command line asks it: cancel with the reason, withdraw with the stored signer, and the state after is said", async () => {
  const { proposal, alice, actor, view } = setup();
  const seen: unknown[][] = [];
  const reply = (status: string, approvals: number) =>
    ({
      proposal: {
        ...proposal,
        status,
        approvals: proposal.approvals.slice(0, approvals),
        // The pool's record of a cancellation: the ending carries the code the wording reads.
        history:
          status === "invalidated"
            ? [
                {
                  at: 1,
                  from: "collecting",
                  to: "invalidated",
                  event: "cancel",
                  note: "x",
                  code: "cancelled",
                },
              ]
            : proposal.history,
      },
    }) as never;
  const base = testApp(fakePool({}));
  const app = {
    ...base,
    client: () =>
      ({
        cancel: async (...a: unknown[]) => {
          seen.push(["cancel", ...a]);
          return reply("invalidated", 0);
        },
        withdraw: async (...a: unknown[]) => {
          seen.push(["withdraw", ...a]);
          return reply("collecting", 0);
        },
      }) as never,
  };
  const target = {
    id: proposal.id,
    network: proposal.network,
    treasury: proposal.treasury,
    at: 1000,
  };
  const cancel = prepareAction(app, view, "cancel", actor, "wrong amount");
  const said = await sendAction(app, cancel, signAction("cancel", target, alice));
  assert.equal(seen[0]?.[0], "cancel");
  assert.equal(seen[0]?.[1], proposal.id);
  assert.equal(seen[0]?.[3], 1000);
  assert.equal(seen[0]?.[4], "wrong amount");
  assert.match(
    said.text,
    /^The proposal is invalidated \(cancelled\)\. Approvals already shared stay valid until they expire\.$/,
  );
  const withdraw = prepareAction(app, view, "withdraw", actor);
  const gone = await sendAction(app, withdraw, signAction("withdraw", target, alice));
  assert.equal(seen[1]?.[0], "withdraw");
  assert.equal(seen[1]?.[2], alice.publicKey());
  assert.match(gone.text, /withdrawn\. The proposal is collecting with 0 approvals in the pool\./);
  assert.equal(toHex(new Uint8Array([1])), "01");
});

test("which approval is a G key's own is read from the stored approvals, as the command line reads it", () => {
  const { proposal } = classicTreasury();
  const empty: Proposal = { ...proposal, approvals: [] };
  assert.equal(ownApprovalOf(empty, { kind: "g-key", address: proposal.creator }), undefined);
});

test("the section starts on a signer this browser holds, never on a key it cannot act for, and says plainly when it holds none", () => {
  const base = setup().actor;
  const gKey: Actor = { ...base, label: "setup key", heldHere: false, why: "creator" };
  const here: Actor = {
    ...base,
    label: "passkey 38a4cc2d",
    signer: { kind: "passkey", passkey: { verifier: "C", keyDataHex: "00" } as never },
    heldHere: true,
  };
  const away: Actor = { ...here, label: "passkey 11111111", heldHere: false };
  // the setup key is listed first and is not the default
  assert.equal(defaultActor([gKey, away, here]), 2);
  assert.equal(defaultActor([gKey, away]), -1);
  assert.deepEqual(offersFor(here), { passkey: true, elsewhere: false, why: "" });
  const notHere = offersFor(away);
  assert.equal(notHere.passkey, false);
  assert.equal(notHere.elsewhere, false);
  assert.match(notHere.why, /does not hold passkey 11111111, so it cannot sign for it/);
  assert.equal(offersFor(gKey).passkey, false);
  assert.match(NO_SIGNER_HERE, /holds no signer of this treasury/);
});
