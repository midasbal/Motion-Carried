import { join } from "node:path";

/**
 * The environment the unit tests run in: the caller's, with every place for a user's files moved.
 * The browser cache, which the browser tests only read, stays where it was.
 */
export function isolatedEnv(
  env: Readonly<Record<string, string | undefined>>,
  home: string,
): Record<string, string | undefined> {
  const {
    XDG_CONFIG_HOME: _config,
    XDG_STATE_HOME: _state,
    XDG_DATA_HOME: _data,
    XDG_CACHE_HOME: _cache,
    ...rest
  } = env;
  const cache =
    env.PUPPETEER_CACHE_DIR ?? (env.HOME ? join(env.HOME, ".cache", "puppeteer") : undefined);
  return {
    ...rest,
    HOME: home,
    USERPROFILE: home,
    ...(cache ? { PUPPETEER_CACHE_DIR: cache } : {}),
  };
}
