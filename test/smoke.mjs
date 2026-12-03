// Runs the worker in Miniflare with an in-memory R2 bucket and walks the Mardo flow.
import { Miniflare } from "miniflare";
import assert from "node:assert/strict";

const mf = new Miniflare({
  modules: true,
  compatibilityDate: "2026-08-01", // recent behaviour; the newest wrangler.jsonc asks for is not in this Miniflare
  scriptPath: new URL("../src/index.js", import.meta.url).pathname,
  r2Buckets: ["DOCS"],
  bindings: { AUTH_TOKEN: "s3cret", PUBLIC_READ: "false", AUTH_USER: "", REALM: "Test" },
});

const base = "http://localhost";
const auth = { Authorization: "Bearer s3cret" };
const basic = { Authorization: "Basic " + btoa("me:s3cret") };
const f = (path, init = {}) => mf.dispatchFetch(base + path, { redirect: "manual", ...init });

let r;
// 1. unauthenticated -> 401 with WWW-Authenticate
r = await f("/notes/hello");
assert.equal(r.status, 401);
assert.match(r.headers.get("WWW-Authenticate"), /Basic/);
await r.text();

// 2. missing page -> 404 but Allow includes PUT so Mardo offers to save
r = await f("/notes/hello", { headers: { ...auth, Accept: "text/markdown" } });
assert.equal(r.status, 404);
assert.match(r.headers.get("Allow"), /PUT/);
await r.text();

// 3. PUT create -> 201 + ETag
r = await f("/notes/hello", { method: "PUT", headers: { ...auth, "Content-Type": "text/markdown" }, body: "# Hello\n\nv1\n" });
assert.equal(r.status, 201);
const etag1 = r.headers.get("ETag");
assert.ok(etag1);

// 4. GET (basic auth) -> markdown, ETag, Allow
r = await f("/notes/hello", { headers: basic });
assert.equal(r.status, 200);
assert.equal(r.headers.get("ETag"), etag1);
assert.match(r.headers.get("Cache-Control"), /no-transform/); // keeps the ETag strong behind Cloudflare
assert.match(r.headers.get("Content-Type"), /text\/markdown/);
assert.match(r.headers.get("Allow"), /PUT.*DELETE/);
assert.equal(await r.text(), "# Hello\n\nv1\n");

// 5. PUT with matching If-Match -> 204 new ETag
r = await f("/notes/hello", { method: "PUT", headers: { ...auth, "If-Match": etag1 }, body: "# Hello\n\nv2\n" });
assert.equal(r.status, 204);
const etag2 = r.headers.get("ETag");
assert.notEqual(etag2, etag1);

// 6. PUT with stale If-Match -> 412
r = await f("/notes/hello", { method: "PUT", headers: { ...auth, "If-Match": etag1 }, body: "lost" });
assert.equal(r.status, 412);
await r.text();

// 7. POST to folder -> 201 + Location derived from heading
r = await f("/notes/", { method: "POST", headers: { ...auth, "Content-Type": "text/markdown" }, body: "# Shopping List\n\n- eggs\n" });
assert.equal(r.status, 201);
assert.equal(new URL(r.headers.get("Location")).pathname, "/notes/shopping-list");
// same title again -> unique name
r = await f("/notes/", { method: "POST", headers: auth, body: "# Shopping List\n" });
assert.equal(new URL(r.headers.get("Location")).pathname, "/notes/shopping-list-2");
// Slug header wins
r = await f("/notes/", { method: "POST", headers: { ...auth, Slug: "Ideas 2026" }, body: "" });
assert.equal(new URL(r.headers.get("Location")).pathname, "/notes/ideas-2026");

// 8. folder index
r = await f("/notes/", { headers: auth });
assert.match(r.headers.get("Allow"), /POST/);
const idx = await r.text();
assert.match(idx, /\[shopping-list\]\(\/notes\/shopping-list\)/);
r = await f("/", { headers: auth });
assert.match(await r.text(), /\[notes\/\]\(\/notes\/\)/);
r = await f("/notes", { headers: auth });
assert.equal(r.status, 301);

