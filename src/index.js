// Mardo-compatible markdown store on Cloudflare R2.
//
//   GET    /path            -> markdown (ETag, Allow)        /path/ -> folder index (markdown list)
//   PUT    /path            -> save (If-Match = ETag; 412 if changed; If-None-Match: * = create only)
//   POST   /folder/         -> new page under folder, name from Slug header / ?name= /
//                              front-matter slug or title / first heading
//                              -> 201 + Location
//   DELETE /path            -> delete (If-Match honoured)
//   OPTIONS /path           -> Allow
//   GET /.well-known/bonbon.json  -> {"urlSearch": ..., "mardo": {"navigator": ...}}
//   GET /.well-known/search?q=    -> markdown list of matching pages
//   GET /.well-known/navigator.md -> every folder and page, as a markdown bookmark list
//   GET /feed.xml           -> RSS 2.0 feed of published pages (no token needed)
// Everything else needs the token, except reading pages with "published: true" in their front matter.
//   GET /.well-known/toc.opml -> OPML outline of published pages, newest first (no token needed)
//
// Doc URL /notes/todo  <->  R2 key "notes/todo.md"

const DOC_ALLOW = "GET, HEAD, PUT, DELETE, OPTIONS";
const FOLDER_ALLOW = "GET, HEAD, POST, OPTIONS";
const READ_ONLY_ALLOW = "GET, HEAD, OPTIONS";
const FEED_ITEMS = 50;
const FEED_SCAN = 900; // newest pages examined; keeps one request under the R2 operation limit
// Prebuilt feed and table of contents. No URL maps to it, as page keys all end in ".md".
const FEED_KEY = "_public.json";
const TOC_PATH = "/.well-known/toc.opml";
// The public files made from published pages, by address.
const PUBLIC_FILES = {
  "/feed.xml": { name: "feed", type: "application/rss+xml; charset=utf-8" },
  [TOC_PATH]: { name: "toc", type: "text/x-opml; charset=utf-8" },
};
const FEED_TTL = 60; // seconds
const FEED_INVALID = "invalid "; // starts the marker stored when the feed can't be rebuilt
// Generated responses. All always need the token, because they cover every page.
const SEARCH_PATH = "/.well-known/search";
const SEARCH_RESULTS = 30;
const SEARCH_SCAN = 900; // newest pages searched
const BONBON_PATH = "/.well-known/bonbon.json";
const NAVIGATOR_PATH = "/.well-known/navigator.md";

export default {
  async fetch(request, env, ctx) {
    try {
      const response = await handle(request, env, ctx);
      // Every successful change to a page rebuilds the stored feed.
      if (["PUT", "POST", "DELETE"].includes(request.method) && response.ok) {
        if (!(await refreshFeed(env, new URL(request.url)))) {
          return text("The page change was made, but the public feed was not updated. Save any page to retry.\n", 500);
        }
      }
      return response;
    } catch (err) {
      return text(`Server error: ${err.message}\n`, 500);
    }
  },
};

async function handle(request, env, ctx) {
  const url = new URL(request.url);
  const method = request.method.toUpperCase();
  const isWrite = !["GET", "HEAD", "OPTIONS"].includes(method);
  const authed = isAuthorized(request, env);
  const publicRead = String(env.PUBLIC_READ || "false") === "true";

  // The feed and table of contents are public: they only ever contain published pages.
  if (Object.hasOwn(PUBLIC_FILES, url.pathname) && (method === "GET" || method === "HEAD")) {
    return servePublicFile(env, ctx, url, method === "HEAD");
  }

  if (!authed && (isWrite || !publicRead)) {
    // Pages marked "published: true" can be read by anyone.
    if (method === "GET" || method === "HEAD") {
      const published = await getPublished(request, env, url.pathname, method === "HEAD");
      if (published) return published;
    }
    // Same answer for private and missing pages, so page names don't leak.
    return signInRequired(env, publicRead);
  }

  if ([BONBON_PATH, NAVIGATOR_PATH, SEARCH_PATH].includes(url.pathname)) {
    if (!authed) return signInRequired(env, publicRead); // even with PUBLIC_READ
    if (method === "OPTIONS") return new Response(null, { status: 204, headers: { Allow: READ_ONLY_ALLOW } });
    if (method !== "GET" && method !== "HEAD") return methodNotAllowed(READ_ONLY_ALLOW);
    const file =
      url.pathname === BONBON_PATH ? bonbonJson()
      : url.pathname === NAVIGATOR_PATH ? await navigatorPage(env, url)
      : await searchPage(env, url);
    return generated(file, method === "HEAD");
  }

  let path;
  try {
    path = decodeURIComponent(url.pathname);
  } catch {
    return text("Bad path\n", 400);
  }
  if (path.includes("..") || path.includes("\\") || path.includes("\0")) {
    return text("Bad path\n", 400);
  }

  const isFolder = path.endsWith("/");
  const allowFor = (folder) => (authed ? (folder ? FOLDER_ALLOW : DOC_ALLOW) : READ_ONLY_ALLOW);

  if (method === "OPTIONS") {
    return new Response(null, { status: 204, headers: { Allow: allowFor(isFolder) } });
  }

  if (isFolder) {
    if (method === "GET" || method === "HEAD") return folderIndex(env, path, method === "HEAD", allowFor(true));
    if (method === "POST") return createPage(request, env, url, path);
    return methodNotAllowed(allowFor(true));
  }

  const key = docKey(path);
  if (!key) return text("Bad path\n", 400);

  switch (method) {
    case "GET":
    case "HEAD":
      return getDoc(request, env, key, method === "HEAD", allowFor(false), path);
    case "PUT":
      return putDoc(request, env, key);
    case "DELETE":
      return deleteDoc(request, env, key);
    case "POST":
      // POST to a non-slash path: treat it as the folder.
      return createPage(request, env, url, path + "/");
    default:
      return methodNotAllowed(allowFor(false));
  }
}

