# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Project Overview

**Luis y Sara Bachatango** is a Next.js 16 dance course platform (Bachata/Bachatango) with:
- Supabase for auth + database (PostgreSQL + RLS)
- Stripe for subscriptions and one-time course purchases
- Internationalization in 6 languages (es, en, fr, de, it, ja)
- CSS Modules for styling (no Tailwind, no Shadcn)

## Commands

```bash
npm run dev          # Start dev server (localhost:3000)
npm run build        # Production build
npm run lint         # ESLint
npm run test         # Run all tests once
npm run test:watch   # Watch mode
npm run test:coverage # Coverage report
npm run e2e:stack    # Local Supabase in Docker with fake data (never touches the cloud)
npm run e2e:local    # Playwright against that local stack
```

Run a single test file:
```bash
npx vitest run __tests__/actions/login.test.ts
```

## Architecture

### Auth & Access Control

Supabase handles auth. The middleware ([middleware.ts](middleware.ts) → [utils/supabase/middleware-helper.ts](utils/supabase/middleware-helper.ts)) refreshes sessions on every request and protects routes requiring login. There is no Next.js i18n routing — locale is stored in a cookie (`locale`) and `localStorage`.

**Three user roles** (in `profiles.role`): `member` | `premium` | `admin`. Admin role gates all content creation/editing. There is no separate admin panel — admin UI is embedded in the same routes (e.g., edit buttons appear conditionally).

### Content Access Model

Two course types control access:
- `membership` — accessible if user has an active subscription whose period covers the course's `month`/`year`
- `complete` — accessible via one-time purchase recorded in `course_purchases`

