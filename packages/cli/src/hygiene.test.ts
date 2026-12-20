import assert from "node:assert/strict";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  createClassicPayout,
  exportBundle,
  type Proposal,
  signProposer,
  TESTNET,
} from "@motion-carried/core";
import { Keypair } from "@stellar/stellar-sdk";
import { UsageError } from "./args.js";
import { createAtomically, replaceAtomically, writeOutput } from "./files.js";
import { currentSourceStamp } from "./independent.js";
import { type Io, processIo } from "./io.js";
import { KeystoreError, MINIMUM_COST, openKey, saveKey, scanKeys } from "./keystore.js";
import { run } from "./main.js";

const NOW = 1_800_000_000;
const PASS = "correct horse battery staple";
const scratch = <T>(fn: (dir: string) => Promise<T> | T): Promise<T> => {
  const dir = mkdtempSync(join(tmpdir(), "carried-hygiene-"));
  return Promise.resolve(fn(dir)).finally(() => rmSync(dir, { recursive: true, force: true }));
};

test("--key-stdin and --passphrase-stdin refuse to read a terminal, whose typing would echo", async () => {
  const io = processIo({ isTTY: true, async *[Symbol.asyncIterator]() {} });
  await assert.rejects(
    () => io.stdinLine(),
    (e: Error) =>
      e instanceof UsageError && /terminal/.test(e.message) && /prompts/.test(e.message),
  );
  const piped = processIo({
    isTTY: false,
    async *[Symbol.asyncIterator]() {
      yield Buffer.from("one\ntwo\n");
    },
  });
  assert.equal(await piped.stdinLine(), "one");
  assert.equal(await piped.stdinLine(), "two");
});

test("a piped line is read as soon as it arrives, and a line longer than any secret is refused", async () => {
  const held = processIo({
    isTTY: false,
    async *[Symbol.asyncIterator]() {
      yield Buffer.from("pass");
      yield Buffer.from("phrase1\nsecond\n");
      await new Promise(() => {});
    },
  });
  const within = <T>(p: Promise<T>): Promise<T> =>
    Promise.race([
      p,
      new Promise<never>((_, no) =>
        setTimeout(() => no(new Error("stdin was read to its end")), 500),
      ),
    ]);
  assert.equal(await within(held.stdinLine()), "passphrase1");
  assert.equal(await within(held.stdinLine()), "second");
  const long = processIo({
    isTTY: false,
    async *[Symbol.asyncIterator]() {
      yield Buffer.alloc(9000, "a");
      await new Promise(() => {});
    },
  });
  await assert.rejects(within(long.stdinLine()), /longer than any key or passphrase/);
  const ended = processIo({
    isTTY: false,
    async *[Symbol.asyncIterator]() {
      yield Buffer.from("last line, no newline");
    },
  });
  assert.equal(await ended.stdinLine(), "last line, no newline");
  await assert.rejects(ended.stdinLine(), /no more lines/);
});

test("an output file is created exclusively, mode 600, and never through a link", () =>
  scratch((dir) => {
    const path = join(dir, "out", "x.csv");
    writeOutput(path, "a,b\n");
    assert.equal(statSync(path).mode & 0o777, 0o600);
    assert.equal(readFileSync(path, "utf8"), "a,b\n");
    assert.throws(() => writeOutput(path, "again"), /already exists.*Nothing was overwritten/);
    assert.equal(readFileSync(path, "utf8"), "a,b\n", "the first file is untouched");
    // A link is never followed, whether it points at a real file or at nothing.
    const target = join(dir, "target.txt");
    writeFileSync(target, "precious");
    symlinkSync(target, join(dir, "link.csv"));
    symlinkSync(join(dir, "nowhere"), join(dir, "dangling.csv"));
    assert.throws(() => writeOutput(join(dir, "link.csv"), "x"), /already exists/);
    assert.throws(() => writeOutput(join(dir, "dangling.csv"), "x"), /already exists/);
    assert.equal(readFileSync(target, "utf8"), "precious");
    assert.ok(!existsSync(join(dir, "nowhere")));
  }));