// ---------- auth ----------

function signInRequired(env, publicRead) {
  return new Response("Sign in to read or edit this collection.\n", {
    status: 401,
    headers: {
      "Content-Type": "text/plain; charset=utf-8",
      "WWW-Authenticate": `Basic realm="${env.REALM || "mardo"}", charset="UTF-8"`,
      Allow: publicRead ? READ_ONLY_ALLOW : "OPTIONS",
    },
  });
}

function isAuthorized(request, env) {
  const token = env.AUTH_TOKEN;
  if (!token) return false; // fail closed if the secret was never set
  const h = request.headers.get("Authorization") || "";
  if (h.startsWith("Bearer ")) return safeEqual(h.slice(7).trim(), token);
  if (h.startsWith("Basic ")) {
    try {
      const decoded = atob(h.slice(6).trim());
      const i = decoded.indexOf(":");
      const user = decoded.slice(0, i);
      const pass = decoded.slice(i + 1);
      const wantUser = env.AUTH_USER || "";
      return (!wantUser || safeEqual(user, wantUser)) && safeEqual(pass, token);
    } catch {
      return false;
    }
  }
  return false;
}

function safeEqual(a, b) {
  const enc = new TextEncoder();
  const x = enc.encode(a);
  const y = enc.encode(b);
  let diff = x.length ^ y.length;
  for (let i = 0; i < Math.max(x.length, y.length); i++) diff |= (x[i] || 0) ^ (y[i] || 0);
  return diff === 0;
}

// ---------- documents ----------

function docKey(path) {
  let p = path.replace(/^\/+/, "");
  if (!p) return null;
  if (p.endsWith(".md")) p = p.slice(0, -3);
  return p + ".md";
}

function keyToPath(key) {
  return "/" + key.replace(/\.md$/, "");
}

function etagOf(obj) {
  return obj.httpEtag; // already quoted
}

