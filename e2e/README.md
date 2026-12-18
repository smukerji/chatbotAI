# End-to-end tests (dev only)

Playwright tests that run against the **dev** site (chatbot-ai-silk.vercel.app) and the
**dev** engine (`torri-engine-dev` on Cloud Run). Never point them at torri.ai.

This folder is its own package: the app's `package.json` doesn't include Playwright, and
the folder is left out of the Next.js typecheck and the Vercel upload.

## What's covered

| File | Cases |
|---|---|
| `tests/api-access.spec.ts` | Tool API and engine auth, input checks (visitor id format), customers API locked |
| `tests/api-email-code.spec.ts` | `send_email_code` / `verify_email_code` called directly: hash only, website only, bad emails, 3 per hour, reuse, casing and spacing, tries limit, expiry, tied to chat and email, newest code wins |
| `tests/api-flows.spec.ts` | Real assistant turns: same-browser memory and its privacy limits, email code inside a chat, names given in chat, Mark done |
| `tests/widget.spec.ts` | Embedded widget in Chrome: visitor id creation, persistence, isolation, tampered or blocked storage |
| `tests/dashboard.spec.ts` | Logged-in Customers tab: search, panels, plain text, clicking Mark done, unsummarised chats, owner-only proxy |

Each run makes new test customers and chats named `QA<run id>` / `qa-pw-<run id>-…`, and
email-code rows tagged `qaNote: playwright <run id>` in the dev app database. Two tests send a
real code email to `yatish@sapahk.ai`.

## Setup

```sh
cd e2e
npm install
```

The tests use your installed Google Chrome (`channel: "chrome"`), so no browser download is needed.

Two secrets are read from the environment only (never commit them):

- `ENG_KEY`: the dev engine key (GCP secret `torri-engine-dev-app-engine-api-key`, project `torriai`)
- `MURI`: the dev app Mongo URI (`NEXT_PUBLIC_MONGO_URI` from Vercel project chatbot-ai-old). Only the email-code tests need it.

PowerShell example:

```powershell
$env:ENG_KEY = (gcloud secrets versions access latest --secret torri-engine-dev-app-engine-api-key --project torriai)
$env:MURI = "<dev Mongo URI>"
```

## Dashboard login

The dashboard tests need a logged-in owner session:

```sh
npm run login
```

A Chrome window opens on the dev login page. Sign in yourself with the account that owns the
Customer Support assistant. The session is saved to `auth/state.json` (git-ignored) once the
app confirms you're signed in. Without it, the dashboard tests are skipped.

## Run

```sh
npm test                 # everything
npm run test:api         # API + real assistant turns (about 2 to 3 minutes)
npm run test:widget
npm run test:dashboard
npm run report           # open the HTML report
```