test("carried sign will not overwrite or follow a link at its --out", () =>
  scratch(async (dir) => {
    const treasury = Keypair.random().publicKey();
    const creator = Keypair.random();
    const p: Proposal = createClassicPayout({
      account: treasury,
      creator: creator.publicKey(),
      accountSequence: "100",
      lines: [{ to: Keypair.random().publicKey(), amount: "1" }],
      networkPassphrase: TESTNET.passphrase,
      network: "testnet",
      now: NOW,
    });
    const file = join(dir, "p.json");
    writeFileSync(
      file,
      exportBundle(
        { proposal: p, proof: signProposer(p, creator), version: 1, serverTime: NOW },
        NOW,
      ),
    );
    const target = join(dir, "victim");
    writeFileSync(target, "precious");
    const out = join(dir, "sig.json");
    symlinkSync(target, out);
    const err: string[] = [];
    const io: Io = {
      out: () => {},
      err: (t) => void err.push(t),
      terminal: undefined,
      stdinLine: async () => Keypair.random().secret(),
    };
    const code = await run(
      ["sign", file, "--key-stdin", "--yes", "--out", out, "--digest-bin", "/none"],
      io,
    );
    assert.equal(code, 2);
    assert.match(err.join(""), /already exists/);
    assert.equal(readFileSync(target, "utf8"), "precious");
  }));

test("a store is replaced whole or not at all, and a new key file appears whole and is never replaced", () =>
  scratch((dir) => {
    const path = join(dir, "list.json");
    replaceAtomically(path, "one");
    replaceAtomically(path, "two");
    assert.equal(readFileSync(path, "utf8"), "two");
    assert.equal(statSync(path).mode & 0o777, 0o600);
    const fresh = join(dir, "k.key");
    createAtomically(fresh, "first");
    assert.throws(() => createAtomically(fresh, "second"), /EEXIST/);
    assert.equal(readFileSync(fresh, "utf8"), "first");
    assert.deepEqual(readdirSync(dir).sort(), ["k.key", "list.json"], "no temporary file is left");
  }));

function makeDir(dir: string): string {
  const keys = join(dir, "keys");
  mkdirSync(keys, { mode: 0o700 });
  chmodSync(keys, 0o700);
  return keys;
}

test("one malformed key file does not break the list: the others are listed and the broken one is named", () =>
  scratch(async (dir) => {
    const keys = makeDir(dir);
    const kp = Keypair.random();
    await saveKey(keys, "alice", kp, PASS, NOW, { cost: MINIMUM_COST });
    writeFileSync(join(keys, "broken.key"), "{ not json", { mode: 0o600 });
    writeFileSync(join(keys, "Bad Name.key"), "{}", { mode: 0o600 });
    const { keys: ok, broken } = scanKeys(keys);
    assert.deepEqual(
      ok.map((k) => k.name),
      ["alice"],
    );
    assert.deepEqual(broken.map((b) => b.file).sort(), ["Bad Name.key", "broken.key"]);
    assert.match(broken.find((b) => b.file === "broken.key")?.reason ?? "", /not a key file/);
    const out: string[] = [];
    const io: Io = {
      out: (t) => void out.push(t),
      err: () => {},
      terminal: undefined,
      stdinLine: async () => "",
    };
    assert.equal(await run(["key", "list", "--keys-dir", keys], io), 1);
    assert.match(out.join(""), /alice/);
    assert.match(out.join(""), /Could not read broken\.key/);
  }));

test("a key file whose cost is above what fits, or not a power of two, is refused in plain words", () =>
  scratch(async (dir) => {
    const keys = makeDir(dir);
    await saveKey(keys, "alice", Keypair.random(), PASS, NOW, { cost: MINIMUM_COST });
    const path = join(keys, "alice.key");
    const original = readFileSync(path, "utf8");
    for (const N of [2 ** 19, 2 ** 22, 20_000]) {
      const edited = JSON.parse(original) as { kdf: { N: number } };
      edited.kdf.N = N;
      writeFileSync(path, JSON.stringify(edited));
      await assert.rejects(
        () => openKey(keys, "alice", PASS),
        (e: Error) =>
          e instanceof KeystoreError &&
          new RegExp(`N = ${N}`).test(e.message) &&
          /power of two/.test(e.message) &&
          !/openssl|EVP|memory limit/i.test(e.message),
        `N = ${N}`,
      );
    }
    // A file that is JSON but not a key file is refused as one.
    writeFileSync(path, JSON.stringify({ format: "motion-carried-key", version: 1, kdf: null }));
    await assert.rejects(() => openKey(keys, "alice", PASS), KeystoreError);
  }));