// 9. toc.opml
r = await f("/.well-known/toc.opml"); // public, and nothing is published yet
assert.equal(r.status, 200);
assert.doesNotMatch(await r.text(), /<outline/);

// 10. DELETE stale -> 412, matching -> 204, then 404
r = await f("/notes/hello", { method: "DELETE", headers: { ...auth, "If-Match": etag1 } });
assert.equal(r.status, 412);
await r.text();
r = await f("/notes/hello", { method: "DELETE", headers: { ...auth, "If-Match": etag2 } });
assert.equal(r.status, 204);
r = await f("/notes/hello", { headers: auth });
assert.equal(r.status, 404);
await r.text();

// 11. wrong token on write -> 401; path traversal -> 400
r = await f("/x", { method: "PUT", headers: { Authorization: "Bearer nope" }, body: "x" });
assert.equal(r.status, 401);
await r.text();
r = await f("/a%2F..%2Fb", { headers: auth });
assert.equal(r.status, 400);
await r.text();

// 12. folder redirect with non-Latin / spaced names is percent-encoded
const folder = "/" + encodeURIComponent("日記 2026");
await f(folder + "/day", { method: "PUT", headers: auth, body: "x" });
r = await f(folder, { headers: auth });
assert.equal(r.status, 301);
assert.equal(r.headers.get("Location"), folder + "/");
await r.text();

// 13. simultaneous creates with the same title never overwrite each other
const created = await Promise.all(
  [1, 2, 3, 4, 5].map((n) => f("/race/", { method: "POST", headers: auth, body: `# Same\n\n${n}\n` })),
);
assert.deepEqual(created.map((c) => c.status), [201, 201, 201, 201, 201]);
const places = created.map((c) => new URL(c.headers.get("Location")).pathname);
assert.equal(new Set(places).size, 5);

// 14. simultaneous create-only PUTs: exactly one wins
const puts = await Promise.all(
  [1, 2, 3, 4, 5].map((n) => f("/race/once", { method: "PUT", headers: { ...auth, "If-None-Match": "*" }, body: `${n}` })),
);
assert.deepEqual(puts.map((c) => c.status).sort(), [201, 412, 412, 412, 412]);

// 15. front-matter title with CRLF line endings
r = await f("/crlf/", { method: "POST", headers: auth, body: "---\r\ntitle: From Windows\r\n---\r\n\r\n# Other\r\n" });
assert.equal(new URL(r.headers.get("Location")).pathname, "/crlf/from-windows");

// 16. front-matter slug beats title; the Slug header beats both
const fm = "---\ntitle: Long Title\nslug: short\n---\n\nbody\n";
r = await f("/slugs/", { method: "POST", headers: auth, body: fm });
assert.equal(new URL(r.headers.get("Location")).pathname, "/slugs/short");
r = await f("/slugs/", { method: "POST", headers: { ...auth, Slug: "header" }, body: fm });
assert.equal(new URL(r.headers.get("Location")).pathname, "/slugs/header");

// 17. publish: true is readable without a token, and only readable
const put = (path, body) => f(path, { method: "PUT", headers: auth, body });
await put("/pub/yes", "---\r\npublish: true\r\n---\r\nhello\r\n");
r = await f("/pub/yes");
assert.equal(r.status, 200);
assert.equal(r.headers.get("Allow"), "GET, HEAD, OPTIONS");
assert.match(r.headers.get("Cache-Control"), /no-transform/);
assert.match(await r.text(), /hello/);
assert.equal((await f("/pub/yes", { method: "HEAD" })).status, 200);
assert.equal((await f("/pub/yes", { headers: { "If-None-Match": r.headers.get("ETag") } })).status, 304);
for (const method of ["PUT", "POST", "DELETE"]) {
  assert.equal((await f("/pub/yes", { method })).status, 401);
}

