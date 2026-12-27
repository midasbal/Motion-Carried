import assert from "node:assert/strict";
import {
  chmodSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Keypair } from "@stellar/stellar-sdk";
import {
  describeKey,
  KeystoreError,
  keysDirectory,
  listKeys,
  MINIMUM_COST,
  openKey,
  removeKey,
  saveKey,
} from "./keystore.js";

const COST = MINIMUM_COST;
const PASS = "correct horse battery staple";
const fresh = (): string => join(mkdtempSync(join(tmpdir(), "carried-keys-")), "keys");
const clean = (dir: string): void => rmSync(join(dir, ".."), { recursive: true, force: true });

test("a key is sealed, stored closed to others, and opens with its passphrase only", async () => {
  const dir = fresh();
  try {
    const kp = Keypair.random();
    const info = await saveKey(dir, "alice", kp, PASS, 1000, { cost: COST });
    assert.equal(info.publicKey, kp.publicKey());
    assert.equal(statSync(dir).mode & 0o777, 0o700);
    assert.equal(statSync(join(dir, "alice.key")).mode & 0o777, 0o600);
    const text = readFileSync(join(dir, "alice.key"), "utf8");
    assert.ok(!text.includes(kp.secret()), "the secret key text is not in the file");
    assert.ok(!text.includes(Buffer.from(kp.rawSecretKey()).toString("hex")), "nor its raw bytes");
    assert.ok(!text.includes(PASS));
    const back = await openKey(dir, "alice", PASS);
    assert.equal(back.publicKey(), kp.publicKey());
    assert.equal(back.secret(), kp.secret());
    await assert.rejects(() => openKey(dir, "alice", "wrong passphrase"), /Wrong passphrase/);
    assert.deepEqual(
      listKeys(dir).map((k) => k.name),
      ["alice"],
    );
    assert.equal(describeKey(dir, "alice").publicKey, kp.publicKey());
  } finally {
    clean(dir);
  }
});

test("a changed file, a relabelled file and a weakened cost are all refused", async () => {
  const dir = fresh();
  try {
    await saveKey(dir, "a", Keypair.random(), PASS, 1, { cost: COST });
    const path = join(dir, "a.key");
    const original = readFileSync(path, "utf8");
    const edit = (
      f: (j: { ciphertext: string; publicKey: string; kdf: { N: number } }) => void,
    ): void => {
      const j = JSON.parse(original);
      f(j);
      writeFileSync(path, JSON.stringify(j), { mode: 0o600 });
    };
    edit((j) => {
      // The last two characters must really change: they are random, and "00" is one of the values
      // they can already have.
      const tail = j.ciphertext.slice(-2) === "00" ? "11" : "00";
      j.ciphertext = `${j.ciphertext.slice(0, -2)}${tail}`;
    });
    await assert.rejects(
      () => openKey(dir, "a", PASS),
      /Wrong passphrase, or the key file was changed/,
    );
    edit((j) => {
      j.publicKey = Keypair.random().publicKey();
    });
    await assert.rejects(() => openKey(dir, "a", PASS), KeystoreError);
    edit((j) => {
      j.kdf.N = 2 ** 10;
    });
    await assert.rejects(() => openKey(dir, "a", PASS), /outside what is accepted/);
    writeFileSync(path, original, { mode: 0o600 });
    assert.ok(await openKey(dir, "a", PASS));
  } finally {
    clean(dir);
  }
});

test("loose permissions, links, duplicates, short passphrases and odd names are refused", async () => {
  const dir = fresh();
  try {
    await assert.rejects(
      () => saveKey(dir, "../x", Keypair.random(), PASS, 1, { cost: COST }),
      /not a usable key name/,
    );
    await assert.rejects(
      () => saveKey(dir, "x", Keypair.random(), "short", 1, { cost: COST }),
      /at least 8/,
    );
    await saveKey(dir, "x", Keypair.random(), PASS, 1, { cost: COST });
    await assert.rejects(
      () => saveKey(dir, "x", Keypair.random(), PASS, 1, { cost: COST }),
      /already exists/,
    );
    chmodSync(join(dir, "x.key"), 0o644);
    await assert.rejects(() => openKey(dir, "x", PASS), /can be read by other users/);
    chmodSync(join(dir, "x.key"), 0o600);
    chmodSync(dir, 0o755);
    await assert.rejects(() => openKey(dir, "x", PASS), /can be read by other users/);
    assert.throws(() => listKeys(dir), /can be read by other users/);
    chmodSync(dir, 0o700);
    symlinkSync(join(dir, "x.key"), join(dir, "link.key"));
    await assert.rejects(() => openKey(dir, "link", PASS), /regular file/);
    assert.throws(() => removeKey(dir, "nope"), /no key named/);
    removeKey(dir, "x");
    assert.throws(() => describeKey(dir, "x"), /no key named/);
  } finally {
    clean(dir);
  }
});

test("the keystore directory comes from the flag, then the variable, then the user's config directory", () => {
  assert.equal(keysDirectory("/a"), "/a");
  assert.equal(keysDirectory(undefined, { CARRIED_KEYS_DIR: "/b" }), "/b");
  assert.equal(keysDirectory(undefined, { XDG_CONFIG_HOME: "/c" }), "/c/motion-carried/keys");
});