/** A stand-in checker with the repository's stamp, that answers every request with one line. */
function liarChecker(dir: string, answer: string): string {
  const bin = join(dir, "digest-check");
  writeFileSync(
    bin,
    `#!/bin/sh\nwhile IFS= read -r line; do\n  if [ "$line" = version ]; then echo ${currentSourceStamp()}; else echo ${answer}; fi\ndone\n`,
  );
  chmodSync(bin, 0o755);
  return bin;
}

test("carried sign refuses when the independent check ran and failed, and writes no signature", () =>
  scratch(async (dir) => {
    const treasury = Keypair.random().publicKey();
    const creator = Keypair.random();
    const p = createClassicPayout({
      account: treasury,
      creator: creator.publicKey(),
      accountSequence: "100",
      lines: [{ to: Keypair.random().publicKey(), amount: "1" }],
      networkPassphrase: TESTNET.passphrase,
      network: "testnet",
      now: NOW,
    });
    const file = join(dir, "p.json");
    writeFileSync(
      file,
      exportBundle(
        { proposal: p, proof: signProposer(p, creator), version: 1, serverTime: NOW },
        NOW,
      ),
    );
    const out = join(dir, "sig.json");
    const err: string[] = [];
    const io: Io = {
      out: () => {},
      err: (t) => void err.push(t),
      terminal: undefined,
      stdinLine: async () => Keypair.random().secret(),
    };
    const bin = liarChecker(dir, "cd".repeat(32));
    const code = await run(
      ["sign", file, "--key-stdin", "--yes", "--out", out, "--digest-bin", bin],
      io,
    );
    assert.equal(code, 2);
    assert.match(err.join(""), /MISMATCH/);
    assert.match(err.join(""), /independent check disagrees.*Nothing was signed/s);
    assert.ok(!existsSync(out), "no signature file was written");
    // The same file with no checker built still signs, unless the check is required.
    const none = await run(
      [
        "sign",
        file,
        "--key-stdin",
        "--yes",
        "--out",
        out,
        "--digest-bin",
        "/none",
        "--require-independent",
      ],
      { ...io, stdinLine: async () => Keypair.random().secret() },
    );
    assert.equal(none, 2);
    assert.ok(!existsSync(out));
  }));

test("carried sign asks a first-time payee's last 8 characters, and a wrong answer signs nothing", () =>
  scratch(async (dir) => {
    const treasury = Keypair.random().publicKey();
    const creator = Keypair.random();
    const payee = Keypair.random().publicKey();
    const p = createClassicPayout({
      account: treasury,
      creator: creator.publicKey(),
      accountSequence: "100",
      lines: [{ to: payee, amount: "1" }],
      networkPassphrase: TESTNET.passphrase,
      network: "testnet",
      now: NOW,
    });
    const file = join(dir, "p.json");
    writeFileSync(
      file,
      exportBundle(
        { proposal: p, proof: signProposer(p, creator), version: 1, serverTime: NOW },
        NOW,
      ),
    );
    const before = process.env.CARRIED_PAYEES_DIR;
    process.env.CARRIED_PAYEES_DIR = join(dir, "payees");
    try {
      const attempt = async (
        answers: string[],
        out: string,
      ): Promise<{ code: number; asked: string[] }> => {
        const asked: string[] = [];
        const io: Io = {
          out: () => {},
          err: () => {},
          terminal: {
            async ask(prompt) {
              asked.push(prompt);
              return answers.shift() ?? "";
            },
          },
          stdinLine: async () => Keypair.random().secret(),
        };
        const code = await run(
          ["sign", file, "--key-stdin", "--out", out, "--digest-bin", "/none"],
          io,
        );
        return { code, asked };
      };
      const wrong = await attempt(["y", "WRONG123"], join(dir, "a.sig.json"));
      assert.equal(wrong.code, 1);
      assert.ok(!existsSync(join(dir, "a.sig.json")), "nothing was signed");
      assert.ok(wrong.asked[1]?.includes(payee), "the whole address was shown");
      const right = await attempt(["y", payee.slice(-8)], join(dir, "b.sig.json"));
      assert.equal(right.code, 0);
      assert.ok(existsSync(join(dir, "b.sig.json")));
    } finally {
      if (before === undefined) delete process.env.CARRIED_PAYEES_DIR;
      else process.env.CARRIED_PAYEES_DIR = before;
    }
  }));
