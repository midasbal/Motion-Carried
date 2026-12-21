import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { EVENT_TYPES, POOL_ERROR_STATUS, POOL_LIMITS, WEBHOOK_FORMATS } from "@motion-carried/core";
import { ROUTES, routesAt } from "./routes/table.js";

interface Parameter {
  readonly name: string;
  readonly in: string;
}

const file = JSON.parse(
  readFileSync(fileURLToPath(new URL("../../../openapi.json", import.meta.url)), "utf8"),
) as {
  paths: Record<string, Record<string, { operationId: string; parameters?: Parameter[] }>>;
  components: {
    schemas: Record<string, unknown>;
    responses: Record<string, unknown>;
  };
};

test("openapi.json describes every route the pool answers and no other", () => {
  const described = Object.entries(file.paths).flatMap(([path, methods]) =>
    Object.keys(methods).map((method) => `${method.toUpperCase()} ${path}`),
  );
  const served = ROUTES.map((r) => `${r.method} ${r.path}`);
  assert.deepEqual(
    served.filter((r) => !described.includes(r)),
    [],
    "served but not in openapi.json",
  );
  assert.deepEqual(
    described.filter((r) => !served.includes(r)),
    [],
    "in openapi.json but not served",
  );
  assert.equal(new Set(served).size, served.length, "a route is listed twice");
});

test("openapi.json names the path parameters, codes and limits the code has, and every reference resolves", () => {
  const ids: string[] = [];
  for (const [path, methods] of Object.entries(file.paths)) {
    const inPath = [...path.matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort();
    for (const op of Object.values(methods)) {
      ids.push(op.operationId);
      const declared = (op.parameters ?? []).filter((p) => p.in === "path").map((p) => p.name);
      assert.deepEqual(declared.sort(), inPath, op.operationId);
    }
  }
  assert.equal(new Set(ids).size, ids.length, "operationId is used twice");

  const text = JSON.stringify(file);
  for (const [, section, name] of text.matchAll(/"#\/components\/(\w+)\/(\w+)"/g)) {
    const found = file.components[section as "schemas"]?.[name as string];
    assert.ok(found, `#/components/${section}/${name} is not defined`);
  }

  const schemas = JSON.stringify(file.components.schemas);
  for (const list of [Object.keys(POOL_ERROR_STATUS), EVENT_TYPES, WEBHOOK_FORMATS]) {
    assert.ok(schemas.includes(JSON.stringify(list)), `the schemas do not list ${list.join(", ")}`);
  }
  assert.ok(text.includes(`"maximum":${POOL_LIMITS.listMax},"default":${POOL_LIMITS.listDefault}`));
});

test("a path finds its routes by shape", () => {
  const hook = "0".repeat(32);
  assert.deepEqual(
    routesAt(`/v1/treasuries/C1/webhooks/${hook}`).map((x) => [x.route.method, x.params]),
    [["DELETE", { address: "C1", hookId: hook }]],
  );
  assert.deepEqual(routesAt("/v1/treasuries/C1/webhooks/short"), []);
  assert.deepEqual(routesAt("/v1/treasuries/C1/feedXatom"), []);
  assert.equal(routesAt("/v1/treasuries/C1/private").length, 2);
});
