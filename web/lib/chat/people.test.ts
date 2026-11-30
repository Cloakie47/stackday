/** GET /api/people, with the database answered by a FAKE fetch in this file. */
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { test } from "node:test";
import { stub } from "./test-react.ts";

const SECRET = "test-session-secret";
Object.assign(process.env, { SUPABASE_URL: "http://db.test", SUPABASE_SERVICE_ROLE_KEY: "test", SESSION_SECRET: SECRET });
const WALLET = "0x00000000000000000000000000000000000000aa";
const person = (username: string, uid: string, n: number) => ({ wallet: `0x${n.toString(16).padStart(40, "0")}`, uid, username });
const rows = [...Array.from({ length: 20 }, (_, i) => person(`maria_${String(i).padStart(2, "0")}`, `SD-AAAA${2000 + i}`, i + 1000)), person("maria", "SD-MARA2345", 1), person("sdking", "SD-KNGG2345", 2), person("sd_anna", "SD-ANNA2345", 3), person("bob", "SD-KING2345", 4), { ...person("me_self", "SD-SELF2345", 5), wallet: WALLET }];
const seen: string[] = [];
/** A little of PostgREST: eq, neq, like and or=(a.like.x,b.like.y), with a limit. */
globalThis.fetch = (async (input: RequestInfo | URL) => {
  const u = new URL(input instanceof Request ? input.url : String(input));
  seen.push(u.search);
  const test1 = (r: Record<string, string>, k: string, op: string, v: string) => (op === "eq" ? r[k] === v : op === "neq" ? r[k] !== v : op === "like" ? r[k].startsWith(v.replace(/[%*]$/, "")) && !v.slice(0, -1).includes("%") : false);
  let out: Record<string, string>[] = rows;
  for (const [k, v] of u.searchParams) {
    if (["select", "limit", "order"].includes(k)) continue;
    if (k === "or") {
      const parts = v.slice(1, -1).split(",").map((p) => p.split("."));
      out = out.filter((r) => parts.some(([c, op, x]) => test1(r, c, op, x)));
    } else {
      const [op, ...x] = v.split(".");
      out = out.filter((r) => test1(r, k, op, x.join(".")));
    }
  }
  return Response.json(out.slice(0, Number(u.searchParams.get("limit") ?? 100)));
}) as typeof fetch;
stub({});
const { GET } = await import(["..", "..", "app", "api", "people", "route.ts"].join("/"));
const cookie = () => {
  const payload = `${WALLET}.${Date.now() + 60_000}`;
  return `sd_session=${payload}.${createHmac("sha256", `stackday-session:${SECRET}`).update(payload).digest("hex")}`;
};
const find = async (q: string) => {
  const r = await GET(new Request(`http://x.test/api/people?q=${encodeURIComponent(q)}`, { headers: { cookie: cookie() } }));
  const names = ((await r.json()) as { people: { username: string }[] }).people.map((p) => p.username);
  assert.ok(names.length <= 8);
  assert.equal(new Set(names).size, names.length, "nobody twice");
  return names;
};

test("an exact name is found first, however many names start the same way", async () => {
  for (const q of ["maria", "@maria", "Maria"]) {
    const got = await find(q);
    assert.equal(got[0], "maria", q);
    assert.equal(got.length, 8);
  }
  assert.deepEqual(await find("maria_1"), Array.from({ length: 8 }, (_, i) => `maria_1${i}`));
});

test("names that start with sd are names; IDs are still found, with or without the dash", async () => {
  assert.deepEqual(await find("sdking"), ["sdking", "bob"]);
  assert.deepEqual(await find("@sdking"), ["sdking"]);
  assert.deepEqual(await find("sd_anna"), ["sd_anna"]);
  assert.deepEqual(await find("SD-MARA2345"), ["maria"]);
  assert.deepEqual(await find("sd-mara"), ["maria"]);
  assert.deepEqual(await find("sdmara2345"), ["maria"]);
});

test("oneself, odd text and an address", async () => {
  assert.deepEqual(await find("me_self"), []);
  assert.deepEqual(await find(rows[20].wallet), ["maria"]);
  const n = seen.length;
  for (const q of ["", "a", "ma%", "ma*ia", "x,username.like.%", "ma ria", "maria)", "sd-a.b", "m\u0430ria"]) assert.deepEqual(await find(q), [], q);
  assert.equal(seen.length, n, "never reaches the database");
});
