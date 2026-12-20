import {
  createCipheriv,
  createDecipheriv,
  randomBytes,
  scrypt as scryptCb,
  timingSafeEqual,
} from "node:crypto";
import { chmodSync, lstatSync, mkdirSync, readdirSync, readFileSync, unlinkSync } from "node:fs";
import { homedir, platform } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { Keypair } from "@stellar/stellar-sdk";
import { createAtomically } from "./files.js";

const scrypt = promisify(scryptCb) as (
  password: string,
  salt: Buffer,
  keylen: number,
  options: { N: number; r: number; p: number; maxmem: number },
) => Promise<Buffer>;

/**
 * A local keystore: one file per key, the key sealed with a passphrase.
 *
 * Seal: scrypt (N = 2^17, r = 8, p = 1, 16 byte random salt) derives a 256 bit key; AES-256-GCM
 * (12 byte random nonce) encrypts the 32 byte Ed25519 seed. The header (format, name, public key,
 * KDF parameters) is authenticated as associated data, so a file cannot be relabelled or have its
 * cost lowered without the tag failing. Everything comes from node:crypto.
 *
 * Files are written with mode 600 inside a directory of mode 700 that the current user owns, and
 * both are checked again on every read: a key that other users could read is refused, not used.
 */
const KEY_FORMAT = "motion-carried-key";
const DEFAULT_COST = 2 ** 17;
/** The lowest cost a file may declare; a lower one is treated as tampered, not as a faster key. */
export const MINIMUM_COST = 2 ** 14;
const NAME = /^[a-z0-9][a-z0-9_-]{0,31}$/;

export class KeystoreError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "KeystoreError";
  }
}

interface KeyFile {
  format: typeof KEY_FORMAT;
  version: 1;
  name: string;
  publicKey: string;
  createdAt: number;
  kdf: { name: "scrypt"; N: number; r: number; p: number; salt: string };
  cipher: { name: "aes-256-gcm"; iv: string; tag: string };
  ciphertext: string;
}

export interface KeyInfo {
  readonly name: string;
  readonly publicKey: string;
  readonly createdAt: number;
}

export interface SealOptions {
  /** scrypt cost. Tests lower it; a file below MINIMUM_COST is refused unless the reader allows it. */
  readonly cost?: number;
}

const aad = (f: Pick<KeyFile, "format" | "version" | "name" | "publicKey" | "kdf">): Buffer =>
  Buffer.from(
    JSON.stringify([
      f.format,
      f.version,
      f.name,
      f.publicKey,
      f.kdf.name,
      f.kdf.N,
      f.kdf.r,
      f.kdf.p,
      f.kdf.salt,
    ]),
  );

/** The highest cost a file may declare: 128 * N * r bytes of memory must fit under MAX_MEMORY. */
const MAXIMUM_COST = 2 ** 18;
const MAX_MEMORY = 320 * 1024 * 1024;

async function derive(passphrase: string, kdf: KeyFile["kdf"]): Promise<Buffer> {
  try {
    return await scrypt(passphrase.normalize("NFKC"), Buffer.from(kdf.salt, "hex"), 32, {
      N: kdf.N,
      r: kdf.r,
      p: kdf.p,
      maxmem: MAX_MEMORY,
    });
  } catch {
    throw new KeystoreError(
      "The passphrase could not be turned into a key (the file's key derivation settings are not usable here). Nothing was opened.",
    );
  }
}

export function validName(name: string): string {
  if (!NAME.test(name)) {
    throw new KeystoreError(
      `"${name}" is not a usable key name: use 1 to 32 characters from a-z, 0-9, - and _, starting with a letter or digit.`,
    );
  }
  return name;
}

/** Where keys live: --keys-dir, else CARRIED_KEYS_DIR, else $XDG_CONFIG_HOME or ~/.config. */
export function keysDirectory(explicit?: string, env: NodeJS.ProcessEnv = process.env): string {
  if (explicit) return explicit;
  if (env.CARRIED_KEYS_DIR) return env.CARRIED_KEYS_DIR;
  return join(env.XDG_CONFIG_HOME ?? join(homedir(), ".config"), "motion-carried", "keys");
}

const posix = platform() !== "win32";