Videos are served by Mux. The `lessons` table stores a `mux_asset_id` + `mux_playback_id`. The lesson page (server component) checks access (admin, purchase, or subscription covering the course's month/year), then signs a short-lived JWT via `signPlaybackToken()` (`utils/mux/server.ts`) and passes it to `<MuxPlayer>`.

**Replacing a video never takes the old one down.** While a new file uploads, the
lesson keeps its asset, playback id and `mux_status = 'ready'`; only
`mux_upload_id` points at the pending upload. `promoteUpload()`
([utils/mux/lesson-video.ts](utils/mux/lesson-video.ts)) swaps them when Mux is
done, called by whichever arrives first, the Mux webhook or the edit page's
polling (`/api/mux/status/[lessonId]`), and only then deletes the old asset.
`mux_upload_id` is the lock: clear it from the row **before** discarding an
upload in Mux, or a video could be published and deleted at once.

`deleteLesson` ([app/courses/delete-lesson-action.ts](app/courses/delete-lesson-action.ts))
refuses lessons with sub-lessons and the two emailed ones (`EXTRA_FREE_LESSON_IDS`).

**Lesson drafts.** `lessons.is_published = false` hides a lesson from everyone but
admins. New lessons are created as drafts; `setLessonPublished`
([app/courses/publish-lesson-action.ts](app/courses/publish-lesson-action.ts)) is the
only thing that flips it, and it sets `release_date` the first time. The gate is a
RESTRICTIVE RLS policy ([supabase/2026_12_lesson_drafts.sql](supabase/2026_12_lesson_drafts.sql)),
so **any service-role read of `lessons` meant for students or the public must filter
`is_published` itself** (curriculum, free lesson, certificate count, course lesson
count). `getCachedLessonsForCourse` returns drafts too, for admins: filter by role
after reading. A published lesson never hangs from a draft parent.

### Admin panel queries

`course_purchases`, `subscriptions`, `submissions` and `lesson_progress` reference
`auth.users`, not `profiles`: embedding `profiles(...)` in them fails with PGRST200.
Use `peopleById()` ([utils/admin/fetch-all.ts](utils/admin/fetch-all.ts)). Read
whole tables with `fetchAll()` (PostgREST stops at 1,000 rows) and check errors with
`orThrow()`: a failed query must reach `app/admin/error.tsx`, never render as zeros.

### Offer Display (struck-through price + spots)

`utils/courses/offer.ts` is the single place that decides what an offer looks
like. `buildOffer()` turns a course row into `{ price, compareAt, spotsLeft,
discountPct }`, dropping a `compare_at_price_eur` that does not exceed
`price_eur` and a `spots_left` of 0 or less. `<OfferPrice>`
([components/OfferPrice.tsx](components/OfferPrice.tsx)) renders it and takes its
labels as props, so it works from both Server Components (landing, which resolves
`copy.ts` by cookie) and Client Components (`useLanguage()`).

Only `price_eur` ever reaches Stripe or the JSON-LD `Offer`. The struck-through
number is decoration and must never drive an amount.

Course queries fetch the offer columns through `selectWithOfferColumns()`, which
retries without them if the DB has not run
[supabase/2026_09_course_offer_fields.sql](supabase/2026_09_course_offer_fields.sql)
yet — a deploy that lands before the migration loses the strike-through, not the
whole course list.

### Completion Certificate

A private "certificado de aprovechamiento" the student can print or save as PDF
once **every** lesson of a course is marked complete.

`app/courses/completion-actions.ts#issueCompletion` is the only writer. It
re-counts, with the service role, the course's lessons and this user's
`lesson_progress` rows, and refuses anything under 100% — the disabled button in
the hero is UX, not the gate. The count uses the service role on purpose: the
paywall RLS on `lessons` hides paid lessons from non-buyers, so counting through
the user session would yield a smaller total and a fake 100%. It is idempotent:
an existing row is returned untouched, so neither the printed name nor the issue
date of an expedited document can change.

`course_completions` has **SELECT policies only** — no INSERT/UPDATE/DELETE. That
is what keeps the student from writing their own certificate; see
[supabase/2026_10_course_completions.sql](supabase/2026_10_course_completions.sql).

- `utils/courses/completion.ts` — fixed document data (signatories, city, brand)
  plus pure helpers: `generateCertificateCode()` (format must match the table's
  CHECK), `normalizeRecipientName()`, `formatCertificateDate()`.
- [components/CompletionCertificateButton.tsx](components/CompletionCertificateButton.tsx)
  — hero button, under the progress bar. Asks for the name to print before issuing.
- `app/courses/[courseId]/certificado/` — the document. Server Component, `noindex`,
  404 when no row exists. Chromeless (`utils/nav/chromeless-routes.ts`) so the site
  nav never lands in the PDF; `@media print` flips the dark theme to white paper,
  A4 landscape.

The handwritten signature is a `next/font` face (Great Vibes), self-hosted — no
CSP change needed.

### Data Flow Pattern

All mutations go through **Next.js Server Actions** (`'use server'`). Pages are Server Components that fetch data directly via `createClient()` (server Supabase client). Client components use `'use client'` and receive data as props.

Two Supabase clients:
- `utils/supabase/server.ts` — uses user session (cookie-based), respects RLS
- Direct `createSupabaseAdmin()` calls with `SUPABASE_SERVICE_ROLE_KEY` — bypasses RLS, used in API routes and for admin operations like user deletion

### Internationalization

**Client-side**: `LanguageContext` wraps the app (in [app/layout.tsx](app/layout.tsx)), reads locale from `localStorage`/cookie, provides the `useLanguage()` hook and `t` translation object.

**Server-side**: `getDict()` ([utils/get-dict.ts](utils/get-dict.ts)) reads the `locale` cookie server-side. Use this in Server Components and Server Actions.

All translations live in `utils/dictionaries.ts` as a single typed object with keys for all 6 locales.

### Stripe Integration

- `/api/checkout` — creates Checkout Sessions (subscription or one-time course purchase)
- `/api/webhooks/stripe` — handles `checkout.session.completed`, `customer.subscription.updated/deleted`; writes to `subscriptions` and `course_purchases` tables
- `profile/actions.ts#verifyStripeSession` — alternative verification path used after redirect back from Stripe

All three paid paths store the purchase through `recordPurchase()`
([utils/checkout/record-purchase.ts](utils/checkout/record-purchase.ts)). Its
`'nueva'` result is the exactly-once signal for the email and for Meta. It tells
a real double payment (`'duplicada'`, alert to refund) from the webhook and
`/gracias` racing with the same session, and reactivates a refunded row when the
person buys again. Only a session created **after** the refund can do that;
otherwise reopening an old `/gracias` URL would give refunded access back. Both
checkouts call `ownsCourse()` first and never open a payment for a course the
buyer already has.

Both checkouts require the immediate-access checkbox (art. 103.m RDL 1/2007;
`utils/legal/digital-execution.ts`), enforced on the server. Its date goes to
`session.metadata`, to `profiles.digital_execution_consent_at` (first one wins)
and into the confirmation email: the law only drops the 14-day withdrawal right
if the buyer also gets that confirmation.

`STRIPE_CONFIG` in [utils/stripe/config.ts](utils/stripe/config.ts) holds subscription price IDs. Currency is always EUR.

### Transactional Email Monitoring (`/admin/correos`)

All app email goes through `enviar()` in [utils/email/layout.ts](utils/email/layout.ts)
(Resend). Supabase auth emails (password reset, signup confirmation) do **not**:
Supabase sends those over its own SMTP with a separate Resend key, so they keep
working when the app's key is broken — which is exactly how a dead
`RESEND_API_KEY` went unnoticed from 23 to 27 Oct 2026 (2 buyers and 4 free-class
signups without email).

`/admin/correos` answers "did this person get their email?" for the last 28 days
(Resend keeps about 30). [utils/admin/email-status.ts](utils/admin/email-status.ts)
matches `course_purchases` and `clase_gratis` signups against Resend's sent-email
log (`listSentEmails`, [utils/email/resend-log.ts](utils/email/resend-log.ts)) by
recipient + fixed subject (`PURCHASE_CONFIRMATION_SUBJECT`, `FREE_CLASSES_SUBJECT`)
+ time. No table of its own: Resend is the source of truth, including for emails
sent before the panel existed. **Changing either subject** makes past emails
unmatchable.

- A button resends by hand (`app/admin/correos/actions.ts`). A purchase email to
  someone who never signed in carries a **fresh** set-password link (invalidating
  the old one); never to refunded or demo purchases. Free classes are commercial
  email: never to someone who unsubscribed.
- The admin sidebar badge counts emails that did not go out, or shows `!` when
  Resend rejects the key (nothing is going out). Cached 5 min, refreshed at once by
  a manual send (`updateTag`).
- A purchase whose buyer has already signed in is shown but not counted.
  `source: 'web'` purchases (logged-in checkout) get it too since the end of December 2026
  (webhook, on a genuine insert); before that they never did.

### Meta Ads Conversion Tracking

The ads funnel (landing → `/curso-bachatango/comprar` → Stripe → `/gracias`)
reports three events to Meta. The logged-in funnel (`/api/checkout` → `/profile`)
reports nothing — it is not where ad traffic lands.

| Event | Where | Notes |
|---|---|---|
| `PageView` | [components/ThirdPartyScripts.tsx](components/ThirdPartyScripts.tsx) | With the Pixel |
| `InitiateCheckout` | [components/LandingCheckoutForm.tsx](components/LandingCheckoutForm.tsx) | `onSubmit`, before the Server Action redirects to Stripe |
| `Purchase` (browser) | [app/gracias/PurchaseTracking.tsx](app/gracias/PurchaseTracking.tsx) | Amount from the Stripe session, never the URL |
| `Purchase` (server) | [app/api/webhooks/stripe/route.ts](app/api/webhooks/stripe/route.ts) | Conversions API |

**Deduplication.** Both Purchase events carry `event_id = stripe_session_id`, so
Meta keeps one. Changing either side's id breaks this and doubles reported revenue.

**Attribution across the server boundary.** The webhook is called by Stripe
machine-to-machine: no cookies, no client IP, no user agent. So `_fbp`, `_fbc`,
the IP and the UA are captured when the Checkout Session is created and stored in
`session.metadata` (`utils/analytics/meta-attribution.ts`), which the webhook
receives. Values are truncated to Stripe's 500-char metadata limit — an
untruncated user agent would fail session creation, i.e. lose the sale.

**Consent.** `session.metadata.fb_consent` stamps the marketing decision at
checkout time, because that is the only place the `ls_consent` cookie is
readable. The webhook obeys that stamp and sends nothing when it is not `'1'`;
a missing key counts as no. Browser events gate on `useConsent()` as usual.

**Exactly once.** The server Purchase (`reportPurchaseToMeta`,
[utils/analytics/report-purchase.ts](utils/analytics/report-purchase.ts)) fires only
when `provisionFromPending` returns `genuineInsert: true` — the `course_purchases`
row was really inserted, the same signal that gates the welcome email. Whoever
inserted it reports it: usually the webhook, or `/gracias` when the buyer comes
back first. Free orders (100 % coupon) are not reported. A Stripe redelivery does not
re-report. Meta's `event_id` dedup is the second net.

**Never breaks a sale.** `sendPurchaseToMeta` does not throw, has a 5s timeout,
and the webhook wraps it again. Demo mode (preview/local) skips the send so test
purchases do not pollute the real pixel.

### Key Database Tables

| Table | Purpose |
|---|---|
| `profiles` | Extends `auth.users`; holds `role`, `stripe_customer_id`, social links |
| `courses` | Course metadata; `course_type` (`membership`\|`complete`), `month`/`year` for subscription matching, `price_eur` (the amount actually charged) plus the display-only offer fields `compare_at_price_eur` (struck-through "before" price) and `spots_left` (manual scarcity counter) |
| `events` | Public agenda; localized `title`/`description` JSONB (es/en/fr/de/it/ja), `start_date`/`end_date`, `is_published` |
| `lessons` | Belong to courses; `video_source` (`url`\|`upload`), `is_free`, `media_config` (multi-track video) |
| `subscriptions` | Synced from Stripe; `status` and period dates used for access gating |
| `course_purchases` | One-time purchase records; keyed by `stripe_session_id` for idempotency |
| `assignments` / `submissions` | Per-lesson assignments; admins grade submissions and trigger notifications |
| `lesson_progress` | Tracks completed lessons per user |
| `notifications` | In-app notifications (e.g., graded assignment) |
| `posts` / `comments` | Community forum |
| `online_pings` | Live presence heartbeats; one row per ephemeral `visitor_hash`, read by admins only to render the "Online ahora" counter |
| `course_completions` | Issued completion certificates; one row per (user, course). SELECT-only via RLS — rows are written exclusively by the service role (see Completion Certificate above) |

SQL migration files are in `supabase/`. The canonical schema is `supabase/schema.sql` with additive patches in other files (e.g., `rbac_setup.sql`, `course_types.sql`). **See [supabase/MIGRATIONS.md](supabase/MIGRATIONS.md) for the apply order and which legacy files are dangerous to re-run** — some (`rbac_setup.sql`, `events.sql`, `full_setup.sql`) reopen hardened policies if replayed over a hardened DB.

### Security Utilities

`utils/sanitize.ts` provides `sanitizeUrl()` (validates HTTPS only) and `safeSocialUrl()`. Use these whenever rendering user-supplied URLs to prevent `javascript:` injection.

### Testing

Tests live in `__tests__/` with subfolders mirroring the source structure. Vitest runs in `node` environment by default; component tests opt into `jsdom` via a `// @vitest-environment jsdom` docblock at the top of each file (the old `environmentMatchGlobs` config was removed in Vitest 4). Supabase and Stripe are mocked in `vitest.setup.ts`. Coverage: `@vitest/coverage-v8` is a dev dependency; run `npm run test:coverage`.

CI runs lint + `tsc --noEmit` + vitest + build on every push/PR (`.github/workflows/ci.yml`), plus an `e2e` job that runs Playwright against the local stack. When adding a SQL migration, also add it to `AFTER_CANONICAL` in `scripts/e2e-stack.mjs` (see [e2e/README.md](e2e/README.md)).

## Required Environment Variables

```
NEXT_PUBLIC_SUPABASE_URL
NEXT_PUBLIC_SUPABASE_ANON_KEY
SUPABASE_SERVICE_ROLE_KEY      # Required for admin ops and user deletion
STRIPE_SECRET_KEY
STRIPE_WEBHOOK_SECRET
NEXT_PUBLIC_BASE_URL           # Used for password reset redirect URL
MUX_TOKEN_ID                   # Mux Access Token (Settings → Access Tokens)
MUX_TOKEN_SECRET               # Mux Access Token secret
MUX_SIGNING_KEY_ID             # Mux Signing Key ID (Settings → Signing Keys), used for playback JWTs
MUX_SIGNING_KEY_PRIVATE        # Base64-encoded PEM of the Mux signing private key
TEST_MODE_SECRET               # Optional. HMAC key for the admin per-browser test-mode cookie (/admin/pruebas). Fail-closed: if unset, the test-mode toggle is inert and checkout always uses real Stripe.
CRON_SECRET                    # Bearer token for the scheduled routes (/api/cron/purge-pending and /api/cron/lifecycle-emails, Vercel cron). Fail-closed: if unset, both return 401: stale pending_registrations are never purged and no nurture email is sent.
LIFECYCLE_EMAILS_ENABLED       # Set to "1" to let /api/cron/lifecycle-emails send the nurture sequence (utils/email/sequences/nutricion.ts). Fail-closed: any other value and the cron sends nothing. Turn on only after Luis y Sara have reviewed the email copy. The first email (the two free classes) is sent by the landing form regardless.
RESEND_API_KEY                 # Resend API key; sender/domain for transactional emails (guest access, purchase confirmation). If unset, those emails silently no-op. Must be "Full access": /admin/correos reads Resend's sent-email log with it, and a "Sending access" key cannot (the panel then says it cannot see delivery).
NEXT_PUBLIC_GA_MEASUREMENT_ID  # Optional. GA4 measurement ID (G-XXXXXXXXXX). Fail-closed: if unset, GA4 never loads even with analytics consent granted.
NEXT_PUBLIC_META_PIXEL_ID      # Optional. Numeric Meta Pixel ID. Fail-closed: if unset, the Pixel never loads even with marketing consent granted. The Conversions API posts to this same ID — they must match or Meta cannot deduplicate.
META_CAPI_TOKEN                # Optional. Meta Conversions API access token (Events Manager → Settings → Generate access token). Fail-closed: if unset, no server-side Purchase is sent; the browser Pixel is unaffected.
META_TEST_EVENT_CODE           # Optional, testing only. Routes server events to Events Manager → Test events. Leave empty in production.
NEWSLETTER_UNSUBSCRIBE_SECRET  # HMAC key for newsletter unsubscribe links and for the /clase-gratis/mas links (signed over a different message, so the two tokens never coincide). Fail-closed: if unset, no commercial email is sent (welcome, free classes, nurture: none could carry a compliant unsubscribe link) and /unsubscribe and /clase-gratis/mas reject every token. Rotating it invalidates all outstanding links.
LANDING_ANALYTICS_SECRET       # HMAC key for the daily visitor-hash salt used by /api/landing-event. Fail-closed: if unset, no landing events are recorded and the route still returns 204. Rotating it breaks unique-visitor continuity for that day.
```

## Cookie Consent

`ConsentProvider` ([context/ConsentContext.tsx](context/ConsentContext.tsx)) holds two opt-in categories, both denied by default, in the `ls_consent` cookie:

| Category | Gates |
|---|---|
| `analytics` | GA4 |
| `marketing` | Meta Pixel, Instagram embeds |

Anything that drops third-party cookies **must** go through `useConsent()` — see [components/ThirdPartyScripts.tsx](components/ThirdPartyScripts.tsx) for the pattern. Vercel Analytics and Speed Insights are deliberately outside the gate: no cookies, no consent needed.

Bump `CONSENT_VERSION` in [utils/consent/categories.ts](utils/consent/categories.ts) whenever a category or provider is added — old consent does not cover new processing, so the banner must re-prompt. Adding a provider also means updating the CSP in [next.config.ts](next.config.ts).
