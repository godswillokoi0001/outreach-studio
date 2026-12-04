# Knowrevo

An AI sales-intelligence and cold-outreach workspace. It reads your prospect list, researches each business,
qualifies it against what you actually sell, writes a personalised email, and — once you approve it — sends it
from your own Gmail and tracks the conversation.

Everything is real: real Google Sheets reads and write-backs, real Gmail sends, real replies and bounces, real
AI calls. Nothing is simulated.

Live site: <https://www.knowrevo.site>

## Architecture (what actually runs)

| Layer | What it is |
| --- | --- |
| Framework & hosting | Next.js App Router (React 19), deployed on **Vercel** |
| Database & auth | **Supabase Postgres** + **Supabase Auth** |
| Server data layer | server-only `supabaseServer` service-role client (`lib/supabase-server.ts`), called from `app/api/data/route.ts` |
| Email | Gmail OAuth (send, sync replies, open tracking) |
| Scheduling | `/api/cron/process-scheduled`, triggered every **1 minute** by `cron-job.org` |

- The browser never holds a database credential. Every read and write goes through `app/api/data/route.ts`,
  which authenticates the Supabase session with `verifyRequest()`, resolves `owner_id` from that session, and
  talks to Postgres with the service-role client server-side. Row-level security is enabled on every table and
  anon/authenticated access is revoked, so the service role is the only door — and only after a verified
  session.
- Google OAuth tokens are encrypted at rest and mirrored into `google_connections`.
- Scheduling: `cron-job.org` calls `/api/cron/process-scheduled` **every 1 minute** with
  `Authorization: Bearer $CRON_SECRET` (or the `x-cron-secret` header). The route claims due rows with
  `FOR UPDATE SKIP LOCKED`, respects a **200 emails/day** default cap, and commits `status = 'sent'` only after
  Gmail accepted the message. GitHub Actions is **not** used for scheduled sends
  (`.github/workflows/scheduled-sends.yml` is intentionally disabled).
- CI lives in `.github/workflows/ci.yml` (typecheck, unit tests, build) and never sends email.

## What it does

1. **Knowledge base** — one master input plus sources (URLs or pasted text) is the only ground truth the AI uses
   for your offers, prices, proof and tone. Notes can be added for objections and policies.
2. **Leads** — import from Google Sheets (auto-detected columns), add manually, or generate candidates with the AI.
3. **Research** — fetches the prospect's website, captures verified facts with sources, and separates evidence
   from inference.
4. **Qualification** — scores 0-100 against your services and ideal customer, marks `not_qualified` or
   `needs_research` honestly instead of guessing.
5. **Composition** — writes subject and body, records the angle, rationale and the evidence used.
6. **Review** — nothing sends without an explicit approval, unless you turn on auto-approve for a campaign.
7. **Sending** — Gmail API, deterministic Message-ID per email so a retry never double-sends. Daily limits,
   interval, sending window and weekdays are enforced in `lib/mail.ts`.
8. **Conversations** — replies are classified, drafted answers are suggested, unsubscribes and bounces are
   suppressed automatically and stop all future contact.
9. **Follow-ups** — up to two nudges per sequence, cancelled the moment someone replies.
10. **Analytics** — funnel, reply rate by industry and by angle, plus an AI read of what to change.

## Key rules for contributors and AI agents

- **Never use `SELECT *` on `leads`.** `leads.research` is a multi-megabyte JSON payload (page HTML,
  Lighthouse output, screenshots). List and scheduler queries must name their columns.
- **Never pull `leads.research` on list or scheduler queries.** `lib/data-write.ts` keeps an explicit
  `LIST_OMITTED_COLUMNS` projection; a single row (`?id=…`) may still fetch it on demand.
- **Filter internal `knowledge` records at the SQL level.** System state (`system_*`, `growth_advisor_*`,
  `adm_log_*`) must be excluded in the query, not in JavaScript after the rows crossed the network.
- **Never trust a client-supplied `owner_id`.** Every user-facing API route derives it from the verified
  session (`verifyRequest()`). Only `/api/admin/**` (admin session) and the secret-authenticated cron routes
  may act outside the signed-in owner.
- **Keep the 0-egress guard** in `/api/cron/process-scheduled`: when nothing is due it exits before touching
  Gmail or the AI.
- **Do not re-enable GitHub cron** and do not change the 1-minute spacing, the `200/day` cap,
  `FOR UPDATE SKIP LOCKED`, or the post-send `status = 'sent'` commit.
- Migrations are additive: never add a column to a SQL select before the migration is deployed. A partial save
  reports what it dropped (`droppedColumns` in the JSON response and `X-Knowrevo-Dropped-Columns` header) and
  still saves the fields that do exist.

## Configuration

Environment variables (Vercel project settings, never committed):

| Variable | Purpose |
| --- | --- |
| `NEXT_PUBLIC_SUPABASE_URL` | Supabase project URL |
| `NEXT_PUBLIC_SUPABASE_ANON_KEY` | Supabase anon key used by Supabase Auth in the browser |
| `SUPABASE_SERVICE_ROLE_KEY` | server-only key for `supabaseServer` |
| `CRON_SECRET` | shared secret for `/api/cron/process-scheduled` |
| `GOOGLE_CLIENT_ID` / `GOOGLE_CLIENT_SECRET` / `GOOGLE_REDIRECT_URI` | Gmail + Sheets OAuth |
| `TOKEN_ENCRYPTION_KEY` | encrypts Google tokens and AI keys at rest |
| `GEMINI_API_KEY` | optional server-side AI key fallback |

## Development

```bash
npm install
npm run dev          # http://localhost:3100
npm test             # unit tests
npx tsc --noEmit     # typecheck
npm run build        # production build
```

## Notes on the AI

- Default model is `gemini-3.5-flash`, with an automatic fallback chain (`lib/config.ts`) because Google retires
  model ids; a retired id otherwise breaks every AI feature with a 404.
- JSON responses use `responseSchema`. If a reply is truncated, the call is retried once with a larger token
  budget, since reasoning tokens count against `maxOutputTokens`.
- Thumbs-up/thumbs-down on an email go through the same validation as sending: no placeholders, no invented
  proof, no unsubscribe-less body.

## Compliance

Cold email is regulated. The app enforces a daily cap, a randomised interval, a sending window, weekday-only
sending, a persistent suppression list, an unsubscribe line in every email and automatic stop on replies and
bounces. You are still responsible for having a lawful basis to contact each prospect.
