# mardo-r2

**Your own web of Markdown:** a small Cloudflare Worker that keeps your notes and posts in R2, lets you read and edit them in [Mardo](https://github.com/hbroek/mardo), and publishes the ones you choose.

## Why

- **A web for Markdown.** Pages are stored and served as Markdown. The Worker adds no HTML, styles or scripts, so the reader controls how they look, and a link leads to something readable.
- **No silo.** Your writing is plain `.md` files in your own storage, easy to bring in from other Markdown tools and to take out again. AI tools can read the same text.
- **Write where you read.** Edit, create and delete pages from Mardo. A save that would overwrite a newer version is refused.
- **Private until you say so.** One line, `published: true`, makes one page public.
- **Writers' basics.** Links, simple styling, any length, and edits that show up in the feed.
- **Small pieces, loosely joined.** Plain HTTP, RSS 2.0 with `source:markdown`, OPML, `bonbon.json` and a Markdown bookmark list. No format of its own to lock you in.
- **Small enough to read.** One source file, no database, no runtime dependencies.

## Quick setup

You need Node.js and a Cloudflare account with R2 enabled.

```sh
npm install
npx wrangler login
npx wrangler r2 bucket create mardo-docs     # say no to adding a binding
npm run deploy                               # prints your address
openssl rand -hex 32                         # your token: save it
npx wrangler secret put AUTH_TOKEN           # paste the token when asked
```

Open the address in Mardo and add the token as a bearer token for that site. Details and troubleshooting are under [Detailed setup](#detailed-setup).

It is a Worker rather than a Pages project because there is no static site to host.

## HTTP interface

The page `/notes/todo` is stored in R2 as `notes/todo.md` (`/notes/todo.md` reaches the same file).

| Request | What happens |
|---|---|
| `GET /notes/todo` | Returns the page as `text/markdown` with `ETag`, `Last-Modified` and `Allow: GET, HEAD, PUT, DELETE, OPTIONS`. `304` if `If-None-Match` matches |
| `GET /notes/` | Markdown index of the folder (subfolders, then pages newest first), with `Allow: GET, HEAD, POST, OPTIONS` |
| `PUT /notes/todo` | Saves. `201` on create, `204` on update. `412` if `If-Match` no longer matches (page changed meanwhile). `If-None-Match: *` means create only |
| `POST /notes/` | New page in that folder. Returns `201` + `Location`. See [New page names](#new-page-names) |
| `DELETE /notes/todo` | Deletes (`204`). `412` if `If-Match` is stale |
| `OPTIONS /notes/todo` | Returns `Allow` |
| `GET /.well-known/bonbon.json` | Names the site search (`urlSearch`) and the navigator page (`mardo.navigator`). Needs the token |
| `GET /.well-known/search?q=words` | Markdown list of matching pages. Needs the token. See [Site search](#site-search) |
| `GET /.well-known/navigator.md` | All folders and pages as a bookmark list. Needs the token. See [Navigator](#navigator) |
| `GET /feed.xml` | RSS 2.0 feed of published pages. No sign-in needed. See [RSS feed](#rss-feed) |
| `GET /.well-known/toc.opml` | OPML outline of published pages, newest first (Mardo's Bonbon mode). No sign-in needed |

- Pages are sent with `Cache-Control: no-transform`. Without it, Cloudflare can compress a page and mark its `ETag` as weak (`W/"…"`). Mardo then saves without `If-Match`, and a newer version is silently overwritten.
- `If-Match` is optional. A `PUT` or `DELETE` without it overwrites or deletes unconditionally.
- A missing page returns `404` with `Allow: PUT`, so an HTTP client can create it with `PUT`. Mardo does not offer editing on a `404`; see [Creating pages in Mardo](#creating-pages-in-mardo).
- A folder requested without its trailing slash (`/notes`) redirects to `/notes/` if there is no page of that name.
- Only files ending in `.md` are listed.

### New page names

The name is taken from the first of these that is present:

1. `Slug` header
2. `?name=` query parameter
3. `slug:` in the front matter
4. `title:` in the front matter
5. first `# heading`
6. the current date and time (UTC)

It is turned into a slug (`Shopping List` becomes `shopping-list`). If that name is taken, `-2`, `-3` and so on is added. The name is set only when the page is created; changing `slug:` or `title:` later does not rename it.

## Publishing a page

Add `published: true` to a page's front matter to let anyone with its address read it without signing in:

```markdown
---
title: Shopping List
slug: shopping
published: true
---
```

- The front matter must start on the first line, and `published:` must not be indented.
- The earlier name, `publish:`, still works. If a page has both, `published:` decides.
- Only reading that page is public. Editing and deleting still need the token.
- Folder indexes stay private. Published pages are listed publicly in the [RSS feed](#rss-feed) and in `/.well-known/toc.opml`, which gives readers Mardo's previous and next arrows in Bonbon mode. Private pages are in neither, so they have no arrows; `/home` is left out of both too. They do not make linked pages or files public.
- Remove the line or set `published: false` to make the page private again.
- Without credentials, the response says the page is read-only (`Allow: GET, HEAD, OPTIONS`).

## Creating pages in Mardo

1. Open a folder address, with the trailing slash, such as `/notes/`. A folder that does not exist yet works too (`/blog/`).
2. Click **New page here**.
3. Fill in `title:` (or add `slug:`), write the page and save.

A folder exists once it has a page in it.

## Navigator

`/.well-known/navigator.md` lists the folders and pages of the collection in the [Open Markdown Bookmark Format](https://github.com/hbroek/open-markdown-bookmark-format): folders first, then pages, by name. It is generated on each request, so it is always current and cannot be edited.

`/.well-known/bonbon.json` points to it:

```json
{ "urlSearch": "/.well-known/search", "mardo": { "navigator": "/.well-known/navigator.md" } }
```

Both always need the token, even when `PUBLIC_READ` is `"true"`. Mardo shows the list when its version supports `mardo.navigator`.

## Site search

Words typed in Mardo's address bar while you are on the site also search your notes (Bonbon's `urlSearch`). Older Mardo builds show these results only with **Bonbon mode** on.

- A page matches when every word appears in its title, address or text, including front matter. Case is ignored, and parts of words count.
- Pages with the words in the title or address come first, then the most recently saved. Up to 30 are shown, each with a short extract.
- It needs the token, even when `PUBLIC_READ` is `"true"`.
- Each search reads every page (up to the 900 most recently saved), so it gets slower as the collection grows.

## RSS feed

`https://mardo-r2.<your-subdomain>.workers.dev/feed.xml` is an RSS 2.0 feed anyone can read. It contains only pages with `published: true`, up to 50, newest first.

| Feed field | Taken from |
|---|---|
| title | `title:`, else the first `# heading`. Left out if the page has neither |
| date | `pubDate:` (such as `Fri, 13 Nov 2026 15:47:54 GMT`), else `date:` (the creation date, such as `2026-11-30`), else when the page was last saved |
| description | `description:`, else the first paragraph, cut at 300 visible characters |
| category | one for each of `tags:`, written `a, b` or `[a, b]` (not as a `- item` list) |
| link | `canonical_url:` (a full `http` or `https` address, for a post that first appeared elsewhere), else the page. `guid` and `toc.opml` always use the page |

- The front matter of a published `/home` can also set `language:` (default `en-us`), `copyright:`, `image:`, `bluesky:`, `mastodon:`, `twitter:` and `blogroll:`.
- A `/home` page with `published: true` describes the feed: its title (`title:` or first heading) and description (`description:` or first paragraph) become the channel's (the description as plain text, with links reduced to their text), and the channel links to it. It is not listed as an item, or in `toc.opml`.
- Without a published `/home`, the channel is named by `REALM` and links to the feed itself. The feed always includes `<atom:link rel="self">`.
- Each item also has `<source:markdown>` (namespace `https://source.scripting.com/`) with the whole page as stored, **including all front matter**, so that readers such as Mardo can expand `{{page.key}}` macros. Don't put private notes in the front matter of a published page.
- Item descriptions turn links, images, `**bold**`, `*italics*` and inline code into HTML. Other markdown appears as typed.
- Links and images may use `http` or `https` (links also `mailto`). Images must be publicly reachable: this Worker does not host image files.
- `toc.opml` uses the same dates to order pages. Set `date:` or `pubDate:` if you don't want an edit to move a page to the top; neither is added for you.
- Only the 900 most recently saved pages are examined.
- Links point to the markdown itself, not to an HTML page.

### How the feed is built and cached

Because the feed and `toc.opml` are public, a request does not scan your pages. Both are rebuilt and stored in R2 as `_public.json` every time a page is saved, created or deleted through the Worker (which makes those requests a little slower as the collection grows). Public requests read that one object, and the result is cached for 60 seconds. The `X-Feed-Cache` response header shows `HIT` or `MISS`; Cloudflare's documentation does not say whether this cache works on a `workers.dev` address.

- An unpublished page can linger in caches for up to 60 seconds.
- Changes made outside the Worker (`wrangler r2 object put` or `delete`, the dashboard) and changes to `REALM` or the feed code do not rebuild the feed. Save any page, or delete the stored copy so the next request rebuilds it:

  ```sh
  npx wrangler r2 object delete mardo-docs/_public.json --remote
  ```
- A build that started before another change cannot overwrite the newer feed.
- If the feed can't be rebuilt after a change, the stored copy is marked invalid. Until the next successful save, public requests that miss the cache build the feed from your pages without storing it. If it can't even be marked, the copy is removed if possible and the request returns `500`, saying the page change was made but the feed was not updated.
- This limits the cost of each request, not the number of requests. Use Cloudflare rate limiting for that.

## Project layout

```
├── LICENSE             MIT
├── wrangler.jsonc      Worker config ("main" points at src/index.js)
├── package.json
├── src/index.js        the Worker
├── scripts/deploy.mjs  deploys, using wrangler.local.jsonc if present
└── test/
    ├── smoke.mjs       smoke test (Miniflare, in-memory R2)
    └── feed.mjs        feed races and storage failures
```

## Verified with Mardo

On a deployed Worker:

- A page with `published: true` can be read without signing in, and can still be edited and saved.
- Saving an out-of-date copy is refused with `412`, so the newer version is not overwritten.
- Creating a page with **New page here** works, and so does deleting a page.
- Mardo shows the RSS feed using each item's `<source:markdown>`.

Mardo's source code shows that it sends no `Slug` header or `?name=` when creating a page, so there the name comes from the page's own text (see [New page names](#new-page-names)).

## Detailed setup

### Setup

Wrangler is installed inside the project, so run it as `npx wrangler`. A bare `wrangler` gives `command not found`.

```sh
npm install
npx wrangler login
npx wrangler r2 bucket create mardo-docs
npm run deploy
```

If `wrangler r2 bucket create` offers to add a binding to your config, say **no**. `wrangler.jsonc` needs only the `DOCS` binding.

Deploy prints the Worker's address: `https://mardo-r2.<your-subdomain>.workers.dev`.

#### If npm skips install scripts

Newer npm versions may warn that `esbuild` and `workerd` have unapproved install scripts. Wrangler needs both (`esbuild` to deploy, `workerd` for local dev):

```sh
npm install-scripts approve esbuild workerd
npm rebuild esbuild workerd
```

`fsevents` can stay unapproved. It is an optional macOS file watcher.

#### `npm audit` warnings

`npm install` may report vulnerabilities. The Worker has no runtime dependencies; the packages installed here are development tools. Avoid `npm audit fix --force`, which can downgrade or break Wrangler.

### Set the access token

The Worker checks requests against a secret named `AUTH_TOKEN`. Until it is set, every request gets `401`, except the feed, `toc.opml`, reads of published pages and those allowed by `PUBLIC_READ`.

```sh
TOKEN=$(openssl rand -hex 32)
echo "$TOKEN"                    # save this in your password manager
printf %s "$TOKEN" | npx wrangler secret put AUTH_TOKEN
npx wrangler secret list         # should show "name": "AUTH_TOKEN"
```

Type `AUTH_TOKEN` literally: it is the secret's name. The token is the value, which is piped in. A secret applies without redeploying, after a few seconds.

Run the same commands again to replace the token.

### Check the deployment

In the same terminal, so `$TOKEN` is still set:

```sh
BASE=https://mardo-r2.<your-subdomain>.workers.dev

# save a page: expect 201 (204 if it already exists)
curl -i -X PUT "$BASE/notes/hello" \
  -H "Authorization: Bearer $TOKEN" -H "Content-Type: text/markdown" \
  --data-binary $'# Hello\n\nFirst note from R2.\n'

# load it back: expect 200 with ETag and Allow headers
curl -i "$BASE/notes/hello" -H "Authorization: Bearer $TOKEN"
```

#### If you get `401`

- The command still has a placeholder instead of the real token.
- `$TOKEN` is empty because this is a new terminal window.
- `npx wrangler secret list` does not show `AUTH_TOKEN`. If it shows your token as the *name*, delete that entry with `npx wrangler secret delete <that-name>` and set a new token as above.
- The value has a typo or stray space. Set the token again.

### Connect Mardo

Open `https://mardo-r2.<your-subdomain>.workers.dev/` in Mardo and add Site credentials for it, using either:

- **Bearer token**: the `AUTH_TOKEN` value
- **Basic auth**: any username (or the one in `AUTH_USER`), password = `AUTH_TOKEN`

### Configuration

Set in `wrangler.jsonc` (or `wrangler.local.jsonc`, if you have one), then run `npm run deploy`.

| Setting | Default | Meaning |
|---|---|---|
| `PUBLIC_READ` | `"false"` | `"true"` lets anyone read every page and folder index. Writes still need the token |
| `AUTH_USER` | `""` | Required username for Basic auth. Empty accepts any |
| `PUBLIC_URL` | `""` | Address used for links in the feed and `toc.opml`. Empty uses the address of the request |
| `REALM` | `"My documents"` | Sign-in prompt name, OPML title and fallback feed title |
| `AUTH_TOKEN` | none | Secret, set with `wrangler secret put`. Never put it in `wrangler.jsonc` |

`wrangler.jsonc` also sets `workers_dev: true` (serve on the `workers.dev` address) and `preview_urls: false` (no separate address for each version, which would use the same bucket).

### Custom domain

To serve the Worker on your own domain, which must be a zone in the same Cloudflare account:

1. Copy `wrangler.jsonc` to `wrangler.local.jsonc`. Git ignores the copy, so your settings stay out of the repository.
2. In the copy, add the route and set `PUBLIC_URL`:

   ```jsonc
   "routes": [{ "pattern": "docs.example.com", "custom_domain": true }],
   // and under "vars":
   "PUBLIC_URL": "https://docs.example.com"
   ```
3. Run `npm run deploy`, which uses the copy. Deploying creates the DNS record and certificate.

A bare `npx wrangler deploy` reads `wrangler.jsonc` and would not include your settings.

The `workers.dev` address keeps working while `workers_dev` is `true`. Saved sign-ins in Mardo are per site, so add the token for each address you use. After changing `PUBLIC_URL`, save any page (or delete `_public.json`, as under [RSS feed](#rss-feed)) to rebuild the links.

### Import existing notes

```sh
npx wrangler r2 object put mardo-docs/notes/foo.md --file foo.md --remote
```

For a folder of files:

```sh
for f in *.md; do
  npx wrangler r2 object put "mardo-docs/notes/$f" --file "$f" --remote
done
```

### Local dev

```sh
echo 'AUTH_TOKEN=dev' > .dev.vars
npm run dev     # http://localhost:8787/ with a simulated R2 bucket
npm test        # smoke test of load, save, conflict, create, list, delete and auth
```

Mardo allows plain `http` for localhost, so it can point straight at the local server. Keep `.dev.vars` out of version control.

## License

[MIT](LICENSE)