/** The directory exists, is ours and is closed to everyone else; it is created that way if missing. */
function ensureDirectory(dir: string, create: boolean): void {
  if (!posix) return;
  let st: ReturnType<typeof lstatSync> | undefined;
  try {
    st = lstatSync(dir);
  } catch {
    st = undefined;
  }
  if (!st) {
    if (!create) throw new KeystoreError(`There is no key directory at ${dir}.`);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    chmodSync(dir, 0o700);
    st = lstatSync(dir);
  }
  if (st.isSymbolicLink() || !st.isDirectory()) {
    throw new KeystoreError(`${dir} must be a real directory, not a link or a file.`);
  }
  if (st.uid !== process.getuid?.()) {
    throw new KeystoreError(
      `${dir} belongs to another user. Keys are only kept in a directory you own.`,
    );
  }
  if ((st.mode & 0o077) !== 0) {
    throw new KeystoreError(
      `${dir} can be read by other users (mode ${(st.mode & 0o777).toString(8)}). Run: chmod 700 ${dir}`,
    );
  }
}

const fileOf = (dir: string, name: string): string => join(dir, `${validName(name)}.key`);

function checkFile(path: string): void {
  if (!posix) return;
  const st = lstatSync(path);
  if (st.isSymbolicLink() || !st.isFile())
    throw new KeystoreError(`${path} is not a regular file.`);
  if (st.uid !== process.getuid?.()) throw new KeystoreError(`${path} belongs to another user.`);
  if ((st.mode & 0o077) !== 0) {
    throw new KeystoreError(
      `${path} can be read by other users (mode ${(st.mode & 0o777).toString(8)}). Run: chmod 600 ${path}`,
    );
  }
}

async function seal(
  name: string,
  keypair: Keypair,
  passphrase: string,
  now: number,
  opts: SealOptions,
): Promise<KeyFile> {
  const N = opts.cost ?? DEFAULT_COST;
  const kdf: KeyFile["kdf"] = {
    name: "scrypt",
    N,
    r: 8,
    p: 1,
    salt: randomBytes(16).toString("hex"),
  };
  const header = {
    format: KEY_FORMAT,
    version: 1,
    name,
    publicKey: keypair.publicKey(),
    kdf,
  } as const;
  const key = await derive(passphrase, kdf);
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(aad(header));
  const ct = Buffer.concat([cipher.update(keypair.rawSecretKey()), cipher.final()]);
  key.fill(0);
  return {
    ...header,
    createdAt: now,
    cipher: {
      name: "aes-256-gcm",
      iv: iv.toString("hex"),
      tag: cipher.getAuthTag().toString("hex"),
    },
    ciphertext: ct.toString("hex"),
  };
}

function writeNew(path: string, file: KeyFile): void {
  // A temporary file, then a link to the final name: the key file appears whole or not at all, and
  // a name that was taken meanwhile is never replaced.
  try {
    createAtomically(path, `${JSON.stringify(file, null, 2)}\n`, 0o600);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "EEXIST")
      throw new KeystoreError(
        "A key with this name was made at the same moment; nothing was changed.",
      );
    throw e;
  }
}

export async function saveKey(
  dir: string,
  name: string,
  keypair: Keypair,
  passphrase: string,
  now: number,
  opts: SealOptions = {},
): Promise<KeyInfo> {
  validName(name);
  if (passphrase.length < 8) throw new KeystoreError("Use a passphrase of at least 8 characters.");
  ensureDirectory(dir, true);
  const path = fileOf(dir, name);
  try {
    lstatSync(path);
    throw new KeystoreError(
      `A key named "${name}" already exists. Remove it first or pick another name.`,
    );
  } catch (e) {
    if (e instanceof KeystoreError) throw e;
  }
  const file = await seal(name, keypair, passphrase, now, opts);
  writeNew(path, file);
  return { name, publicKey: file.publicKey, createdAt: now };
}

const isHex = (v: unknown): boolean => typeof v === "string" && /^([0-9a-f]{2})+$/.test(v);

function readFile(dir: string, name: string): KeyFile {
  ensureDirectory(dir, false);
  const path = fileOf(dir, name);
  try {
    checkFile(path);
  } catch (e) {
    if (e instanceof KeystoreError) throw e;
    throw new KeystoreError(
      `There is no key named "${name}" in ${dir}. List keys with: carried key list`,
    );
  }
  let f: KeyFile;
  try {
    f = JSON.parse(readFileSync(path, "utf8")) as KeyFile;
  } catch {
    throw new KeystoreError(`${path} is not a key file.`);
  }
  if (
    f?.format !== KEY_FORMAT ||
    f.version !== 1 ||
    f.kdf?.name !== "scrypt" ||
    f.cipher?.name !== "aes-256-gcm" ||
    typeof f.name !== "string" ||
    typeof f.publicKey !== "string" ||
    typeof f.createdAt !== "number" ||
    !isHex(f.kdf.salt) ||
    !isHex(f.cipher.iv) ||
    !isHex(f.cipher.tag) ||
    !isHex(f.ciphertext)
  ) {
    throw new KeystoreError(`${path} is not a Motion Carried key file.`);
  }
  if (f.name !== name) throw new KeystoreError(`${path} holds a key with another name.`);
  return f;
}

