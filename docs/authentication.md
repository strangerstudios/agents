---
title: Authentication
summary: Configure how users sign in — email-only, magic link, or Google OAuth
read_when:
  - Setting up authentication for a new Stranger Agents instance
  - Switching between auth modes
  - Configuring Google Workspace SSO
  - Troubleshooting login issues
---

# Authentication

Stranger Agents supports four authentication modes. Email-based modes are invite-only by default; Google OAuth and Cloudflare Access can auto-provision users after their identity is verified.

Set the mode with a single environment variable:

```bash
AUTH_MODE=email-only   # or magic-link, google, cloudflare-access
```

## Auth Modes

| Mode | Verification | Best For |
|------|-------------|----------|
| `email-only` | None — enter email, instant session | Local dev, trusted networks behind VPN/CF Access |
| `magic-link` | Email link (10 min expiry, single use) | Small teams, no Google Workspace |
| `google` | Google OAuth consent flow | Teams with Google Workspace, SSO |
| `cloudflare-access` | Cloudflare Access identity header (auto sign-in) | Apps already behind a Cloudflare Tunnel + Access policy |

All modes create the same JWT session cookie (30-day expiry). Switching modes doesn't invalidate existing sessions.

---

## Email-Only

The simplest mode. User enters their email, gets an instant session. No email is sent.

**⚠️ Important:** This mode performs no identity verification. Only use it behind a network-level gate (Cloudflare Access, VPN, localhost).

### Configuration

```bash
AUTH_MODE=email-only
```

No additional env vars required.

### How It Works

1. User enters email on `/login`
2. Server checks if email exists in `users` table
3. If found → JWT session cookie set, redirect to `/`
4. If not found → "Account not found" error

---

## Magic Link

User enters their email and receives a sign-in link. Clicking the link creates a session.

### Configuration

```bash
AUTH_MODE=magic-link

# Email provider: ses or resend
EMAIL_PROVIDER=ses

# Sender identity
EMAIL_FROM_ADDRESS=info@yourdomain.com
EMAIL_FROM_NAME=Your App Name
```

#### AWS SES

```bash
EMAIL_PROVIDER=ses
AWS_SES_REGION=us-east-1
AWS_SES_ACCESS_KEY_ID=AKIA...
AWS_SES_SECRET_ACCESS_KEY=...
```

**Prerequisites:**
- AWS account with SES enabled
- Sender email or domain verified in SES
- If still in SES sandbox, recipient emails must also be verified

#### Resend

```bash
EMAIL_PROVIDER=resend
RESEND_API_KEY=re_...
```

