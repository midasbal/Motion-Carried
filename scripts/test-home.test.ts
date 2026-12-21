import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import { isolatedEnv } from "./test-home.js";

test("the tests get a home of their own, with no way back through an XDG variable", () => {
  const env = isolatedEnv(
    { HOME: "/home/me", XDG_CONFIG_HOME: "/home/me/.cfg", XDG_STATE_HOME: "/s", PATH: "/bin" },
    "/tmp/scratch",
  );
  assert.equal(env.HOME, "/tmp/scratch");
  assert.equal(env.XDG_CONFIG_HOME, undefined);
  assert.equal(env.XDG_STATE_HOME, undefined);
  assert.equal(env.PATH, "/bin");
  assert.equal(env.PUPPETEER_CACHE_DIR, join("/home/me", ".cache", "puppeteer"));
});
