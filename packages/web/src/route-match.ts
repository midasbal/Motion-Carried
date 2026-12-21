/** Route patterns with `:name` parts, matched against a path. Pure, so it is tested without a browser. */
export type Params = Readonly<Record<string, string>>;

/** The parameters of `path` under `pattern`, or undefined when it does not match. */
export function matchPath(pattern: string, path: string): Params | undefined {
  const want = pattern.split("/");
  const have = path.split("/");
  if (want.length !== have.length) return undefined;
  const params: Record<string, string> = {};
  for (const [i, part] of want.entries()) {
    const actual = have[i] as string;
    if (part.startsWith(":")) {
      if (actual === "") return undefined;
      try {
        params[part.slice(1)] = decodeURIComponent(actual);
      } catch {
        return undefined;
      }
    } else if (part !== actual) {
      return undefined;
    }
  }
  return params;
}

export interface Matched<R extends { readonly path: string }> {
  readonly route: R;
  readonly params: Params;
}

/** The first route whose pattern matches. */
export function findRoute<R extends { readonly path: string }>(
  routes: readonly R[],
  path: string,
): Matched<R> | undefined {
  for (const route of routes) {
    const params = matchPath(route.path, path);
    if (params) return { route, params };
  }
  return undefined;
}
