---
title: Published artifacts
summary: How published artifact bundles are served, who can open them, and the trust boundary that applies to the HTML inside
read_when:
  - Publishing artifacts for people outside the app
  - Deciding between public and private visibility
  - Reviewing the security model of served artifact HTML
  - Putting a reverse proxy or a second hostname in front of the viewer
  - Publishing large files such as long videos
---

# Published artifacts

A published artifact is a self-contained bundle — HTML plus any assets — stored on disk and served at `/artifacts/<short-code>`. Team members (admins and non-invited members) can publish, update, and delete bundles via the HTTP API (`/api/published-artifacts`), the Publish menu in the artifact pane, or the built-in chat tools; non-admins are restricted to bundles they created and threads they own, while admins can manage any bundle. Invited outside collaborators (`invited = 1` outside the `GOOGLE_ALLOWED_DOMAINS` / `GOOGLE_ALLOWED_EMAILS` allowlist) cannot publish or mutate published bundles. Reading follows the rules below.

## Visibility

A bundle is either `public` or `private`.

**Public** is served to anyone who reaches the URL. No session, no token, no expiry, no rate limit. Treat the short code as the only thing standing between the bundle and the open internet.

**Private** requires a session, and that is the whole check. The viewer asks "is this request signed in?", never "is this the person who created it". So **a private artifact is readable by every signed-in user of the instance**, not only by its author. The same holds for its metadata and for the substring search across recent bundle contents. Private means *inside the instance*, not *mine*.

Anonymous requests for a private bundle are redirected to `/login`, using the forwarded host so the redirect lands on whatever hostname the browser actually used.

## Scoped API keys (`artifacts:publish`)

Bot accounts and CLI integrations can use an `artifacts:publish` scoped API key without full API access:

- Non-admins (both cookie/unscoped users and `artifacts:publish` scoped keys) can create, update, upload files to, toggle visibility (`private` ↔ `public`, defaulting to `private`), and delete bundles they created (`created_by = user_id`), and only from their own threads/artifacts. Mutating another user's bundle or publishing from another user's thread returns 403.
- An `artifacts:publish` API key is further isolated on reads: `GET /api/published-artifacts` and `GET /api/published-artifacts/<code>` return only bundles created by that key's user, and unrelated routes (including `/api/published-artifacts/search`) reject it. Bot accounts should only hold scoped API keys; `/artifacts/<code>` HTML viewing remains cookie- or asset-token-authenticated (for `private` bundles) or open (for `public` bundles).

## Working on a published artifact from a chat

With the `artifacts.published_links` feature on (Settings → Features), a published bundle can be linked to any number of chats, harness sessions included. Linked bundles show up under **Published** in the chat's Artifacts view, rendered live: the view polls the chat's links and reloads the page whenever the bundle's `updated_at` changes, so you see each update without opening another tab. A link is only a pointer; the bundle stays the single copy, and unlinking never deletes it.

Links are made automatically when a bundle is published or updated from a chat:

- the Publish button in the artifact pane and the agent's `publishArtifact` / `updatePublishedArtifact` tools link to the chat they run in;
- `agents-cli published-artifacts publish|update|put` sends `X-Agents-Pane` from `HERDR_PANE_ID`, so running it in a harness session's terminal links the bundle to that session's chat (only when exactly one open session, owned by the caller, uses that pane); `--link-thread <id>` or `STRANGER_AGENTS_THREAD_ID` names a chat explicitly (`X-Agents-Thread`).

By hand: **+ Link published** in the Artifacts view, or `agents-cli published-artifacts link <code>`. API: `GET|POST|DELETE /api/threads/<id>/published-links`, `POST /api/published-artifacts/<code>/link`. Only the chat's owner can link or unlink; anyone who can read the chat sees its links.

## The trust boundary

It is tempting to describe published HTML as admin-trusted content, because publishing requires an admin. That describes who pressed publish, not who wrote the markup.

In an agent deployment the HTML is usually written by a model, from material the model just read: tickets, email, web pages, chat history, uploaded files. The row records the admin who invoked the tool; the author of the bytes is a model summarising third-party input. Anyone reasoning about this feature should assume **artifact HTML can contain whatever an attacker managed to get in front of the model**, and that prompt injection is the delivery mechanism.

That matters because of where the bundle runs.

## How bundles are isolated

The viewer serves bundle bytes from the same origin as the dashboard and the management API, so isolation comes from the response headers. **Every** response from `/artifacts/<code>/…` carries:

- `Content-Security-Policy: sandbox allow-scripts allow-popups allow-popups-to-escape-sandbox allow-forms allow-modals allow-downloads` — on the root document, child HTML pages, SVG, range (206) responses and everything else. A document served this way runs in an opaque origin: it can run its own script, but it cannot read the viewer's cookies or storage, and its requests to `/api/*` are cross-site (`Origin: null`), so `SameSite=Lax` keeps the session cookie off them and the CSRF guard rejects cookie-authenticated mutations.
- `X-Content-Type-Options: nosniff`.
- Job-built bundles add a second, stricter lockdown policy (`lib/published-artifact-headers.ts`); browsers enforce both.

