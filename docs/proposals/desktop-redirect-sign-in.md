# Desktop sign-in by redirect

Status: built, without the device-code fallback (the first version of the server needs no old flow). Touches `cilica-server` and `apps/desktop`.

## Why

Today the desktop app signs in with device authorization: the app shows a code, opens `<server>/device`, and the person checks that the browser shows the same code before approving. Comparing codes is the only thing that stops someone sending a person their own `/device` link and getting them to approve it, and it's the part of the flow people find awkward.

A redirect sign-in removes the comparison and keeps everything the browser gives us (passkeys on any domain, social sign-in, magic links, two-factor). The app listens on a loopback address, the browser sends the approval back to it, and the app swaps it for a session. It's the flow VS Code, Slack and Figma use (OAuth authorization code with PKCE, RFC 7636, for native apps per RFC 8252).

It resists phishing without a code check. If someone sends a person a sign-in link carrying the sender's own parameters, the approval goes to `127.0.0.1` on the person's computer, where no app is waiting for it. Even if it were caught there, it can't be used without the PKCE verifier, which stays in the sender's app.

## The flow

1. The person clicks "Sign in". The app makes a PKCE verifier (32 random bytes, base64url) and its S256 challenge, plus a random `state`, and opens a listener on `127.0.0.1:0` (any free port).
2. The app opens `<server>/desktop-sign-in?client_id=cilica-desktop&redirect_uri=http://127.0.0.1:<port>/callback&code_challenge=…&code_challenge_method=S256&state=…&device_name=…`.
3. The page signs the person in if needed (`/signin?next=…`, every method), then asks "Sign in to Cilica on Neo's MacBook?" with **Allow** and **Cancel**.
4. Allow: the page posts to the server, gets back a one-use code, and redirects to `http://127.0.0.1:<port>/callback?code=…&state=…`. Cancel redirects with `error=access_denied`.
5. The app checks `state`, answers the browser with a short "You're signed in. You can close this tab." page, posts the code and verifier to the server, and gets `{ access_token, token_type: "Bearer" }`. It stores the token in the keychain as it does now and brings its window to the front.

**No fallback.** The first version of the server needs no old flow, so the app signs in only this way. Device authorization is still configured on the server but unused, and is due to be removed with its `/device` page and `device_code` table.

## Server (`cilica-server`)

**Why a small plugin, not a built-in one.** Better Auth has nothing that turns a browser approval into a separate session for a first-party native app:

- `one-time-token` hands over the browser's own session, so the desktop and the browser would share it. Signing out one would sign out the other, and the device list would be wrong.
- `@better-auth/oauth-provider` issues OAuth access tokens, not sessions, so `requireSession` and every route would have to learn a second kind of token.

So `src/auth/desktop-sign-in.ts` adds a Better Auth plugin (`desktopSignIn`, built with `createAuthEndpoint` like the built-in plugins). It mints the session with `internalAdapter.createSession(user.id)`, exactly as `deviceAuthorization` does, so the desktop session is the same kind of Better Auth session as today.

**Endpoints**

| Route                                | Who calls it                 | What it does                                                                                                                                                                                                                                                                                                                         |
| ------------------------------------ | ---------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `POST /api/auth/desktop/authorize`   | The page, with its cookie    | Checks `client_id` is `cilica-desktop`, `redirect_uri` is exactly `http://127.0.0.1:<port>/callback` or `http://[::1]:<port>/callback` (any port, nothing else: no `localhost`, no other path, RFC 8252 §7.3), and `code_challenge_method` is `S256`. Stores a hash of a random code with the user id, challenge and redirect URI, valid for 60 seconds. Returns the redirect URL. |
| `POST /api/auth/desktop/token`       | The app                      | Takes `code`, `code_verifier` and `redirect_uri`. Deletes the code before anything else, so it works once. Checks it hasn't expired, the redirect URI matches, and S256(verifier) equals the challenge (constant-time). Refuses a suspended account. Creates the session and returns the same shape as `/device/token`, so the app handles both alike. |

- **Storage.** Better Auth's existing `verification` table (identifier `desktop-sign-in:<code hash>`). No new table, no migration.
- **Errors** are `HttpError`-style messages for people, such as "This sign-in link has expired. Start signing in again from the Cilica app."
- **Rate limits** (`customRules` in `src/auth/auth.ts`, per minute): `/desktop/authorize` 30 and `/desktop/token` 10.
- **Logs.** Never the code, verifier, challenge or state. `Logger` redacts these by field name, so add `code_verifier` and `state` to the redaction list if they aren't there.
- **Page.** `src/web/client/pages/DesktopSignIn.tsx`, routed at `/desktop-sign-in`, built from the same pieces as `Device.tsx`. It shows the device name.
- **Audit.** None. This is the person signing themselves in, not an admin action. The new session shows in the account's session list like any other.

**Tests** (real Postgres, `bun test`):

- The happy path, and that the session it returns works with `requireSession`.
- Refusals: a wrong verifier, a reused code, an expired code, and a changed redirect URI.
- Redirect URIs that are refused: `https://evil.example`, `http://localhost`, `http://127.0.0.1/other`, and `http://10.0.0.1/callback`.
- A wrong client id, a `plain` challenge method, an account suspended between authorize and token, and authorize with no session.
- Rate limits.
- Logs never contain the code, verifier or state.

**Docs:**

- `docs/auth-and-accounts.md`: How each client signs in, the rate-limit table, and capabilities.
- `docs/web-pages.md`: the new page.

## App (`apps/desktop`)

- **`cilica-sync`** (`account/browser.rs`): `Pkce` (verifier, S256 challenge, state) and `LoopbackListener` (binds `127.0.0.1:0`, answers each connection on its own task, takes only a `/callback` carrying this sign-in's state, holds the browser until the app has the session and then sends it back to the server's `/desktop-sign-in?result=…` page (it never draws a page of its own), stops on cancel or after 15 minutes). `Account::start_sign_in(address, device_name)` returns `BrowserSignIn { id, url, server }`; the background task swaps the code (`ServerClient::exchange_sign_in_code`) and keeps the token as before. The device poller is gone.
- **`commands/account.rs`.** `account_start_sign_in` passes the computer's name, opens the page and remembers the calling window, which comes back to the front when `sign_in_finished` reports success.
- **UI** (`AccountStep.tsx`, `AccountPage.tsx`). The waiting state is `BrowserSignInPanel`: "Finish signing in to … in your browser", with Open the page again and Cancel. No code.
- **Tests.** The fake servers answer `/api/auth/desktop/token`, and tests play the browser with `testing::allow_in_browser` / `answer_in_browser`.

## Order

Server and app together; there is no old flow to stay compatible with.

## Decisions

- **The Allow click stays**, so it's clear which device is being added.
- **No `cilica://` deep link.** Loopback works without registering a URL scheme, and another app can't claim it.
