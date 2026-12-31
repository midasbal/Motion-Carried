/**
 * The bytes of the reference payout, recorded into the build so the hero can draw them without
 * asking anyone. They are the reference treasury's real transfer of 1.2345678 XLM, proposal
 * 00188b1a...5c0cd2, as its audit pack under public/reference holds it: the three arguments of the
 * transfer call, the preimage the passkeys signed (its digest is the one in `DIGEST`), and what the
 * two approving passkeys answered with (their signatures and public keys). `bytes.test.ts` reads the
 * pack and fails if any of this differs from it, or if the sentence is not what these bytes say.
 */

/** The proposal these bytes belong to. */
export const HERO_PROPOSAL = "00188b1a0f6afad7783ba359d4b457d2dcfcab47526c68be3527e2a5ff5c0cd2";

/** What the bytes say, in the decode's own words (the listing form, which abbreviates the payee). */
export const HERO_SENTENCE = "Send 1.2345678 XLM to GD3DWQ...ECK4";

/**
 * The ending of the payee in the sentence, and the ending of the look-alike address the lying-pool
 * demo swaps in (the same address but for its last byte, so it reads alike). The film's third scene
 * shows one turn into the other. `design.test.ts` derives the look-alike the way the demo does.
 */
export const PAYEE_END = "ECK4";
export const LOOKALIKE_END = "GKCM";

/** What the check says when the stated call is not the one the entry authorizes: the core's own words. */
export const REFUSAL_REASON = "The stated call differs from what the entry authorizes";

/** The transfer call's arguments, each as XDR: from (the treasury), to (the payee), amount. */
export const CALL_FROM =
  "0000001200000001b8bb989e31c44ec8076a84bae69e1d6ad62df31f929dfe1ea7454b8fb881dd87";
export const CALL_TO =
  "000000120000000000000000f63b40e75896320d5b626e089111f1f28dbfe96ba9c7cabd01ef02c11ea2bb62";
export const CALL_AMOUNT = "0000000a00000000000000000000000000bc614e";

/** The preimage the passkeys signed, and its sha256. */
export const PREIMAGE =
  "0000001100000001000000030000000f000000076163636f756e74000000001200000001b8bb989e31c44ec8076a84bae69e1d6ad62df31f929dfe1ea7454b8fb881dd870000000f00000010636f6e746578745f72756c655f69647300000010000000010000000100000003000000020000000f000000117369676e61747572655f7061796c6f61640000000000000d00000020ca2f9933a3388bea7851c16e1577509d99a09484e8e4a7efd7dca0511b6045e6";
export const DIGEST = "3d5e5faa8a830e6893180bada2d0d1ef327bf3a79e1a465548b8a967ae0004a1";

/** The two approvals: each passkey's signature (as XDR) and its public key. */
export const APPROVALS: readonly { readonly signature: string; readonly key: string }[] = [
  {
    signature:
      "0000001100000001000000030000000f0000001261757468656e74696361746f725f6461746100000000000d000000250826e340727a7359131d4f3ee0eee896906977af2854a4e93854a29d0f08af7705000000080000000000000f0000000b636c69656e745f64617461000000000d000000927b2274797065223a22776562617574686e2e676574222c226368616c6c656e6765223a2250563566716f7144446d6954474175746f744452377a4a3738366565476b5a56534c69705a363441424b45222c226f726967696e223a2268747470733a2f2f6d6f74696f6e2d636172726965642e76657263656c2e617070222c2263726f73734f726967696e223a66616c73657d00000000000f000000097369676e61747572650000000000000d00000040e3761a931ea6a63c1220e59a7bb85785ef5b0619367034efcacafd1c091fb1b54f9dd918b0129c1bc873b6d7f4dd5674991b19b9c2fe5ece478ac933cd3bb5f4",
    key: "043e7f78267fa45884b9e62765fb0c1bf63182486507253b2f60e5c121a58ecb046396d67dda7b8672a148a5706dc3d69ca08871d0e92f091e094561419a6e21b7b579f796225ccf5014a541ca118cd68bd4f73dda2aeeec4fa98a6c963e93a303",
  },
  {
    signature:
      "0000001100000001000000030000000f0000001261757468656e74696361746f725f6461746100000000000d000000250826e340727a7359131d4f3ee0eee896906977af2854a4e93854a29d0f08af7705000000030000000000000f0000000b636c69656e745f64617461000000000d000000927b2274797065223a22776562617574686e2e676574222c226368616c6c656e6765223a2250563566716f7144446d6954474175746f744452377a4a3738366565476b5a56534c69705a363441424b45222c226f726967696e223a2268747470733a2f2f6d6f74696f6e2d636172726965642e76657263656c2e617070222c2263726f73734f726967696e223a66616c73657d00000000000f000000097369676e61747572650000000000000d000000407211150d30ba76d0d460cc0db4c3bd4e8f05f75e1c4e3c1bd4ee36154f2e142514f99f750fc7e542000436eee83d2047c21715637b16e19f3f4604abda718c93",
    key: "049b1a4c8ee757cdc7a4af7cff1175cd15e82bae6f624ecca44ef63297c00dcbc83dba44c2c569e42625ddcd728ce797c8bf23426441c9961bf745d6b1a14ec62bc835a616e2b9dbd5f4533ab70158da0fba257586309a1bb8de318c0f616bed51",
  },
];

/**
 * All of it, in the order a reader meets it: what the call says first, then what the passkeys
 * signed, then what they answered. 1222 bytes, so 9776 bits or 2444 hex digits.
 */
export function heroBytes(): Uint8Array {
  const hex = [
    CALL_FROM,
    CALL_TO,
    CALL_AMOUNT,
    PREIMAGE,
    DIGEST,
    ...APPROVALS.flatMap((a) => [a.signature, a.key]),
  ].join("");
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
}

/** The bytes the call itself is made of (its three arguments): the ones that carry the meaning of the sentence. */
export const CALL_BYTES = (CALL_FROM.length + CALL_TO.length + CALL_AMOUNT.length) / 2;
