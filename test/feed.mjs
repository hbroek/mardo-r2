// Races and failures in storing the feed, which Miniflare cannot stage.
// Calls the worker directly with a small in-memory stand-in for R2.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import worker from "../src/index.js";

globalThis.caches = { default: { match: async () => undefined, put: async () => {}, delete: async () => false } };

function fakeBucket() {
  const files = new Map();
  const info = (key) => {
    const body = files.get(key);
    const etag = createHash("md5").update(body).digest("hex");
    return { key, etag, httpEtag: `"${etag}"`, uploaded: new Date(), text: async () => body };
  };
  return {
    files,
    head: async (key) => (files.has(key) ? info(key) : null),
    get: async (key) => (files.has(key) ? info(key) : null),
    put: async (key, body, opts = {}) => {
      const cond = opts.onlyIf;
      if (cond instanceof Headers && files.has(key)) return null; // If-None-Match: *
      if (cond?.etagMatches && (!files.has(key) || info(key).etag !== cond.etagMatches)) return null;
      files.set(key, body);
      return info(key);
    },
    delete: async (key) => void files.delete(key),
    list: async () => ({ objects: [...files.keys()].map(info), delimitedPrefixes: [], truncated: false }),
  };
}

const call = (env, path, init) =>
  worker.fetch(new Request("http://localhost" + path, init), env, { waitUntil: () => {} });
const auth = { Authorization: "Bearer t" };
const publicPage = "---\npublish: true\ntitle: Sensitive\n---\n";
const save = (env, body) => call(env, "/p", { method: "PUT", headers: auth, body });
const setup = () => {
  const DOCS = fakeBucket();
  return { DOCS, env: { DOCS, AUTH_TOKEN: "t" } };
};

// Holds the first read of a page until released, so that its build is working from old text.
function stallFirstRead(DOCS) {
  const get = DOCS.get;
  let release, reached;
  const stalled = new Promise((r) => (reached = r));
  const gate = new Promise((r) => (release = r));
  let first = true;
  DOCS.get = async (key) => {
    const obj = await get(key);
    if (key === "p.md" && first) {
      first = false;
      reached();
      await gate;
    }
    return obj;
  };
  return { stalled, release };
}

// 1. a slow save cannot put back a page that a later save unpublished,
//    even when the later feed is identical to the one before both
{
  const { DOCS, env } = setup();
  await save(env, "private");
  const { stalled, release } = stallFirstRead(DOCS);
  const slow = save(env, publicPage);
  await stalled;
  await save(env, "private again");
  release();
  assert.equal((await slow).status, 204);
  assert.doesNotMatch(DOCS.files.get("_public.json"), /Sensitive/);
}

// 2. a public request building a missing feed cannot replace a newer one
{
  const { DOCS, env } = setup();
  DOCS.files.set("p.md", publicPage);
  const { stalled, release } = stallFirstRead(DOCS);
  const reader = call(env, "/feed.xml");
  await stalled;
  await save(env, "private");
  release();
  assert.doesNotMatch(await (await reader).text(), /Sensitive/);
  assert.doesNotMatch(DOCS.files.get("_public.json"), /Sensitive/);
}

console.error = () => {}; // the failures below are deliberate
// Makes storing a feed fail; "all" also fails the small marker that says the stored copy is invalid.
const failFeedWrites = (DOCS, all = false) => {
  const put = DOCS.put;
  DOCS.put = async (key, body, opts) => {
    if (key === "_public.json" && (all || body.startsWith("{"))) throw new Error("write failed");
    return put(key, body, opts);
  };
};

// 3. a request that was building a missing feed can't store it after a failed rebuild
{
  const { DOCS, env } = setup();
  DOCS.files.set("p.md", publicPage);
  const { stalled, release } = stallFirstRead(DOCS);
  const reader = call(env, "/feed.xml");
  await stalled;
  const put = DOCS.put;
  failFeedWrites(DOCS);
  assert.equal((await save(env, "private")).status, 204);
  DOCS.put = put; // storage recovers before the old build finishes
  release();
  await reader;
  assert.doesNotMatch(DOCS.files.get("_public.json") ?? "", /Sensitive/);
}

// 4. if the feed can't be rebuilt, the old copy is marked invalid: readers get a fresh
//    one that isn't stored, and the next successful save stores a feed again
{
  const { DOCS, env } = setup();
  await save(env, publicPage);
  const put = DOCS.put;
  failFeedWrites(DOCS);
  assert.equal((await save(env, "private")).status, 204);
  const marker = DOCS.files.get("_public.json");
  assert.doesNotMatch(marker, /Sensitive|<rss/);
  const served = await (await call(env, "/feed.xml")).text();
  assert.match(served, /<rss/);
  assert.doesNotMatch(served, /Sensitive/);
  assert.equal(DOCS.files.get("_public.json"), marker);
  DOCS.put = put;
  await save(env, publicPage);
  assert.match(DOCS.files.get("_public.json"), /<rss[\s\S]*Sensitive/);
}

// 5. if it can't even be marked, the old copy is removed and the save says so
for (const deleteFails of [false, true]) {
  const { DOCS, env } = setup();
  await save(env, publicPage);
  failFeedWrites(DOCS, true);
  if (deleteFails) {
    DOCS.delete = async () => {
      throw new Error("delete failed");
    };
  }
  const r = await save(env, "private");
  assert.equal(r.status, 500);
  assert.match(await r.text(), /feed was not updated/);
  assert.equal(DOCS.files.get("p.md"), "private");
  assert.equal(DOCS.files.has("_public.json"), deleteFails);
}

// 6. PUBLIC_URL decides the links, whichever address a save or a reader used
{
  const { DOCS, env } = setup();
  env.PUBLIC_URL = "https://docs.example";
  await save(env, publicPage);
  const feed = await (await call(env, "/feed.xml")).text();
  const toc = await (await call(env, "/.well-known/toc.opml")).text();
  for (const body of [feed, toc, DOCS.files.get("_public.json")]) {
    assert.match(body, /https:\/\/docs\.example\/p/);
    assert.doesNotMatch(body, /localhost/);
  }
}

console.log("All feed tests passed");