A sandboxed document's own asset requests are cross-site too, so private bundles can't use the session cookie for them. Every HTML document in a private bundle gets a `<base href>` on a short-lived HMAC token lane (`/artifacts/<code>/@t=<token>/`), and token-lane responses are CORS-open so module scripts, fonts and `fetch()` work. A request with only a cookie never gets CORS headers.

**These headers are the whole boundary.** A proxy or CDN in front of the app must pass `Content-Security-Policy` through unchanged; one that *sets* its own CSP replaces the sandbox and puts bundle script back on the app origin, acting as whoever views it. Check with `curl -sI https://<host>/artifacts/<code>/` after any edge change. The sturdier long-term shape is serving bundles from a separate registrable domain, so the app origin never serves untrusted bytes at all.

## Serving artifacts from a second hostname

Deployments often put public artifacts on a separate hostname with no auth in front of it, so a link can be handed to someone outside the team. Two things are worth knowing before relying on that.

**It works because the session cookie is host-only.** `buildSessionCookie()` sets `Path`, `HttpOnly`, `SameSite` and `Max-Age`, and no `Domain`. A second hostname therefore never receives the cookie, so a bundle served there has no session to borrow. Adding a `Domain` attribute later would remove that boundary silently.

**The route does not gate on hostname.** The login redirect uses the configured `STRANGER_AGENTS_URL`, not request headers. A public bundle is served on *any* hostname that reaches the app, including the app's own — and the dashboard's own "open" control uses a relative URL, so opening an artifact from the listing loads it on the app origin. A second hostname changes the links you hand out; it does not stop the bundle from being served next to the session.

Private bundles are necessarily served from the origin that holds the session, so they are not covered by the split at all.

## Large files

A bundle upload (`POST /api/published-artifacts` or a multipart `PATCH /api/published-artifacts/<code>`) is one request held in memory and capped at `PUBLISHED_ARTIFACT_MAX_BYTES` (default 20 MB). Bigger files go one per request, streamed to disk:

| Method | Path | |
|---|---|---|
| PUT | `/api/published-artifacts/<code>/files/<path>` | Raw request body becomes `<path>` in the bundle (created or replaced). Send `Content-Length`. |
| DELETE | `/api/published-artifacts/<code>/files/<path>` | Remove one file. The bundle's root file can't be removed. |

Both need an admin session or the bundle owner's session (member or `artifacts:publish` key), like `PATCH`. The body is written to a temp file next to the target and renamed into place, so viewers see the old file or the new one, never a partial one. Paths go through the same checks as bundle uploads (no `..`, absolute paths, ignored names, or symlinks inside the bundle). Both responses return the bundle's updated `fileCount` and `totalBytes`.

| Env | Default | |
|---|---|---|
| `PUBLISHED_MEDIA_MAX_FILE_BYTES` | 95 MB | One streamed file |
| `PUBLISHED_MEDIA_MAX_BYTES` | 250 MB | The whole bundle after the upload |

Both caps are checked against `Content-Length` before anything is written and again against the bytes actually received; an upload that overflows, comes up short, or is aborted leaves no trace and the old file in place. Over a cap the answer is 413.

**A proxy or CDN in front of the app caps a single request too.** Cloudflare rejects request bodies over about 100 MB on most plans, which is why the per-file default sits just under it. Raise `PUBLISHED_MEDIA_MAX_FILE_BYTES` only on installs nothing like that sits in front of. For a longer video behind such a proxy, encode it smaller or split it (for example HLS segments).

`proxy.ts` deliberately skips `/api/published-artifacts/<code>/files/…`: Next.js copies a proxied request's body into memory and silently cuts it off at `experimental.proxyClientMaxBodySize`. The route does its own CSRF check and auth.

From the CLI, `published-artifacts publish --dir` and `update <code> --dir` handle this for you: the root file and files up to 8 MB go in the normal multipart request (kept under `PUBLISHED_ARTIFACT_MAX_BYTES`, read from the CLI's environment, default 20 MB), and each larger file is then streamed with a progress line. One file at a time:

```bash
agents-cli published-artifacts put <code> ./talk.mp4 --path media/talk.mp4
agents-cli published-artifacts rm <code> media/old.mp4
```

If a streamed file fails during `publish --dir`, the bundle already exists without it; the CLI prints the `update <code> --dir` command that finishes the job. `update --dir` replaces the bundle first, so a failure there leaves the bundle without the file that failed.

## Operating notes

- Public bundles are sent with `Cache-Control: public, max-age=86400`; private ones with `private, no-store`.
- Every response that serves bundle bytes carries `X-Robots-Tag: noindex`, public and private alike. It is a crawling directive, not access control. A reverse proxy or CDN in front of the viewer must pass that header through; one that strips response headers makes public bundles indexable again.
- Deleting a published artifact removes the row and the bundle directory, and the link stops working. There is no expiry and no revocation short of that. Because public bundles are cacheable for a day, a browser or CDN may keep serving a deleted (or newly private) public bundle for up to 24 hours.