**Prerequisites:**
- Resend account at [resend.com](https://resend.com)
- Sender domain verified in Resend dashboard

### How It Works

1. User enters email on `/login`
2. Server generates a single-use token (stored in `auth_tokens` table)
3. Email sent with a link to `/api/auth/verify?token=...`
4. User clicks link → token consumed, JWT session created
5. Token expires after 10 minutes or first use

### Privacy

The login endpoint never reveals whether an email exists. Both registered and unregistered emails get the same "check your inbox" response.

---

## Google OAuth

Users sign in with their Google account. Optionally restricted to specific Google Workspace domains (`GOOGLE_ALLOWED_DOMAINS`) and/or exact email addresses (`GOOGLE_ALLOWED_EMAILS`).

### Configuration

```bash
AUTH_MODE=google
GOOGLE_CLIENT_ID=123456789.apps.googleusercontent.com
GOOGLE_CLIENT_SECRET=GOCSPX-...

# Optional: restrict to specific domains (comma-separated)
# Leave empty to allow any domain
GOOGLE_ALLOWED_DOMAINS=yourdomain.com,anotherdomain.com

# Optional: restrict to specific exact email addresses (comma-separated)
# Leave empty to allow any email on the allowed domains (or any Google account if both are empty)
GOOGLE_ALLOWED_EMAILS=alice@yourdomain.com,bob@example.com
```

When both `GOOGLE_ALLOWED_DOMAINS` and `GOOGLE_ALLOWED_EMAILS` are set, they intersect (an account must match **both** lists) so adding `GOOGLE_ALLOWED_EMAILS` always narrows access. Setting only `GOOGLE_ALLOWED_EMAILS` (with `GOOGLE_ALLOWED_DOMAINS` empty) allows those exact accounts across any Google domain, including personal Gmail accounts. A non-empty allowlist containing no valid entries fails closed rather than opening sign-in.

### Google Cloud Setup

1. Go to [Google Cloud Console](https://console.cloud.google.com/)
2. Create a project (or select existing)
3. Navigate to **APIs & Services → OAuth consent screen**
   - Choose **Internal** for Workspace-only access, **External** for any Google account
   - Add scopes: `openid`, `email`, `profile`
4. Navigate to **APIs & Services → Credentials**
   - Click **Create Credentials → OAuth client ID**
   - Application type: **Web application**
   - Add authorized redirect URI:
     ```
     https://your-agents-domain.com/api/auth/callback
     ```
   - Copy the **Client ID** and **Client Secret**

The same client can also serve the per-person **Google connection** (Docs, plus optional Google Drive via `GOOGLE_CONNECTION_ACCESS`) if you add its callback `https://your-agents-domain.com/api/manage/plugin-secrets/google/callback`, enable the Google Docs API (and Google Drive API if enabled), and add the scopes; or set `GOOGLE_CONNECTION_CLIENT_ID` / `GOOGLE_CONNECTION_CLIENT_SECRET` to use a separate client. See [plugins/google/README.md](../plugins/google/README.md).

### How It Works

1. User clicks "Sign in with Google" on `/login`
2. Redirect to Google consent screen
3. Google redirects back to `/api/auth/callback?code=...`
4. Server exchanges code for ID token, verifies email
5. If `GOOGLE_ALLOWED_DOMAINS` and/or `GOOGLE_ALLOWED_EMAILS` are set, checks the verified email against the allowlist (a user an admin adds in Manage → Users from outside the allowlist is marked invited and let in, so you can invite an outside collaborator without opening the whole domain or allowlist; users added from inside the allowlist are ordinary members; emails are stored lowercase)
6. User looked up or auto-created in `users` table
7. JWT session created, redirect to `/`

### Auto-Provisioning

Unlike the other modes, Google OAuth **auto-creates** users on first sign-in (as `member` role with `team` tool profile). This is safe when combined with `GOOGLE_ALLOWED_DOMAINS` and/or `GOOGLE_ALLOWED_EMAILS` — only allowlisted accounts can sign in.

### Sharing a user-scoped agent

A user-scoped agent (`meta.json` `{"scope": "user", "ownerId": <id>}`) is visible only to its owner. To let specific other users chat with it, add their user ids:

```json
{ "scope": "user", "ownerId": 1, "sharedWith": [7] }
```

Shared users can see, select and chat with the agent, and read its files; only the owner and admins can edit or delete it. Invited users (`users.invited = 1` outside the `GOOGLE_ALLOWED_DOMAINS` / `GOOGLE_ALLOWED_EMAILS` allowlist) are read-only on shared-scope agents too, can't create agents, and get no automatic AutoMem recall in their prompt; allowlisted team members keep write access to shared agents. Everyone else doesn't see it. Admins can also set the list through the folder PATCH (`meta.sharedWith`). Switching an agent to shared clears the list, and changing the owner keeps it.

### Revoking access

Removing a domain from `GOOGLE_ALLOWED_DOMAINS` or an email from `GOOGLE_ALLOWED_EMAILS` stops new sign-ins for those accounts; users who already have a row keep their current session until it expires naturally, and invited users (`users.invited = 1`) can still sign in.

To revoke one person, delete their `users` row (or clear `invited` for an invitee). Every session token is checked against its user row, so a deleted user is signed out on their next request. Also remove their id from any agent's `sharedWith`: SQLite can reuse a deleted user's id for the next new user.

To restrict access to pre-registered users only, add users to the database first and modify `getOrCreateUser()` in `lib/auth.ts` to skip the creation step.

---

## Cloudflare Access

Best when the app already sits behind a Cloudflare Tunnel and a [Cloudflare
Access](https://developers.cloudflare.com/cloudflare-one/) policy (e.g. "allow
anyone @yourcompany.com"). Users authenticate once with Cloudflare; the app
verifies the signed Access assertion and signs them in automatically — no second login.

### Configuration

```bash
AUTH_MODE=cloudflare-access
CF_ACCESS_TEAM_DOMAIN=https://your-team.cloudflareaccess.com
CF_ACCESS_AUD=your-application-audience-tag
```

### How It Works

1. Cloudflare Access authenticates the user (its own OAuth/IdP + policy) and
   injects the signed `Cf-Access-Jwt-Assertion` header on every request.
2. The login page detects the mode and signs in automatically: the login route
   verifies the JWT signature against the team's JWKS, pins its issuer and
   application audience, reads the verified `email` claim, auto-provisions the
   account on first sight, applies
   `STRANGER_AGENTS_ADMIN_EMAILS` promotion, and sets the normal session cookie.
3. No form, no email roundtrip: hitting any page while Access-authenticated
   lands the user in the app.

### Security Contract

- `CF_ACCESS_TEAM_DOMAIN` must be the full HTTPS team domain used as the token
  issuer. `CF_ACCESS_AUD` must be this Access application's Audience (AUD) tag.
- Missing, expired, incorrectly signed, wrong-issuer, and wrong-audience JWTs
  are rejected. Identity comes from the verified JWT, never from the plain
  `Cf-Access-Authenticated-User-Email` header.
- Accounts are auto-provisioned because the Access policy is the allowlist:
  whoever passes the policy is a legitimate user. Scope the policy accordingly.

## Session Details

All auth modes produce the same session:

| Property | Value |
|----------|-------|
| Cookie name | `fg-session` |
| Algorithm | HS256 JWT |
| Expiry | 30 days |
| HttpOnly | Yes |
| Secure | Yes (when `STRANGER_AGENTS_URL` starts with `https`) |
| SameSite | Lax |

JWT payload contains: `userId`, `email`, `name`, `role`, `toolProfile`.

### Signing Secret

```bash
# Generate a secure secret
openssl rand -hex 32

# Set it
STRANGER_AGENTS_JWT_SECRET=your-64-char-hex-string
```

**⚠️ Important:** Changing the JWT secret invalidates all active sessions.

---

## User Management

Users are stored in SQLite. There's no admin UI yet — manage via SQL:

```bash
# Add a user
sqlite3 /path/to/agents.db "INSERT INTO users (email, name, role, tool_profile) VALUES ('user@domain.com', 'Display Name', 'member', 'team')"

# List users
sqlite3 /path/to/agents.db "SELECT id, email, name, role, last_login FROM users"

# Promote to admin
sqlite3 /path/to/agents.db "UPDATE users SET role = 'admin' WHERE email = 'user@domain.com'"

# Remove a user
sqlite3 /path/to/agents.db "DELETE FROM users WHERE email = 'user@domain.com'"
```

### Roles

| Role | Capabilities |
|------|-------------|
| `admin` | All tools, view any thread, user management |
| `member` | Standard tool profile, own threads only, view shared threads |

---

## Troubleshooting

**Magic link email not arriving**
- Check server logs: `journalctl -u agents -f`
- Verify email credentials are set in `.env.local`
- SES sandbox: recipient must be verified
- Check spam folder

**Google OAuth "redirect_uri_mismatch"**
- Ensure the redirect URI in Google Cloud Console exactly matches:
  `https://your-domain.com/api/auth/callback`
- Include the protocol (`https://`) and no trailing slash

**Google OAuth "access_denied"**
- If consent screen is **Internal**, only Workspace users can sign in
- Check `GOOGLE_ALLOWED_DOMAINS` and/or `GOOGLE_ALLOWED_EMAILS` match the user's account (when both are set, the email must satisfy both)

**"Account not found" on email-only/magic-link**
- User must exist in the `users` table before they can sign in
- Add them via SQL (see User Management above)

**Session expired unexpectedly**
- JWT secret may have changed (restart/redeploy)
- Cookie may have been cleared by browser
- Check that `STRANGER_AGENTS_JWT_SECRET` is consistent across restarts
