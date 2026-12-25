import assert from "node:assert/strict";
import { test } from "node:test";
import { Keypair } from "@stellar/stellar-sdk";
import { call, setup, signed } from "./test-support/testkit.js";

test("an address that keeps sending keys that are not signers is stopped before the pool reads the network for it again", async () => {
  const { world, pool, clock } = setup({ strangerProofsPerIpPerMinute: 3 });
  const [a] = world.keys as [Keypair];
  const { proposal, draft } = world.smartDraft();
  await call(pool, "POST", "/v1/proposals", { draft, proof: world.proof(proposal, a) });
  const id = { id: proposal.id, network: "testnet" as const, treasury: proposal.treasury };
  const cancel = `/v1/proposals/${proposal.id}/cancel`;

  let reads = 0;
  const realState = world.chain.state.bind(world.chain);
  world.chain.state = async (...args) => {
    reads += 1;
    return realState(...args);
  };
  const stranger = (): ReturnType<typeof call> =>
    call(pool, "POST", cancel, signed("cancel", id, Keypair.random()));

  for (let i = 0; i < 3; i++) assert.equal((await stranger()).json.error.code, "not_a_signer");
  assert.equal(reads, 3);
  const stopped = await stranger();
  assert.equal(stopped.status, 429, JSON.stringify(stopped.json));
  assert.equal(stopped.json.error.code, "rate_limited");
  assert.equal(reads, 3, "no read was spent on the fourth");

  // A signer from the same address is stopped too until the minute ends, and works afterwards.
  assert.equal((await call(pool, "POST", cancel, signed("cancel", id, a))).status, 429);
  clock.t += 61;
  const ok = await call(pool, "POST", cancel, signed("cancel", id, a, clock.t));
  assert.equal(ok.status, 200, JSON.stringify(ok.json));
});

test("signers who are who they say never meet the limit", async () => {
  const { world, pool } = setup({ strangerProofsPerIpPerMinute: 1 });
  const [a, b] = world.keys as [Keypair, Keypair];
  const { proposal, draft } = world.smartDraft();
  await call(pool, "POST", "/v1/proposals", { draft, proof: world.proof(proposal, a) });
  for (let i = 0; i < 5; i++) {
    const r = await call(pool, "POST", `/v1/proposals/${proposal.id}/approvals`, {
      session: world.smartSession(proposal, i % 2 === 0 ? a : b),
    });
    assert.notEqual(r.status, 429);
  }
});