// 18. everything else stays private
await put("/pub/no", "---\npublish: false\n---\nx");
await put("/pub/body", "# Doc\n\npublish: true\n");
await put("/pub/later", "intro\n---\npublish: true\n---\n");
await put("/pub/after", "---\ntitle: t\n---\npublish: true\n---\n");
await put("/pub/nested", "---\nmeta:\n  publish: true\n---\n");
for (const path of ["/pub/no", "/pub/body", "/pub/later", "/pub/after", "/pub/nested", "/pub/missing", "/pub", "/pub/", "/"]) {
  assert.equal((await f(path)).status, 401, path);
}

// 19. removing the flag unpublishes
await put("/pub/yes", "hello");
assert.equal((await f("/pub/yes")).status, 401);

// 20. RSS feed: public, and only published pages
await put("/feed/old", "---\ntitle: Old & <odd>\npublish: true\ndate: 2020-01-02\n---\n\n# H\n\nFirst para.\n\nSecond.\n");
await put("/feed/new", "---\npublish: true\ndescription: Short one\n---\n# New Post\n\nbody\n");
await put("/feed/private", "# Secret Plans\n\nhidden\n");
r = await f("/feed.xml");
assert.equal(r.status, 200);
assert.match(r.headers.get("Content-Type"), /rss\+xml/);
const rss = await r.text();
assert.match(rss, /<rss version="2.0" xmlns:atom=/);
assert.match(rss, /xmlns:source="https:\/\/source\.scripting\.com\/"/);
assert.match(rss, /<source:markdown>---\ntitle: Old &amp; &lt;odd&gt;\npublish: true\ndate: 2020-01-02\n---\n\n# H\n/); // with front matter
assert.match(rss, /<link>http:\/\/localhost\/feed\.xml<\/link>/); // no /home yet
assert.match(rss, /<atom:link href="http:\/\/localhost\/feed\.xml" rel="self"/);
assert.match(rss, /<title>Old &amp; &lt;odd&gt;<\/title>/);
assert.match(rss, /<description>First para\.<\/description>/);
assert.match(rss, /<description>Short one<\/description>/);
assert.match(rss, /<pubDate>Thu, 02 Jan 2020/);
assert.ok(rss.indexOf("/feed/new<") < rss.indexOf("/feed/old<"));
assert.doesNotMatch(rss, /private|Secret|hidden/);
assert.equal((await f("/feed.xml", { method: "HEAD" })).status, 200);
assert.equal((await f("/feed.xml", { method: "PUT", body: "x" })).status, 401);

// 21. channel link follows /home only while it is published
const channel = async () => (await (await f("/feed.xml")).text()).match(/<link>(.*?)<\/link>/)[1];
await put("/home", "# Home\n");
assert.equal(await channel(), "http://localhost/feed.xml");
await put("/home", "---\ntitle: My Blog\npublish: true\n---\n\nAbout me.\n");
assert.equal(await channel(), "http://localhost/home");
const homed = await (await f("/feed.xml")).text();
assert.match(homed, /<channel>\s*<title>My Blog<\/title>/);
assert.match(homed, /<description>About me\.<\/description>/);
assert.doesNotMatch(homed, /<guid[^>]*>http:\/\/localhost\/home</); // not an item
assert.doesNotMatch(await (await f("/.well-known/toc.opml")).text(), /\/home"/); // nor in the contents

// 22. simple markdown in descriptions becomes HTML (escaped once more for XML)
const unxml = (s) => s.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&amp;/g, "&");
const describe = async (md) => {
  await put("/md/page", `---\npublish: true\n---\n\n${md}\n`);
  const xml = await (await f("/feed.xml")).text();
  const item = xml.split("<item>").find((s) => s.includes("/md/page<"));
  return unxml(item.match(/<description>([\s\S]*?)<\/description>/)[1]);
};
assert.equal(
  await describe("See [Mardo, the *browser*](https://m.example/a_b_(c)) with **bold**, _it_ and `a<b`."),
  'See <a href="https://m.example/a_b_(c)">Mardo, the <em>browser</em></a> with <strong>bold</strong>, <em>it</em> and <code>a&lt;b</code>.',
);
assert.equal(await describe("![A cat](https://i.example/c.png)"), '<img src="https://i.example/c.png" alt="A cat">');
assert.equal(
  await describe("[![logo](logo.png)](/home)"),
  '<a href="http://localhost/home"><img src="http://localhost/md/logo.png" alt="logo"></a>',
);
assert.equal(await describe('[x](javascript:alert) ![y](data:abc) <script> snake_case_name'), "x y &lt;script&gt; snake_case_name");
assert.equal(await describe('![q"uote](https://i.example/q.png)'), '<img src="https://i.example/q.png" alt="q&quot;uote">');
// long links don't count toward the cut, and the cut never breaks a tag
const long = "https://e.example/" + "x".repeat(400);
assert.equal(await describe(`[ok](${long}) end`), `<a href="${long}">ok</a> end`);
const cut = await describe("a".repeat(295) + " [linked words](https://e.example/) after");
assert.ok(cut.endsWith("…") && !cut.includes("<a") && cut.length <= 300);

// 23. source:markdown keeps the original text, escaped
await put("/src/page", "---\r\npublish: true\r\nsecretfield: zzz\r\n---\r\n\r\n[a](https://e.example/?x=1&y=2) <b>\r\n\r\n    code\r\n");
const srcFeed = await (await f("/feed.xml")).text();
assert.ok(srcFeed.includes("<source:markdown>---\npublish: true\nsecretfield: zzz\n---\n\n[a](https://e.example/?x=1&amp;y=2) &lt;b&gt;\n\n    code\n</source:markdown>"));

// 24. the channel description is plain text
await put("/home", "---\npublish: true\n---\n\nUsing [Mardo, the **browser**](https://m.example) & <R2>.\n");
const plain = await (await f("/feed.xml")).text();
assert.ok(plain.includes("<description>Using Mardo, the browser &amp; &lt;R2&gt;.</description>"));

// 25. the feed is prebuilt on each change, and cached for a short time
const bucket = await mf.getR2Bucket("DOCS");
await put("/cache/a", "---\npublish: true\ntitle: Cached A\n---\n");
assert.match(await (await bucket.get("_public.json")).text(), /Cached A/); // built by the write
r = await f("/feed.xml");
assert.equal(r.headers.get("X-Feed-Cache"), "MISS");
assert.equal(r.headers.get("Cache-Control"), "public, max-age=60");
await r.text();
r = await f("/feed.xml?bust=1");
assert.equal(r.headers.get("X-Feed-Cache"), "HIT");
await r.text();
// a change that bypasses the Worker does not trigger a scan
await bucket.put("cache/direct.md", "---\npublish: true\ntitle: Direct\n---\n");
assert.doesNotMatch(await (await f("/feed.xml")).text(), /Direct/);
// unpublishing and deleting through the Worker take effect at once here
await put("/cache/a", "private now");
assert.doesNotMatch(await (await f("/feed.xml")).text(), /Cached A/);
await put("/cache/b", "---\npublish: true\ntitle: Cached B\n---\n");
assert.match(await (await f("/feed.xml")).text(), /Cached B/);
await (await f("/cache/b", { method: "DELETE", headers: auth })).text();
assert.doesNotMatch(await (await f("/feed.xml")).text(), /Cached B/);
// the stored feed is not a page: not served by its name, not listed
assert.equal((await f("/_public.json")).status, 401);
assert.equal((await f("/_public.json", { headers: auth })).status, 404);
assert.doesNotMatch(await (await f("/", { headers: auth })).text(), /_feed/);

// 26. bonbon.json and the navigator page: token needed, bookmark-format list
await put("/nav/sub/deep", "x");
await put("/nav/a_b%20%5Bc%5D", "x");
r = await f("/.well-known/bonbon.json", { headers: auth });
assert.deepEqual(await r.json(), { urlSearch: "/.well-known/search", mardo: { navigator: "/.well-known/navigator.md" } });
r = await f("/.well-known/navigator.md", { headers: auth });
assert.match(r.headers.get("Content-Type"), /text\/markdown/);
assert.equal(r.headers.get("Allow"), "GET, HEAD, OPTIONS");
const nav = await r.text();
assert.ok(nav.startsWith("# Test\n\n- **"));
assert.ok(nav.includes("\n- **nav**\n  - **sub**\n    - [deep](<http://localhost/nav/sub/deep>)\n  - [a\\_b \\[c\\]](<http://localhost/nav/a_b%20%5Bc%5D>)\n"));
assert.doesNotMatch(nav, /_feed/);
for (const path of ["/.well-known/bonbon.json", "/.well-known/navigator.md"]) {
  assert.equal((await f(path)).status, 401);
  assert.equal((await f(path, { method: "PUT", headers: auth, body: "x" })).status, 405);
}

// 27. site search: token needed, every word must match, results are safe markdown
await put("/find/one", "---\ntitle: Zebra [notes]\n---\n\nStripes live on the <savanna> and [here](https://e.example/zzz).\n");
await put("/find/two", "---\ntitle: Other\n---\n\nA zebra on the savanna.\n");
const search = async (q) => {
  const res = await f("/.well-known/search?q=" + encodeURIComponent(q), { headers: auth });
  assert.equal(res.status, 200);
  assert.match(res.headers.get("Content-Type"), /text\/markdown/);
  return res.text();
};
const hits = (await search("ZEBRA savanna")).trim().split("\n");
assert.equal(hits.length, 2);
assert.ok(hits[0].startsWith("- [Zebra \\[notes\\]](<http://localhost/find/one>) — Stripes live on the \\<savanna\\> and here."), hits[0]);
assert.ok(hits[1].startsWith("- [Other](<http://localhost/find/two>)"));
assert.match(await search("zebra giraffe"), /^No pages match/);
assert.match(await search("  "), /^Type some words/);
assert.equal((await f("/.well-known/search?q=zebra")).status, 401);

// 28. toc.opml: public, published pages only, ordered by pubDate, then date, then last save
const dated = (extra) => `---\npublish: true\n${extra}---\n`;
await put("/toc/overridden", dated("date: 2001-01-01\npubDate: Fri, 13 Nov 2099 15:47:54 GMT\n"));
await put("/toc/created", dated("date: 2098-01-01\n"));
await put("/toc/bad-pubdate", dated("date: 2097-01-01\npubDate: soon\n"));
await put("/toc/undated", dated(""));
await put("/toc/hidden", "---\ndate: 2099-12-31\n---\n");
r = await f("/.well-known/toc.opml");
assert.equal(r.status, 200);
assert.match(r.headers.get("Content-Type"), /text\/x-opml/);
const toc = await r.text();
assert.deepEqual(
  [...toc.matchAll(/text="(toc\/[^"]*)"/g)].map((m) => m[1]),
  ["toc/overridden", "toc/created", "toc/bad-pubdate", "toc/undated"],
);
assert.doesNotMatch(toc, /hidden|private/);
assert.match(toc, /text="toc\/overridden"[^>]*created="Fri, 13 Nov 2099 15:47:54 GMT"/);
assert.match(await (await f("/feed.xml")).text(), /<pubDate>Fri, 13 Nov 2099 15:47:54 GMT<\/pubDate>/);
assert.equal((await f("/.well-known/toc.opml?x")).headers.get("X-Feed-Cache"), "HIT");
await put("/toc/created", "unpublished now");
assert.doesNotMatch(await (await f("/.well-known/toc.opml")).text(), /toc\/created/);

// 29. channel details from /home, optional titles, text under a heading, macros
await put("/home", "---\npublish: true\ncopyright: (c) me\nimage: /me.png\nmastodon: \"@me@example.social\"\nblogroll: javascript:alert\n---\nHi\n");
await put("/rss/untitled", "---\npublish: true\npubDate: Fri, 13 Nov 2099 15:47:54 GMT\nwho: Sam\n---\nHello from {{page.who}} {{page.nope}}\n");
await put("/rss/tight", "---\npublish: true\ntitle: Tight\npubDate: Thu, 12 Nov 2099 15:47:54 GMT\n---\n# {{page.title}}\nRight under the heading.\n");
const full = await (await f("/feed.xml")).text();
const itemFor = (path) => full.split("<item>").find((s) => s.includes(`${path}</link>`));
assert.doesNotMatch(itemFor("/rss/untitled"), /<title>/);
assert.match(itemFor("/rss/untitled"), /<description>Hello from Sam \{\{page\.nope\}\}<\/description>/);
assert.match(itemFor("/rss/tight"), /<description>Right under the heading\.<\/description>/);
const channelPart = full.split("<item>")[0];
for (const expected of [
  "<pubDate>Fri, 13 Nov 2099 15:47:54 GMT</pubDate>",
  "<language>en-us</language>",
  "<copyright>(c) me</copyright>",
  "<generator>mardo-r2</generator>",
  "<url>http://localhost/me.png</url>",
  '<source:account service="mastodon">@me@example.social</source:account>',
  "<source:self>http://localhost/feed.xml</source:self>",
]) assert.ok(channelPart.includes(expected), expected);
assert.match(channelPart, /<lastBuildDate>/);
assert.doesNotMatch(channelPart, /blogroll|javascript/);

// 30. "published:" is the field; "publish:" still works when it is absent
const readable = async (front) => {
  await put("/field", `---\n${front}\n---\nHi\n`);
  return (await mf.dispatchFetch("http://localhost/field")).status === 200;
};
assert.equal(await readable("published: true"), true);
assert.equal(await readable("publish: true"), true);
assert.equal(await readable("published: false\npublish: true"), false);
assert.equal(await readable("published: true\npublish: false"), true);
assert.equal(await readable("title: Private"), false);

// 31. tags become categories; canonical_url replaces the item link, not the guid
const crossItem = async (front) => {
  await put("/cross", `---\npublished: true\npubDate: Sat, 14 Nov 2099 00:00:00 GMT\n${front}\n---\nHi\n`);
  const feed = await (await f("/feed.xml")).text();
  return feed.split("<item>")[1].split("<source:markdown>")[0];
};
let item = await crossItem("tags: Tech,web & more, ,Tech\ncanonical_url: https://blog.example/a?b=1&c=2");
assert.deepEqual([...item.matchAll(/<category>(.*?)<\/category>/g)].map((m) => m[1]), ["Tech", "web &amp; more"]);
assert.match(item, /<link>https:\/\/blog\.example\/a\?b=1&amp;c=2<\/link>/);
assert.match(item, /<guid>http:\/\/localhost\/cross<\/guid>/);
assert.match(await (await f("/.well-known/toc.opml")).text(), /url="http:\/\/localhost\/cross"/);
item = await crossItem('tags: ["one", \'two words\']\ncanonical_url: javascript:alert(1)');
assert.deepEqual([...item.matchAll(/<category>(.*?)<\/category>/g)].map((m) => m[1]), ["one", "two words"]);
assert.match(item, /<link>http:\/\/localhost\/cross<\/link>/);
item = await crossItem("canonical_url: /relative");
assert.doesNotMatch(item, /<category>/);
assert.match(item, /<link>http:\/\/localhost\/cross<\/link>/);

await mf.dispose();
console.log("All smoke tests passed");