/** Public facts about a key, with no passphrase. */
export function describeKey(dir: string, name: string): KeyInfo {
  const f = readFile(dir, name);
  return { name: f.name, publicKey: f.publicKey, createdAt: f.createdAt };
}

/** A key file that could not be read, and why, in plain words. */
export interface BrokenKey {
  readonly file: string;
  readonly reason: string;
}

/**
 * Every key in the directory, and every file that looked like one but could not be read. One
 * damaged file never hides the others. A directory that cannot be used at all still throws.
 */
export function scanKeys(dir: string): { keys: KeyInfo[]; broken: BrokenKey[] } {
  try {
    ensureDirectory(dir, false);
  } catch (e) {
    if (e instanceof KeystoreError && /no key directory/.test(e.message))
      return { keys: [], broken: [] };
    throw e;
  }
  const keys: KeyInfo[] = [];
  const broken: BrokenKey[] = [];
  for (const file of readdirSync(dir)
    .filter((f) => f.endsWith(".key"))
    .sort()) {
    try {
      keys.push(describeKey(dir, file.slice(0, -4)));
    } catch (e) {
      broken.push({ file, reason: e instanceof Error ? e.message : String(e) });
    }
  }
  return { keys: keys.sort((a, b) => a.name.localeCompare(b.name)), broken };
}

export const listKeys = (dir: string): KeyInfo[] => scanKeys(dir).keys;

/** Key names by public address, to write a signer as a person knows it. An unreadable keystore only means fewer names. */
export function namesByAddress(dir: string): Map<string, string> {
  const names = new Map<string, string>();
  try {
    for (const k of listKeys(dir)) names.set(k.publicKey, k.name);
  } catch {
    // no names, the addresses are written whole
  }
  return names;
}

export interface OpenOptions {
  /** Lowest scrypt cost accepted. Tests lower it. */
  readonly minimumCost?: number;
}

/** Decrypt a key. A wrong passphrase and a damaged file are the same refusal, on purpose. */
export async function openKey(
  dir: string,
  name: string,
  passphrase: string,
  opts: OpenOptions = {},
): Promise<Keypair> {
  const f = readFile(dir, name);
  const minimum = opts.minimumCost ?? MINIMUM_COST;
  if (
    !Number.isInteger(f.kdf.N) ||
    f.kdf.N < minimum ||
    f.kdf.N > MAXIMUM_COST ||
    (f.kdf.N & (f.kdf.N - 1)) !== 0 ||
    f.kdf.r !== 8 ||
    f.kdf.p !== 1
  ) {
    throw new KeystoreError(
      `This key file declares a key derivation cost (N = ${String(f.kdf.N)}) outside what is accepted: a power of two from ${minimum} to ${MAXIMUM_COST}. The file is refused and nothing was opened.`,
    );
  }
  const key = await derive(passphrase, f.kdf);
  try {
    const decipher = createDecipheriv("aes-256-gcm", key, Buffer.from(f.cipher.iv, "hex"));
    decipher.setAAD(aad(f));
    decipher.setAuthTag(Buffer.from(f.cipher.tag, "hex"));
    const seed = Buffer.concat([
      decipher.update(Buffer.from(f.ciphertext, "hex")),
      decipher.final(),
    ]);
    const kp = Keypair.fromRawEd25519Seed(seed);
    seed.fill(0);
    const a = Buffer.from(kp.publicKey());
    const b = Buffer.from(f.publicKey);
    if (a.length !== b.length || !timingSafeEqual(a, b)) {
      throw new KeystoreError("The key inside does not match the public key on the file.");
    }
    return kp;
  } catch (e) {
    if (e instanceof KeystoreError) throw e;
    throw new KeystoreError("Wrong passphrase, or the key file was changed.");
  } finally {
    key.fill(0);
  }
}

export function removeKey(dir: string, name: string): void {
  readFile(dir, name);
  unlinkSync(fileOf(dir, name));
}