function stripEtag(v) {
  return v.trim().replace(/^W\//, "").replace(/^"|"$/g, "");
}

function matchesAny(header, etag) {
  const want = stripEtag(etag);
  return header.split(",").some((t) => t.trim() === "*" || stripEtag(t) === want);
}

async function getDoc(request, env, key, headOnly, allow, path) {
  const obj = headOnly ? await env.DOCS.head(key) : await env.DOCS.get(key);
  if (!obj) {
    // Maybe it's a folder the user typed without trailing slash.
    const list = await env.DOCS.list({ prefix: key.slice(0, -3) + "/", limit: 1 });
    if (list.objects.length) {
      return new Response(null, { status: 301, headers: { Location: encodePath(path) + "/" } });
    }
    return new Response("# Not found\n\nThis page does not exist yet. Save to create it.\n", {
      status: 404,
      headers: { "Content-Type": "text/markdown; charset=utf-8", Allow: allow },
    });
  }
  const etag = etagOf(obj);
  const inm = request.headers.get("If-None-Match");
  const headers = {
    "Content-Type": "text/markdown; charset=utf-8",
    ETag: etag,
    "Last-Modified": obj.uploaded.toUTCString(),
    Allow: allow,
    // no-transform: compression would make Cloudflare weaken the ETag, and Mardo
    // sends If-Match only for a strong one.
    "Cache-Control": "private, no-cache, no-transform",
    Vary: "Accept, Authorization",
  };
  if (inm && matchesAny(inm, etag)) return new Response(null, { status: 304, headers });
  return new Response(headOnly ? null : obj.body, { status: 200, headers });
}

// Returns the page if it is marked for publishing, otherwise null.
async function getPublished(request, env, pathname, headOnly) {
  let path;
  try {
    path = decodeURIComponent(pathname);
  } catch {
    return null;
  }
  if (path.endsWith("/") || path.includes("..") || path.includes("\\") || path.includes("\0")) return null;
  const key = docKey(path);
  const obj = key && (await env.DOCS.get(key));
  if (!obj) return null;
  const body = await obj.text();
  if (!isPublished(body)) return null;

  const headers = {
    "Content-Type": "text/markdown; charset=utf-8",
    ETag: obj.httpEtag,
    "Last-Modified": obj.uploaded.toUTCString(),
    Allow: READ_ONLY_ALLOW,
    "Cache-Control": "no-cache, no-transform",
    Vary: "Accept, Authorization",
  };
  const inm = request.headers.get("If-None-Match");
  if (inm && matchesAny(inm, obj.httpEtag)) return new Response(null, { status: 304, headers });
  return new Response(headOnly ? null : body, { status: 200, headers });
}

async function putDoc(request, env, key) {
  const ifMatch = request.headers.get("If-Match");
  const ifNoneMatch = request.headers.get("If-None-Match");
  const existing = await env.DOCS.head(key);

  if (ifNoneMatch && ifNoneMatch.trim() === "*" && existing) {
    return preconditionFailed("A page already exists here.", existing);
  }
  if (ifMatch) {
    if (!existing) return preconditionFailed("This page no longer exists.");
    if (!matchesAny(ifMatch, existing.httpEtag)) {
      return preconditionFailed("The page changed on the server since you loaded it.", existing);
    }
  }

  const body = await request.text();
  const opts = { httpMetadata: { contentType: "text/markdown; charset=utf-8" } };
  // Make the check-and-write atomic on R2 when we have a concrete ETag.
  if (ifMatch && existing && ifMatch.trim() !== "*") opts.onlyIf = { etagMatches: existing.etag };
  else if (ifNoneMatch && ifNoneMatch.trim() === "*") opts.onlyIf = onlyIfNew();

  const saved = await env.DOCS.put(key, body, opts);
  if (!saved) return preconditionFailed("The page changed on the server while saving.");

  return new Response(null, {
    status: existing ? 204 : 201,
    headers: {
      ETag: saved.httpEtag,
      Allow: DOC_ALLOW,
      ...(existing ? {} : { Location: keyToPath(key) }),
    },
  });
}

async function deleteDoc(request, env, key) {
  const existing = await env.DOCS.head(key);
  if (!existing) return text("Not found\n", 404);
  const ifMatch = request.headers.get("If-Match");
  if (ifMatch && !matchesAny(ifMatch, existing.httpEtag)) {
    return preconditionFailed("The page changed on the server since you loaded it.", existing);
  }
  await env.DOCS.delete(key);
  return new Response(null, { status: 204 });
}

async function createPage(request, env, url, folderPath) {
  const body = await request.text();
  const rawName =
    request.headers.get("Slug") ||
    url.searchParams.get("name") ||
    nameFrom(body) ||
    new Date().toISOString().slice(0, 16).replace(/[:T]/g, "-");
  const slug = slugify(rawName) || "untitled";
  const prefix = folderPath.replace(/^\/+/, "");

  const content = body.trim() ? body : `# ${rawName}\n`;

  // Each write only succeeds if the key is still unused, so concurrent creates can't collide.
  let key, saved;
  for (let n = 1; !saved; n++) {
    if (n > 200) return text("Could not find a free name\n", 409);
    key = prefix + (n === 1 ? slug : `${slug}-${n}`) + ".md";
    if (await env.DOCS.head(key)) continue;
    saved = await env.DOCS.put(key, content, {
      httpMetadata: { contentType: "text/markdown; charset=utf-8" },
      onlyIf: onlyIfNew(),
    });
  }

  return new Response(null, {
    status: 201,
    headers: { Location: new URL(keyToPath(key), url).toString(), ETag: saved.httpEtag, Allow: DOC_ALLOW },
  });
}

// R2 write condition: succeed only if no object exists at the key (put returns null otherwise).
function onlyIfNew() {
  return new Headers({ "If-None-Match": "*" });
}

// The front-matter block at the very start of a page, or "" if there is none.
function frontMatter(source) {
  const m = source.replace(/\r\n/g, "\n").match(/^\uFEFF?---\n([\s\S]*?)\n---[ \t]*(\n|$)/);
  return m ? m[1] : "";
}

// A top-level front-matter value, without surrounding quotes; null if absent or empty.
function field(source, name) {
  const m = frontMatter(source).match(new RegExp(`^${name}:[ \\t]*(.*)$`, "m"));
  return (m && m[1].trim().replace(/^(["'])(.*)\1$/, "$2")) || null;
}

// "published:" decides; "publish:", its earlier name, counts only when that is absent.
function isPublished(source) {
  return (field(source, "published") ?? field(source, "publish"))?.toLowerCase() === "true";
}

// Name for a new page: front-matter slug, then title, then the first heading.
function nameFrom(md) {
  const h = md.match(/^#\s+(.+?)\s*$/m);
  return field(md, "slug") || field(md, "title") || (h ? h[1] : null);
}

function slugify(s) {
  return String(s)
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 80);
}

// ---------- listings ----------

async function listAll(env, prefix, delimiter) {
  const objects = [];
  const folders = new Set();
  let cursor;
  do {
    const page = await env.DOCS.list({ prefix, delimiter, cursor, include: [] });
    objects.push(...page.objects);
    (page.delimitedPrefixes || []).forEach((p) => folders.add(p));
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor);
  return { objects, folders: [...folders] };
}

async function folderIndex(env, path, headOnly, allow) {
  const prefix = path.replace(/^\/+/, "");
  const { objects, folders } = await listAll(env, prefix, "/");
  const docs = objects.filter((o) => o.key.endsWith(".md"));
  docs.sort((a, b) => b.uploaded - a.uploaded);

  const title = path === "/" ? "My documents" : path.replace(/^\/|\/$/g, "");
  const lines = [`# ${title}`, ""];
  if (path !== "/") lines.push(`[↑ Up](${path.replace(/[^/]+\/$/, "")})`, "");
  if (folders.length) {
    lines.push("## Folders", "");
    for (const f of folders.sort()) {
      const name = f.slice(prefix.length).replace(/\/$/, "");
      lines.push(`- [${name}/](${encodePath("/" + f)})`);
    }
    lines.push("");
  }
  lines.push("## Pages", "");
  if (!docs.length) lines.push("_No pages yet._");
  for (const o of docs) {
    const name = o.key.slice(prefix.length).replace(/\.md$/, "");
    lines.push(`- [${name}](${encodePath(keyToPath(o.key))}) — ${o.uploaded.toISOString().slice(0, 10)}`);
  }
  const md = lines.join("\n") + "\n";
  return new Response(headOnly ? null : md, {
    headers: {
      "Content-Type": "text/markdown; charset=utf-8",
      Allow: allow,
      "Cache-Control": "private, no-cache",
    },
  });
}

// Anonymous requests cost one cache lookup, or at most one R2 read: never a scan of the bucket
// (except to build the feed when none is stored yet).
async function servePublicFile(env, ctx, url, headOnly) {
  const file = PUBLIC_FILES[url.pathname];
  const cacheKey = publicCacheKey(url, url.pathname);
  let response = await caches.default.match(cacheKey);
  const hit = Boolean(response);
  if (!response) {
    const built = await storedOrNewFeed(env, url);
    response = new Response(built[file.name], {
      headers: { "Content-Type": file.type, "Cache-Control": `public, max-age=${FEED_TTL}` },
    });
    ctx.waitUntil(caches.default.put(cacheKey, response.clone()));
  }
  const headers = new Headers(response.headers);
  headers.set("X-Feed-Cache", hit ? "HIT" : "MISS");
  return new Response(headOnly ? null : response.body, { headers });
}

// The query string is left out, so adding one does not get around the cache.
function publicCacheKey(url, path) {
  return new Request(new URL(path, url));
}

function publicBase(env, requestUrl) {
  return env.PUBLIC_URL ? new URL(env.PUBLIC_URL) : requestUrl;
}

// For anonymous requests: they may create a missing feed, but never replace one.
async function storedOrNewFeed(env, url) {
  let stored = await readFeed(env);
  if (stored === null) {
    const built = await buildFeed(env, url);
    if (await putFeed(env, built, onlyIfNew())) return built;
    stored = await readFeed(env); // a save stored something while we were building
  }
  // Missing again, or marked invalid: serve a fresh build without storing it.
  return stored === null || stored.startsWith(FEED_INVALID) ? buildFeed(env, url) : JSON.parse(stored);
}

async function readFeed(env) {
  const obj = await env.DOCS.get(FEED_KEY);
  return obj ? obj.text() : null;
}

// Stores a fresh feed after a page change. The write only succeeds if the stored feed is still
// the one seen before building started, so an older build can't overwrite a newer one.
async function storeFeed(env, url) {
  for (let attempt = 0; attempt < 5; attempt++) {
    const before = await env.DOCS.head(FEED_KEY);
    const built = await buildFeed(env, url);
    if (await putFeed(env, built, before ? { etagMatches: before.etag } : onlyIfNew())) return;
  }
  throw new Error("the stored feed kept changing");
}

// Each stored copy carries a unique id, so that its ETag differs even when the content
// is otherwise the same as an earlier one.
function putFeed(env, built, onlyIf) {
  return env.DOCS.put(FEED_KEY, JSON.stringify({ ...built, build: crypto.randomUUID() }), {
    httpMetadata: { contentType: "application/json; charset=utf-8" },
    onlyIf,
  });
}

// The page change has already happened. Returns false if the stored feed could be neither
// replaced nor marked invalid.
async function refreshFeed(env, url) {
  let safe = true;
  try {
    await storeFeed(env, url);
  } catch (err) {
    console.error("Feed rebuild failed:", err.message);
    try {
      // Mark rather than delete: an empty key could be filled by a request that is still
      // building from old pages. The marker is unique, so older saves can't replace it either.
      await env.DOCS.put(FEED_KEY, FEED_INVALID + crypto.randomUUID());
    } catch (markErr) {
      console.error("Feed invalidation failed:", markErr.message);
      safe = false;
      try {
        await env.DOCS.delete(FEED_KEY); // still better than keeping an out-of-date feed
      } catch (deleteErr) {
        console.error("Feed removal failed:", deleteErr.message);
      }
    }
  }
  try {
    // This data center only; others expire. Both addresses, if there are two.
    const keys = [url, publicBase(env, url)].flatMap((base) =>
      Object.keys(PUBLIC_FILES).map((path) => publicCacheKey(base, path)),
    );
    await Promise.all(keys.map((key) => caches.default.delete(key)));
  } catch (err) {
    console.error("Feed cache purge failed:", err.message);
  }
  return safe;
}

async function buildFeed(env, requestUrl) {
  // Links in the public files use one address, whichever one the request came in on.
  const url = publicBase(env, requestUrl);
  const { objects } = await listAll(env, "", undefined);
  const recent = objects
    .filter((o) => o.key.endsWith(".md"))
    .sort((a, b) => b.uploaded - a.uploaded)
    .slice(0, FEED_SCAN);

  const pages = [];
  for (let i = 0; i < recent.length; i += 6) {
    const batch = recent.slice(i, i + 6).map(async (o) => {
      const obj = await env.DOCS.get(o.key);
      const body = obj && (await obj.text());
      if (!body || !isPublished(body)) return;
      const path = keyToPath(o.key);
      pages.push({
        key: o.key,
        path,
        title: expandMacros(pageTitle(body) || "", body), // optional, as in RSS 2.0
        link: new URL(encodePath(path), url).toString(),
        canonical: canonicalUrl(body),
        tags: tagList(body),
        date: publishedDate(body, o.uploaded),
        summary: summaryHtml(body, new URL(encodePath(path), url)),
        // Front matter included: readers such as Mardo expand {{page.key}} macros from it.
        markdown: body.replace(/^\uFEFF/, "").replace(/\r\n/g, "\n"),
      });
    });
    await Promise.all(batch);
  }
  pages.sort((a, b) => b.date - a.date);

  // /home describes the channel, so it is neither an item nor in the table of contents.
  const entries = pages.filter((p) => p.key !== "home.md");
  const items = entries
    .slice(0, FEED_ITEMS)
    .map(
      (p) => `    <item>
${p.title ? `      <title>${xmlEscape(p.title)}</title>\n` : ""}      <description>${xmlEscape(p.summary)}</description>
      <pubDate>${p.date.toUTCString()}</pubDate>
      <link>${xmlEscape(p.canonical || p.link)}</link>
      <guid>${xmlEscape(p.link)}</guid>
${p.tags.map((t) => `      <category>${xmlEscape(t)}</category>\n`).join("")}      <source:markdown>${xmlEscape(p.markdown)}</source:markdown>
    </item>
`,
    )
    .join("");
  // A published /home page supplies the channel's title, description and link.
  // Without one, REALM names the channel and the link is the feed itself.
  const self = new URL("/feed.xml", url).toString();
  const home = await env.DOCS.get("home.md");
  const homeText = home ? await home.text() : "";
  const published = isPublished(homeText);
  const channelLink = published ? new URL("/home", url).toString() : self;
  const realm = env.REALM || "My documents";
  const name = (published && pageTitle(homeText)) || realm;
  // Plain text, because Mardo shows the channel description as written. Removing the tags leaves
  // the text already escaped for XML (any "<" from the page itself is "&lt;" by now).
  const about =
    (published && summaryHtml(homeText, new URL("/home", url)).replace(/<[^>]*>/g, "")) ||
    xmlEscape(`Published pages from ${name}`);
  // More about the channel, from the published /home page's front matter.
  const about_ = (name_) => (published ? field(homeText, name_) : null);
  const built = new Date().toUTCString();
  const extras = [
    items && `<pubDate>${entries[0].date.toUTCString()}</pubDate>`,
    `<lastBuildDate>${built}</lastBuildDate>`,
    `<language>${xmlEscape(about_("language") || "en-us")}</language>`,
    about_("copyright") && `<copyright>${xmlEscape(about_("copyright"))}</copyright>`,
    `<generator>mardo-r2</generator>`,
    `<docs>http://cyber.law.harvard.edu/rss/rss.html</docs>`,
  ];
  const image = about_("image") && safeUrl(about_("image"), new URL("/home", url), ["http:", "https:"]);
  if (image) {
    extras.push(
      `<image><url>${xmlEscape(image)}</url><title>${xmlEscape(name)}</title><link>${xmlEscape(channelLink)}</link></image>`,
    );
  }
  for (const service of ["bluesky", "mastodon", "twitter"]) {
    if (about_(service)) extras.push(`<source:account service="${service}">${xmlEscape(about_(service))}</source:account>`);
  }
  extras.push(`<source:self>${xmlEscape(self)}</source:self>`);
  const blogroll = about_("blogroll") && safeUrl(about_("blogroll"), url, ["http:", "https:"]);
  if (blogroll) extras.push(`<source:blogroll>${xmlEscape(blogroll)}</source:blogroll>`);

  const xml = `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" xmlns:atom="http://www.w3.org/2005/Atom" xmlns:source="https://source.scripting.com/">
  <channel>
    <title>${xmlEscape(name)}</title>
    <link>${xmlEscape(channelLink)}</link>
    <atom:link href="${xmlEscape(self)}" rel="self" type="application/rss+xml"/>
    <description>${about}</description>
${extras.filter(Boolean).map((line) => `    ${line}\n`).join("")}${items}  </channel>
</rss>
`;
  return { feed: xml, toc: tocOpml(env, url, entries) };
}

// "tags: a, b" or "tags: [a, b]" become the item's categories.
function tagList(source) {
  const tags = (field(source, "tags") || "")
    .replace(/^\[|\]$/g, "")
    .split(",")
    .map((t) => t.trim().replace(/^["']+|["']+$/g, "").trim());
  return [...new Set(tags.filter(Boolean))];
}

// "canonical_url:", where a post first appeared; only a full web address counts.
function canonicalUrl(source) {
  const value = field(source, "canonical_url");
  if (!value || !/^https?:\/\//i.test(value)) return null;
  try {
    return new URL(value).toString();
  } catch {
    return null;
  }
}

// When a page counts as published: pubDate, else date (when it was created), else its last save.
function publishedDate(source, saved) {
  for (const name of ["pubDate", "date"]) {
    const d = new Date(field(source, name) ?? NaN);
    if (!Number.isNaN(d.getTime())) return d;
  }
  return saved;
}

// The table of contents: the published pages, already sorted newest first.
function tocOpml(env, url, pages) {
  const outlines = pages
    .map(
      (p) =>
        `    <outline text="${xmlEscape(p.path.slice(1))}" type="link" url="${xmlEscape(new URL(encodePath(p.path), url).toString())}" created="${p.date.toUTCString()}"/>\n`,
    )
    .join("");
  return `<?xml version="1.0" encoding="UTF-8"?>
<opml version="2.0">
  <head><title>${xmlEscape(env.REALM || "My documents")}</title></head>
  <body>
${outlines}  </body>
</opml>
`;
}

// The page's markdown minus the front matter and the blank lines after it.
function withoutFrontMatter(source) {
  return source
    .replace(/\r\n/g, "\n")
    .replace(/^\uFEFF?---\n[\s\S]*?\n---[ \t]*(\n|$)/, "")
    .replace(/^\n+/, "");
}

// {{page.key}} becomes that front-matter value; unknown keys stay as written.
function expandMacros(text, source) {
  return text.replace(/\{\{\s*page\.([A-Za-z0-9_-]+)\s*\}\}/g, (all, key) => field(source, key) ?? all);
}

function pageTitle(source) {
  return field(source, "title") || source.match(/^#\s+(.+?)\s*$/m)?.[1] || null;
}

// The first paragraph of the page, skipping front matter and headings.
function excerpt(source) {
  const body = withoutFrontMatter(source);
  // Heading lines are dropped first, so text directly under a heading still counts.
  const para = body.replace(/^#{1,6}\s.*$/gm, "\n").split(/\n\s*\n/).map((s) => s.trim()).find(Boolean) || "";
  return expandMacros(para.replace(/\s+/g, " "), source);
}

// HTML for a feed description: the description field, else the first paragraph cut short.
function summaryHtml(source, base) {
  const written = field(source, "description");
  return written ? inlineHtml(written, base) : inlineHtml(excerpt(source), base, 300);
}

// code | link or image | bold | italics
const INLINE =
  /`([^`]+)`|(!?)\[((?:!\[[^\]]*\]\([^)]*\)|(?!!\[)[^\]])*)\]\(\s*<?((?:\([^()\s]*\)|[^()\s<>])+)>?(?:\s+"[^"]*")?\s*\)|\*\*(.+?)\*\*|(?<!\w)__(.+?)__(?!\w)|\*([^*\s](?:[^*]*[^*\s])?)\*|(?<!\w)_([^_\s](?:[^_]*[^_\s])?)_(?!\w)/g;

// Converts that small subset of markdown to HTML; everything else stays as text.
// "limit" counts visible characters, so a cut never lands inside a tag or an address.
function inlineHtml(md, base, limit = Infinity) {
  let out = "";
  let room = limit;
  let last = 0;
  const addText = (s) => {
    if (s.length <= room) {
      out += xmlEscape(s);
      room -= s.length;
      return true;
    }
    out += xmlEscape(s.slice(0, Math.max(room - 1, 0))) + "…";
    return false;
  };

  for (const m of md.matchAll(INLINE)) {
    const [all, code, bang, label, href, bold1, bold2, em1, em2] = m;
    if (!addText(md.slice(last, m.index))) return out;
    last = m.index + all.length;

    const inner = code ?? label ?? bold1 ?? bold2 ?? em1 ?? em2;
    const size = bang ? 0 : inner.replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1").length;
    if (size > room) {
      addText(inner);
      return out;
    }
    room -= size;

    if (code !== undefined) out += `<code>${xmlEscape(code)}</code>`;
    else if (href !== undefined) {
      const target = safeUrl(href, base, bang ? ["http:", "https:"] : ["http:", "https:", "mailto:"]);
      if (bang) out += target ? `<img src="${xmlEscape(target)}" alt="${xmlEscape(label)}">` : xmlEscape(label);
      else {
        const content = inlineHtml(label, base);
        out += target ? `<a href="${xmlEscape(target)}">${content}</a>` : content;
      }
    } else if (bold1 ?? bold2) out += `<strong>${inlineHtml(inner, base)}</strong>`;
    else out += `<em>${inlineHtml(inner, base)}</em>`;
  }
  addText(md.slice(last));
  return out;
}

// An absolute address (relative ones resolve against the page), or null for other schemes.
function safeUrl(href, base, schemes) {
  try {
    const u = new URL(href, base);
    return schemes.includes(u.protocol) ? u.toString() : null;
  } catch {
    return null;
  }
}

// ---------- navigator ----------

// Tells Mardo where the site search and the navigator page are.
function bonbonJson() {
  return { type: "application/json; charset=utf-8", body: JSON.stringify({ urlSearch: SEARCH_PATH, mardo: { navigator: NAVIGATOR_PATH } }, null, 2) + "\n" };
}

// Every folder and page as an Open Markdown Bookmark Format list.
// https://github.com/hbroek/open-markdown-bookmark-format
async function navigatorPage(env, url) {
  const { objects } = await listAll(env, "", undefined);
  const root = { folders: new Map(), pages: [] };
  for (const { key } of objects) {
    if (!key.endsWith(".md")) continue;
    const parts = key.slice(0, -3).split("/");
    const name = parts.pop();
    let folder = root;
    for (const part of parts) {
      if (!folder.folders.has(part)) folder.folders.set(part, { folders: new Map(), pages: [] });
      folder = folder.folders.get(part);
    }
    folder.pages.push({ name, link: new URL(encodePath(keyToPath(key)), url).toString() });
  }

  const lines = [`# ${markdownEscape(env.REALM || "My documents")}`, ""];
  const walk = (folder, indent) => {
    for (const [name, child] of [...folder.folders].sort(([a], [b]) => a.localeCompare(b))) {
      lines.push(`${indent}- **${markdownEscape(name)}**`);
      walk(child, indent + "  ");
    }
    for (const page of folder.pages.sort((a, b) => a.name.localeCompare(b.name))) {
      lines.push(`${indent}- [${markdownEscape(page.name)}](<${page.link}>)`);
    }
  };
  walk(root, "");
  return { type: "text/markdown; charset=utf-8", body: lines.join("\n") + "\n" };
}

// ---------- search ----------

// The site search of bonbon.json: ?q=words, answered with a markdown list. A page matches
// when every word is in its address or its text. No heading: Mardo adds its own.
async function searchPage(env, url) {
  const query = (url.searchParams.get("q") || "").trim().slice(0, 200);
  const words = [...new Set(query.toLowerCase().split(/\s+/).filter(Boolean))].slice(0, 10);
  const answer = (body) => ({ type: "text/markdown; charset=utf-8", body: body + "\n" });
  if (!words.length) return answer("Type some words to search for.");

  const { objects } = await listAll(env, "", undefined);
  const recent = objects
    .filter((o) => o.key.endsWith(".md"))
    .sort((a, b) => b.uploaded - a.uploaded)
    .slice(0, SEARCH_SCAN);

  const found = [];
  for (let i = 0; i < recent.length; i += 6) {
    const batch = recent.slice(i, i + 6).map(async (o) => {
      const obj = await env.DOCS.get(o.key);
      if (!obj) return;
      const source = await obj.text();
      const path = keyToPath(o.key);
      const title = pageTitle(source)?.replace(/\{\{[^}]*\}\}/g, "").trim() || path.slice(1);
      const heading = `${title} ${path}`.toLowerCase();
      const text = source.toLowerCase();
      if (!words.every((w) => heading.includes(w) || text.includes(w))) return;
      found.push({
        title,
        link: new URL(encodePath(path), url).toString(),
        inHeading: words.filter((w) => heading.includes(w)).length,
        uploaded: o.uploaded,
        snippet: snippet(source, words),
      });
    });
    await Promise.all(batch);
  }
  if (!found.length) return answer(`No pages match “${markdownEscape(query)}”.`);

  // Pages with the words in their title or address first, then the most recently saved.
  found.sort((a, b) => b.inHeading - a.inHeading || b.uploaded - a.uploaded);
  const lines = found.slice(0, SEARCH_RESULTS).map((p) => {
    const about = p.snippet ? ` — ${markdownEscape(p.snippet)}` : "";
    return `- [${markdownEscape(p.title)}](<${p.link}>)${about}`;
  });
  if (found.length > SEARCH_RESULTS) lines.push("", `Showing ${SEARCH_RESULTS} of ${found.length} pages.`);
  return answer(lines.join("\n"));
}

// A short stretch of the page's text around the first word found in it.
function snippet(source, words) {
  const flat = withoutFrontMatter(source)
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/^#{1,6}\s+.*$/gm, "")
    .replace(/\s+/g, " ")
    .trim();
  const lower = flat.toLowerCase();
  const hits = words.map((w) => lower.indexOf(w)).filter((i) => i >= 0);
  const start = Math.max((hits.length ? Math.min(...hits) : 0) - 60, 0);
  const cut = flat.slice(start, start + 160);
  return (start > 0 ? "…" : "") + cut + (start + 160 < flat.length ? "…" : "");
}

// The characters section 5 of the bookmark format says to escape.
function markdownEscape(s) {
  return s.replace(/[\r\n]+/g, " ").replace(/[\\`*_[\]<>&~|]/g, "\\$&");
}

function generated({ type, body }, headOnly) {
  return new Response(headOnly ? null : body, {
    headers: { "Content-Type": type, Allow: READ_ONLY_ALLOW, "Cache-Control": "private, no-cache, no-transform" },
  });
}

// ---------- helpers ----------

// Escapes text for XML, dropping control characters that XML 1.0 does not allow.
function xmlEscape(s) {
  return String(s)
    .replace(/[\x00-\x08\x0B\x0C\x0E-\x1F]/g, "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function encodePath(p) {
  return p.split("/").map(encodeURIComponent).join("/");
}

function text(body, status = 200) {
  return new Response(body, { status, headers: { "Content-Type": "text/plain; charset=utf-8" } });
}

function methodNotAllowed(allow) {
  return new Response("Method not allowed\n", { status: 405, headers: { Allow: allow } });
}

function preconditionFailed(msg, current) {
  const headers = { "Content-Type": "text/plain; charset=utf-8" };
  if (current) headers.ETag = current.httpEtag;
  return new Response(msg + "\n", { status: 412, headers });
}
