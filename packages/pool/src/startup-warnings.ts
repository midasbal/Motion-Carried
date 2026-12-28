/**
 * Things a hosted pool is usually missing, said once at start in plain words. None stops the pool:
 * a pool on one machine, for one person, is right to leave all of them unset.
 */
export function startupWarnings(env: Readonly<Record<string, string | undefined>>): string[] {
  const hosted =
    env.PORT !== undefined ||
    env.DATABASE_URL !== undefined ||
    Object.keys(env).some((k) => k.startsWith("RAILWAY_"));
  if (!hosted) return [];
  const out: string[] = [];
  const hops = Number(env.POOL_TRUSTED_HOPS ?? "0");
  if (!(hops > 0) && !env.POOL_CLIENT_IP_HEADER) {
    out.push(
      "Neither POOL_TRUSTED_HOPS nor POOL_CLIENT_IP_HEADER is set. Behind a hosting platform's proxy every visitor then looks like one address, so one visitor can use up the per-address limits for all of them. Set POOL_TRUSTED_HOPS to the number of proxies in front of the pool (check it with POOL_DEBUG_HEADERS=1 on the health route).",
    );
  }
  if (!env.POOL_REGISTRANT_SALT) {
    out.push(
      "POOL_REGISTRANT_SALT is not set. The pool then picks a new one at every start, so the books each address has registered are forgotten at a restart and the per-address limit on books starts again from zero. Set it to a long random value kept with the other settings.",
    );
  }
  return out;
}
