# Known issues, security-audit findings, and resolved-issue history

> Moved verbatim out of `CLAUDE.md` at the CLAUDE.md restructure
> (2026-08-13, post-M16.2). This is the historical record; the current
> operating summary lives in [`CLAUDE.md`](../../CLAUDE.md).

### Known Issues / Deferred (from the M4 security re-audit)

These were identified in the post-M4 security review and **intentionally deferred**
(not bugs to fix ad hoc — address them in the milestone noted):

- **[✅ RESOLVED in M11.6 — was a PRODUCTION BLOCKER] Invoices carried the ZATCA
  sandbox VAT number.** Issuance hardcoded `DEFAULT_SELLER_VAT = "300000000000003"`
  (the ZATCA sandbox placeholder) and `DEFAULT_SELLER_NAME = "KSA Ledger Company"`,
  **duplicated** across `invoices.service.ts` and `invoices.approvable.ts`, and
  never consulted the company — so every issued invoice carried a fake VAT number
  in its QR (tag 2) and hash. **Fixed:** seller identity now resolves from the
  active company through the single `services/sellerIdentity.ts` seam, with **no
  placeholder fallback** — issuance **fails closed** (400 `company_vat_missing`)
  if the tenant has no VAT number, so the blocker cannot be reintroduced.
  Proven by `tests/company-zatca-identity.test.ts`, which decodes the real QR and
  recomputes the real hash.
### Open findings from the M11 security audit (M11.5.1)

The CRITICAL and HIGH-1/M-2 were fixed in M11.5.1 (see above). These remain open,
with severity and location — address in the milestone noted, not ad hoc:

- **[HIGH-2 — verify at deployment] Signup/auth rate limiting may be bypassable.**
  `app.ts:21-23` sets `trust proxy` **only in production**; if any deployment lets
  a client-supplied `X-Forwarded-For` reach Express, the IP-keyed limiters become a
  no-op via header rotation. The stores are also **in-memory / single-instance**
  (`routes/auth.ts`, `routes/onboarding.ts`), so horizontal scaling silently
  multiplies every limit. **Before deploying:** confirm exactly one trusted proxy
  that overwrites `X-Forwarded-For`; **before scaling out:** move the limiters to
  a Redis store.
- **[MEDIUM — REVIEW BEFORE PRODUCTION, found in M12.1a] The app role holds
  `TRUNCATE` on every business table, and TRUNCATE BYPASSES RLS.** The
  `authenticated` role has `SELECT, INSERT, UPDATE, DELETE, REFERENCES, TRIGGER,
  TRUNCATE` on `invoices`, `bills`, `customers` and every other business table —
  more than migration `0004` explicitly granted. The extras come from the
  **Supabase base setup's `ALTER DEFAULT PRIVILEGES`**, not from our migrations.
  This matters because **`TRUNCATE` is not subject to row-level security**: unlike
  `DELETE`, it is not filtered by the `tenant_isolation` policy, so a SQL-injection
  or compromised-app-role scenario could wipe **all tenants'** rows in a table,
  not just the active org's. **Pre-existing and platform-wide — NOT introduced by
  M12.1a** (`einvoice_documents` matches the existing tables exactly, so the new
  table added no exposure). **Fix before deployment:** `REVOKE TRUNCATE (and
  REFERENCES/TRIGGER) ON <each business table> FROM authenticated` in a migration,
  and re-check the hosted project's default privileges — they may differ from the
  local Supabase CLI stack where this was observed.
  **UPDATE (M12.5) — scope confirmed and PARTIALLY closed.** Measured against the
  live local stack: every newly created table receives **`REFERENCES, TRIGGER,
  TRUNCATE`** from the Supabase default privileges — including the *owner-only*
  identity tables, which were assumed to be granted nothing. `zatca_credentials`
  now **REVOKEs explicitly** (migration `0019`, guarded per role) and a test pins
  it, because destroying signing keys is unrecoverable. **The other five
  owner-only tables still hold `TRUNCATE`** and belong in the same pre-deployment
  migration as the business tables:
  `security_audit_logs`, `platform_operators`, `verification_reviews`,
  `verification_documents`, `organization_invitations`.
  Destructive-but-recoverable rather than catastrophic (they hold audit history,
  operator flags and invitations, not key material), but there is no reason to
  leave it. **Do not assume "owner-only" means "no grants" — verify with
  `information_schema.role_table_grants`.**

- **[✅ RESOLVED in M13] Invoice revenue was MISCLASSIFIED in the income
  statement.** Fixed by real chart-of-accounts resolution in the posting path:
  a seeded system chart, `system_code` resolution, fail-closed on unresolvable,
  a deterministic backfill, and balance-sheet AR/AP moved to the GL. Design and
  as-built notes: [`docs/feature-spec-chart-of-accounts.md`](../feature-spec-chart-of-accounts.md).
  User-facing note: [`docs/release-notes/m13-income-statement-classification.md`](../release-notes/m13-income-statement-classification.md).
  **Historical income statements changed** (revenue up, expenses up by the same,
  net profit identical) — a display defect corrected, not a restatement.
  **UX FOLLOW-UP (not a bug):** a bill's expense account is still free text
  (`debitAccount`), resolved by NAME against the tenant's chart with a
  `PURCHASES` fallback. Resolving by name is correct there — the user is naming
  their OWN account, unlike our hardcoded literals — but a **per-bill account
  picker over the real chart** would be better. That is a UX change, not a
  classification one.
  The ORIGINAL note, kept because it explains why the bug survived:
  🔴 The design found the problem is LARGER than recorded here: **`categories`
  contains zero rows and nothing ever creates any**, so there is no chart of
  accounts to resolve against; and naively setting `account_id` would
  **double-count AR on the balance sheet**, because AR is currently bolted on
  from the `invoices` table *and* the GL lines contribute nothing only because
  their type is unresolvable. Read the spec before touching the posting path. `postJournalEntry` writes
  `accountId: l.accountId ?? null` and the invoice path never supplies one, so
  **every invoice GL line has `account_id = NULL`**. The income statement then
  classifies by `const type = cat?.type ?? "expense"` (`reports.service.ts`), so
  the *Sales Revenue* credit line lands in **expenses** — as a negative expense —
  rather than in revenue.
  **Net profit is right; the statement's composition is not.** Revenue reads as
  zero and expenses are understated by the same amount. This affects **every
  invoice today**, predates M12.1b, and **credit notes inherit it**.
  Deliberately NOT fixed in M12.1b: the fix is real chart-of-accounts resolution
  in the posting path (mapping "Accounts Receivable"/"Sales Revenue"/"VAT
  Payable" to `categories` rows), which is money-touching work deserving its own
  milestone and its own tests — not a rider on a notes change. The same NULL
  `account_id` also makes these lines invisible to the balance sheet, which is
  why AR is computed from the `invoices` table instead of from the GL.
- **[LOW — CONFIRMED in M12.1b] `checkPeriodOpen` ignores `company_id`.** The
  query filters on `period` alone (`periodLock.ts`), though the uniqueness key is
  `(organization_id, company_id, period)` and RLS scopes only to the
  organization. **In a multi-company org, company A closing a period blocks
  company B's postings** — including credit notes correcting company B's
  invoices. Not a cross-tenant breach; scope the query by `company_id` when
  multi-company support is built out. Belongs in the pre-deployment queue.
- **[✅ CLOSED in M14 — M-1. STILL A LANDMINE, now with a build guard]
  `organizations`, `users` and `organization_memberships` are deliberately
  OUTSIDE RLS** (`0003_rls_policies.sql:20-22`) and granted plain `SELECT` to the
  app role (`0004_m4_rls_enforcement.sql:95-98`).

  **Read this before writing any business-layer query.** For every other business
  table, forgetting a tenant filter is survivable — RLS catches it. **On these
  three, nothing catches it.** A service that joins `organizationsTable` to put
  the org name on an invoice PDF returns EVERY organization's row: no error, no
  failing test, a silent cross-tenant leak written by ordinary-looking code.

  **The rule:** business-layer code (`services/`, `repositories/`) must not read
  these tables. The **identity layer is the only correct consumer** — it runs
  before `resolveTenant` on the owner connection and does its own explicit
  authorization (admin-of-THIS-org, platform operator, or the session user).
  Enforced by `tests/identity-table-boundary.test.ts`, which fails the build on
  the import and prints what to do instead.
  **If the business layer ever genuinely needs them, that is a DESIGN DECISION,
  not a lint exception** — do not add an allowlist entry to make the build green.

  **Why a guard and not RLS** (decided in M14; the queue listed both):
  1. **Policies there would be exercised by no traffic.** Every legitimate
     consumer runs on the owner/base connection, which BYPASSES RLS. An untested
     security control is its own risk, and this one would first be exercised by
     the exact mistake it exists to prevent — under production conditions rather
     than in CI.
  2. **`users` cannot take the standard policy.** No `organization_id`, so
     `tenant_isolation` does not apply; it would need a membership subquery,
     which is real design work on the login and user-administration paths,
     against a hypothetical.

  **Its limit, stated plainly:** the guard matches IMPORTS. A raw
  `pool.query("SELECT ... FROM users")` inside a service slips past — the same
  limitation `vault-boundary` has. It raises the cost of the mistake; it does not
  make it impossible.
- **[MEDIUM M-3] Signup email/slug check-then-insert race surfaces as a raw 500.**
  `signup.service.ts` checks `emailExists` before the transaction; the DB unique
  constraint correctly prevents duplicates (no half-provisioned tenant), but the
  Postgres `23505` carries no `statusCode`, so `errorHandler` returns 500 instead
  of the intended 409. Map `23505` → `ConflictError`.
- **[MEDIUM M-4] `bcryptjs` (pure-JS, cost 12) blocks the event loop on public
  endpoints** — a multi-tenant noisy-neighbour DoS vector; consider native
  `bcrypt` (thread-pool offload). Also **no max-length validation** on
  `name`/`organizationName`/`companyName` before `varchar(255)`, so oversized
  input is another raw 500 instead of a 400.
- **[MEDIUM M-5] Magic-byte sniffing is header-only** (`lib/fileValidation.ts`) —
  a valid-header PDF carrying `/JavaScript` or `/OpenAction` passes. Browser-side
  risk is closed (forced attachment + `nosniff`); residual risk is a human opening
  the file locally. Closes with the AV follow-up below — `documents.service.upload`
  is the seam.
- **[LOW L-1] Security-audit write failures are invisible.**
  `securityAudit.service.ts` records best-effort and, on failure, only
  `console.error`s — not the structured `pino` logger, and with no alerting. The
  best-effort design is correct (the mutation already committed), but an attacker
  who can reliably fail those inserts acts untraced. Route it through `logger` and
  alert on the pattern.
- **[LOW L-2] Signup's 409 leaks account existence** — asymmetric with
  `/auth/login`'s deliberate constant-time defense in the same file. Acceptable
  (common for signup) but should be documented inline as a conscious trade-off.
- **[LOW L-3] Non-deterministic "primary membership" tie-break** — `tenant.ts`
  and `onboarding.service.ts` order by `createdAt` only; add a secondary key
  (`id`) for determinism.
- **[DEFERRED — M11.6] `companies.fiscalYearStart` is stored but not applied.**
  Reports still assume calendar periods: the VAT return uses `period_from`/
  `period_to` params (with `1900-01-01`…`2099-12-31` fallbacks) and the Zakat base
  takes no date range at all, so a company with a non-January fiscal year gets
  calendar-year figures. Wiring it in is a **reporting** change (report period
  derivation + defaults), deliberately out of M11.6's onboarding scope. The
  Company Settings UI states the limitation to the user.
- **[LOW L-4] The operator queue list is unaudited** (detail views and document
  views ARE audited). Accepted trade-off — revisit if operator-activity forensics
  become a requirement.

- **[KNOWN CI GAP — M11.4] The storage path is NOT covered by CI.** The 9
  document tests (`apps/api/src/tests/documents.test.ts`) are gated on
  `SUPABASE_URL` + `SUPABASE_SERVICE_ROLE_KEY` and **skip in CI**, which runs a
  Postgres service but **no Supabase Storage service**. This is unlike the
  DB-backed tests, which DO run against CI's Postgres container. So **a green CI
  does not prove the storage path works** — upload/download/validation is proven
  **locally only**, and a future change breaking storage would not be caught by
  CI. Do not assume CI covers it. **Follow-up before deployment:** add a Storage
  service (or a stub/emulator) to `.github/workflows/ci.yml` and set those two env
  vars so the suite runs there.
- **[FOLLOW-UP before scaling — M11.4] No antivirus/malware scanning on uploaded
  documents.** Verification document upload (M11.4) validates type (magic-byte
  sniff), size, and filename, stores to a **private** bucket, and serves downloads
  as forced attachments (never inline) — but does **not** scan file contents for
  malware. Blast radius is bounded (only that org's members + platform operators
  can ever download, and nothing is executed or rendered), so it is acceptable for
  now, but **AV scanning (e.g. ClamAV or a scanning SaaS) must be added before
  scaling** / before untrusted-tenant growth. Wire it into `documents.service`
  upload (scan the buffer before `putObject`, reject on hit).
- **[HIGH — RESOLVED in M6] Per-request transaction held open for DB-less routes.**
  The tenant DB client is now acquired **lazily** on first query (`LazyTenantClient`
  in `packages/db/src/index.ts`), so DB-less routes (e.g. `/llm/*`) never check out
  a pooled connection. The session store runs on its own `sessionPool`, and each
  tenant transaction sets `idle_in_transaction_session_timeout='15s'`. Leak-safety
  preserved (SET LOCAL role + GUCs stay transaction-local).
- **[MEDIUM — RESOLVED in M6] Whole-request transaction rollback semantics.**
  Integration tests (`packages/db/src/__tests__/tx-rollback.test.ts`) prove a
  mid-request DB error (duplicate period lock) rolls the whole request back, the
  earlier write does not persist, the original constraint error surfaces (not a
  secondary "transaction aborted"), and the pooled connection is reusable.
- **[RESOLVED in M6] `sql.raw` id-lists + session-table bootstrap.** The reports
  `sql.raw(ids.join(","))` id-lists are now `inArray(...)`; the `user_sessions`
  table is provisioned by migration `0005` (`createTableIfMissing:false`), fixing
  the esbuild-bundle login-500 gap.
- **[MEDIUM — RESOLVED in M7] `audit_logs` grants UPDATE/DELETE to the app role.**
  Migration `0006_audit_append_only.sql` **revokes UPDATE/DELETE** on `audit_logs`
  from the `authenticated` role (INSERT + SELECT only), making the audit trail
  tamper-resistant. Proven by `packages/db/src/__tests__/audit-logs.test.ts`
  (the app role's UPDATE/DELETE are denied; INSERT/SELECT still work).
- **[DEFERRED] Separate security-audit log for identity/session events.** The M7
  business-audit trail is tenant-scoped (`audit_logs.organization_id` is NOT NULL),
  so **global identity/session events are intentionally NOT captured**: user
  register / password reset / role & membership change (`/auth/*`) and org switch
  (`/orgs`). These security events need a **separate security-audit log** (not
  org-scoped, actor-centric) in a later phase — do not shoehorn them into
  `audit_logs`.
- **[LOW] `period_locks` routes scope by `period` alone, not `company_id`.**
  RLS confines results to the active organization, but the uniqueness key is
  `(organization_id, company_id, period)`, so a multi-company org has
  cross-company visibility within the tenant (not a cross-tenant breach).
  **Fix:** scope period-lock queries by `company_id` when multi-company support
  is built out.
- **[FEATURE] Fine-grained, action-level permissions for separation-of-duties.**
  M5 authorization is method-based (one action per HTTP verb per resource), so it
  cannot distinguish sensitive state transitions from ordinary writes — e.g.
  posting a journal entry to the GL (`POST /journal-entries/:id/post`), reversing
  an entry, approving payroll (`POST /payroll/:id/approve`), and paying a bill
  (`POST /bills/:id/pay`) all resolve to `create` and are allowed to accountants
  (the industry-standard default). A later **advanced-tier** phase should add
  optional separation-of-duties controls: make post-to-GL, payroll approval, and
  bill payment **individually gateable to admin**, and support a "clerk enters /
  approver pays" split for AP. This needs **action-level** (per-endpoint)
  permissions rather than method-level, and is out of the M5 3-role scope.
- **[FEATURE] Draft/approval workflow + 4-role model — `do not implement before M6`.**
  Approved-but-deferred feature: a universal draft/approval workflow across all
  financial records (journal entries, invoices, bills, payments, payroll), backed
  by a 4-role model that adds a **Bookkeeper** (creates drafts only, cannot
  approve). Every financial record is created as a draft that does **not** affect
  the accounts (GL, balances, reports, VAT/Zakat) until approved; reports/GL must
  filter to APPROVED only. Generalizes the existing journal-entry draft→posted
  pattern. Must be built in the **M6 service layer**, not current route handlers —
  so it is gated on M6 and targets a **new milestone after M6**. Full design:
  [`docs/feature-spec-draft-approval-workflow.md`](../feature-spec-draft-approval-workflow.md).


---

# Appendix (moved 2026-08-28): the flow audit's nine findings, all closed

> Moved out of `CLAUDE.md` §5 in the commit that closed them (eviction rule 1).
> Every finding below is FIXED and verified; the guard that now covers the class
> is `apps/api/src/tests/state-machine-reachability.test.ts` (P4).
>
> **Status (2026-08-28): closed.** Current state authority: `CLAUDE.md` §2.

### 🔴 AUDIT 2026-08-28 — the remaining flows (capture, findings, quotations, POs, closed months, permissions, Arabic)

Read as a B-1 sweep: for every flow, does a real user reach a working surface,
and does the surface say something true? Method — each page's hand-written
`apiFetch<T>` compared against the service that answers it; every mounted route
in the flow grepped for a caller **by verb, not prefix**; derived fields traced
back to whether the endpoint loads what derives them. Nothing here is fixed;
these are for triage.

| # | Sev | Finding | Why nothing caught it |
| --- | --- | --- | --- |
| **AUD-1** | **HIGH** | **Credit and debit notes bypass the C12 invoice-number allocator.** `CreditNotes.tsx` mints `CN-{last 6 digits of Date.now()}` in the browser and always sends it; `invoicesService.create` allocates from the per-company counter **only when the number is blank**. So the platform runs a SECOND number series alongside `INV-YYYY-NNNNNN` — which is what Resolution §2 lists as a Prohibited Functionality (one sequence per unit, spanning invoices AND notes), and the exact thing C12 verified against the primary text. The suffix wraps every ~16.7 minutes, so two notes an exact multiple apart collide on `UNIQUE(company_id, invoice_number)`. (`Bills.tsx` mints `BILL-######` the same way — no ZATCA rule, same collision shape.) | C12 fixed the ALLOCATOR and removed the browser mint **from `Invoices.tsx`**. Nothing checked the sibling page that creates the sibling document — "green fixes the case, not the class", at the scale of a compliance ruling. The caller-supplied-number escape hatch (kept for legacy imports) is what lets it through. |
| **AUD-2** | **HIGH** | **Recurring INVOICE rules are broken from the second generation.** "Make recurring" on `Invoices.tsx` stores `invoiceNumber: "REC-<original number>"` in the rule template; `generation.service` spreads the template into `invoicesService.create`, so every run reuses one literal number. Run 1 succeeds; run 2 violates `UNIQUE(company_id, invoice_number)` and the rule fails — permanently, every month, for a feature whose entire point is running unattended. | Every rule in `recurring.test.ts` generates **exactly once**, with a fixture-unique number, and is retired afterwards. The suite proves "generation works", never "a monthly rule works monthly" — the narrower-claim family. |
| **AUD-3** | **MED** | **The quotation and PO LISTS report a conversion state derived from data the list never loads.** `buildQuotationOut` computes `conversionState(itemsOut ?? [])`, and the list passes no items — so `conversionState([])` returns `"open"` for every row, including fully converted ones. The list then offers **Convert to invoice** on them (`conversionState !== "converted"`). Same for `billingState` on purchase orders. Measured: `detail=converted list=open`. | The presenter's comment reasons carefully about a quotation *with no lines* and never about a *caller that passes no lines* — a composition edge. And the existing test asserts the state through `getById`, where items ARE loaded: the derivation is proven exactly where the defect isn't. Absence rendered as a definite state — the `(lines ?? [])` shape that made the GL list show SAR 0.00. |
| **AUD-4** | **MED** | **Quotations and purchase orders cannot be edited from the product.** `PATCH /quotations/:id` and `PATCH /purchase-orders/:id` have no caller anywhere in `apps/web` (no `apiFetch` PATCH, no generated hook). All of M21.2's edit machinery — reconcile-by-id so a converted line keeps its identity, both freeze-rule guards — is unreachable. A typo is fixable only by delete-and-retype, and only while the document is deletable. | The route-reachability guard matches the **prefix**, and `/quotations` is referenced many times. Identical to the bill-edit defect found in the QA audit; the guard still cannot see a verb. |
| **AUD-5** | **MED** | **`POST /capture/:id/discard` has no caller.** B3 built immediate image deletion specifically so a discard would not leave bytes staged for 30 days, and returns `imageDeleted` to prove it happened. Nothing calls it: a user who photographs the wrong document — a personal ID, someone else's invoice — cannot remove it. | Prefix again (`/capture` is referenced). Carries a PDPL edge, so it belongs beside **C8**: the erasure path we built is the one nobody can reach. |
| **AUD-6** | **MED** | **A submitted quotation or PO can be approved but never refused.** `send-back` and `reject` have no callers for either entity, and `Approvals.tsx` handles only journal entries, bills, invoices and payroll — quotations and POs are not in its `EntityKey`. So a bookkeeper's submitted quotation can only go forward. | The worklist was built at M10.6 and the entity list was never revisited when M21 added two approvable entities. A shape without a consumer, on the half of the workflow nobody demos. |
| **AUD-7** | **LOW** | **The UI offers what the API refuses.** Findings' Acknowledge is approver-only at the API and shown to every role; the same for Approve on quotations and POs. Since B2 the refusal is at least visible as a toast — before it was silent. | D4's rule was written one way round ("the UI must not secretly forbid what the API allows"). The converse was never stated, so nothing checks it. `ClosedMonths` is the only audited page that gates on role. |
| **AUD-8** | **LOW** | **Two surfaces are English-only.** `ScanReview` has 15 i18n calls against 65 on comparable pages, with bare literals including the JE preview's account names ("Input VAT Receivable", "Accounts Payable"); `Approvals.tsx` has no i18n at all and uses `window.prompt` for the send-back reason. Arabic is a stated LAUNCH requirement. | No test renders a page, and no check counts translation coverage. Both pages were shipped as "deliberately minimal" and never revisited. |
| **AUD-9** | **LOW** | **`Array.isArray(data) ? data : []` in `Approvals.tsx`** — a defensive fallback that would render "Nothing pending" rather than fail if any of the four list shapes changed. All four return arrays today, so it is latent. | The `.catch(() => [])` family from B-1: defensive-looking code that converts a contract break into a confident empty answer. |

**🔴 OWNER-REPORTED, mechanism NOT reproducible from source — needs the
observation before it can be triaged** (full record and evidence tables in the
findings file):

| # | Reported | What was checked |
| --- | --- | --- |
| **B-7** | **M21 is entirely unreachable** — quotations and POs can be created but not approved, and conversion requires approval, so the milestone cannot be used at all. | Every link reading can reach says otherwise: both pages are routed (`App.tsx:182/189`) and in the nav (`Layout.tsx:44/53`); the Approve button renders on `status === "submitted"` and posts to a route that exists; `quotations.approve` is granted to `["admin","accountant"]` in `PERMISSION_MATRIX`, seeded, and pinned by `quotations.test.ts:384`; and `quotation-conversion.test.ts` drives create → approve → convert against real rows. 🔴 If it was seen in a BROWSER that evidence outranks all of it — and would be the strongest case yet for the countermeasure. **The question that resolves it: a missing button, a button that did nothing, an error toast, or a blank page?** |
| **B-8** | **The RTL work is defeated by the router** — `<html dir>` reverts to the static document's value. | `applyLang` is the ONLY writer of `documentElement.dir`/`.lang` in the client; the other 11 `dir=` uses are per-field Arabic inputs below the app root; React does not own `<html>`. `index.html` ships `lang="en"` and no `dir`, so first paint IS LTR until the effect runs. The lesson is recorded in §3 regardless — it generalises past this fix. |

**Verified CLEAN in this pass, worth knowing:** capture's POST/GET response shapes
match what `Bills.tsx` and `ScanReview.tsx` declare (including `captureId`, and a
storage failure is reported honestly rather than silently losing the photograph);
findings' page/status shapes match the server exactly; period-locks' three routes
all have callers and the page's type matches; the four approval list endpoints all
return arrays as the dispatcher assumes; F1's confinement is enforced inside
`membersService.assign`, so the member-add UI cannot graft a stranger's account;
and no `Map.set` in any money path overwrites on collision — every one either
accumulates, pushes into an array, or is keyed on a row id.


---

# Appendix (moved 2026-08-28): the CLOSED pre-production queue items

> `CLAUDE.md` §5 is the list of what must close before a real taxpayer is
> onboarded. It should hold OPEN items only. These closed with their full
> as-built record; they are kept here so the reasoning survives eviction.
>
> Moved verbatim from `CLAUDE.md` on 2026-08-28.

## 5. Pre-production queue (the single list)

Everything that must close before a real taxpayer is onboarded. Nothing here
blocks ordinary platform work.

**A. ✅ CLOSED IN M14 — grants and configuration:**

| # | Item | Outcome |
| --- | --- | --- |
| A1/A2 | `REVOKE TRUNCATE/REFERENCES/TRIGGER` from the app roles | ✅ Done — **35 tables**, plus `ALTER DEFAULT PRIVILEGES` narrowed so the next `CREATE TABLE` cannot silently re-grant; guarded by a throwaway-table test. |
| A3 | Guard on `organizations`/`users`/`organization_memberships` | ✅ **Build guard** (`tests/identity-table-boundary.test.ts`); RLS rejected — policies there would be exercised by no traffic (all legitimate consumers bypass RLS on the owner connection). |
| A4 | Period locks ignored `company_id` | ✅ Posting path (M13) + routes (M14). The route bug was the serious one: one company's unlock **deleted every other company's lock**, silently reopening closed books. |

**B. ✅ ALL CLOSED (2026-08-14 / 2026-08-16) — the three failures that were SILENT.**
Each failed by quiet neglect rather than loud rejection: a reminder delivered to
nobody, an outbox nobody was watching, and a deletion that reported success
without happening. 🔴 **Deployment steps remain** for B1 and B2 (pick a mail
provider, point the webhook somewhere real) — the code is done, the wiring is
not, and an unwired alarm is the thing B2 exists to prevent.

| # | Item | Outcome |
| --- | --- | --- |
| **B1** | ✅ **CLOSED (2026-08-14) — email delivery is real.** `lib/mailer.ts` ships dependency-free REST implementations for **Resend** and **Postmark**, chosen by `MAIL_PROVIDER` + `MAIL_API_KEY` + `MAIL_FROM`; a send never throws (callers have already committed state) and reports `delivered` truthfully. **`loadEnv` refuses to boot production with `MAIL_PROVIDER=none`** — the `local-dev` key-wrapper posture, because a silently-inert alarm is invisible until the thing it guarded has happened. **AWS SES deliberately not implemented** (SigV4 or the SDK — a deployment-time addition like `@aws-sdk/client-kms`); add it there if the per-email cost matters at volume.<br><br>🔴 **The entry was wrong about the work:** "implement `send`; nothing else changes" missed that the renewal reminder had **no recipient** — it addressed `zatca-admin+<companyId>@invalid.local`, a placeholder that can never receive mail. A working provider behind that would have reached nobody. Recipients are now the organization's **active admins**, resolved via `membersRepository.activeAdminEmails` (identity layer — those tables are outside RLS), excluding removed admins and non-admins; a company with no resolvable admin is **logged as in-app only**, not silently skipped. | Was: the renewal reminder's entire value is lead time for an action only the tenant can take (fresh CSR + an OTP from THEIR Fatoora portal). Invitations also stop depending on an admin copying a link out of band. **Remaining deployment step:** pick a provider, verify a sending domain, set the three env vars. |
| **B2** | ✅ **CLOSED (2026-08-14) — something pages a human.** `lib/alerter.ts` (generic JSON webhook — one implementation reaches PagerDuty, Opsgenie and Slack, so the vendor stays a deployment choice) + `services/alerting/alarms.service.ts`, registered as the **platform** job `platform-alarms` (5-minute evaluation, always scheduled — it transmits nothing to ZATCA, it watches whether we are failing to). Two alarms: **outbox-overdue**, keyed off the OLDEST document's age and escalating to `critical` at 12h against the 24-hour deadline; **pcsid-expiring**, firing inside the final (T-7) window and staying `critical` after expiry. `ALERT_PROVIDER` + `ALERT_WEBHOOK_URL` + `ALERT_REPEAT_HOURS`; **`none` refused in production** like B1's mailer.<br><br>Dedupe is a **row, not a timer** (`alert_state`, migration 0035, owner-only with the grants revoked): one row per CONDITION, re-pages at most every `ALERT_REPEAT_HOURS`, survives restarts and concurrent instances (a single conditional UPSERT decides fire-vs-suppress), and a cleared condition **deletes the row and sends a RESOLVE** — a channel that never says "clear" gets muted, which ends where not alerting began. A webhook outage is logged and never breaks the job that detected the problem. | Was: both failures are quiet neglect, not loud rejection, and a panel only helps someone already looking. **Remaining deployment step:** point `ALERT_WEBHOOK_URL` at a real destination and confirm one test page arrives. |
| **B3** | ✅ **CLOSED (2026-08-16) — the bug half. The legal half was never B3's; it is C8.** The finding was two questions wearing one label, and the label said BLOCKING-on-an-advisor for a plain bug in a live path.<br><br>**What was wrong:** `stagingStore.remove` deleted files on `local-fs` and **returned silently on every other backend** — so `purgeOnce` deleted the metadata row regardless, and on cloud the bytes were orphaned **and the only index to them destroyed**. The same shape ran through promotion, where `markPromoted` nulled `staging_path` in the statement that recorded the archive copy. 🔴 All of it was invisible in a local-fs test run, because local-fs was the one backend that worked.<br><br>**Fixed as the entry itself prescribed:** a **separate `StagingBackend` contract** (`stagingBackend.ts`) with a real `supabase-storage` delete — `ArchiveStore` still has no `delete` and a test asserts it never gains one. Purge now deletes **bytes before row** and **keeps the row when the bytes survive** (`retained` count, logged at error). `markPromoted` leaves `staging_path` set until the staged copy is confirmed gone, so *a promoted row carrying a staging path IS the backlog* — enumerable, retryable, drained by `sweepStagedLeftovers` on every promotion pass. `POST /capture/:id/discard` now **deletes the image immediately** (not up to 30 days later) and returns `imageDeleted`, because reporting a deletion that did not happen was half the defect.<br><br>🔴 **The regression tests were verified to FAIL against the old code** — the previous ordering was re-injected and 6 of 10 went red. A no-op that reports success is worse than an unimplemented method that throws: the second is a gap, the first is a false statement the caller builds on. | **The remaining question is C8's, not this one.** Whether a PROMOTED inbound capture may ever be erased is a legal question about a store that by design cannot delete — it does not gate the staging mechanism, which now does what it was built for. C7/C8 keep the cross-reference; B3 no longer blocks on an advisor. |

**B-NEW. 🔴 TIME-SENSITIVE — data is being destroyed as it accrues:**

| # | Item | Why it cannot wait |
| --- | --- | --- |
| **B4** | ✅ **CLOSED (2026-08-17, PR #54/#55) — every payment keeps its date.** `invoice_payments` / `bill_payments`: one dated row per payment, written by the existing pay paths in the same tenant transaction (a record beside the posting, never a second posting path; settlements route through pay and get rows too). **Append-only at the grants** (SELECT + INSERT — the record of when money arrived is exactly the row someone would want to quietly fix), asserted against `role_table_grants`. Reader: the Record Payment dialogs show the dated history (`GET /invoices/:id/payments` + bills twin). Live pass: two payments (Aug 5, Aug 17) → two rows, both dates preserved.<br><br>🔴 **The backfill is honest about what was NOT recoverable:** pre-B4 documents got ONE row flagged `backfilled = true` — an AGGREGATE carrying only the LAST payment's date; the instalment split is gone forever. **Any consumer that would be wrong on aggregates — DSO, collection-speed, instalment analytics — MUST filter `backfilled = false`** (recorded on the schema, the repository, and design-analytics §6.1). Deployment note: CI caught that the serial ids' SEQUENCES need explicit `USAGE` on plain Postgres (0047) — local Supabase's default privileges had masked it. | Was: the expiring fact — a second partial payment permanently destroyed the first one's date. What it unblocks: the overdue share over time, DSO and collection-speed trends (backfilled-filtered), and "when was this actually paid". |
| **B5** | ✅ **CLOSED (2026-08-16) — a transfer can now say where the money went, and the loss has stopped.** `transfer_direction` (`own_account | external`, **NULL = not declared**, no default — the M17.1 posture in a third place) + optional `counterparty_bank_account_id` (migration 0043, four DB CHECKs at the write boundary, tested by violation). Declared on the Transactions list — the only moment anyone knows. The cash reconciliation now splits transfers **three ways** (own-account = the ledger is right; external = the ledger is understating cash; undeclared = the platform will not guess) and surfaces `undeclaredTransfers` as its own number with an ASK, because an undeclared transfer is a question only the tenant can answer. | Was: the expiring fact. Rows recorded before 0043 stay NULL forever — that loss already happened and is not recoverable; what stopped is the accrual. ✅ **Option A is BUILT (2026-08-17)** on the declared data — see the M19.7 → A row in §2. |

**R. 🔴 REVENUE — the billing gap (owner-queued 2026-08-24, its own item by
instruction):**

| # | Item | The consequence, stated plainly |
| --- | --- | --- |
| **R1** | **The platform cannot take money.** No subscription, no billing, no plan gating exists anywhere — AI usage is metered per tenant (`ai_usage`), but no mechanism turns a tenant into a PAYING tenant. | **No billing means no revenue, whatever else works.** This is the last MECHANICAL requirement between a working product and income — not a feature gap. Undesigned: provider (Stripe-class vs Saudi PSP), plan shape, what gating (if any) a plan implies. For customer #1 an off-platform invoice suffices; it stops sufficing quickly. |

**C. Verification and coverage gaps:**

| # | Item | Where recorded |
| --- | --- | --- |
| C1 | ✅ **CODE HALF CLOSED (2026-08-20); one DEPLOYMENT-TIME check remains.** (a) **Shared store built in Postgres, not Redis** — `lib/rateLimitStore.ts` implements express-rate-limit's `Store` over the existing pool (migration 0050, owner-only table, no `organization_id` because rate limiting runs BEFORE tenant resolution). No new service, no new failure domain; fail-CLOSED if the query errors. All three limiters (auth/signup/user-admin) now share it, namespaced. Tested by building TWO store instances and proving one sees the other's hit — the property MemoryStore could not give, and an assertion that would pass vacuously against a single store. (b) **`trust proxy` is now an explicit `TRUST_PROXY_HOPS` env fact, not inferred from `NODE_ENV`** — the old gate was wrong in BOTH directions (a "staging" deploy ran without it, collapsing every IP-keyed limit onto the proxy's address and shipping the session cookie without `Secure`; a proxy-less production deploy would trust a forgeable header). `SESSION_COOKIE_SECURE` likewise explicit, and `loadEnv` REFUSES a production boot with it false. 🔴 **Still open, and only verifiable in the real deployment: confirm exactly `TRUST_PROXY_HOPS` proxies actually rewrite `X-Forwarded-For`** — a wrong number is a spoofable limiter either way. 🔴 **2026-10-05:** "all three limiters" was one file's count — invitations and onboarding upload were still per-process (found by enumerating every `rateLimit(` call); both now on the shared store, IPv6 keyed per /56, a per-account login limit and the authenticated request budget added ([`design-rate-limiting.md`](../product/design-rate-limiting.md)). | M11 audit + finding S3; audit 2026-08-20 |
| C2 | ✅ **CLOSED (2026-08-20).** CI now runs `supabase/storage-api` and sets `SUPABASE_URL`/`SUPABASE_SERVICE_ROLE_KEY`, so the M11.4 document suite RUNS instead of skipping. 🔴 **Two things the first red run taught, both worth keeping:** (1) it is started by a **STEP, not a `services:` entry** — a service container starts BEFORE the first step, so it hit Postgres before the roles its own migrations `REVOKE ... FROM anon, authenticated` existed and died with `role "anon" does not exist`; **nothing a later step does can be early enough**, so the ordering had to change, not the timing. (2) A **path-rewriting proxy** sits in front, because `lib/storage.ts` addresses `/storage/v1/object/...` — the path **Kong** exposes in a real Supabase stack — while a bare storage-api serves those routes at the root. Rewriting in CI keeps the suite exercising the URLs production uses; changing the lib to suit CI would have made the test prove the wrong thing. The health wait **fails loudly and dumps the container log** rather than letting a dead container degrade into "suite skipped, CI green" — which is the exact gap C2 exists to close — the suite gates on the presence of those vars, so supplying them is what turns it on. Same reasoning the ZATCA-SDK step already carried in this file: a green CI that skips its highest-consequence suite proves nothing. The container speaks the same REST surface `lib/storage.ts` targets, so the code under test is the real client. | Known CI gap |
| C3 | **KMS deployment verification** — IAM/key policy, 30-day deletion window, break-glass-only `kms:ScheduleKeyDeletion`, CloudTrail alarm on deletion attempts, multi-region CMK replica. If the CMK dies, every tenant must re-onboard. | [`docs/history/phase-2-zatca-m12.md`](../history/phase-2-zatca-m12.md) |
| C4 | ✅ **CODE HALF CLOSED (2026-08-20); deployment remains.** `lib/malwareScanner.ts` — a provider-agnostic seam (the `KeyWrapper`/`ArchiveStore` hedge) with a dependency-free clamd INSTREAM implementation, wired into BOTH user-file paths right after the magic-byte sniff and before any bytes reach storage: `documents.service.upload` AND `capture.service.capture` (phone captures are the higher-volume untrusted input). 🔴 **The B3 rule is the design**: `scan()` returns `clean`/`infected` or THROWS — an unparseable reply, a timeout and a socket error are all `ScanUnavailable`, never a silent "clean". `SCAN_UNAVAILABLE_POLICY` makes fail-open-vs-closed an explicit config choice (`allow` today, and an unscanned stored file is logged at WARN so it is findable; `refuse` = 503 once untrusted tenants exist). Tests inject a DOWN scanner — the branch nobody writes — and caught a real defect in the gate (configuration was consulted before the injected scanner, which would have made every injection test vacuous). **Remaining: deploy a clamd sidecar and set `MALWARE_SCANNER=clamd`**; M-5's header-only sniff closes with it. | M11.4 follow-up |
| C5 | ✅ **CLOSED (2026-08-20).** Checked first, then fixed the half that was actually broken: **document ASSEMBLY was already diagnosable** (the assembler throws `BusinessRuleError` 400s with codes — `note_reason_missing`, `amount_not_finite`, …). The gap was **SIGNING**: `SigningError` carries a deliberately fixed, non-leaking message ("ZATCA signing is unavailable for this company") — right for secrecy, useless for action, and it reached the user as an opaque 500 naming no invoice. `invoices.approvable` now wraps the enqueue: a **422 `einvoice_issuance_blocked`** carrying the invoiceId, companyId, the underlying reason, and a `likelyCause` of `signing_unavailable` vs `invoice_data_incomplete` — the two families a user acts on differently — plus a server-side ERROR log. 🔴 The fail-closed POSTURE is unchanged (an ICV gap is unrecoverable; a refused issuance is not), and the test proves both halves: the diagnosis AND that nothing was issued (no ICV consumed, no chain position, no GL entry) — a helpful message that left a half-issued invoice would be the worse bug. | M12.8 decision |
| C6 | **Data residency / hosting region — now ALSO the AI hosting decision (2026-08-18).** ZATCA permits cloud (the "must be in KSA" claim was a secondary-source error); NCA / sector rules are **unverified legal questions**. Choose host, KMS region, **and AI hosting together** — AI hosting ✅ **decided-pending-Enterprise-terms (2026-08-18): Groq, Reading A, Dammam** (design-ai-layer §12a; seam keeps it reversible). 🔴 The C6 work this leaves: (1) negotiate + sign the **Groq Enterprise agreement** (Dammam pinning + contractual ZDR) — **BLOCKING before any tenant data reaches Groq**; (2) confirm an Arabic-acceptable vision model in the Dammam region (the §2a Arabic gate decides on measured numbers); (3) the platform-hosting half (region + KMS) unchanged. No hosted Supabase project exists yet — this is a deployment decision, not a migration. | Residency correction, phase-2 history + [`design-ai-layer.md`](../product/design-ai-layer.md) |
| C7 | **TAX ADVICE — retention of INBOUND supplier documents.** A1 retains captures to the 6/11-year outbound standard as a conservative default, not a settled reading. **Answer together with C8 AND the Zakat questions — one package: [`docs/product/advisor-questions.md`](../product/advisor-questions.md), Block A.**<br><br>**Sharpened 2026-08-14 (audit):** `retain_until` now has a real production writer (set at promotion, `capture.service.ts:166-173`) — and **still no reader: nothing expires, enforces, or refuses deletion based on it** (the purge job selects on `status` + `captured_at` only, `capturedDocuments.repository.ts:109-118`, and never sees promoted rows). So the "conservative default" is a **stored intention, not a retention policy**. Two consequences for the advice: (a) whatever duration comes back, an ENFORCER has to be built — the value is decorative today; (b) 🔴 **an answer SHORTER than the outbound standard is currently not implementable at all**, because promoted captures live in a store with no delete. Ask the advisor for the duration AND whether inbound evidence may be destroyed on schedule; if it may, that is a B3-shaped build, not a config change. | A1 (Q4) |
| C9 | ✅ **SUBSTANTIALLY CLOSED (2026-08-19) — verified against the PRIMARY SOURCE** (the official ZATCA VAT Implementing Regulations PDF, read page by page; per-article citations in [`docs/tax/vat-treatment-verification.md`](../tax/vat-treatment-verification.md)). **17 treatments verified** (migration 0048), incl. both owner priorities: (1) `FOOD_MEALS` — the predicted defect CONFIRMED as a live wrong default: Art. 50(1)(a)-(b) blocks meals/entertainment input VAT, and the engine was counting it as recoverable (SAR 94.34 live on the dev org). Fixed via 🔴 **`input_vat_blocked` — a deliberate THIRD axis** (recoverability ≠ treatment ≠ basis; reasoning recorded on the column) — excluded from the recoverable estimate, returned as a named `vatBlocked` figure, never silently dropped. (2) Reverse charge — Art. 47(1) verified verbatim; the `vat_basis` mechanism is the correct implementation. **Still open, each with what-would-settle-it recorded in the doc:** the foreign-supplier list (needs actual invoices — safe error direction), LOANS/INVESTMENT_INCOME mixes (advisor), RENTAL_INCOME/TRAVEL (product granularity, not law), and the GCC-Agreement trio → C11. | [`docs/tax/vat-treatment-verification.md`](../tax/vat-treatment-verification.md) |
| **C12** | ✅ **CLOSED (2026-08-21) — verified against the PRIMARY TEXT, then fixed.** Two documents read directly, both from zatca.gov.sa: the **E-Invoicing Implementation Resolution** (19 May 2023) and the **VAT Implementing Regulations** (Eighth Edition). Per-clause citations in [`docs/tax/invoice-numbering-verification.md`](../tax/invoice-numbering-verification.md).<br><br>🔴 **The delegation chain is what made the answer findable:** the Resolution does NOT state the rule — Annex (2) field 2.1 defines the IRN and delegates *"as per Article 53(5)(b) of the VAT Implementing Regulation"*. That article is the whole requirement: **"a sequential number which uniquely identifies the Tax Invoice"**.<br><br>**Q1 — are GAPS permitted? YES; sequential + unique is the requirement, unbroken is NOT.** Neither document contains "unbroken", "gapless" or "without gap" for the invoice number (checked, not assumed). 🔴 **The decisive evidence is internal: ZATCA DID write an explicitly gapless, non-resettable rule — for the tamper-resistant COUNTER** (Resolution §7 + Annex 2 field **2.5**, a *different field*, with "counter reset" listed under Prohibited Functionalities). Having spelled it out for 2.5 and not for 2.1, the two differ — exactly as the owner suspected they might. **So a simple counter + unique constraint suffices; the ICV's advisory-lock reservation is NOT required here** and `lockCompanySequence` gains no second caller.<br><br>**Q2 — SCOPE: per COMPANY, one series spanning invoices AND their notes, never reset.** Art. 53(5)(b) scopes uniqueness to the supplier (= the company: it holds the VAT registration and is the EGS unit). Resolution §2 forbids a solution generating more than one sequence of "Electronic Invoices and Electronic Notes" per unit, and multiple concurrent sequences are a **Prohibited Functionality** — so NOT per document type. 🔴 **The year-reset M21.2 introduced is the part that was unsupported**: nothing authorises a per-year restart, and a restart is the one arrangement sitting awkwardly against both "sequential" and the one-sequence rule.<br><br>**Fixed (migration 0054):** `UNIQUE (company_id, invoice_number)`; a monotonic per-company `invoice_number_counters` table that **never resets** (the year is a display prefix — `INV-2026-000045` → `INV-2027-000046`); allocation moved **server-side** into `invoicesService.create` via one atomic UPSERT; the browser's `` INV-${Date.now()...} `` removed; M21.2's second allocator deleted so one counter serves every invoice. A caller-supplied number is still honoured for legacy imports and the constraint judges it. The migration **refuses to run** on pre-existing duplicates and names them rather than auto-renaming — the number may already be a transmitted `cbc:ID` and a note's `BillingReference`. 9 tests, incl. a concurrency property proving a read-then-write allocator collapses 8 allocations into one (verified by re-injection).<br><br>**Still open, carried to the advisor package as Block D** (not stranded in the verification doc): **D1** whether ZATCA's *audit practice* questions gaps — the text cannot answer it, and a "yes" would mean building an explanation for each absent number rather than changing the allocator; **D2** the standing caveat that both English texts are unofficial translations with the **Arabic prevailing**, where the one word our reading rests on is متسلسل / "sequential". | [`docs/tax/invoice-numbering-verification.md`](../tax/invoice-numbering-verification.md) |
| C11 | ✅ **CLOSED (2026-08-23) — verified against the PRIMARY TEXTS, and the queue entry's premise was wrong in both halves.** Three documents read: the **GCC Common VAT Agreement in full (all 78 articles)**, the **KSA VAT Law M/113** (Bureau of Experts official translation — never previously read), and the IR + its Nov-2024 amendments via ZATCA's own guideline. 🔴 The Agreement's Art. 9 is REVERSE CHARGE, and **no sovereign-capacity article exists anywhere in the chain** — the delegation runs Agreement (definitions) → Law Art. 8 → IR Art. 17, which covers only TOGC. The O verdicts are VERIFIED from the definitional scope chain (Agr. Arts. 1+2; Law Art. 2; IR Art. 14) — the same plain-text application C9 used for SALARIES — plus **Agr. Art. 26(6)(b)** for grants. Migration 0057 marks all four codes `treatment_verified`. 🔴 **One condition in positive law, cutting the UNSAFE way: IR Art. 39(2)** (Nov 2024) — a "grant" compensating supplies that benefit the government, directly or indirectly, is TAXABLE CONSIDERATION; booked O it would UNDERSTATE output VAT. Per-row fact, handled by the existing treatment override; recorded loudly. **No advisor question created** — the texts answered all three. | [`docs/tax/gcc-framework-verification.md`](../tax/gcc-framework-verification.md) |
| C8 | 🔴 **PDPL — higher priority than C7 and answered with it. Questions written up as Block B of [`docs/product/advisor-questions.md`](../product/advisor-questions.md).** Phone photographs will eventually contain third-party personal data; PDPL grants erasure rights that may conflict with retention. **PDPL has never been considered anywhere in this project** — scope it to the platform (audit logs hold IPs append-only; the archive holds names/addresses 6–11 years; `users`/`customers`/`employees` have no retention policy), not just document capture.<br><br>**Sharpened 2026-08-14 (audit) — the question stopped being hypothetical.** The product now accepts phone photographs from ordinary users, and **posting a bill promotes that photograph into a store that by interface design can never delete it**. So the irreversible act is performed by ordinary users in the ordinary flow, **before the legal question has been answered**, and an erasure request for a promoted capture is today not "hard" but *impossible by construction*. The advisor question that the wiring surfaces: 🔴 **ZATCA §5.5 immutability covers invoices WE GENERATED — a supplier's invoice photographed by our user is a different class of document, and we currently give both the identical no-delete guarantee.** Ask whether inbound third-party captures may be made erasable-with-audit without touching the outbound guarantee. If yes, the archive needs a class distinction (not a `delete` on `ArchiveStore`); if no, capture needs a consent/data-minimisation story instead. Either way it is a design change, so ask before more tenants photograph more documents. | A1 |
| C10 | 🔴 **ZAKAT TAX ADVICE — the base computation itself. M17.4 IS HELD ON THIS** (owner instruction, 2026-08-15). Q1–Q8 decided the MECHANISM (working paper, GL-derived, Saudi/GCC-only, Hijri+Gregorian); the TAX CONTENT has never been checked against the Zakat Collection Regulations. Written up as **Block C of [`docs/product/advisor-questions.md`](../product/advisor-questions.md)**, asked in the SAME conversation as C7/C8. 🔴 **Ask C1 (the minimum-base rule) first — it is the only one that changes architecture rather than arithmetic:** if a rule ties the Zakat base to adjusted net profit, the income statement stops being Q4's cross-check and becomes a computed INPUT, so the worksheet needs an adjusted-net-profit derivation with its own adjustments and audit trail. Also open: exact base composition and which provisions qualify (needed before **M17.3**, not just M17.4), the Gregorian divisor (354 vs 354.367) and rounding convention, whether nisab has any role in corporate Zakat (assumed NO — if so, say so in the UI so its absence reads as a decision), and confirmation that declining mixed/foreign ownership is the right v1 posture. | [`docs/product/design-zakat-module.md`](../product/design-zakat-module.md) §4 |

Re-check the hosted project's default privileges when it exists — they may
differ from the local Supabase CLI stack where all of this was measured.

### 🔴 AUDIT 2026-08-20 — the remaining findings, by severity (NOT yet fixed)

Five parallel read-only auditors (authn/authz, secrets, error handling, input
validation, test meaningfulness). **CRITICAL + HIGH are CLOSED** — see §2's
audit row. What follows is everything else, queued deliberately rather than
fixed in the same pass. Full method and each auditor's stated blind spots are
in the PR for `fix/audit-critical-high`.

**Verified CLEAN (worth knowing):** no new authz hole (guard order, identity-route
IDOR checks, operator isolation, session-fixation regeneration, and an
RLS-bypass sweep all held); no real secret committed, logged or returned (the
ZATCA vault verified strongly — callback-scoped key access, buffers zeroed,
throwing `toJSON`, fixed error messages); the generic-500 wall means no SQL,
stack or path leaks to clients; the job scheduler survives a failing job.

| Sev | Finding | Where |
| --- | --- | --- |
| ~~MED~~ | ✅ **FIXED (2026-08-24, test-vacuity cluster)** — only the two DURABLE not-ready stages (`no-active-credential`, `credential-not-activated`) map to null/"not onboarded"; a KMS outage or DB error now PROPAGATES, so the outbox records the true reason and retries instead of burning an attempt on a wrong diagnosis. | `zatcaDirectProvider.ts` |
| **MED** | **A 2xx for a transaction that rolled back.** Commit failure after `res.on("finish")` is logged only — the client already has its success. Structurally hard to fix at that point; nothing alarms on the pattern (L-1 family). | `lib/tenant.ts:144` |
| ~~MED~~ | ✅ **FIXED (2026-08-23, MED validation pass)** — malformed `extraction`/`fieldSources` JSON now REFUSES with a named 400 (`parseJsonField`, lib/httpParams) instead of staging the capture with the user's OCR silently lost. | `routes/capture.ts` |
| ~~MED~~ | ✅ **FIXED (2026-08-23) — reclassified a SECURITY finding by the owner, not a validation fix** (full record: findings file, 2026-08-23). Was queued as the 500-where-4xx cluster; 🔴 **the finding grew during the fix:** Postgres FK checks run OUTSIDE RLS, so a nonexistent customerId and ANOTHER TENANT's customerId were both accepted-or-500 — a cross-tenant reference + existence oracle, not just a bad status. Fixed by tenant-scoped pre-checks → **422 `reference_not_found`** (status policy: 422 = semantically invalid input that passed schema validation) on customerId/vendorId/categoryId/bankAccountId across invoices, bills, quotations, POs and transactions (both prior bankAccountId 400s aligned to 422). Capture's >10 MB photo now maps through `uploadSingle` → 400. | `audit-med-validation.test.ts` |
| ~~MED~~ | ✅ **FIXED (2026-08-23, MED validation pass)** — `taxCategoryCode` constrained to S/Z/E/O-or-null: named 400 at the services (`assertTaxCategoryCode`), **DB CHECK 0056** on `invoice_items` AND `quotation_items` as the write-boundary backstop (bill/PO items have no such column — verified, the M21.3 lesson). | migration 0056 |
| ~~MED~~ | ✅ **FIXED (2026-08-23, MED validation pass)** — PATCH `/transactions/:id` now carries the create path's vatAmount/vatRate bounds in the spec, and the invariant itself moved to **DB CHECK 0056** (owner instruction: fix the write boundary, not the looser path). | migration 0056 |
| ~~MED~~ | ✅ **FIXED (2026-08-23, MED validation pass)** — `requireIdParam` (lib/httpParams, the quotations-controller helper generalized) on all ~13 controllers + orgs/auth routes; NaN ids are 400s, never 22P02 500s. | `lib/httpParams.ts` |
| ~~MED~~ | ✅ **FIXED (2026-08-24)** — the certificate alarm is exercised FIRING with a BUILT condition (the `stuckDocument` discipline): T-3 fires as a warning naming the days and the tenant-OTP fact; expired fires CRITICAL, stays firing through the cooldown, and a renewal RESOLVES. | `tests/alerting.test.ts` |
| ~~MED~~ | ✅ **FIXED (2026-08-24)** — the verifier can now say YES: a genuinely-signed secp256k1 fixture (DER sig over the hash-as-message, SPKI in tag 8 raw, tags 6/7 as base64 strings — divergence #13 preserved) is VERIFIED, and its anti-vacuity twin (same key/signature, different hash) FAILS — the pair proves discrimination, not politeness. | `tests/document-capture.test.ts` |
| ~~MED~~ | ✅ **FIXED (2026-08-24)** — a THIRD, ONBOARDED company in the concurrency suite: 8 parallel approvals produce 8 `einvoice_documents` rows chained contiguously from ZATCA's `GENESIS_PIH` (never the homegrown literal), all predecessors distinct — the fork artifact `unique(company_id, icv)` structurally cannot see, asserted on the table ZATCA actually reads. 🔴 Honest note: this test was NOT verified-by-reinjection (that would mean patching `lockCompanySequence` out); its assertions are presence-shaped over real concurrent rows, and the sequential fork case is pinned in the enqueue suite. | `tests/invoice-icv-concurrency.test.ts` |
| ~~MED~~ | ✅ **FIXED (2026-08-24)** — `DemoResetRefused` now SETS its name and prototype (it was runtime-indistinguishable from a bare Error, and the old test asserted exactly that defect: `.name === "Error"`); the test now fails against `new Error()` by construction. | `tests/demo-reset-guard.test.ts` |
| ~~LOW~~ | ✅ **FIXED (2026-08-24, LOW close-out)** — `sanitizeBody` redacts secret-shaped keys (secret/token/password/credential/authorization, any depth) before the body attaches to a loggable error; the diagnosis fields survive. Pinned with a fixture carrying a real-shaped secret. | `zatcaOnboardingClient.ts` |
| ~~LOW~~ | ✅ **FIXED with C1 (2026-08-20)** — cookie `secure` and `trust proxy` are now explicit env facts (`SESSION_COOKIE_SECURE`, `TRUST_PROXY_HOPS`), not inferred from `NODE_ENV`, and production refuses to boot with Secure off. The stale `sameSite: strict` comment now states the `lax` the code has always set. | `app.ts` |
| ~~LOW~~ | ✅ **FIXED (2026-08-24)** — `/llm/status` no longer echoes `OLLAMA_URL`; it reports `llmBackendConfigured`, the tenant-relevant fact, and keeps the topology. | `controllers/llm.controller.ts` |
| ~~LOW~~ | ✅ **FIXED (2026-08-24)** — `tests/env-boot-refusal.test.ts`: from a proven-good production baseline, each refusal is one flipped variable — B1 mail, B2 alert, the local-dev key wrapper, `SESSION_COOKIE_SECURE=false`, and the AI-1a attestation in both directions (a near-miss string refuses). Lives in the api suite because the PACKAGE lacks test infra and the BEHAVIOR was the gap. Bonus surfaced by the baseline: the `ZATCA_ARCHIVE_DIR` absolute-path refusal, now exercised too. | `tests/env-boot-refusal.test.ts` |
| ~~LOW~~ | ✅ **HALF FIXED, HALF ACCEPTED (2026-08-24)** — the varchar half is a CLASS fix: Postgres `22001` maps to a named 400 in the central errorHandler, so every varchar column present and future inherits it. The controller-raw-body half stays ACCEPTED as depth-in-defence (the services are allowlisted — H1); revisit only if a service allowlist regresses. | `middleware/errorHandler.ts` |
| ~~LOW~~ | ✅ **DOCUMENTED (2026-08-24)** — the shrink-check's generated-hook blind spot is now stated at the check itself, with WHY scanning the generated client would be vacuous (it contains every spec path regardless of use) and the manual rule for hook-fixed entries. Acceptable while `KNOWN_UNREACHABLE` holds one entry. | `tests/route-reachability.test.ts` |
| ~~LOW~~ | ✅ **DOCUMENTED (2026-08-24)** — the vault-boundary test now states its text-matching limitation in place (the identity-boundary twin) and names the grants layer as the enforcement that doesn't depend on reading source. | `tests/zatca-credential-vault.test.ts` |
| ~~INFO~~ | ✅ **FIXED (2026-08-24)** — the canonicalisation test now claims what it proves (UBLExtensions stripped) and names where the QR/Signature exclusions ARE proven (the live compliance pass). The narrower-claim shape, corrected at the name. | `tests/zatca-crypto.test.ts` |

🔴 **What the audit could NOT see** (recorded so it is not mistaken for a clean
bill): RLS *policy* coverage was the biggest gap and is now closed by
`tests/rls-coverage.test.ts`; still unaudited are the **permission-matrix seed
grants** (enforcement was audited, the grants were not), **same-org
cross-company isolation** (`app.current_company_id` at row level), **git
history entropy-scanning** (prefix/pickaxe only, no gitleaks pass), and
**runtime-order test vacuity** (only execution reveals it).
✅ **The accounting core's own throws are now AUDITED (2026-08-27)** — the last
of this list to close; findings below.

**🔴 OPERATOR SURFACE — AUDITED (2026-08-27), by REACH rather than by routes.**
Taken next after F1 because it is the platform's only cross-tenant privileged
path, and audited with the question the composition class demands: *what does
operator status actually permit, including through paths nobody wrote with
operators in mind?*

**Verified CLEAN, and worth knowing:** operator status is **not
self-grantable** — there is NO write path to `platform_operators` anywhere in
the API (only `packages/db/seed.ts`); `isOperator` is consulted in exactly one
place (`lib/operator.ts`), so operator status adds nothing inside a tenant
context; the review state machine never allows `approved` in `allowedFrom`, so
an operator **cannot** reject a live tenant out of the platform; the
transition re-asserts its guard atomically; `verification_documents` is its own
table (not shared with tenant business documents) and `findInOrg` scopes by
docId AND orgId, so there is no operator IDOR into tenant files.

🔴 **F2 — the job runner's reach was inherited, not decided. FIXED.**
`POST /operator/zatca/jobs/:name/run` validated against
`getScheduler().names()` — the whole registry — so the surface gained reach
every time any milestone registered a job. **The UI offers three buttons and
the route's comment names three; the API permitted nine.** Re-injection shows
what that meant: pre-fix, `demo-reset` returned **200** (the route accepted it;
only the job's own `DEMO_MODE` precondition, in another service, prevented a
wipe) and `capture-promotion` **actually ran** — irreversibly promoting
tenants' captures into a store that by design cannot delete, with **no audit
record at all**. The runner was the ONLY operator route that recorded nothing,
while being the most consequential one available (draining the outbox transmits
tenants' invoices to a tax authority). Neither file was wrong: registering
every job is deliberate and load-bearing (`runNow` is how a job stays operable
with its timer off), and the route did validate against a list — **a
registration decision silently doubled as an authorization decision.**
Fixed by `lib/operatorJobs.ts`: the operator surface declares its OWN reach,
every job classified with a reason, refused at the route AND the service, the
run audited as `operator.job_run` (org-less — a job run is platform-wide).
`tests/operator-job-reach.test.ts` fails in BOTH directions when the registry
and the classification disagree, so a new job cannot default to runnable and a
stale rule cannot rot. Verified by re-injection (4 red).

**Recorded, NOT fixed — scope observations, not vulnerabilities:**
`getApplication` accepts ANY orgId, including an **approved, live** tenant, and
returns its CR/VAT plus its verification documents — it is audited, and
re-review is legitimate, but the access **never expires** and those documents
carry third-party personal data, so it belongs with **C8 (PDPL)** rather than
being silently fine. `onboardingStatus()` returns every company's VAT number
across every tenant, unfiltered and unpaginated.

### 🔴 OPEN QUEUE from the 2026-08-27 audits, by severity

Nothing here is a known-exploitable hole; each is a decision or a gap that was
found, understood and deliberately not closed in the same pass.

| Sev | Item | What would close it |
| --- | --- | --- |
| **MED** | **🔴 The accounting core's central precondition has no forcing function** (accounting-core services audit, first pass). `db` is a Proxy: inside a tenant transaction it resolves to the RLS-scoped client; **outside one it falls back SILENTLY to `baseDb` — the same owner connection `ownerDb` exports**, with RLS bypassed and no `app.current_org_id`. No error, no empty result: a full-privilege cross-tenant handle. The accounting core explicitly depends on this not happening — `glPosting.resolveAccounts` writes NO organization filter, justified in a comment by "this runs inside the request's tenant transaction". So the core trusts a fact its CALLER controls, and the failure mode is a wrong answer rather than a refusal — shape 1 of the composition class, in the layer with the least tolerance for it. **No live instance found in this pass** (checked, not assumed): the two jobs that touch per-tenant business data through shared services — `recurringGenerationService` and `findingsScheduleService` — both open `beginTenantConnection` per tenant; the unscoped jobs (outbox, archive, renewal, capture, alarms) are cross-tenant sweeps BY DESIGN and use raw SQL with an explicit `organization_id` parameter rather than relying on RLS. The gap is that nothing STOPS the next caller. | Export a scope predicate from `@workspace/db` and assert it at the top of `postJournalEntry` / `checkPeriodOpen` — throw when called outside a tenant transaction. Make the unscoped call inexpressible rather than merely unwise. Ships narrow and scoped, as its own change. |
| **MED** | **No password recovery for a multi-org account.** F1's fix means an account that has EVER held a membership outside an admin's scope cannot have its password reset by that admin — and the platform has no self-service recovery at all (`/auth/change-password` requires the current password). Such a user who forgets is locked out. The strict reading is deliberate; the gap is real and now REACHABLE rather than theoretical. | An operator-level reset (audited, on the operator surface) or a self-service email flow. B1's mailer is already live, so the second is now buildable. |
| **MED** | **`operatorService.getApplication` accepts ANY orgId, including an approved LIVE tenant** — returning its CR/VAT and its verification documents. Audited, and re-review is legitimate, but the access **never expires**, and those documents carry third-party personal data. Not a hole; an unbounded retention/access surface. | Belongs with **C8 (PDPL)** — ask whether operator readability of a verified tenant's identity documents should expire, and if so build the expiry. Not a code fix ahead of the answer. |
| **LOW** | **`operatorZatcaService.onboardingStatus()` returns every company's VAT number across every tenant**, unfiltered and unpaginated. Operational metadata by design and operator-only, but it is the widest single cross-tenant read on the surface. | Paginate, and drop `vatNumber` unless a stated operator workflow needs it (`readyToOnboard` already carries the derived fact). |
| **LOW** | **Manual-JE balance failure returns 400 where the status policy says 422** (semantically invalid input that passed schema validation). Pre-existing and tested; changing it is a behaviour change to a path this audit did not otherwise touch. | Align with the status policy in a pass that owns that path, updating its tests. |
| **DECISION** | **`platform-alarms` classified NOT operator-runnable** (F2). Harmless in itself — it pages our webhook, not a tenant — but no surface offers it. Flagged for veto rather than decided silently. | One-line flip in `lib/operatorJobs.ts` plus a button, if manually testing paging is wanted. |
| **HOUSEKEEPING** | **`CLAUDE.md` is ~142k characters** against its own stated budget of "well under 100k". This session added to it. | A pass moving narrative into `docs/history/`, which §1 already prescribes. |

**🔴 ACCOUNTING-CORE THROWS — AUDITED AND CLOSED (2026-08-27).** All 14 throws
in `services/accounting/` + `services/approval/` enumerated and classified.
**Thirteen were already correct** (typed `AppError`s in the approval engine;
`PeriodLockedError` structured at 423; `AccountResolutionError` a deliberate
diagnostic-500). `onApprove` failures propagate rather than being swallowed —
the fail-closed posture holds. Two findings, both fixed:

1. **The balance guard was the one untyped throw in the core** — a bare
   `throw new Error(...)` guarding *debits equal credits*, the single most
   important invariant in the system. The central handler duck-types on
   `statusCode`, so it became the generic 500 wall with the two totals surviving
   only in the log — the C5 shape (fail-closed right, diagnosis absent) on the
   core's most consequential guard, while its two immediate neighbours in the
   same function were both typed. Now `UnbalancedEntryError` (500, naming both
   totals, the difference, the tolerance, and that nothing was posted).
   🔴 **And nothing proved it fired**: the suite mentioned it twice, both in a
   test asserting it does NOT fire. A guard whose only coverage asserts its
   silence is the obsolete-assertion family — widen the tolerance or invert the
   comparison and CI stays green. `tests/gl-balance-guard.test.ts` is the
   presence assertion, with the anti-vacuity twin.
2. **One invariant, two tolerances** — `journalEntries.service` refused a manual
   entry at `> 0.01` while the GL refused at `> 0.005`, the user-facing gate
   LOOSER than the ledger's. 🔴 **Not currently reachable** (checked, not
   assumed: a manual entry posts through its own approvable and never calls
   `postJournalEntry`), so it was latent — but it is the two-id-spaces shape,
   and had a JE path ever reached the GL helper, an imbalance in (0.005, 0.01]
   would have passed the 400 and died as an opaque 500 on approval. Now one
   exported `GL_BALANCE_TOLERANCE`, imported rather than restated, with a test
   that fails when the literal comes back (verified by re-injection).

### Other open findings (small, non-blocking)

Full text and history: [`docs/history/known-issues-and-audit-findings.md`](../history/known-issues-and-audit-findings.md).

- **🔴 INVOICE DATING INTO CLOSED MONTHS — owner-decided 2026-08-23,
  REASONED-NOT-VERIFIED (source: the owner, not an accountant).** Its own
  item by owner instruction, not a leftover of the MED validation pass. The
  policy: **an invoice must not be dated into a closed period at all** —
  closing a month means its figures are final, and Saudi VAT files per
  period, so a backdated document makes a filed return wrong or forces an
  amendment. Work that genuinely happened in a closed month is **issued in
  the current open period**; revenue that truly belongs to the closed month
  is **an accrual made before closing**, never a backdated document after.
  **The guard honours `document.date`** — the accounting date every report
  and the VAT return read; `issued_at` is the ZATCA timestamp, a different
  fact. Under that reading the existing create-path guard was RIGHT, and the
  real gap was that nothing stopped `date` being backdated after creation —
  **closed in the same pass**: `invoices.update` / `bills.update` now call
  `checkPeriodOpen` on a changed date (423 `period_closed`, the M22 dialog
  explains it for free). 🔴 **One question remains for the accountant:**
  whether Saudi practice permits ANY exception — a grace window, or an
  audited override. A detail; the principle stands either way.
- **🔴 QUEUED DECISION (owner, 2026-08-24): `normalizeDigits` exists twice —
  single-source it or accept the pin.** The canonical Arabic-Indic digit
  normalisation lives in `apps/web/src/lib/receiptParser.ts`; AI-3b's
  explanation verifier carries a copy in
  `apps/api/src/services/findings.explanationVerifier.ts` because the
  web↔api workspace boundary blocks a direct import. A
  behavioral-equivalence test pins the copy today, but "four lines is fine;
  a second copy that drifts isn't" (owner). The decision when taken: a small
  shared workspace package (probable home for future shared text/number
  utilities — the TLV-codec precedent) vs. keeping the pin. Not urgent;
  recorded so it is a decision, not a flag decaying in a PR description.
- ~~M-3~~ ✅ **FIXED (2026-08-24, LOW close-out)** — the signup race maps the unique-index verdict to the pre-check's own 409, keyed on the CONSTRAINT (drizzle-unwrapped) so an org-slug collision is not mislabeled as a duplicate email; pinned by a genuinely concurrent two-signup test. (The bcryptjs half of M-4 stays open.)
- **M-4**: `bcryptjs` blocks the event loop on public endpoints; no max-length validation before `varchar(255)` (raw 500s).
- **M-5**: magic-byte sniff is header-only (closes with C4's AV work).
- **L-1**: security-audit write failures only `console.error` — route through `pino` and alert on the pattern.
- **L-2**: signup 409 leaks account existence (accepted; document inline).
- ~~L-3~~ ✅ **FIXED (2026-08-24)** — the primary-membership order is total: `createdAt, id`.
- **L-4**: the operator queue list is unaudited (accepted trade-off).
- **✅ `companies.fiscalYearStart` — fully closed by M20.0 + M20.1** (was: stored
  from M11.6, applied by nothing for five milestones). Resolver (`lib/fiscalYear.ts`),
  calendar basis, endpoint, Company Settings display (M17.2); NULL = not declared
  as a first-class state (M20.0); every report page opens on the resolved fiscal
  year or a labelled rolling 12 months (M20.1). Remaining fiscal-period work is
  feature work, not a gap — tracked in §2 (M20.2/M20.3).
- **S6/S7 traps**: `feature_flags`, `branches`, `departments` are tables with **no consumer** — do not assume they work; build a consumer or drop them.
- **Feature (deferred)**: action-level permissions for separation-of-duties (post-to-GL / pay / approve individually gateable).
- **🔴 Mounted routes with NO UI (found by `tests/route-reachability.test.ts`,
  2026-08-14 — the same class as A1/A3):** ~~`/period-locks`~~ (✅ CLOSED —
  M18.4 gave it its first UI in the Finance Hub; **M22 (2026-08-21) added the
  dedicated `/closed-months` page + the global 423 explanation.** 🔴 This
  bullet itself claimed "a tenant cannot close an accounting period from the
  product" for a WEEK after M18.4 fixed that — the guard's comment was updated
  and this file was not, the exact §11 staleness disease, in the operating
  file), `/audit-logs` (the admin audit trail has no reader UI, though it is
  claimed as available to org admins), `/llm` (proposal-only, inert, parked
  with the AI layer).
  They are listed in the guard's `KNOWN_UNREACHABLE` with
  reasons; the guard blocks NEW ones and fails if a listed route gains a UI
  without leaving the list. **Also fixed in the same pass:** `ZatcaOnboarding`
  and `CreditNotes` passed `/api/...` into `apiFetch`, which prepends `/api`
  itself — both pages requested `/api/api/...` and 404'd on every call.
- **✅ META-FINDING #9 — CLOSED by flaw #1 (Option A, 2026-08-14).** The ledger
  and transaction report families used to answer the same questions from
  disjoint stores: an income statement showing **0.00 expenses** beside a
  dashboard showing **45,063.25**, same tenant, same month. **Accepted
  transactions now POST to the ledger** (`transactionPosting.service.ts`), and
  `summary.getSummary` derives income/expenses from `incomeStatement` — so the
  dashboard and the P&L cannot drift *by construction* rather than by
  agreement. Posting rules: gross with **no input-VAT line** (input VAT needs a
  valid tax invoice; a bank line is not one), uncategorised → **SUSPENSE** (a
  visible balance, never a silent expense), transfers and settlements never
  post (one writer per effect), category TYPE decides the statement, period
  locks apply, and editing a posted row **reverses and re-posts**. VAT/Zakat
  payments re-typed to `liability` (migration 0036), so settling them no longer
  reduces profit. Full record: [`docs/history/findings-and-lessons.md`](../history/findings-and-lessons.md).
- **✅ Flaw #6 CLOSED (2026-08-14) — reverse charge is representable.**
  `tax_treatment` stays the ZATCA supply taxonomy; a new **`vat_basis`**
  (`charged | reverse_charge | supplier_unregistered`, migration 0037) says
  whether VAT was actually charged on the payment. **VAT is extracted only when
  treatment='S' AND basis='charged'**, enforced by DB CHECKs. The engine flags
  known foreign digital suppliers (Google, AWS, Meta, Microsoft, Adobe…) as
  reverse-charge — independently of whether it can categorise the row, so a
  hand-categorised foreign payment does not silently revert to "charged" — and
  the review UI makes it overridable in both directions. 🔴 **The supplier list
  is itself an ASSUMPTION** (several platforms have since registered for KSA
  VAT on some product lines) — see C9.
- **✅ Flaw-report item #8 — CLOSED by M17.0 (2026-08-15).** The Zakat base read
  `is_zakat_relevant`, which **one rule out of ~40** set (Tadawul/investment),
  so it rendered a computed-looking **0** for almost every tenant beside a nisab
  threshold hardcoded from a 2024 gold price — and for a tenant who *did* trade,
  something worse: investment **income** reported as a zakatable **asset**, less
  every debit. The owner interview (Q1–Q8) defined the capability, and M17.0 removed
  the fake one: `transactions.is_zakat_relevant`, `categories.zakat_relevant`,
  `system_account_templates.zakat_relevant` (migration 0038, org-seed trigger
  redefined FIRST), `GET /summary/zakat` and its schema, both UI toggles, and
  four **vacuous** test probes that compared 0 to 0. The page now states it is
  not implemented. Decisions + build order:
  [`docs/product/design-zakat-module.md`](../product/design-zakat-module.md).
- **Audit leftovers (2026-08-14, deliberately not fixed — tracked):** manual
  transaction create has no `kind`/`taxTreatment` fields, so every manual
  VAT-bearing entry is a null-treatment row with user-asserted VAT (by-design-
  adjacent; fields worth adding); ~~sub-cent amounts via raw API can mark a
  document paid with a 1-halala GL residual~~ **✅ FIXED by Phase 18 audit A4
  (#322, 2026-11-10)** — every request amount is parsed once by
  `lib/money.ts` `moneyInput`, so the value checked, posted and stored is one
  value; a 1.01 bill paid 1.005 records 1.00 and stays open (its CLAUDE.md §5
  line left on 2026-11-21, with the 40(10) finding); ~~budget actuals `sum(amount)` ignores
  debit/credit so a refund increases "spent"~~ **✅ FIXED in M19.0** — actuals
  are now signed by account type (expense/asset debit-natural, income/liability/
  equity credit-natural), and a negative actual is reported rather than clamped;
  the income-statement
  transactions-FALLBACK (zero journal lines only) reports gross incl. VAT;
  settlement links are readable from the transaction side only (no invoice/
  bill-side surface, design said "either side"); the Categories UI cannot mark
  system accounts (`isSystem` not in the API — latent, no edit routes exist);
  `status: 'overdue'` has NO writer on invoices or bills (dead enum value; UIs
  style it, aging derives overdue from dates); VAT-return box 4 (exports) is
  always 0 — an export today is a 'Z' line in box 2.


---

## P5 — BROWSER TESTS IN CI — CLOSED 2026-08-31

Queued 2026-08-28 as its own project, deliberately not half-built inside a
bug-fix pass. Built as `apps/web/e2e` with a non-blocking `e2e` job in CI.

### Why it was the only unblocked work worth doing

Every other test in the repo runs a layer below the one that breaks:

| Found by | Defects |
| --- | --- |
| a browser | the blank AP-aging page, swallowed server refusals, the GL showing SAR 0.00, an uneditable bill, AUD-13's issued zero-value tax invoice, and the statement link that dropped its customer |
| 1,179 tests | none of them |

### What it does

- **Smoke crawl over every route**, authenticated, failing on an uncaught
  exception, a 5xx the page swallowed, a console error, or an empty body. Not
  "did it 200" — every browser-found defect in this project returned 200.
- **The route list is DERIVED from `App.tsx`, never typed.** A hand-maintained
  list would be a second representation of the route table. The forcing function
  is a `EXPECTATIONS` map: every derived route must be classified, an
  unclassified one fails the suite, and a classification for a route that no
  longer exists also fails. P4's known-gap pattern, pointed at pages.
- **404 recording closes P4's blind spot from the other side.** P4 proves a call
  SITE exists; this proves the call the running app actually makes resolves to a
  mounted route.
- **The lost-scope check** — for a link carrying a query parameter, assert the
  DESTINATION reflects it. Written from the 2026-08-31 incident.

### 🔴 Flake management, which is the part that decides whether it is worth having

`retries: 0`, deliberately. A suite people learn to re-run is a guard reporting
coverage it does not have — the failure P5 exists to prevent, imported into the
tool built to prevent it. `retries: 2` would hide exactly that: the second pass
goes green, nobody reads the first, and the real signal quietly becomes "it
passed at least once in three".

What pays for that strictness: one worker (the app has one database and one
tenant; `test-suite-notes.md` already records cross-fork collisions), data
seeded once under a slug the suite owns, no `waitForTimeout` anywhere, and both
servers started by Playwright so "the page failed" can never mean "the server
was not up yet".

**The job is NOT a required check on day one**, also deliberately. A new browser
suite's first weeks are when its flakes surface, and a flaky *required* check
teaches people to re-run rather than to read. Promote it in branch protection
once it has been green across a stretch of real PRs.

### What the first run found

Two failures, and neither was a product defect — which is itself the useful
result, because both were discovered rather than assumed:

1. **`/verification` has no `<main>`.** It is
   `<AuthGuard><VerificationStatus /></AuthGuard>` with no `Layout` — the M11.2
   gate for an org whose verification is pending, which must not reach business
   routes. The missing shell is the design. Recorded as its own route kind
   (`authenticated-no-shell`) rather than by relaxing the assertion for
   everything, which is how a guard quietly stops guarding.
2. **A race in the test, not the app.** The deep-link check read the DOM once
   and caught `"Loading…"`; the report resolves its fiscal-year range before it
   fetches, so content arrives after `networkidle`. Fixed with web-first
   assertions that poll the condition. With `retries: 0` the only honest fixes
   are to assert on the condition or delete the test.

### Verified to fail for the right reason

The deep-link guard was checked against the real bug: reverting
`CustomerLedger`'s `initialCustomerId()` to `"all"` turns it red with the
intended message, and restoring it turns it green. A guard never seen to fail is
the CI-merge-gate mistake in another costume.

**Result: 65 tests, 3.1 minutes, exit 0.**

### P5's first CI run went red — three causes, all in the harness

Recorded because the suite's own config comment claimed local and CI were "the
same run", and the first CI run disproved it within three minutes.

1. **`Port 3000 is already in use`.** The CI job set `PORT` once for the whole
   job; both `vite.config.ts` and the API read `PORT` at load, so vite tried to
   bind the API's port. **Green locally, red in CI — exactly what starting both
   servers from `playwright.config.ts` was supposed to make impossible.** The
   claim was right and the ambient environment made the runs different anyway.
   Fixed by naming each port per server in the config, so the suite no longer
   depends on what surrounds it.
2. **`/api/health` does not exist.** The health route is mounted at
   **`/api/healthz`**; `/api/health` falls through to the authenticated
   catch-all and answers 401 forever. The readiness wait therefore never
   succeeded. A path assumed rather than checked — and it was introduced *after*
   the run that passed 65 tests, so it was a regression added by a hardening
   step.
3. **The wipe enumerated its tables by hand** and broke the moment the
   scheduled-findings job wrote a `finding_runs` row for the seeded org. A
   hand-kept list of org-scoped tables is a second representation of the schema
   and rots as tables are added. Now derived from `information_schema` — every
   table carrying an `organization_id` — with FK triggers disabled for the wipe
   so the dependency ORDER need not be known either.

🔴 **And a fourth, in the instrument again.** Reproducing the CI condition
locally, `export BASE_PATH=/` in Git Bash was rewritten by MSYS path conversion
into `C:/Program Files/Git/`, so vite served the app under that base and 59 of
65 tests failed on 404s. Nothing was wrong with the code; the harness was.
**Third time this week** an instrument was wrong before the code was, after the
Tailwind probe inventing classes and the benchmark's authored verdict. The tell
was the same each time — the instrument disagreed with itself, 6 passing beside
59 failing in a mechanism that treats them identically.

Verified after the fixes by reproducing the exact CI condition (`PORT=3000` set
globally): **65 passed, exit 0.**


## C13 — COMMIT BEFORE THE RESPONSE (CLOSED 2026-09-02)

**The defect.** `lib/tenant.ts` committed the request's transaction in
`res.on("finish")`, which fires once the client already holds its 2xx. A commit
that then failed left a write reported as saved that had never persisted, and
the success could not be un-sent. It was documented at the site and paged as
critical — *known and alarmed, not hidden* — and it was promoted from a note to
a queue item when the trigger stopped being hypothetical: a connection died
mid-request on 2026-08-31. 🔴 **An alarm tells you a write was lost; it does not
prevent it.**

**The fix.** `lib/responseCommit.ts` wraps the response's output methods —
`json`, `send`, `end`, `write` — so the FIRST of them settles the transaction
and only then writes:

- **success path:** commit resolves, then the body goes out. The client's 2xx
  now means the write is durable, which is what it always appeared to mean.
- **failed commit:** nothing has been written yet, so the answer is replaced
  with `500 commit_failed` — *"The change could not be saved. Nothing was
  written"*. The client is told the truth instead of a success for a write that
  does not exist.
- **error responses roll back BEFORE their body goes out**, which the old
  ordering also had backwards.
- **re-entry is safe:** Express's `json → send → end` chain shares one settle
  flag, so the outermost call settles and the inner ones pass through.

**What the four wrappers are for.** Wrapping only `end` is too late for
`res.json`'s header work; wrapping only `json` misses `send`, `end` and streamed
writes. All four share the flag, which is why the chain settles exactly once.

**The residual case, named rather than hidden.** A response already begun (a
stream past its first chunk) whose commit then fails cannot be recalled. That
is now the *only* commit-after-response path, and it keeps the original alert
key `tenant-commit-after-response`; the correctable case pages separately as
`tenant-commit-failed` — a distinct condition, because it means a tenant was
refused a legitimate write by an unhealthy database rather than losing one
silently.

**Proof.** `tests/commit-before-response.test.ts` asserts ORDER and the
CORRECTED ANSWER rather than "an alert fired": the commit event precedes every
write event; a failed commit never writes the success payload and yields a 500;
an error rolls back first; a failed rollback still sends its original answer;
an aborted response is left to the caller's `close` net; and the chain settles
once. 🔴 The instrument is checked against the OLD behaviour in the last case —
an unwrapped response writes with no settle, which is exactly the bug, so the
ordering assertion is meaningful rather than vacuous.

**Obsolete assertion swept.** `unscoped-db-refusal.test.ts` carried the
narrative "this failure cannot be prevented from where it happens". That was
true when written and is now false; the comment is updated to describe the
residual case it still covers. An assertion of impossibility expires the day
the thing is done.


## M-4 — PASSWORD HASHING OFF THE EVENT LOOP (CLOSED 2026-09-02)

**The note said:** "`bcryptjs` blocks the event loop on public endpoints, and
no max-length validation before `varchar(255)`."

### 🔴 Measured first — and the measurement corrected the mechanism

Event-loop lag is what every OTHER request in the process waits; measured with
a 5ms interval on this machine (cost 12, Node 24):

| | wall | worst loop lag |
| --- | --- | --- |
| bcryptjs async compare | 753ms | 98ms |
| bcryptjs async compare, 1 MB password | 786ms | 129ms |
| **10 concurrent bcryptjs compares** | **10,598ms** | **2,068ms** |
| crypto.scrypt at N=2^17 | 549ms | 14ms |
| **10 concurrent crypto.scrypt** | **2,145ms** | **23ms** |

Three corrections came out of measuring rather than accepting the note:

1. **bcryptjs's async API DOES yield.** One login costs ~98ms of lag, not the
   750ms its wall time suggests. So the note's mechanism — "blocks the loop" —
   was wrong for a single request.
2. **The damage is CONCURRENCY.** Ten simultaneous logins — a busy morning, not
   an attack — produce 10.6 seconds of wall time and a **two-second** loop
   stall, and every tenant's unrelated request waits behind it. That is the
   real defect, and it is worse than the note claimed, not milder.
3. **The length rule is NOT about hashing cost.** A 1 MB password costs bcrypt
   almost nothing extra, because **bcrypt truncates at 72 bytes** — verified: a
   200-byte password matches a hash built from its own first 72 bytes. So two
   different long passwords sharing a 72-byte prefix are the SAME password,
   silently. That is the reason to bound length, and scrypt (which reads the
   whole input) removes the truncation itself.

🔴 **The fix would have been different if the note had been believed.** "It
blocks the loop" argues for a faster KDF; "it queues badly under concurrency"
argues for one that runs OFF the loop. Only the second is true, and only the
second leads to `crypto.scrypt`.

### The fix
`lib/password.ts` is the single seam: `crypto.scrypt` at OWASP's floor
(N=2^17, r=8, p=1, 64-byte key, 16-byte salt) on the libuv threadpool, no
native dependency to build or deploy. Format
`scrypt$N$r$p$<salt b64>$<key b64>` (131 chars; the column is `text`).

- **Nobody is locked out.** Legacy bcrypt hashes still verify, and a correct
  password verified against one is re-stored as scrypt at the one moment we
  hold the plaintext and know it is right. The estate migrates itself as people
  log in. A failed rehash never fails the login.
- **Bounded before any KDF runs.** `assertPasswordAcceptable` (8–1024 bytes)
  and `assertFitsColumn` (255) run first, so an over-long body is a 400 the
  user can act on rather than work an unauthenticated caller chose for us — or
  a Postgres 22001 surfacing as a 500. The `varchar(255)` exposure on the
  public path is `organizations.name`, `organizations.slug` and
  `companies.name`, all written by signup.
- **The boot stall is gone.** The timing decoy was `bcrypt.hashSync` at module
  load — a ~800ms synchronous stall on the path that decides whether the
  process can accept traffic. It is now built lazily, off-thread.
- **Five copies of the policy removed.** `SALT_ROUNDS = 12` and
  `MIN_PASSWORD = 8` were duplicated across five files with "must match
  auth.ts" comments — a convention wearing an invariant's clothes. One seam,
  one policy; §4 now states it.

### 🔴 The test found an authentication bypass in the fix itself

Asserting the MALFORMED cases, not only the happy path, caught this:
`Buffer.from("@@@", "base64")` is an **empty buffer** — base64 decoding drops
invalid characters rather than failing — so a stored hash of the shape
`scrypt$131072$8$1$@@@$@@@` produced a zero-length expected key, scrypt was
asked for a zero-length key, and `timingSafeEqual(empty, empty)` answered
**TRUE for any password**. A corrupted or crafted row of that shape would have
accepted anything.

Closed by checking the SHAPES before the comparison (salt exactly 16 bytes, key
exactly 64), and the test now carries three degenerate forms plus the empty
password against each. **The lesson is the old one in a new place: a comparison
that infers validity from the data it is comparing is not a check.**

### What is NOT covered
`packages/db/src/seed.ts` still writes bcrypt hashes (it cannot import the
API's lib). That is correct and harmless — a seeded admin verifies through the
legacy path and is upgraded on first login — but it means bcryptjs stays a
dependency until that seed is moved or duplicated.

## N4 — THE ZATCA NUMBER INDEX, DECLARED AND PINNED (CLOSED 2026-09-02, PR #134)

`invoices_company_number_unq` — the only enforcement of ZATCA's requirement
that the invoice number uniquely identifies the Tax Invoice — existed only in
hand-written SQL (`0054_c12_invoice_number_uniqueness.sql`), was absent from
the Drizzle schema AND its snapshot (verified: the sibling ICV index two lines
away was in both), and was asserted by no test. drizzle-kit diffs schema
against snapshot, so the index existed in the database and in NEITHER model —
the next `generate` could emit a `DROP INDEX` that read as ordinary drift, and
nothing would have failed: duplicate invoice numbers do not throw, they produce
two financial records claiming to be the same document.

**The fix:** declared in `schema/invoices.ts` with the reasoning inline, and
pinned by `packages/db/src/__tests__/money-unique-indexes.test.ts`, which
asserts BOTH halves — the index exists in the database (read from
`pg_indexes`, never from the schema file, because a declaration that drifts
from the database is the same defect one layer up) and the declaration exists
in the schema (the condition that would cause the drop). Each half validated by
injecting its fault: declaration removed → red; index dropped from the live
DB → red; both restored → green. The pinned list is where N3's
`(company_id, entry_number)` and `(company_id, bill_number)` indexes get added.

**Why the snapshot was NOT regenerated:** `drizzle-kit generate` cannot run
non-interactively in this repo at all — it stops on a pre-existing column
conflict (verified by stashing the change and re-running on a clean tree).
That finding is **T1** in §5. The declaration alone converts the failure mode
from a silent DROP into a loud CREATE-that-fails, which is the property that
mattered.

## N1 — SAME-ORG CROSS-COMPANY ISOLATION, CLOSED AT THE ROW (2026-09-03)

**The defect** (found by the ERPNext comparison, though the OPEN DECISION had
been recorded since 2026-08-31): `app.current_company_id` was set on every
request and read by nothing — a column DEFAULT only. Every `tenant_isolation`
policy tested `organization_id` alone; `reports.repository.ts` and
`analytics.repository.ts` carried zero `company_id` references across ~30
queries; `/reports/trial-balance` had no `company` parameter a caller could
even pass. A two-company org's trial balance, GL, income statement, balance
sheet and VAT return ADDED BOTH COMPANIES' BOOKS — a 10×-wrong statutory
figure in the fixture — while `balanced: true`, because **two balanced books
sum to a balanced book**: the report's only self-check returned the identical
answer for correct and corrupted books.

**The fix, in two layers that deliberately disagree about the misconfigured
case:**

1. **Migration `0065_n1_company_row_scoping.sql`** — every `tenant_isolation`
   policy on a table carrying `company_id` (35 of 45; the two owner-only
   `zatca_credential*` tables have no policy by design) gains the company arm,
   enumerated from the CATALOG rather than a hand-kept list, with a
   refuses-to-succeed-vacuously floor of 30. Company GUC set → that company's
   rows (plus `company_id IS NULL` rows on the two NULLABLE tables, `findings`
   and `ai_usage` — org-level facts a company-scoped page must still see).
   Company GUC empty → org-wide, deliberately: `findings.schedule.service.ts`
   opens org-wide tenant connections on purpose, and a strict arm would have
   silently fed it zero rows — a confident zero. This is NOT the forbidden
   silent fallback (§4's `db`/`ownerDb` rule): that one crossed TENANTS with
   RLS bypassed; this arm never leaves the organization and serves a named
   caller.
2. **`repositories/companyScope.ts`** — one exported predicate, ANDed into the
   SHARED condition builders so callers inherit it (ERPNext's
   `get_accounting_entries` position; the per-repository form had already lost
   fifteen times): `inBooks()`, `approvedInvoicesOnly()`, `approvedBillsOnly()`
   in `reports.repository.ts`; `taxVisible()` in `summary.repository.ts`
   (inherited by analytics' Drizzle queries); inline in analytics' three raw
   SQL blocks. On an empty company GUC this predicate matches NOTHING — so a
   request that somehow reaches a report without a company yields an EMPTY
   report, visible and complainable, never a doubled one that reads as an
   answer. The two layers agree when scoped and disagree loudly when not.

**Proof — `apps/api/src/tests/company-scoped-reports.test.ts`, exclusion not
balance** (owner-specified): both invoices created through the PRODUCT'S OWN
write path (`invoicesService` + `createApproved`) under each company's scope,
amounts 9× apart so a merged figure can't be mistaken for either. Every claim
asserts PRESENCE (A's exact figure), ABSENCE (B's figure nowhere in A's
report), and MOVEMENT (B's scope shows B's figure, so the absence cannot be
vacuous) — across the trial balance, income statement, VAT return and balance
sheet — plus the raw RLS backstop (an unfiltered select under A returns only
A), the org-wide arm (no-company connection reads both, pinned as the
scheduler's semantic), and the empty-report-never-doubled property.

**`cross-company-isolation.test.ts` premise inverted, per its own
instructions:** it now asserts — from `pg_policies`, in BOTH directions — that
every company_id table's policy carries the arm (which is what closes 0065
against tables created after it) and that no company-less table's policy does;
that the nullable tables keep `company_id IS NULL` readable; and that the
unfiltered read returns only the scoped company. `reports`, `analytics` and
`summary` LEFT the shrink-only `NO_COMPANY_FILTER` list; the remaining twelve
repositories rely on the row-level backstop, now asserted rather than absent.

**Deliberately NOT in N1:** the org-scoped chart of accounts (`categories` has
no `company_id`; both companies share one chart — recorded in the ERPNext
comparison §1 and adjacent to N3), and the periodLock empty-GUC behaviour
(comparison §8's note), which the RLS arm does not change.

## N2 — THE MONEY SEAM (CLOSED 2026-09-03)

Two live defects, one header-vs-rounded-lines shape, closed by one seam.

**`apps/api/src/lib/money.ts`** — `round2` (the ONE rounding) and `money2`
(round the same way, THEN format). The twelve identical local
`const round2 = …` definitions across the services were replaced with imports;
`.toFixed(2)` on an unrounded float — which rounds DIFFERENTLY from `round2`
exactly where float error sits on a half-cent (2.675 → 2.68 vs "2.67") — is
retired from the money paths this milestone touched.

**(a) Payroll — 10.3% of salary values could not be approved.**
`payroll.service.ts` accumulated raw `basic * 0.0975` into the run headers
while each payslip stored `.toFixed(2)`; the GL, built from the headers, failed
the balance check for 185/1,801 swept salary values and surfaced as a 500 on
approve. Fixed by ROUNDED ACCUMULATION — every per-employee figure is
`round2`'d before it is summed, so header = Σ stored payslips exactly and the
GL balances by construction (net_i = gross_i − gosiEmp_i holds exactly at 2dp).
The invoice path's own rule ("HEADER = Σ ROUNDED LINES, exactly"), which the
sweep never carried to payroll — §3's report-is-a-sample.

**(b) The Invoices-page KPIs.** `listMeta.outstanding` summed `total − paid`
for every status ≠ 'paid' with no `document_type` filter: a credit note
(stored positive) ADDED to money owed, drafts counted as receivables. Now the
aging report's formula as one aggregate — in-books rows only, credit notes
subtract — and `collected` became money actually RECEIVED (Σ `paid_amount`)
rather than "Σ total of fully-paid invoices", which ignored every partial
payment.

**glPosting order inverted (the ERPNext position,
`process_debit_credit_difference`):** lines are `round2`'d FIRST, the balance
check runs on the rounded values, and exactly those values persist — so the
number checked and the number stored can never disagree. The old order admitted
an entry whose raw floats sneaked under the 0.005 tolerance and then stored an
imbalanced 2dp pair the check never saw; that case now THROWS. 🔴 **No
round-off account, deliberately** (owner option): every writer is our own
service and each must make header = Σ rounded lines by construction, so a
residual is our arithmetic bug and the loud throw — naming both totals — is
the correct behaviour. The read side now imports `GL_BALANCE_TOLERANCE`
instead of a hardcoded `0.01` that was silently 2× the write side.

**Proof — `money-kpi-consistency.test.ts`:** the measured worked example
(3 Saudi employees at basic 3,010) run THROUGH the service — create, submit,
approve — with header = Σ payslips and the stored GL rows balancing asserted
from the database; 🔴 validated by re-injecting the fault (unrounded
`gosiEmp`), which reproduced the exact original error (`Dr 10,091.01 vs
Cr 10,091.03`) and turned the test red before the fix was restored. The KPI
test builds invoice + partial payment + credit note + draft through the
product's own write path and asserts the number (520.00), the collected figure
(400.00), and 🔴 **equality with Σ aging** — two computations of one fact,
forced to agree loudly. The rounding inversion is pinned by an entry whose raw
floats pass the old check and whose rounded lines do not: it must throw, and
nothing may persist.

**Not in N2, recorded so the absence is deliberate:** the ~12 identical `toNum`
definitions (coercion, not rounding — no drift hazard of the same class); the
header-discount validation gap (`invoices.service.ts:140`, comparison §13);
and the unposted-discount GL representation, which is a design question, not a
rounding one.

## N3 — PARTY ON THE JOURNAL LINE + NUMBER UNIQUENESS (CLOSED 2026-09-03)

**Half 1 — the party dimension** (`0066`): `journal_entry_lines` gains
`party_type` / `customer_id` / `vendor_id`, FKs to customers/vendors, and
`jel_party_consistency_chk` making an inconsistent combination inexpressible.
Every document path stamps it: invoice issue + both pay paths (customer), bill
issue + pay (vendor), credit/debit notes via the issue path.

🔴 **The domain correction to ERPNext's rule:** "Customer is required against
Receivable" cannot be unconditional here — a simplified (B2C) ZATCA invoice
legitimately has no identified customer. So the enforced invariant is
DECLARATION, not presence: a systemCode AR/AP line must carry `party` — a real
one or `{type:"none", reason}` — and `postJournalEntry` throws
`MissingPartyError` on an undeclared one. The thoughtless omission is
inexpressible; the legitimate absence is a statement. **Named remaining half**
(§5 traps): the manual-JE form has no party picker, so `accountId` lines naming
AR/AP by hand are not yet gated — the ERPNext-grade rule arrives with the
picker.

**Half 2 — unique(company_id, entry_number) and (company_id, bill_number)**
(`0066`), the constraint 0063 named as missing. The colliding constructed
numbers were fixed first, because the index converts each collision from a
silent duplicate into a 500: `GL-x-PAY-<paymentId>` (payment row inserted
BEFORE the GL entry so its id is available — the second partial payment used
to mint a second identical number), `PAY-<period>-R<runId>` (a period's second
run), `TXN-<id>-P<n>` (a repost counts the transaction's whole entry history —
exact-or-prefix match so TXN-42 never counts TXN-421), and a duplicate
user-supplied manual-JE number answers as a 409 naming the number (the 23505
lives on drizzle's error CAUSE, not the error). Existing duplicates are
RENAMED `-D<id>` by the migration with a NOTICE — internal identifiers, unlike
0054's ZATCA numbers, which were refused-and-named. Both indexes joined
`money-unique-indexes.test.ts`.

**Proof:** `party-and-number-uniqueness.test.ts` — two partial payments → two
distinct entries; AR lines carry the customer on issue AND both payments; AP
lines the vendor; an undeclared AR party throws and nothing posts while a
declared `none` posts with NULLs; a period's second payroll run approves under
its own number; a duplicate manual number is a ConflictError. Plus the full
gate, which caught the two fixtures that needed the new declarations.

## T1 — CHARACTERISED AND RESOLVED ON PAPER (2026-09-03; one TTY run remains)

The drift that makes `drizzle-kit generate` prompt is SMALL and fully known:
the snapshot stops at **0037**, and migration **0038** hand-dropped
`categories.zakat_relevant` + `transactions.is_zakat_relevant` — the first
hand-written migration after the last generated one. Measured against the live
DB: 22 tables the snapshot never saw (plain CREATEs, no prompts), and exactly
**two** tables with adds+drops — the rename-prompt triggers — both of which
are genuine deletions plus genuine new columns. **Nothing is a rename**; the
answer to every prompt is create/delete, then discard the emitted SQL (the DB
already has everything) and commit only the refreshed snapshot.

🔴 **The probe lied first, and was caught by its own rule:** the first
measurement read `array_agg(name)` through node-pg, which returns unparsed
`name[]` as ONE STRING — so every set-diff ran over characters and all 40
tables reported total column turnover, including `users`, known false. Fifth
instance of *a negative/instrument result disagreeing with something already
known true*; the redone probe casts `::text[]` and VALIDATES itself against
`users` before diffing.

## T1 — CLOSED (2026-09-03): generate works again, and the drift is closed, not moved

The owner ran the interactive `generate` on a TTY: six prompts, answered
**create every time, never rename**, per the written answer; the emitted
`0067_lyrical_cable.sql` was discarded and the refreshed `0067_snapshot.json`
kept.

🔴 **The written answer's second half almost got lost.** "Delete the emitted
.sql + its journal entry" — the journal-entry half was buried in the phrasing,
the entry stayed, and the tree as handed over had `_journal.json` pointing at a
deleted file. **Verified empirically before committing: `drizzle-kit migrate`
CRASHES on that state** — it reads every journal entry's SQL up front — so CI
and every fresh clone would have broken. The entry was removed and the full
battery run:

1. dev-DB migrate → green;
2. a FRESH database migrated from zero → green;
3. fresh schema vs dev schema → **758 columns = 758 columns, zero diff either
   direction** (the probe validated itself against a known-present column
   before diffing — the §3 rule, after the same probe lied once the day
   before);
4. 🔴 the decisive test, owner-specified: **a second `generate` runs clean —
   "No schema changes, nothing to migrate", no prompts, nothing emitted — in
   the same non-TTY shell that previously died on `promptColumnsConflicts`.**

The snapshot chain is intact (`0067.prevId == 0037.id`), and the journal's
snapshot-numbering gap (entries end at 0066, snapshots at 0067) is tolerated by
both migrate and generate — proven by the battery, not assumed.

## L1 — THE INVOICE LEAVES THE PRODUCT (CORE SHIPPED 2026-09-03)

Built to [`design-invoice-document.md`](../product/design-invoice-document.md)
(the single writer; this is the as-built record).

**What shipped.** `GET /invoices/:id/document?lang=ar|en` — ONE template
parameterised by `lang` (the owner's expectation, measured true: logical CSS
mirrors the layout under `dir` alone; the label pairs sit NEXT TO the values
they label, the property that makes ERPNext's كمية/"Amount" catalog bug
inexpressible). Arabic is THE tax invoice; English is a labelled translation
whose banner names the Arabic document. Chromium renders (lazy singleton
browser, page per render; a missing executable is a 503 that NAMES the install
step), pdf-lib writes the PDF/A-3B envelope — XMP, OutputIntent from the
PINNED Debian sRGB.icc (`icc-profile-pin.test.ts`; licence text ships beside
it), trailer ID, and the signed ZATCA XML attached when the invoice has one.
QR rendered from the stored TLV at the page bottom; Hijri beside Gregorian;
Western numerals in both renderings so the figures read identically against
the QR. Title states standard vs simplified from the buyer's VAT
identification. Draft/submitted refuse with a 409 that says why; the UI
offers no link on drafts at all. Toggle blocks turn on only with content.

**Observed, not asserted: veraPDF PASS, profile `3b`, on BOTH renderings** —
the production pipeline with the shipped ICC profile, closing the spike's one
open input. The validator is the spike's local veraPDF install; what it
attests is ISO 19005-3 conformance of the produced files, not ZATCA
acceptance (which has no PDF requirement — the PDF is the human artifact,
the XML the legal transmission).

**The sentinel default died** (migration `0067`, the first migration produced
by the RESTORED `drizzle-kit generate` — T1's flow, first real use, and a
second generate stays clean): `invoice_items.description_ar` is nullable, no
default, existing sentinel rows converted to NULL. The line form captures
real Arabic; `invoicesMissingArabicLines` surfaces — as a FINDING with
invoice numbers and line counts — every issued invoice whose Arabic PDF will
print English lines. 🔴 The sentinel-default FAMILY survives on ~8 other
columns (assets/budgets/customers/employees `name_ar` etc.), named in the
schema comment for the same treatment as each gains its form field.

**Two catches during the build, both by the disciplines that exist for them:**

1. 🔴 **The first e2e download returned a 500** — `ENOENT dist/assets/sRGB.icc`.
   The dev server RUNS THE BUNDLE (`dev = build && start`), so
   `import.meta.dirname` is `dist/` and the ICC asset never shipped. Fixed in
   `build.mjs` (assets copied beside the bundle) — the connect-pg-simple
   `table.sql` class, and precisely what P5 exists to catch: every service
   test passed while the product's own path was broken. `playwright-core` is
   also externalised from the bundle (it resolves its browser by path
   traversal from its package directory).
2. 🔴 **My own PDF-text assertions were vacuous** — Chromium subsets fonts
   with glyph encodings, so an ASCII grep over content streams passes in BOTH
   directions ("the sentinel is absent" would hold for any PDF). Caught by the
   English-fallback assertion failing on a REAL render; the live test now
   asserts only what bytes answer honestly (the PDF/A structures), and the
   sentinel/fallback rules are pinned at the HTML layer with the sentinel
   PLANTED in the fixture.

**Proof:** `invoice-document-render.test.ts` (7 template rules, sentinel
planted), `invoice-document-live.test.ts` (real write path: draft refuses,
Hijri/QR/party on the model, the finding flags 1-of-2 lines, full render
skips loudly without Chromium), `icc-profile-pin.test.ts`, and
`e2e/invoice-document.spec.ts` — both renderings DOWNLOADED through the
product by clicking, magic bytes asserted, drafts offer no control.

**Remaining (why L1 stays in §5):** the level-1 logo upload (settings UI
through the storage seam — an absent logo renders the registered name alone,
by design, so this is branding completion, not a blocker), and "send" once
B1's mail provider is wired at deployment.

## L2 — THE RESPONSIVE SHELL (CLOSED 2026-09-04)

The launch blocker from the first core-path walk: `Layout.tsx` had ZERO
breakpoints, so on a phone the app was a horizontal-scroll desktop page for a
mobile-first customer.

**The shell.** One sidebar, two containers: the same `sidebarInner` renders in
the desktop `<aside>` (≥ md) and in an OWNED ~40-line mobile drawer (< md) —
deliberately NOT the vendored `ui/sidebar.tsx`/`ui/sheet.tsx` (unowned by
decision, RTL handled by an override layer they should not grow into). The
drawer is built on LOGICAL utilities (`start-0`, `border-e`, `-ms-1`) so it
mirrors under `dir` with no override involvement; it closes on navigation
(navigating IS the dismissal), Escape, and the backdrop, and renders nothing
at ≥ md. The nav being data (`@/nav/tree`) is exactly what made one tree
render in both containers — the dividend §5's L2 entry predicted. Main
content: `p-4 md:p-8`, `overflow-x-hidden` — the PAGE never scrolls sideways.

**The mechanical half — 31 tables wrapped across 28 pages** by a scripted
sweep (inventory, not walk: every `<table` in `pages/`, wrapped in
`overflow-x-auto` unless already inside one; 18 were). The property is PINNED
per route: `e2e/mobile-shell.spec.ts` reuses the smoke crawl's route
inventory (`routes.ts`), so a new page cannot ship unchecked —
`scrollWidth ≤ clientWidth + 1` at 390×844 on every crawlable route, plus
the drawer flow (open → navigate → auto-dismiss; Escape; backdrop) and the
RTL case: in Arabic the drawer hugs the INLINE-START (right) edge, asserted
from its bounding box, purely via `dir`.

**Result:** 61 mobile tests green on the first full run — the sweep's frame
caught every offender before the assertion did. Full browser suite +
`pnpm run verify` green.

## RANK 1 — BREAK-GLASS PASSWORD RESET (SHIPPED 2026-09-04; the email half open on the provider)

Owner decision (by mechanism — the record's Option C): operator break-glass
now, self-service email reset when the mail provider lands. Built:
`operatorService.resetUserPassword` + `POST /api/operator/users/reset-password`
+ a card on the operator surface. The F1-shaped capability is accepted
KNOWINGLY, with structural mitigations rather than promises: the password is
GENERATED never chosen (18 base64url chars through the one `lib/password`
seam), shown once and stored nowhere; every live session of the target dies in
the same act (a reset that leaves a hijacker's session alive changes the lock
while the door stands open); 🔴 an operator cannot reset another operator —
refused, and the REFUSAL is audited too, because a power being probed is a
fact the trail must carry; `security_audit_logs` carries actor + target + ip
and no password material. Identity-layer reads/writes go through `ownerDb`,
explicitly, per §4.

Proof: `breakglass-reset.test.ts` — temp password verifies through the seam
and the old one stops (presence + absence + movement), both seeded sessions
die, the operator-target refusal leaves the hash untouched and lands in the
trail, and unknown/garbage emails are refusals that say why.

Recorded, not glossed: until the email flow exists a locked-out solo admin's
only route is contacting the platform; the email flow is
`organization_invitations`-shaped and waits ONLY on the provider decision.

## QA PASS FIXES (2026-09-04) — the browser walk's findings, resolved

The owner ran a full browser QA pass and ranked the findings. All fixed here,
and 🔴 TWO of the reported findings did NOT survive re-verification and are
recorded as such rather than "fixed", because a fix for a non-bug is a lie in
the changelog.

**1. Double-submit on Create Invoice (BROKEN) — fixed, both halves.** A
double-click fired two POSTs and minted two identical drafts, each of which
would mint its own ICV on approval. The button-disable alone cannot fix it
(a retry / slow network reproduces it), so: (a) a synchronous client guard
(`createMut.isPending` checked in the onClick, not only in `disabled`, which
lags a render); (b) the durable half — a per-dialog `idempotencyKey`, a
partial unique index `invoices_company_idempotency_unq`, and a PRE-CHECK in
`invoicesService.create` that resolves a repeat to the FIRST invoice (a
pre-check, not a caught-23505, because 23505 aborts the transaction). Migration
`0068` — produced by the restored `generate` flow, T1 still clean. Proof:
`invoice-idempotency.test.ts` (same key → one invoice) + `invoice-double-submit.spec.ts`
(a real double-click fires ONE create).

**2. New Bill modal did not scroll; Post Bill below the fold (INCOMPLETE) —
fixed at the BASE.** The vendored `DialogContent` had no max-height and no
overflow, so ANY dialog taller than the viewport pushed its submit button
off-screen. Added `max-h-[90dvh] overflow-y-auto` to the base component —
every dialog in the app now scrolls inside itself. Confirmed in the browser
(scrollbar present, Post reachable). This also unblocked the flows below.

**4. Controls offered where they can only fail (CONFUSING) — fixed to
show-where-valid.** Mark Paid appeared on draft/submitted invoices (server:
"must be approved"); Pay appeared on submitted bills (server: "must be
approved"). Both now show only on the actually-payable states (invoice `sent`;
bill `received`/`approved`), matching the server and the app's own draft-only
Edit/Delete pattern. Confirmed: draft rows now carry only Edit/Delete.

**5. Arabic status badges stayed English (CONFUSING) — fixed.** New shared
`lib/statusLabel.ts` maps every document status to Arabic; wired into the
invoice and bill badges. Confirmed: badges read مسودة / صادرة in the
Arabic UI, keeping icon and colour.

**PROBE-1 debris — cleaned, and the recurrence closed.** A SAR 0.00 no-vendor
draft bill from an old exploratory session sat on the demo with a live Post
button. Deleted, and `demo-seed.mts` now sweeps the debris shape (zero-total
draft with no party, demo org only) so it cannot return.

### 🔴 The two findings that did NOT survive re-verification

**#3 — "vendor selection wipes the Subtotal" (reported INCOMPLETE): FALSE
POSITIVE.** With real keystrokes the subtotal survives vendor selection intact
(confirmed in the browser). The original observation was a `form_input`
automation artifact — it sets the DOM value WITHOUT firing React's onChange, so
state stayed empty and the vendor-triggered re-render reverted the controlled
input to state. The vendor `onChange` (`setForm(p => ({ ...p, vendorId: v }))`)
correctly spreads all other fields; **no code change made** — changing correct
code to match a bad report is the mistake this note exists to prevent.

**Negative-amount bill "silent no-op" (reported unverified): FALSE POSITIVE.**
The server rejects negatives with a clear `400` ("Number must be greater than
or equal to 0"). The browser silence was the below-fold Post button (finding
2), so the server was never reached — fixing #2 fixed this too.

### The blocked half of the pass, re-run (all correct)

Via the authoritative API path (the resized-browser viewport made clicking
unreliable): bill create → post → pay (draft→received→paid); PO → bill at a
DIFFERENT price (billed 250 on an order of 200; the order keeps 200, the bill
carries 250); quotation partial conversion (4 of 10 leaves 6; over-converting
7 refused "only 6 remain"; final 6 completes to 10/10); negative-amount
rejection (400). Two well-formed refusals seen and kept: a bad vendor VAT on
bill-approve (offers `force:true`), and convert-before-approve on quotations.

## N3's REMAINING HALF — CLOSED 2026-09-14: the party picker, and both arms gated

The named gap: the manual-JE form had no party picker, so a hand-named AR/AP
line posted party-less while every document path was gated — the one way
left to reach a control account without saying who.

Closed at BOTH boundaries plus the form:

- **The manual entry's own write boundary** (`journalEntries.service.create`
  — this path posts through its approvable and never reaches
  `postJournalEntry`): an AR line requires its customer, an AP line its
  vendor, a party on any OTHER account is refused (it would be a stored
  value meaning nothing), and ids resolve tenant-scoped so a missing id and
  another org's id are the same 422 (`journal_line_party_invalid`, naming
  the line and the fix).
- **The GL boundary's accountId arm** (`postJournalEntry`): naming AR/AP by
  id party-less now throws `MissingPartyError` unconditionally — the
  ERPNext-grade rule with no override, one lookup, every caller.
- **The form** (`JournalEntries.tsx`): the picker appears exactly when the
  rule applies (the account's `systemCode` — newly exposed on the Category
  contract — is AR/AP), and Save says why it is disabled rather than
  offering an action that can only fail (the QA pass's dead-controls
  lesson). The party persists (`party_type`/ids on the line, CHECK 0066
  standing) and reads back out through the JE contract.

Proof: `journal-party.test.ts` — refusals proven at both boundaries, the
party proven PERSISTED and read back (presence, not just acceptance), the
same entry WITH a party posting (movement: the gate refuses the omission,
not the account), and tenant-scoped id resolution. Zero-movement suite
unaffected.

## L1 LOGO UPLOAD — SHIPPED 2026-09-14 (the level-1 branding remainder)

The decided shape (design-invoice-document.md §2, owner 2026-09-02), built
exactly: one upload in Company Settings, PNG/JPG/SVG at a 2 MB cap, bytes
sniffed (M-5's rule — PNG/JPG by magic bytes; SVG structurally, since it has
none, with ACTIVE CONTENT refused outright), malware-scanned before any byte
reaches storage, kept through the existing storage seam in the private
bucket (`<org>/logo/<company>-<uuid>.<ext>`). Absent logo = the invoice
header carries the registered name alone — no fallback mark; the renderer's
slot only fills when a logo exists (`loadLogoDataUrl`, best-effort with a
logged degradation to the designed absence — branding never fails a legal
document).

Surface: `GET/PUT/DELETE /companies/current/logo` (spec'd; the multipart
body deliberately schemaless — a binary multipart schema generates DOM types
the node-side Zod package cannot compile; the client builds FormData by
hand, the capture pattern). The GET serves INLINE for the settings preview
but sandboxed (`Content-Security-Policy: sandbox`, nosniff) so a
directly-navigated SVG runs nothing in our origin — documentHttp's
attachment rule's inline counterpart. `companies` gained `delete:
ADMIN_ONLY` in the permission matrix (the DELETE route would otherwise have
been a dead control — the QA pass's controls-that-can-only-fail class,
caught at design time). `hasLogo` joins the Company contract.

Proof: `company-logo.test.ts` — the validator proven to FAIL (garbage, PDF,
scripted SVG, oversize) and to pass (PNG, clean SVG); upload→read
byte-for-byte; replace repoints; a REJECTED upload changes nothing; remove
is idempotent first-class absence. `invoice-document-render.test.ts` gained
the PRESENCE half beside its existing absence rule: a logo model renders the
slot AND the registered name. Migration 0069 (drizzle generate, T1 flow).

## L-1 — CLOSED 2026-09-14: a failed security-audit write pages critical

The finding: `securityAuditService.record` swallowed a failed insert with a
`console.error` — the "unnoticed" multiplier on the identity layer, where
the mutation the event describes has ALREADY committed, so the trail is the
only witness. The never-throw contract is correct (throwing would report a
committed mutation as failed) and stands; what changes is who finds out.

The fix: the catch now logs structured (pino) and FIRES the platform alarm
(`security-audit-write-failed`, critical) through the existing `alerter`
seam — the same channel as a failed tenant commit. The alert itself is
belt-wrapped so an alerting failure cannot break the caller either.

Proof (`security-audit.test.ts`): a failing implementation injected the
honest way — circular metadata makes the INSERT itself throw — pages exactly
once with the right key and severity, the caller resolves, and the row is
confirmed absent (the condition the page reports). Movement: a normal
record with the same captured alerter pages NOTHING — failure-only, not a
heartbeat. Sweep of the shape: the remaining `console.error`s in the API
are CLI scripts, where console IS the surface.

Deployment note: the page arrives only where B2's `ALERT_WEBHOOK_URL` is
wired — the unwired-alarm caveat in §2 applies to this alarm like every
other.

## CONSTANTS CONSOLIDATION — CLOSED 2026-09-14: `@workspace/shared` is the one definition

The 2026-09-03 sweep's disposition, built: a new tiny workspace package
(`packages/shared`, source-exported like `zatca-tlv`, importable from api,
web AND db) now holds the single definition of each statutory fact, and the
copies are REMOVED — the "remove the second" arm of the two-definitions
rule, not the pinned-equivalence arm.

- **GOSI rates** (9.75/11.75/2): `GOSI_RATES` replaces four sets of literals
  — the payroll posting path, the employees preview, the SQL aggregate in
  `employees.repository` (now BOUND as parameters into the same query), and
  `Employees.tsx`, whose display copy ("9.75%") is now DERIVED via
  `gosiPercentLabel` so the label cannot drift from the arithmetic.
- **Default VAT rate**: `DEFAULT_VAT_RATE` replaces the seven `?? 15`s the
  sweep counted — and 🔴 the frame widened on contact, as the frame rule
  predicts: the sweep's `?? 15` grep had missed the form-state literals
  (`vatRate: "15"` in Invoices.tsx ×5 — now one `emptyLine()` —
  CreditNotes, PurchaseOrders, Quotations) and the FOUR schema-level
  `.default("15")` columns. The schema files now compute the default from
  the constant; `drizzle-kit generate` confirms no schema change (same
  value, one source). Seed-data line rates stay literal deliberately:
  samples are historical documents, not defaults.
- **`normalizeDigits`**: the canonical web copy and the hand-copied API twin
  are one exported function; the equivalence test became the pin on the
  single copy.

Proof: full `pnpm run verify` green; the N2 measured payroll case (basic
3,010 × 3) green — the GOSI arithmetic is bit-identical; `drizzle-kit
generate`: "No schema changes".

## C6a — CLOSED 2026-09-14: no transaction is held across a model call

The queue entry: `findings.schedule.service.ts` called the AI provider inside
an open tenant transaction, against a 15s idle-in-transaction guardrail —
invisible only because the AI layer is dark, and BLOCKING before it is
enabled. The prescribed shape was the e-invoice outbox rule: read inside,
call outside, write back in a short second transaction.

Built exactly that, one level lower than prescribed so no caller can get it
wrong: `findingsExplainService.explainOpenFindings(organizationId)` now OWNS
its transaction boundaries — the open findings are read in one short tenant
transaction, every model call runs with no transaction open, and each
accepted explanation is written back in its own short second transaction
(the stored factsHash already guards the read-to-write gap: an explanation
written against facts that changed meanwhile never renders). The service
taking `organizationId` and opening its own boundaries is the
make-it-inexpressible form: there is nothing for an outer transaction to
scope.

🔴 The report was a sample, not an inventory: BOTH callers held the defect.
The scheduler (the named instance) now runs the pass after its run
transaction commits. `POST /findings/run` held the same shape one layer up —
the per-request tenant transaction stayed open across up to 50 chat calls at
a 25s timeout each; it now fires the pass on the response's `finish`, after
commit-before-response has committed and the body is sent.

Proof: the C6a structural test in `findings-explain.test.ts` — a
tenant-scoped read inside the injected chat REFUSES (`db` refuses queries
outside a tenant transaction), the probe validated against a known-present
case first per the unvalidated-probe rule, and the write still lands after:
presence, absence, movement. The three findings suites: 38/38.

## THE SENTINEL FAMILY — CLOSED 2026-09-14: every "(not yet translated)" default is dead

L1's 0067 killed the sentinel default on `invoice_items.description_ar` and
named the surviving ~8 columns a FAMILY for the same treatment. All nine are
converted in one migration (assets/budgets/customers/products/vendors
`name_ar`, employees `name_ar` + `job_title_ar`, quotation and PO item
`description_ar`): nullable, no default, existing sentinel rows AND empty
strings converted to NULL — "" is the same stand-in typed by a form instead
of written by a migration.

The write-boundary half: `nullifyEmptyText` (writeGuards) stores an empty
Arabic field as NULL in products/assets/budgets/employees, and the
customers/vendors normalizers drop their nameAr special case (it existed to
protect the NOT NULL default that no longer exists). The contract follows:
nameAr/jobTitleAr/descriptionAr are `["string","null"]` on the six entities'
outputs and inputs. The quotation and PO LINE FORMS gain the Arabic
description input (the invoice form's L1 pattern) — the API had accepted and
stored `descriptionAr` all along; the forms could not express it.

Readers were already dual (NULL or legacy sentinel) everywhere the string
was recognised — those belts stay.

Standing guard (`sentinel-family.test.ts`), the make-it-inexpressible form:
NO column in information_schema may carry the sentinel as a default — a new
column reintroducing the pattern fails mechanically, not by review. The
probe is validated against a known-present default first; the nine columns
are asserted nullable; and the write boundary is proven through a real
service write ("" → NULL, real Arabic → itself).

## 2026-09-14 — THE "SYNCHRONOUS" DOUBLE-SUBMIT GUARD WASN'T, AND CI CAUGHT THE SECOND POST

The QA fix's client half checked `createMut.isPending` inside onClick and
its comment CLAIMED React Query flips it synchronously. It does not:
`isPending` is a render snapshot, so two clicks landing before the
re-render both read `false` — invisible on a fast machine (the re-render
wins the race), real on a loaded CI runner, where `invoice-double-submit`
counted a second POST on a branch that never touched invoices. A claim
inside a guard is still a claim (§3), and this one had a spec asserting the
property the implementation didn't guarantee.

Fixed with the thing that actually has no render in its loop: a ref
(`submittingRef`), set in onClick, cleared in both mutations' `onSettled`.
The server idempotency key was the durable half all along — the duplicate
would have resolved to ONE invoice — so the exposure was a wasted request
and a red spec, not a duplicate document. Sibling create buttons
(bills/quotations/POs/JEs) keep the render-time guard only: their duplicate
is a DELETABLE DRAFT, and only invoices carry the idempotency key and the
ICV-permanence composition that justified the belt.

## THE DECISION-FREE POOL — CLOSED 2026-09-14 (the board block, evicted from CLAUDE.md §5 on 2026-09-15)

The 2026-09-04 board named eight items that needed no owner decision, and
all eight closed on 2026-09-14. Each has its own record; this entry is the
pool's, so §5 can carry one line. Records, in this file unless stated:

| Item | Record |
| --- | --- |
| Break-glass password reset | RANK 1 (2026-09-04) — the email half stays open on the mail provider |
| C6a — no transaction held across a model call | C6a — CLOSED 2026-09-14 |
| Constants consolidation (`@workspace/shared`) | CONSTANTS CONSOLIDATION — CLOSED 2026-09-14 |
| L-1 — a failed security-audit write pages critical | L-1 — CLOSED 2026-09-14 |
| L1 logo upload | L1 LOGO UPLOAD — SHIPPED 2026-09-14 |
| N3's remaining half — the party picker | N3's REMAINING HALF — CLOSED 2026-09-14 |
| The sentinel family | THE SENTINEL FAMILY — CLOSED 2026-09-14 |
| The Arabic re-sweep | 🔴 **Closed with a CORRECTION.** The morning record's "suspect count 0" was RETRACTED the same day: the instrument was blind (0 of 30 found in a hand-read file). The honest record is the findings file, "the pool-close validation round" §1 — the validated instrument (`scripts/arabic-sweep.mjs`) found ~110 real strings, all fixed, final count 47 all classified as non-copy. The §5 board line's "Arabic re-sweep ✅" overstated for one day and left with this entry. |

**What the closure means for planning:** every remaining path runs through a
door the owner holds — entity · advisor · mail provider · R1 design ·
deployment + Groq — and that statement, not the pool, is what §5 now carries.
The pool-close validation round (findings file, 2026-09-14) is the gate the
close passed through: it retracted one number, found three more instances of
the spread-into-body class (one of them in the books), re-guarded 69 mutate
sites, and caught its own conflict-marker guard blind.

## SECOND-OPINION AUDIT FIXES — CLOSED 2026-09-15 (three findings, two of them in the books' arithmetic)

Full audit record, all seven items with their disconfirming conditions:
findings file, "THE SECOND-OPINION AUDIT" (2026-09-15). Closed here:

- **A journal entry could become POSTED while its stored lines did not
  balance.** Two gaps: the manual create path checked the RAW request
  amounts under the GL tolerance and stored `.toFixed(2)` per line (0.015 +
  0.015 vs 0.03 balanced raw, persisted 0.02 + 0.02 vs 0.03); and
  `onApprove` flipped `status` without reading the lines, so a draft whose
  stored lines were unbalanced posted. Fixed at both moments in the
  existing shape — `round2` before the check and `money2` to store; the
  approvable re-asserts balance on the stored rows and refuses 422
  `journal_entry_unbalanced`. `je-balance-floor.test.ts` proves both red
  then green, keeps the balanced movement case, and pins the route
  inventory (no line-delete or reassignment path exists — an absence
  asserted, not a guard). No trigger added: drafts were never allowed to be
  unbalanced, so nothing legitimate is broken by refusing them.
- **Asset depreciation drifted from purchase cost by a halala.** Three
  values rounded independently from one unrounded division; at the
  half-cent (12.06 over 12 months = 1.005) book + accumulated read 12.05 by
  month five. Fixed with one rounded addend and `money2`
  (`assets-depreciation-rounding.test.ts`, red with the fix reversed, green
  with it).
- **The tenant-context three-request test did not exist.** Written and
  running in `verify` (`packages/db/src/__tests__/pooled-tenant-context.test.ts`):
  A then B on the same backend PID, C with no context fails closed, the
  application layer refuses, an unsettled connection cannot leak — with a
  planted session-level leak proving the instrument can see one. The
  mechanism itself (transaction-local `SET LOCAL ROLE` + `set_config(…, true)`,
  released only on settle) was already correct.

Not changed by the audit, each already correct with its evidence in the
findings entry: money column precision (74 × `numeric(15,2)`; quantities
15,3; rates 5,2), the driver's string mapping, the invoice chain's advisory
lock and its existing 8-way concurrency test, audit-row grants
(INSERT+SELECT only; `security_audit_logs` owner-only), the QR tag layout
and clearance/reporting routing (cited to Security Features Standard
v1.2 of 2023-05-19 and Detailed Technical Guidelines v2, both unchanged
live on 2026-09-15), per-line VAT rounding with one set of stored values
end to end (accepted by the official SDK validator on four non-round
cases), and the production boundary as `m12-status.md` §0 states it (one
stale B1 row corrected).

## ACCOUNTS.TS — CLOSED 2026-09-15: the expense account is resolved by id, refused when unresolved, never relabelled

Owner-ordered out of the ranking queue: it was posting wrong today. The
bill post path matched a NAME from a 14-entry client list against the
chart and, on a miss, posted the line to PURCHASES while storing the name
the user chose as the line's label — 11 of the 14 names, the default
included, matched nothing. Posts and hides.

**Closed by:** `BillApproveInput.debitAccountId` (the tenant's own expense
account, by id; the legacy name arm refused when it matches nothing),
`resolveExpenseLine` in `bills.approvable.ts` (422
`expense_account_unresolved`; the stored label is always the resolved
account's own name; one default — PURCHASES under its real name — when
nothing is supplied), the client pickers rebuilt over `GET /categories`
through one hook (`lib/accounts.ts`), and `bills-expense-account.test.ts`
(the name-lookup-returns-nothing regression, four cases proven red against
the old code). Record with the audit of existing rows: findings file,
"ACCOUNTS.TS, CLOSED".

**Existing rows:** 6 posted lines (dev seed + e2e org, SAR 15,860 of
debits), all the DEFAULT name's near-miss — the account is right
(Purchases), only the stored label is wrong. Remediation proposed (a label
correction on six posted lines), not done: the owner's act.

## THE FIVE PILOT BLOCKERS — CLOSED 2026-09-15 (PR #160, one commit each, every fix proven red-before)

Found by the seven-workflow audit (findings file, "THE SEVEN-WORKFLOW
AUDIT"), which traced each workflow end to end against code, callers and
tests after the owner asked whether an accountant can finish one. None of
the five was visible to the route walk, the reachability guard, the
zero-movement standard or the contract conformance tests: four were found
by following a caller chain to its consequence, the fifth by asking who
writes a flag. Owner-ranked as Part 1; recorded here after the fixes, on
the owner's instruction.

**1. A credit note could be paid.** Discovery: audit W3, then verified by
reading `invoicesService.pay` and the Mark Paid condition. Path:
`Invoices.tsx` Mark Paid (keyed on `status === "sent"`) → `POST
/invoices/:id/pay` → `invoices.service.ts pay`, which guarded on status
only; a note is a row in the same table with the same statuses. Failure:
one click posted Dr CASH / Cr AR against the note — the opposite of the
refund it represents — and marked it `paid`. Fix (`4d7261d`): the guard at
the top of `pay`, the single writer, so settlement and the seed scripts
inherit it; the button shows only on `documentType === "invoice"`.
Regression: `credit-note-not-payable.test.ts` — a credit note and a debit
note refused with no payment row and no journal entry; the original on
the same fixture still pays. Red 2/3 before. Missed by: the walk (never
clicked Mark Paid on a note row) and the payment tests (never paid one).
State: CLOSED.

**2. A manual transaction never posted.** Discovery: audit W7 B3. Path:
`POST /transactions` → `transactions.service.ts create`, which inserted
the row `accepted` and returned; only `acceptPending` called the posting
seam. Failure: the row appeared in the transactions list and never in the
ledger — the dashboard-versus-ledger divergence flaw #1 closed for
imports, reopened for manual rows. Fix (`4f8e9b8`): `create` calls the
same `transactionPostingService.post` import acceptance calls, inside the
request's tenant transaction; a refused post (closed month, unbalanced)
rolls the INSERT back, so no accepted-but-unposted row survives and the
caller sees the 423 or the validation error; `shouldPost` refuses a
linked row, so a retry cannot double-post. Regression:
`manual-transaction-posts.test.ts` — six cases: accounts, balance, date,
tenant, company, link, audit; SUSPENSE when uncategorised; closed period
(refused, rolled back, no orphan); idempotent re-post; tenant isolation
with movement; imported rows unchanged. Red 5/6 before. Missed by:
`transactions-to-ledger.test.ts`, which proves acceptance posts and never
exercised `create`; the walk, which imports. State: CLOSED. Downstream:
two onboarding suites' cleanup had encoded the absence (findings file,
"TWO ONBOARDING SUITES PASSED WHILE THE ACCOUNTING EFFECT WAS ABSENT").

**3. Deleting a posted transaction orphaned its entry.** Discovery: audit
W5 G1 / W7 B4. Path: `DELETE /transactions/:id` → `transactions.service.ts
remove`, which guarded settlements only; `transactions.journal_entry_id`
is `ON DELETE SET NULL`, the wrong direction to help. Failure: the entry
stayed in the books with nothing pointing at it; the P&L kept the
expense, ledger cash stayed reduced, and `cash.service.ts` folded the
orphan into its `ledger_only` residual so the reconciliation read as
explained. Raw API only — no page calls the route — which is why the API
had to be safe alone. Fix (`8ddc4bf`): reverse-then-delete through the
same `journalEntriesService.reverse` the edit path's reverse-and-repost
uses; chosen over refusing because removing a mis-imported accepted row
is a real need. Settlements still refuse. Regression:
`transaction-delete-reverses.test.ts` — original `reversed` + mirror
`posted`, cash restored exactly, the reconciliation's residual unchanged
over the window containing the mirror, audited; pending row deletes
cleanly; settled row 409; another tenant touches nothing. Red 1/4 before.
Missed by: `write-boundary-invariants.test.ts`, which asserts only the
settlement refusal. State: CLOSED, with one limitation carried: the
reversal seam dates every mirror TODAY (the edit path's posture; audit
W7 B1), so the row's month keeps the outflow and the correction lands in
the current month.

**4. The expense account was lost at bill approval.** Discovery: audit W2
G1. Path: the choice lived only in the post request's body; the
one-person flow sent it on `/post`; the two-person flow submitted from
`Approvals.tsx`, which sends no body, and `bills.controller.ts approve`
passed the empty body through, so `resolveExpenseLine` got nothing and
fell back to Purchases. Failure: every bill approved by a second person
posted to Purchases, silently, under a label that said so. Fix
(`56c9c76`): `bills.expense_account_id` (migration 0072, FK → categories,
set-null), written at create and draft update from the picker the page
already shows and refused at ENTRY if not one of the tenant's expense
accounts; the resolver's caller falls back to it when the body names
nothing (the body still wins, so the post-review dialog and scan-review
are unchanged); `approve` parses its body exactly as `post` does; the
queue label names the account. One resolver, one picker, one default.
Regression: two cases in `bills-expense-account.test.ts` — create with an
account → submit → approve with an EMPTY body posts to that account (red
without the fallback); the body still wins; a non-expense account is
refused at entry. Also driven live through the running queue. Missed by:
`bills-approval-zero-movement.test.ts`, which asserts zero movement before
approval and never which account after; the walk's core path, which
posted a bill one-person. State: CLOSED.

**5. No control set the bank account shown on invoices.** Discovery: the
coming-soon test in the audit ("bank-account-detail"), then verified:
`invoiceDocument.service.ts` prints bank details for the account flagged
`is_default`; `BankAccounts.tsx` hard-coded the flag false on create and
offered no control; the only writer was `demoSeed.service.ts`. Nor was the
flag exclusive — two defaults could coexist and the PDF took the first.
Failure: every real tenant's invoice shipped with no bank details. Fix
(`9edb035`): exclusivity at the WRITE — `clearDefaultsExcept` (RLS-scoped)
in create and update, so one effective default holds when the UI is
bypassed; a per-card "Use on invoices" control and a line stating which
account invoices show, through the PATCH the route already accepted; no
contract change (the page is one of the twenty pinned hand-written
interfaces — the deliberate stop stands). Regression:
`bank-account-default.test.ts` — switching clears the previous default,
a flagged create too, an unrelated update leaves it, another tenant's
default untouched with movement, the invoice document model follows the
change. Red 3/3 before. Clicked in the browser. Missed by: the walk (the
page rendered; nothing on it could be clicked toward this); the reachability
guard (the update route had no UI caller and was not on its known-gap
list). State: CLOSED; the per-account PAGE stays coming soon.

**Verification of the set:** `pnpm run verify` green (148 API files, 10
DB, 1 shared, 8 web, build); browser suite 280/280; focused suites per
item 29, 64, 36, 74, 31 tests. The first full gate failed the two
onboarding suites — a downstream effect of fix 2, corrected in their
cleanup (`a74686b`).

## BULK ACCEPT INTO A CLOSED MONTH — CLOSED 2026-09-16 (the pre-pilot batch, item 1)

Found by the seven-workflow audit (findings file, "THE SEVEN-WORKFLOW
AUDIT", remaining V1 gaps) and carried into the pilot package as a
disclosed limitation; ranked a pre-pilot blocker by the owner on
2026-09-16 because it composes on all three of §3's triage axes at once.

**Original failure.** `transactions.service.ts acceptPending` flipped the
rows to `accepted` in the repository, then handed the ids to
`transactionPosting.service.ts postMany`, which caught EVERY error per
row and returned a `failed` list. The period lock throws from
`checkPeriodOpen` inside `postJournalEntry` before any insert, so the
tenant transaction stayed usable and COMMITTED: the row was `accepted`
with `journal_entry_id NULL`, the request answered 200 `{ accepted: N }`,
the Review page's toast said "Accepted N row(s)", and the row left the
list. Nothing in the web app read `postingFailures`, so the closed-month
dialog — which every other write raised — never fired. Proven red-before
by the new suite: 7 of 7 failed on the unchanged code, and the SINGLE
named Accept (the page's per-row button) resolved `{ accepted: 1 }` too,
which falsified the package's claim that one-at-a-time acceptance refused
correctly.

**Why a pre-pilot blocker.** Triage check, all three: (1) it POSTS —
acceptance is the act that makes a bank line a ledger fact, and here it
made it an accepted fact with no ledger; (2) it removes the CORRECTION —
the row is out of the holding area, so nothing offers to accept it again,
and the accountant's only signal is a P&L that quietly omits it; (3) it
HIDES the result — a 2xx and a success toast. An accountant walking the
period-lock step would have recorded a pass on the one write that was
not refused.

**Fix** (`transactions.service.ts`, `transactions.repository.ts`,
`lib/errors.ts`, `openapi.yaml` + codegen, `TransactionReview.tsx`).
Acceptance walks its rows itself and calls `transactionPostingService.post`
per row inside the same tenant transaction. A `PeriodLockedError` puts the
row BACK to `pending_review` (`revertAcceptance`, guarded on
`journal_entry_id IS NULL` so it can never un-accept a posted row) and is
reported under `rejected` with the structured `period_closed` code, the
period and the row's date. Any OTHER failure is re-thrown, so the request
fails and the whole acceptance rolls back — the swallow is gone, not
narrowed. If nothing was accepted and something was refused, the request
IS the 423 (the rejected list rides in its payload), so a single row's
Accept and an all-closed bulk reach the client exactly as every other
closed-month write does and the dialog fires off the code. A mixed batch
answers 200 `{ accepted, posted, rejected[] }`; the page shows the count
and a red notice naming the closed month and saying the rows stayed in
review. The audit record carries `rejected` and `rejectedIds`. `postMany`
survives for the backfill script only, and its comment now says so.
`AcceptPendingResult` is a contract with `required: [accepted, posted,
rejected]`; the page consumes the generated type.

**Regression tests.** `tests/bulk-accept-closed-period.test.ts` (service
level, real Postgres, rows imported through the product's upload path):
open-period bulk accepts and posts; closed-period bulk is the 423 with
every rejected id in the payload, rows still pending, no entry, no audit
row; a single named closed row is the same 423; a mixed batch is 200 with
the open row posted and the closed row named, pending, entry-less, and
the audit record selected by content names it; the branch NOT written — a
non-lock failure injected on the second row — rolls the first row's
acceptance back too; tenant isolation with presence, absence and movement
(this org's lock refuses this org's row; the other org's row in the same
month accepts and posts in its own company; ids named across orgs accept
nothing); retry after unlock accepts and posts; a second accept is a
no-op with one entry per row. `e2e/bulk-accept-closed-month.spec.ts`
(the real client): the per-row Accept raises the dialog naming the month
and the row stays; Accept ready over one open and one closed row shows
"Accepted 1 row(s)" beside "1 not accepted — the books for 2026-02 are
closed", the refused row is still listed, and the server reads back
`pending_review` for it.

**Current behaviour.** A closed-month acceptance is refused visibly on
every path; a refused row is never accepted; a mixed batch names both
halves; retries after unlock succeed; a retry of an accepted id posts
nothing twice. Reversal dating is untouched (a policy question, §7 of the
runbook).

**Missed by:** the route walk (it accepted rows in open months), the
zero-movement standard (a pending row moves nothing — and this row was
not pending), the reachability guard (every control worked), and the
period-lock suite (it tested the seam, not the one caller that caught
its throw). The lesson is §3's existing one — a stub is the part that
needed testing; here the "stub" was a catch block.

State: CLOSED.

## THE RUNBOOK'S PILOT-SAFETY CORRECTIONS — 2026-09-16 (items 2–4 of the pre-pilot batch; documentation, not product fixes)

Three corrections to `docs/product/pilot-operator-runbook-2026-09-16.md`
(mirrored in the package), each a wrong or missing instruction that would
have produced a wrong observation or an unsafe act during the pilot. No
engine, posting or policy code changed for any of them.

1. **The transfer test's wording.** The CSV row "TRANSFER TO PAYROLL
   5,000" was probed through `categorizeTransaction`: Salaries at 0.72
   by the round-amount salary heuristic — an expense, so the "declare it
   a transfer" step would have passed for the wrong reason. The
   categoriser recognises transfers only from an own-money signal
   (`internal transfer`, `own account`, `account to account`, the two
   Arabic forms) and deliberately not from a bare "TRANSFER". The row is
   now "INTERNAL TRANSFER TO PAYROLL ACCOUNT 5,000" (probed: `transfer`,
   0.9, "Own-account transfer"). Added disclosure: a row the engine does
   not recognise as a transfer stays in Suspense and is logged as
   feedback, never forced into an expense or revenue category.
2. **Reversal safety.** The accountant reverses only entries they created
   during the pilot; never a document-generated one (any number starting
   `GL-`, `BILL-` or `TXN-`, including `-PAY-` entries), which the Reverse
   control does offer and which would leave the document approved with
   its ledger effect undone (the audit's "journal reversal bypasses the
   posting seam" gap, still open). Sales corrections use a credit note.
   The admin locks the PREVIOUS month, never the current one. Reversal
   dating remains the §7 policy question, explicitly not changed in code.
3. **Inventory and COGS** added to Do Not Test Yet: product and stock
   accounting is outside the pilot and is not being validated.

Also corrected in passing: §6/§7's bulk-accept disclosure, made moot by
item 1 above, is replaced by the reversal-safety instruction.

## THE PRE-PILOT SANITY WALK — CLOSED 2026-09-16 (branch `fix/pre-pilot-blockers-2`)

The read-only walk of the runbook, as the accountant, in both languages,
on merged `main` `b6a2f8e`, at 02:25–02:45 Riyadh. Every figure tied
(GL AR = aging, GL AP = AP aging, trial balance balanced, VAT boxes
recomputed by hand, cash `unexplained` = 0). What it found and what
closed:

**1. Bank row categorised to a control account → 500.** The
`/transactions` edit picker offered every chart account; choosing
Accounts Receivable for "STC PAYMENT" (or the natural case, "CUSTOMER
DEPOSIT — NAJD") reached `repost` → the posting seam's `MissingPartyError`
(status 500, a developer message). The tenant transaction rolled the
reversal back, so the books were untouched — verified in Postgres — but
the accountant saw "failed to update" from an ordinary control. **Fix:**
`assertCategoryExists` — the one guard every writer of `category_id`
passes (create, update, upload) — refuses a party-required account with
**422 `category_needs_party`** and a sentence naming the workflow (settle
from Review); the picker no longer offers AR/AP; the set is one shared
definition `PARTY_REQUIRED_SYSTEM_CODES` (`@workspace/shared`) consumed by
the posting seam, the guard and the picker. **Regression:**
`transaction-control-account-refused.test.ts` — update to AR/AP refused
with the row, its link and its Suspense entry untouched; create refused
with nothing inserted; upload reports the row by name and imports its
sibling; an expense category still re-posts (movement). Red 4/6 before.

**2. The UTC calendar day was every "today".** Findings file, "THE NIGHT
WINDOW". Fix: the business-date seam; regression:
`business-date-night-window.test.ts` (red 4/4 before) and the
`business-date-seam.test.ts` guard.

**3. "Ask your books" offered to the accountant and answering 500.** The
pilot machine's `apps/api/.env` had `AI_PROVIDER=groq` with a key; the
Finance Hub showed the box and `POST /api/ask` failed. Not a code
change: `AI_PROVIDER=none` on the pilot machine, and the runbook §1/§9
now require `/api/ask/status` → `{"available":false}` before the pilot
starts. (CLAUDE.md's rule stands: no tenant data reaches Groq's free
tier before the Enterprise agreement.)

**4–7. Runbook contradictions (pilot-safety corrections, docs only).**
Step 16 sent him to `/review` for rows that are already accepted (they
are re-categorised on `/transactions`); step 10's "choose the account, do
NOT post" is impossible in the New Bill dialog (it posts in one act — the
two-person flow is walked on the PO-converted draft, verified: PATCH sets
`expenseAccountId` on a draft and the queue row shows it); the CSV's
"10,000 matches INV-000003 by amount" could not match (outstanding is
20,015 after the seeded part-payment; amount-only partials are never
suggested) and the 400 debit could match nothing — the CSV is now worded
so each row exercises one rule (number-full, number-PARTIAL, number-full
on the bill's 520 second instalment), **the seed unchanged**; step 22's
"a payment with a paid-at" is not a UI field (payments are dated the day
recorded); the document numbers are `INV-2026-…`, notes share the series
and post `GL-INV-…`, not `GL-CN…`; debit notes live on the Credit Notes
page (the sidebar entry is coming-soon).

**Recorded and DEFERRED (not in this batch):** the credit-note row's
appearance in the invoice list; the Debit Notes navigation; Arabic
translation gaps on core pages (`posted`, `approved`, `debit`/`credit`,
the picker's English names); the VAT reconciliation wording; the
edit-dialog saving with no category (a reverse + identical re-post); the
Finance Hub's net "unclassified" figure; the browser title; the
pagination controls rendered inside the JE dialog; `/audit-trail`'s
endless spinner for a non-admin.

## ZATCA ONBOARDING UNREACHABLE FROM THE UI — OPEN, 2026-09-16 (found during pilot setup; documentation only)

**The finding.** `/zatca`'s "Before you start" checklist requires nine
company facts, the ninth being the national address **additional number**
(KSA-23, 4 digits — "BR-KSA-09 needs it; the rule text does not say so").
`/company` (Company Settings) offers five address fields — building,
street, district, city, postal code — and **no additional-number field**;
`companies.additional_number` exists and the API accepts it, but nothing
in the web app writes it. So the checklist can never go green from the
UI, the Onboard button stays disabled ("Complete the missing company
details above before onboarding"), and sandbox onboarding — which the
package §1.6 called "optional, but the pilot should do it" — is
unreachable by an operator using the product. The runbook's §3.2 step 1
described an "additional 4 digits" field that does not exist (corrected
the same day); the rehearsal org was never onboarded either, which is
why the rehearsal did not notice.

**Class.** §3's oldest lesson: *a completed backend is unreachable until
someone has clicked it* — the onboarding path is built, live-verified
against the sandbox, and gated on a field only the API can set. The
route-reachability guard cannot see it (every route is reachable; a
button is disabled by data).

**Decision taken.** The pilot runs **deliberately not onboarded** (owner,
2026-09-16): invoices mint ICV/hash/QR, no signed e-invoice document is
built, the 0% rule does not apply; disclosed in the runbook §7 item 4.

**What would close it.** An additional-number input on Company Settings
(one field, `additionalNumber`, 4 digits, wired like the five beside it)
and a walked leg proving the `/zatca` checklist goes green from the UI.
Not done now on the owner's instruction (documentation only).

State: OPEN (docs corrected; the field is not added).

## THE CASH CUT-OVER IS BLOCKED BY HISTORY THAT NAMES NO BANK — OPEN, 2026-09-16 (D-3 / G3, Batch 1A)

**What was built.** One GL cash account per bank account, "Cash and Bank" a
non-posting header, every cash-posting path naming a bank and failing closed
without one, and a per-company cut-over that classifies every historical cash
line and ATTRIBUTES (annotates — never rewrites a posted line) only what
source evidence ties to a bank — as-built record
`docs/product/design-per-bank-cash.md`; decision record the decision pack
§D-3. (The first build remapped `account_id` in place; the 2026-09-16
architectural review withdrew that, and the 2026-09-17 remediation replaced
it with `cash_line_bank_attributions` + the one resolver view.)

**The finding.** The dry-run on every local company (2026-09-16, unchanged
under the strict one-to-one settlement pairing of 2026-09-17): `default`
51 lines — 39 DETERMINISTIC, 12 AMBIGUOUS_REQUIRES_REVIEW;
`pilot-trading-est` 8 — 0 / 8; `rehearsal-trading-est` 20 — 5 / 15;
0 UNMAPPABLE, 0 INCONSISTENT (`e2e-smoke` is re-seeded per run and has no
header lines since 0073). Every company is blocked. Three shapes block:
(1) **Mark-Paid payments** — `invoice_payments`/`bill_payments` rows recorded
with no bank and no settlement row; (2) **manual journal entries** whose cash
line names no bank; (3) **transactions with `bank_account_id` NULL** — rows
typed through `POST /transactions` before it required a bank (the pilot's
own five seeded rows are this shape: the seeder passed `bankAccountId` and the
create path silently dropped it).

**Why it is not forced.** The accountant confirmed that having exactly one
bank account is NOT evidence of which account an old payment went through;
the pack's remediation for (1) and (2) is an admin OVERRIDE, and what an
override must cite is an open accountant decision (pack §D-3 §13). Guessing
would be the shared-cash-account defect in a new shape.

**What remediates today.** Shape (3) only: `PATCH /transactions/{id}
{ bankAccountId }` (settable once, while the row has none) — the
Transactions edit dialog shows the picker for such rows — then re-run the
dry-run. The pilot's five rows can be remediated by the pilot admin this
way; its three Mark-Paid rows wait on the override decision.

**What would close it.** The override policy (what it must cite; who may
record it) → an override table and a dry-run rule A4 → the pilot's dry-run
clean → `scripts/cashCutover.ts --commit --company <pilot>`.

State: OPEN. Consequence while open: pre-D-3 cash sits on the header, new
cash on the banks' own accounts; total cash is conserved and both are
visible on the balance sheet — an honest split, not a hidden one.


## THE DEFAULT-ORG AR/AP DIVERGENCE — KNOWN DATA CONDITION, NOT A DEFECT (recorded 2026-09-17, Batch 1B Part 2)

**What it is.** On the local development database the `default` organization's
GL AR (76,982.50) does not equal its invoice subledger (126,792.50), and its GL
AP by vendor does not equal its bills. Found by the Part 1 review's whole-database
sweep; it predates D-4 and D-4 did not touch it.

**Cause, by rule (never by org name).** Two shapes of pre-D-4 dev data:

- **RULE-J — invoices without an issue journal.** Six `DEMO-INV-100x` invoices
  (49,910.00 outstanding) written by the demo seed around the posting path have
  no `GL-<number>` entry at all: they exist in the subledger and nowhere in the
  GL. (A seventh, `INV-2026-000049`, is a 0.00 invoice.)
- **RULE-P — party-less control-account lines.** Twelve AR lines (net 75,430.00)
  and four AP lines (net −13,064.00) in `default`, and eight AR lines (920.00) in
  `dbg-fork`, were posted before N3 (2026-09-03) put the party on every control
  line. They cannot be attributed to a customer or vendor, so the by-party
  reconciliation cannot cover them. `QA-CLICK-001` (a manual AR line of 100.00)
  is one of them.

**How the sweep treats it.** `apps/api/src/scripts/ledgerInvariants.ts`
(`pnpm --filter @workspace/api-server run invariants:ledger`) reconciles AR/AP by
party over the COVERED set — documents whose issue journal exists and carries
the party — and lists RULE-J and RULE-P residuals per org as information. Every
other invariant (journal balance, outstanding ≥ 0, source consumption, caches,
deposit and credit reconciliation, one-to-one matching) holds with no
exceptions. A new divergence in a D-4-era org therefore fails the sweep; it
cannot hide behind this record.

**Not fixed now, by decision.** Re-posting demo invoices or back-filling parties
onto pre-N3 lines would be a rewrite of history for dev data nobody depends on.
State: KNOWN. Consequence: none for any tenant created since N3; the pilot,
rehearsal and e2e organizations reconcile exactly.

## THE CUSTOMER BALANCE READERS — AUDITED AND CORRECTED (2026-09-17, Batch 1B Part 2 Phase E)

**The question.** Under D-4 a customer's position has three parts with their own
GL accounts — Accounts Receivable, Customer credit balances, Customer deposits —
so any reader that still computed ONE number from `total − paid` reads a
liability as a NEGATIVE receivable (or, worse, does not see it at all).

**The frame.** Every reader of `invoices.paid_amount` / `credited_amount` in
`apps/api/src/{services,repositories,controllers}` that produces a customer- or
document-level balance (grep `paidAmount|paid_amount`; bills/AP, e-invoice and
capture readers excluded — they are not customer balances).

| Reader | Pre-E | Phase E |
| --- | --- | --- |
| `customers.repository.customerBalances` / `listTotals` | Σ sign·total − Σ sign·paid — an unapplied credit note or an unallocated receipt read as negative AR; `credited_amount` ignored, so a credited invoice still read as owed | Delegates to `customerStatement.repository.positions`: `receivable ≥ 0`, `creditBalance ≥ 0`, `depositBalance ≥ 0`, `netPosition` DERIVED; `balance` IS `netPosition` (net exposure kept under its old name) |
| `customers.service.list` / `getById` | as above | carries the three components + net on every row and in the set-wide totals |
| `payments.service.customerCredits` | its own SQL in `payments.repository.customerCreditPosition` (a second definition) | reads `positions` — one definition |
| `reports.service.customerLedger` | note rows carried `outstanding = −total`; invoice rows ignored `credited_amount` | invoice/debit-note `outstanding = total − paid − credited ≥ 0`, note rows 0 with `creditedAmount` surfaced; per-customer `position` (current) beside the window `balance`; report totals for receivable / credit / deposit / net |
| `reports.service.arAging` | items already ≥ 0 since D-4 | `liabilities.customerCredits`, `liabilities.customerDeposits` and `netCustomerPosition` beside the buckets; never folded in |
| `invoiceDocument` "Balance due" | `total − paid` — a credited invoice printed the credited part as still due | `total − paid − credited`, with a "Credited" row when > 0 |
| `invoices.repository.listMeta.outstanding`, `OVERDUE`, `findings.repository` overdue-invoice queries, `reconciliation.service` outstanding | already `total − paid − credited`, notes excluded (D-4) | unchanged — verified in the frame |
| `apps/web` `CustomerDetail`, `Customers`, `CustomerLedger`, `partyDetail.ts` | render `balance` | unchanged (they now render the NET, labelled "Outstanding"/"Total AR") — **the labels and the three-component display are Phase F** |

**New surface.** `GET /customers/{id}/statement?date_from&date_to`: every event
that moved the position (invoice, debit note, credit note, receipt, allocation,
credit application, unallocation, refund) in chronology — business date, then
recorded timestamp, then a kind rank — with three running balances and the
derived net; `opening` / `closing` for the window, `current` for all events,
`subledger` from the caches, and `reconciled` saying whether the two agree.
Rebuilt from the events, so it is the independent check of the caches.
Guard: `tests/d4-customer-statement.test.ts` (17).

**Not done, by scope.** `customerCreditPosition`'s `invoice_hash IS NOT NULL`
issuance test was replaced by `status NOT IN ('draft','submitted')` (the
`INVOICE_NOT_IN_BOOKS` predicate every other reader uses); the two coincide on
every local row (measured 2026-09-17: 41 issued documents, all hashed). Web
rendering of the three components: Phase F.

## BATCH 1B — CLOSED 2026-09-17 (D-4 payments: Parts 1–2, Phases A–F)

**What closed, in order.** Part 1 — the payment core (`payments`,
`payment_allocations`; `POST /payments`, `/payments/{id}/allocate`,
`/payments/credit-notes/{id}/apply`; the unallocated remainder of a receipt
is a *Customer deposits* liability, a credit note's excess a *Customer credit
balances* liability — decision pack §1, Model C). Phase A — corrections:
`/payments/allocations/{id}/unallocate` writes a superseding reversal record
(Dr AR / Cr the origin's liability, dated today, period-controlled); the
allocation row is never edited; a credit note's settlement of its own original
is immutable (a further note corrects it). Phase B — party-correct reversal:
every control-account line a reversal writes carries the party of the line it
cancels (`tests/reversal-party.test.ts`). Phase C — refunds:
`POST /payments/refunds` settles a deposit (from a named receipt) or a credit-
note balance (from a named issued note), Dr the origin's liability / Cr the
bank leaf, reason required, no VAT touched; the receipt and the note stay as
they were. Phase D — deterministic bank matching:
`GET /payments/matching` classifies every statement row MATCHED /
DETERMINISTIC / AMBIGUOUS / UNMATCHED / INCONSISTENT with its evidence
(`services/statementMatching.service.ts`; identity clauses, ±3-day window as
the one product value in `matchingPolicy.ts`); `apply` records the
deterministic set as an explicit act; `override` records the human's match
with actor, reason and evidence; `unmatch` supersedes with a reversal row; the
database refuses a second active match per row or counterpart. Phase E — the
customer statement and the three-component position (the record above).

**Phase F — the UI (2026-09-17).** `/payments` (receipts newest first, a
refunds tab, a customer filter, "Record receipt" on account); the customer
page's position tiles (AR · Customer credits · Customer deposits · Net,
derived), its Payments section (a receipt opens into its ALLOCATIONS — active
and corrected, allocate / unallocate / refund deposit), its Credit Notes
section (remaining credit per note; apply / unallocate / refund credit; the
original application shown as the tax document's effect, no control) and a
Refunds section; `/customers/:id/statement` (the Phase E statement: three
running balances, derived net, opening/closing/current, the server's
`reconciled` verdict shown either way; cards on a phone); `/bank-matching`
(bank and date filters, counts per class, per-row evidence — candidates,
identifying reference, window, reason — Accept naming its scope before the
act, Match manually with a required reason, Unmatch); `/ar-aging` now shows
the two liabilities and the derived net beside the buckets. Shared dialogs in
`apps/web/src/components/payments/`. Approver-level acts render DISABLED with
the reason for other roles (the server judges). Every string through `t()`;
the Arabic sweep on the new files reports 0 user-facing English.

**Browser validation (`e2e/batch-1b-payment-flows.spec.ts`, 10 tests, by
clicking; effects read back from the API).** English desktop: the payment flow
(view → allocate 300 of 800 to INV-002 → outstanding falls → unallocate with a
reason → 800 available again, the corrected row still visible → reallocate 200
+ 100 across two invoices); the credit flow (CN-001's 115 is a credit, AR ≥ 0;
apply 50 → correct → 115 restored); the refund flow (deposit 100 with the
two-step confirmation naming customer, origin, amount, bank, reason and the
balance after; credit 115 in full; both sources still listed); bank matching
(DETERMINISTIC accepted → MATCHED with method deterministic; AMBIGUOUS shown
with its reason and candidate, matched by hand with a reason → method manual,
actor and narrative in the evidence; unmatch → the row returns to AMBIGUOUS
and the historical match still reads with its reversal); the statement (all
seven kinds present, running balances are the server's, last line = closing,
current = the customer page's position, reconciled); AR ageing (Σ buckets =
total, no negative item, the credit note absent, net = total − credits −
deposits). English phone, Arabic desktop RTL and Arabic phone RTL: a receipt
recorded through the dialog, allocated and corrected; dialogs within the
viewport; no page scrolls sideways on the four new surfaces.

**Not done, by scope (genuine limitations).** (1) Allocation from the
Invoices page's "Mark Paid" stays the one-invoice path; a receipt across
several invoices is recorded on account and allocated from the customer page.
(2) `/payments` filters by customer only (the API's own filter); no date or
bank filter yet. (3) A refund is not routed through the approval engine (the
pack's second-person approval is a FUTURE PHASE per-company setting).
(4) The Payments page names a credit note by id in the Refunds tab when the
customer's invoice list is not loaded. (5) The dev org's RULE-J / RULE-P
condition (the record above) is unchanged and still listed by the sweep as
information. (6) Found while validating, NOT fixed (API, outside the UI
scope): `invoiceDocument.service` caches ONE Chromium for the life of the
process; when that child dies (a killed test run orphaned the API and took
its browser with it) every PDF download answers 500 until the API restarts.
A `browser.isConnected()` check that clears `browserPromise` is the fix;
severance lesson, §3.

State: CLOSED. Current state authority: CLAUDE.md §2.

## BATCH 1C — THE CORRECTION POLICY DECIDED; THE PRE-ANSWER BUILD CORRECTED (2026-09-20)

**What was decided.** The accountant answered the two questions escalated on
2026-09-19 (decision pack §16.9). **A4:** a committed migration is corrected by
preserving every accounting record it created — the reversal mirrors the
opening journal and MARKS the opening invoices, bills and deposits reversed;
the corrected re-run creates replacements with **NEW** Saudi Ledger numbers
(`OPEN-<batch>-<seq>`, prefix reserved) and provenance links to the originals;
the source number is provenance only, never re-minted. **A5:** an opening
position that does not balance BLOCKS the migration — no landing account, no
declared residual, no clearing journal, no automatic classification; the
operator classifies the difference into named accounts before validation.
Full record and invariants: decision pack §16.12.

**What the Phase 3 build (2026-09-19) had done instead, and where.** The
reversal DELETED the opening invoices, bills and deposit rows
(`migrationCommit.service.ts`, `deleteInvoices/deleteBills/deletePayments`),
backed by a `payments` DELETE grant and row trigger (migration 0079) and an
"unlink-only" exception to the committed-staging immutability trigger; the
re-run reused the original numbers. `obeResidualReason` turned the balance
check into a warning, the commit carried the difference on
`OPENING_BALANCE_EQUITY`, R6 warned, and `POST …/clear-obe` moved it to
retained earnings. Every one of these was the pre-answer reading, and §16.8
had even recorded "reuse the original number" as the Policy C consequence —
**withdrawn by the answer**; the pack keeps the reasoning and says why it lost.

**What corrected it.** Two commits on `feat/batch-1c-migration-opening-balances`
after the docs commit `fdd7593`: the OBE removal (`1bb3f47`, migration 0080)
and Policy C at batch level (the commit carrying migration 0081) — the
as-built record is the pack §16.12.6. The reader sweep
(`tests/opening-reversal-reader-sweep.test.ts`) was written red first; the
ledger invariant sweep run against KEPT fixtures (`KEEP_1C_FIXTURE=1`) caught
the one reader the file-level ratchet could not — the deposits check inside a
file that already imported the predicate — and it was fixed before commit.

**🔴 OPEN — one accountant question, NOT built past.** When an opening AR/AP
item is already **partly settled** (a receipt allocated, a bill part-paid, a
deposit part-applied) and is then found wrong: adjust the outstanding on the
existing item by a dated correction, or reverse-and-replace with re-allocation?
The answer received covers only an untouched item. The product keeps REFUSING
the reversal while any such activity exists (the blockers), and no item-level
correction exists. Exact question: pack §16.12.5.

State: decisions RECORDED and IMPLEMENTED (batch level); item-level correction
OPEN on the accountant. Current state authority: CLAUDE.md §2.

## AN OPENING RECEIVABLE CANNOT BE COLLECTED THROUGH D-4 — CLOSED 2026-09-20 (Issue 1; found the same day during the Policy C audit; pre-existing)

**The finding.** `paymentsService`'s allocation validator refuses any invoice
with `invoice_hash == null` ("only an issued invoice has a receivable to
settle"), and `invoicesRepository.openForSettlement` (the review queue's
settle-against-invoice candidates) requires `invoice_hash IS NOT NULL`. An
opening item (`is_opening`, Batch 1C) never has a hash — by design (R7: no
ICV, hash, QR, e-invoice). So no receipt can be allocated to an opening
receivable through the product, from any path: `invoicesService.pay` routes
through the same validator. The Phase 3 tests never collected an opening item;
the reversal blocker test set `paid_amount` directly. The same holds for
opening bills only partly: `billsService.pay` has no hash rule, but the
review queue's `openForSettlement` for bills does not require one either — so
bills collect, invoices do not.

**Class.** The narrower-claim family: "issued" was defined as "has a hash" for
the D-4 validator, which was true for every invoice until the migration
created one that is issued (in the books, on the customer's statement) without
ever having been issued as a tax document.

**What would close it.** A decision on what "issued" means for an opening
item at the allocation boundary — `is_opening OR invoice_hash IS NOT NULL` is
the obvious predicate, but it touches the D-4 correctness rules (a receipt
against an opening item settles the migrated balance; the GL side is the
opening journal's AR party line, not a `GL-<number>` issue journal, which
`ledgerInvariants.ts` RULE-O already covers) and wants its own red-first test
that COLLECTS an opening item end to end. Not folded into the Policy C commit
on purpose: it predates A4/A5 and is a scope of its own.

**Surveyed 2026-09-20 (research only; pack §16.13):** the same artefact-as-proxy shape sits in three places (the D-4 allocation validator, `openForSettlement`, and the web `isOpenInvoice`), two ledger invariants skip opening items for the same reason, the PDF renderer would title an opening item a Tax Invoice, and a credit note can be created against an opening item — the minimum change and the required tests are recorded there. Awaiting approval.

**CLOSED 2026-09-20 (Issue 1, the commit after `f8bc71c` on `feat/batch-1c-migration-opening-balances`; pack §16.15 is the as-built record).** The proxy was replaced by ONE predicate — `@workspace/shared` `isReceivableInBooks`: `document_type = 'invoice'` AND status ∈ {`sent`, `paid`} AND not a reversed opening item — at the three sites (the D-4 allocation validator, `openForSettlement` through `repositories/receivableInBooks.ts`, the web `lib/openInvoice.ts`), and `creditNotes.ts` now reads its issued-status list from the same definition. The ledger invariant `invoice_outstanding_nonnegative` runs over `invoice_hash IS NOT NULL OR is_opening` (`INVOICE_ISSUED_OR_OPENING_TEXT`); `paid_cache` was found to have had NO hash gate at all (the entry above believed it had — verified, not restated; it stays universal). Two guards follow from the same fact: the PDF renderer refuses an `is_opening` row (`opening_item_not_a_tax_invoice`, 409) rather than titling a migrated balance a Tax Invoice, and a credit/debit note whose original is an opening item is refused fail-closed (`note_original_is_opening_item`, 409) until §16.14.9's ZATCA question is answered. The red-first suite `tests/batch-1c-opening-receivable-collection.test.ts` collects opening receivables through every path (invoice pay, receipt + partial then full allocation with the D-4 controls exercised, the review queue's settle-against-invoice, bank statement matching) and asserts on each that no hash, ICV, QR, issuance time, e-invoice document, archive entry or VAT-return movement appears and that the approval, hash, QR and e-invoice enqueue seams are never invoked — with an ordinary approval as the planted positive on the same spies; the ledger invariant sweep was run on kept fixtures after the collections and holds. Also captured in the same commit (information only, no behaviour): the Art. 40(9) flag `historicalVat.badDebtReliefClaimed` (true / false / null) on the staged open item, inside the existing `historical_vat` jsonb — no schema change — echoed by the staging API, inside the content hash, and written onto the opening receivable's provenance `notes`. **Still open, unchanged:** Issue 2 (a partly-settled opening item — accountant) and historical credit notes (ZATCA).

State: CLOSED 2026-09-20. Current state authority: CLAUDE.md §2.

## ADVANCE VAT UNDER-DECLARATION — CLOSED AT THE DOCUMENT 2026-09-21 (recorded 2026-09-20; AP-1 made it VISIBLE, AP-2 gives the platform the document; the live sandbox pass and the credit-note leg remain)

**The defect, plainly.** A customer's payment received BEFORE the supply it
pays for is a VAT tax point on the day it arrives, to the extent received —
GCC Common VAT Agreement Art. 23(1) ("Tax becomes due on the date of the
supply of Goods or Services, the date of issuance of the tax invoice or upon
partial or full receipt of the Consideration, whichever comes first, and to
the extent of the received amount"; ZATCA-hosted text, read 2026-09-20) —
and requires a tax invoice for the advance (VAT IR Art. 53(1)(a)(2); for a
B2C customer a simplified one at receipt, Art. 53(7)(a)(2)+(b)), with Invoice
Type Code 386 under ZATCA's Detailed Guideline v2 §8. Saudi Ledger records
the cash correctly as a customer-deposit liability (Batch 1B, D-4) and
**files nothing for it**: the VAT return (`reportsService.vatReturn`) reads
invoices and bills only, no advance tax invoice document exists, and no VAT
is posted on a deposit. **Consequence:** a taxable advance received in period
P is absent from P's return — box 1 and box 6 understated by the advance's
net and VAT — and the platform has no document with which to declare it. When
the final invoice is later issued at full value the tax is declared in THAT
period, so the exposure is a TIMING under-declaration on every taxable
advance, permanent where the supply never happens. This is the LEGAL
exposure the ERPNext comparison ranked (findings file, "Advance payments — a
VAT tax point we cannot represent"), now stated where a future session will
look for it.

**What AP-1 did (2026-09-20, this branch): made it visible, changed no
accounting.** Every deposit carries a dated classification record (`advance`
/ `erroneous` / `security_deposit` / `unknown`; `payment_classifications`,
append-only, the newest current), and the VAT return page lists every deposit
held at the period end with a server-decided review state
(`GET /payments/deposit-review`; the return itself carries the summary in
`depositReview`): an unclassified deposit and an advance without its tax
invoice are flagged as needing review, the advance with the Art. 53(1)(b)
deadline (the 15th of the month after receipt). No VAT is posted, no document
is created, no box moves — the figure beside the return is a WHO-FINDS-OUT
figure, never a box. Frame stated on the response: the unapplied remainder is
as of now, the receipt date is the filter; a deposit allocated to a full-VAT
invoice in a later period is a timing difference this list does not show.

**What AP-2 did (2026-09-21, `feat/ap-2-advance-tax-invoice`): the
platform can now declare an advance, and declare it once.** With the
accountant's A1/A2/A3 answered (pack §8) and the XML Implementation Standard
v1.2 ¶9.5 read from the primary text: an ADVANCE TAX INVOICE (`invoices`
row, `document_type = 'advance_invoice'`, ZATCA type 386) is issued from a
receipt's deposit classified as an advance — through the one issuance path
(ICV, hash, QR, e-invoice) — and posts `Dr Customer deposits [VAT] /
Cr VAT Payable` dated at the tax point (the receipt date when open); the
return files it in that period. The FINAL invoice selects the 386(s) it
applies; at issue it posts `Dr AR (due) · Dr deposits (net advance) /
Cr Sales (full) · Cr VAT (full − advance VAT)` with the allocation folded in,
its UBL carries the ¶9.5 adjustment line (KSA-30…34) and `PrepaidAmount`
(BT-113, from adjusted 386s only — the `paid_amount` wiring is gone), and
the return deducts the adjusted base and VAT per category, so nothing is
declared twice. Erroneous, security and unknown deposits are REFUSED a 386
by name (A1); a 386-invoiced remainder cannot be allocated or refunded any
other way (G-Z-3, fail-closed); the folded allocation is immutable. Record:
pack §14 (the entry-by-entry trace, the reader sweep, the tests, the walk).

**What AP-3 did (2026-09-21, `feat/ap-3-advance-credit-note-refund`):
the controlled way OUT of an invoiced advance.** A credit note against a
386 (`document_type = 'advance_credit_note'`, ZATCA 381 whose billing
reference is the 386's number — BR-KSA-56 — with the reason — BR-KSA-17),
for part or all of the 386's open balance, posts at issue `Dr VAT Payable /
Cr Customer deposits` for the credited VAT (pack §6 E5): the advance's
declared VAT returns to the deposit, the return files it negative in the
note's period (IR Art. 40(5)), and the receipt's un-invoiced remainder rises
by the credited part — which is what unlocks the Batch 1B deposit refund
for exactly that part. An ordinary note against a 386 stays refused by
name; nothing is edited or deleted; the chain receipt → 386 → note → refund
is readable on the card, the statement and the audit log. Record: pack §15.

**What AP-4 did (2026-09-21, `feat/ap-4-advance-compliance`): the live
sandbox pass.** `POST /compliance/invoices` CLEARED the 386, the 388 with
its prepayment adjustment (full and partial) and the 381 against the 386,
each built from real ledger rows, `status: PASS` with zero warnings — on an
instrument first shown to flag every prepayment rule (BR-KSA-73/74/75/79/80)
and BR-KSA-56 by name when fed planted-wrong documents. The shipped SDK's
rejection of the 386 code stays pinned as the SDK's own staleness
(divergences log §15). Nothing changed in the accounting; the receipt-period
vs issuance-period question stays with the accountant (pack §16.5).

**What the accountant answered, and the correction (2026-09-22,
`feat/ap-accounting-period-correction`; pack §17):** the tax point IS the
receipt date — the 386 is dated at it, its KSA-5 supply date is it, its
IssueDate is the real issuance; a LOCKED receipt month fails closed naming
the IR Art. 63 remedy (a correction submission within 20 days, or the next
return below SAR 5,000 [🔴 2026-11-19: superseded — below SAR 15,000, the return
for the period of discovery, Res. 01-06-24; this record read the English Eighth
Edition]; reopen → issue → close) — no conflict between the
answer and the text; customer money is FOUR liabilities on four accounts,
moved between them by one dated reclassification entry; bad-debt relief
(Art. 40(7)) is a structured, posted fact with its conditions enforced and
box 7 in the return; an Art. 40(9) recovery is a NEW ZATCA document
(`recovery_invoice`, a 388 with a BillingReference to the original, dated
at the payment) — both shapes CLEARED by the live sandbox from real rows.

**What is still open:** (1) simulation and production for these shapes —
behind the Saudi entity, as for every document type (M12.7/M12.9); (2) Z1
with ZATCA for migrated advances (a migrated deposit gets no 386 here, so no
note and no unlocked refund); (3) the migration follow-ups the answers 3
and 5 call for (pack §18).

State: CLOSED at the document; AP-4 is the gate before a taxpayer that
receives advances. Current state authority: CLAUDE.md §2.

## THE MIGRATION FOLLOW-UPS — CLOSED 2026-09-22 (the accountant's answers 3 and 5 applied inside Policy C)

Found: Batch 1C left three things it could not decide alone — a migrated
tax invoice carried no e-invoicing identity, so a credit note against it
was refused outright; a wrong migrated amount could only be fixed by
reversing the whole batch; and the bad-debt-relief flag was information
nobody read. The accountant answered on 2026-09-22 (advance-payments pack
§17): a note against a previous-system invoice is issued electronically
through Fatoora, never manually; a correction's other side is opening
retained earnings, never an opening-balance-equity plug.

Built (`feat/migration-followups`, migration `0086`; 1C pack §17): the
identity at staging and on the ledger row, recorded once (a trigger refuses
a change); `POST /migration/open-items/{itemId}/correct` — the original
stays reversed and frozen, a replacement `OPEN-<batch>-<seq>` carries the
corrected amount, one `opening_correction` entry moves the delta against
retained earnings, a touched item is refused by name
(`opening_item_partly_settled` — §16.12.5 is still open); the migrated
relief as a structured fact the Art. 40(9) recovery reads; the credit-note
gate keyed on the identity, the BillingReference naming the previous
system's number. Two Batch 1C constructions had to admit the chain: the
per-item unique index (one LIVE row per staged item) and the A4 marker
trigger (a replacement is linked to its batch by the staging id). Found on
the way: `substring(x from $1)` with an untyped bound parameter resolves to
the REGEX form and matches nothing — the sequence allocator minted the same
number twice until `split_part` replaced it.

Verified: `migration-followups.test.ts` (4, real rows: identity, gate,
correction incl. locked month and before-opening refusals, migrated relief
→ recovery) and the migration workspace e2e in four modes by real clicks.

State: CLOSED. Current state authority: CLAUDE.md §2.

## PHASE 11 PART 2 — THE AP SUBLEDGER'S POST-BUILD AUDIT: H1–H10 CLOSED 2026-09-23

Part 2 (B3 supplier payments, B4 advances and deposits, B5 statements, B6 the
ageing, B7 purchase notes, B8's WHT foundation) was built and left
uncommitted when a working session ended. The resumed session ran it (green),
then audited it by asking of every path a new fact reaches *what else reads
the thing this changed?* Ten findings, all at EDGES — none inside the files the
first build was working on, none visible to the suites it shipped with.

The two that POSTED wrong: **H1** the legacy `POST /bills/{id}/pay` read
`total − paid_amount`, so a bill an advance had settled could be paid again in
full (Dr AP twice); **H2** undoing a CREDIT-NOTE application went through the
payment branch and posted Dr SUPPLIER_ADVANCES / Cr AP — an advance no payment
explained. Also: **H3** one request naming a bill twice over-settled it; **H4**
eight readers (vendor balances, the Bills headline and overdue count, bank-
match candidates, the overdue finding, spend analytics, the migration-reversal
guard, the AP invariant) kept `total − paid_amount` or summed a credit note
positively — H4 composed with H1, since a bank debit matched to a settled bill
was paid through H1's path; **H5** the migration-reversal guard ignored
subledger allocations and notes; **H6** the append-only tables were UPDATE-able
(a note application, having no journal entry, escaped the trigger); **H7**
`source` was client-writable and idempotency keys were stored but never
honoured; **H8** no row locks; **H9** the statement had no window, opening
balance or GL tie; **H10** the UI posted a refund to `banks[0]` (a D-3
violation), invented an undo reason, offered Pay on a credit note, and declared
local `type` aliases over endpoints in the contract.

Fixed in the same batch; each proven on real rows, the three that POSTED wrong
also proven RED on a mutant of the old code; the readers made to share ONE
definition, `repositories/billPosition`, under a sweep written red first
(`tests/bill-position-reader-sweep.test.ts`). Full record, with the fix and the
test per finding: [`phase-11-deep-accounting-ap-decision-pack.md`](../product/phase-11-deep-accounting-ap-decision-pack.md) §17.

**Still open, named (at the time):** Z-AP1 *(answered 2026-09-24: A — built, Phase 12 pack §8)* (input VAT on a supplier's ADVANCE tax invoice —
ACCOUNTANT DECISION REQUIRED, blocker format in the pack §17.8; the running
default defers the claim, lawful under IR Art. 49(8)); a RACE test for the row
locks; the statement's server-written line descriptions are English.

## PHASE 13 DISCOVERY — THREE LIVE PURCHASE-VAT DEFECTS — OPEN, 2026-09-24 (found reading shipped code; documentation only)

Found during the Phase 13 (expenses + expense document intelligence)
discovery, on branch `feat/phase13-expenses-document-intelligence` at
`0dbfd891`. All three are in shipped code and are NOT fixed: the owner asked
for them to be recorded here before the Phase 13 accounting research, and
nothing is to be built until that research and the scope are approved.
Established by reading the code paths named below — not yet reproduced by a
test.

### P13-D1 — Scanned receipts claim input VAT with no server-side evidence check

**What happens.** The receipt checks run only in the browser
(`apps/web/src/lib/receiptValidator.ts`: VAT number, VAT amount, totals,
rate). On any error `apps/web/src/pages/ScanReview.tsx` (`handleConfirm`,
the `window.confirm` at ~line 226) offers **"Post anyway"**; the flags are
then discarded — nothing stores them. The page creates the bill and
immediately calls `POST /bills/:id/post` (~line 256) with no `force`. The
server (`apps/api/src/services/bills.approvable.ts`, `postBillToGL`) refuses
only two things without `force`: totals that do not add up
(`TOTALS_MISMATCH`), and a supplier VAT number that is **present but
malformed** (`INVALID_VAT_NUMBER`, ~line 174 — the check is skipped when
`vendorVat` is empty). **A missing supplier VAT number is not refused.**

**Consequence.** The VAT read off the image — by a regex parser over browser
OCR — is posted `Dr VAT_INPUT` and filed as recoverable input tax in the
bill's month, whatever the evidence. A receipt that is not a tax invoice (no
supplier VAT number) still claims its VAT, and because the flags are thrown
away nobody can later find which posted bills were "posted anyway". Triage
(§3): it POSTS, it is FILED in a return, and the RESULT is hidden.

**CLOSED 2026-09-24 (Phase 13A).** The evidence verdict is decided and
PERSISTED on the server (`services/purchaseEvidence/vatEvidence.ts`) on every
draft write, re-decided at approval, and enforced by the database trigger
`bills_vat_evidence_gate` (migration 0105). A document whose evidence does not
support its claim is refused and stays a draft, listed on Purchases → VAT
evidence with its reasons; a missing supplier VAT number now holds it. The scan
review SAVES A DRAFT and never posts; "Post anyway" is gone. Record:
[`phase-13-expenses-decision-pack.md`](../product/phase-13-expenses-decision-pack.md).

### P13-D2 — Box 13 of the VAT return counts VAT that posted no Input VAT line

**What happens.** `apps/api/src/services/reports.service.ts` (`vatReturn`,
the purchases loop at ~lines 892–903) adds every bill line with `vat > 0` to
recoverable input VAT (`box13_recoverableInputVat`). It has no exclusion for
VAT that was not claimed in the books:
- a bill that capitalises a fixed asset with a 0 % initial recovery
  (`apps/api/src/services/assets/capitalisation.service.ts`,
  `capitaliseVat`, line 71) posts its VAT into the asset's cost and **no
  `VAT_INPUT` line** (`bills.approvable.ts`, `vatLine`, ~line 284) — yet the
  return still counts that VAT as recoverable;
- `categories.input_vat_blocked` (Art. 50) is read only by the bank-line
  estimate (`services/summary.service.ts`, lines 55 and 82); **no bill path
  reads it**, so a bill whose VAT is blocked by law claims it in the GL and
  in the return.

**Consequence.** The return can claim input VAT the ledger does not hold as
recoverable (the capitalised case — return and GL disagree), and claims
blocked VAT outright (the category case — both are wrong together, so no
reconciliation would show it). An over-claim of input tax is the direction a
tax audit looks for. Related open item: the fixed-assets VAT-return wiring
needs the accountant (fixed-assets pack §25.6; CLAUDE.md §5 board).

**CLOSED 2026-09-27 (Phase 13A, the narrow return guard — decision pack
§9.4).** Input VAT now comes from the documents whose VAT is CLAIMED
(`bills.input_vat_state`), in the claim period: a 0 %-recovery asset's
capitalised VAT (`not_deductible`, back-filled by migration 0106 for bills
already posted) and Art. 50 VAT (now posted into the expense's cost, X5) are
never counted; `fixed-assets-capitalisation.test.ts` row 3 asserts the
absence beside a present claim. The return's layout is unchanged (P13-N1).

**NARROWED 2026-09-24 (Phase 13A).** The blocked-category half is closed at
the source: a bill on an Art. 50 blocked account is now `not_deductible` and
REFUSED at approval (neither posted with nor without its VAT — X3 is the
accountant's), so it never reaches the GL or the return. 🔴 **Still OPEN:** the
capitalised-fixed-asset half — the return still counts a 0 %-recovery asset's
VAT as recoverable. The return is untouched in Phase 13 (13D waits on the
official layout, P13-N1, and on the accountant).

### P13-D3 — No duplicate detection on captured receipts or supplier invoices

**What happens.** `captured_documents.sha256`
(`packages/db/src/schema/capturedDocuments.ts`, line 75) is computed and
stored at capture (`services/capture/capture.service.ts`) and **never
compared** — no lookup, no unique index. `bills.vendor_reference`
(`packages/db/src/schema/bills.ts`, line 55) — the supplier's own invoice
number — has no index, no uniqueness and no check in the bills service,
capture or ScanReview; the only uniqueness is our own `bill_number`
(`bills_company_number_unq`). The one duplicate check is after the fact: the
findings engine's `duplicateBills()`
(`repositories/findings.repository.ts`) groups by supplier + date + total.

**Consequence.** The same receipt — the identical file, or a second photo of
the same paper — can be scanned twice, becoming two posted bills and two
input-VAT claims in the return, with nothing refusing or warning at the
moment it happens.

**CLOSED 2026-09-24 (Phase 13A) — as a WARNING, by owner decision.** The same
file (SHA-256), the same supplier (or a supplier record with the same VAT
number) with the same supplier invoice number, and the same supplier/date/
total are shown at capture, on the review page, in the bill form and the
expense form (`GET /bills/duplicates`). Nothing is refused: two identical
receipts can be two real purchases. Scoped to the company by an explicit
predicate and to the organisation by RLS; indexes added (0105).

**What would close them** is Phase 13's scope, pending the research and the
owner's approval: server-side evidence checks with stored flags, the
input-VAT claim status, the return reading claimed VAT only, and duplicate
detection at capture and at bill creation.

State: OPEN (recorded; nothing changed).

## PHASE 13 RESEARCH — THE RETURN LAYOUT, A SUPERSEDED ART. 63 MESSAGE, AND A STALE REGULATORY SOURCE — OPEN, 2026-09-24 (critical; documentation only)

Found by the Phase 13 accounting research (primary Saudi sources, IFRS as
endorsed by SOCPA, ERPNext and Odoo source), on branch
`feat/phase13-expenses-document-intelligence`. All three are recorded, not
fixed: no behaviour, return, message or source file was changed. The
accountant questions the same research produced are in
[`phase-13-expenses-accountant-questions.md`](../product/phase-13-expenses-accountant-questions.md).

### P13-N1 — CRITICAL: our VAT return's boxes are not ZATCA's boxes

**What happens.** `apps/api/src/services/reports.service.ts` (`vatReturn`,
~lines 943–960) returns fifteen single-value fields in OUR numbering, and
`apps/web/src/pages/VatReport.tsx` (lines 65–79, and the headline cards at
117 and 133) shows them to the user as numbered "Box" / "خانة" rows:
1 standard-rated sales · 2 zero-rated sales · 3 exempt · 4 exports ·
5 total · 6 VAT on sales · 7 sales adjustments · 8 total output VAT ·
9 standard-rated purchases · 10 zero-rated purchases · 11 exempt purchases ·
12 total purchases · 13 recoverable input VAT · 14 input adjustments ·
15 total input VAT.

**The official return** (ZATCA Return Filing Manual and Simplified VAT
Filing Guidelines, EN, July 2020 — live URLs 404, read from the Internet
Archive copies of the official PDFs; the purchase boxes confirmed by the live
Arabic "إرشادات مبسطة حول تقديم الإقرار الضريبي", 2023) has sixteen boxes, and
**each line carries three columns — Amount · Adjustment · VAT**:
1 standard-rated sales · 2 special sales to citizens (private healthcare /
education) · 3 zero-rated domestic sales · 4 exports · 5 exempt sales ·
6 total sales · 7 standard-rated domestic purchases · 8 imports subject to
VAT paid at customs · 9 imports under the reverse charge · 10 zero-rated
purchases · 11 exempt purchases · 12 total purchases · 13 total VAT due for
the current period · 14 corrections from previous periods (±15,000 in the
2023 Arabic guide) · 15 VAT credit carried forward · 16 net VAT due.

**Consequence.** A user filing on the ZATCA portal from our page copies our
"Box 9" (standard-rated purchases) into the portal's Box 9 (reverse-charge
imports), our "Box 13" (recoverable input VAT) into Box 13 (total VAT due),
and so on — the figures land in the wrong boxes. The Adjustment column, where
ZATCA's own worked examples put non-deductible VAT, does not exist in our
return at all, and boxes 8, 9, 14, 15 and 16 have no equivalent. Every "box"
reference in our code, tests and docs — including P13-D2 above ("box 13"),
the e2e specs that read `box13_recoverableInputVat`, and CLAUDE.md §5's
"box 4 (exports) is always 0 — an export is a 'Z' line in box 2" — is in OUR
numbering, not ZATCA's.

🔴 **A BLOCKER for any future VAT-return implementation**: no change to what
the return reads (the Phase 13 claim events, blocked VAT, capitalised VAT,
exempt vs zero-rated purchases) lands in a box until the official layout is
adopted. Two placement questions stay open with it and were deliberately NOT
sent to the accountant yet, because they presuppose the official layout: which
box carries a late-claimed input VAT (reasoned, not verified: Box 7 of the
later return, not Box 14), and how Art. 50 blocked VAT is reported (ZATCA's
worked examples put a non-deductible share in the Adjustment column; no text
covers Art. 50 items specifically).

**Recorded 2026-11-30 (owner; found by comparing the 19B report datasets with
Odoo and ERPNext). Two more placement facts the official layout must carry.
RECORD ONLY — nothing built; they join the VAT batch.** The Odoo and ERPNext
citations are the owner's comparison and were not re-read for this record.

- **(a) Zero-rated sales split three ways by their exemption reason.** ZATCA
  separates them into box 2 (special sales to citizens), box 3 (zero-rated
  domestic sales) and box 4 (exports). Odoo's `l10n_sa` `account.tax-sa.csv`
  maps private education and private healthcare to box 2, exports to box 4,
  and every other zero-rated sale to box 3. Ours refuses to approve a Z line
  without an exemption reason, either a VATEX code or a text
  (`invoiceLineReasons.ts`, since the BR-KSA-49 fix), but our return puts every
  Z line in one box, our box 2 (our box 4 is always 0). Where the reason is a
  code, the split needs no new input. Where only a text was given, a code is
  needed first.
- **(b) One purchase, two dates.** The purchase BASE is dated by the bill's
  date (boxes 9/10/12), and its INPUT VAT by the day it is claimed (box 13;
  `reports.service.ts:1207–1208`, the `dated` and `claimed` selections). Odoo
  and ERPNext keep one date for both. When a claim falls in a later period than
  its bill, our return shows the base in one period and its VAT in another.
  This joins the open late-claim placement question above (which box of the
  later return carries a late-claimed input VAT).
- **(c) Added 2026-12-01 (owner).** The planned purchase category **"out of
  scope"** (the O of S/Z/E/O on a bill line, which the VAT batch adds) defaults
  to **box 11**, pending advisor question O2 (Block O). The category holds what
  bears no VAT and is neither zero-rated nor exempt: a government fee for a
  public-authority service, or a purchase from a supplier not registered for VAT.
  Salaries and GOSI never pass through bills (the payroll module posts journal
  entries only) and stay off the return (O1).

### P13-N2 — CRITICAL: a live refusal message cites the superseded Art. 63(3)

**What happens.** `apps/api/src/services/advanceInvoices.service.ts`, line
121 (the `advance_tax_point_period_locked` refusal, shown to the user), says
an understatement is corrected "when the understatement is below SAR 5,000,
in the next return (Art. 63(3))"; the comment at line 292 says the same.

**The current rule.** IR Art. 63(3) as amended (Arabic, the prevailing text;
2025 edition on zatca.gov.sa, amended by Res. 24-06-01 of 19/11/2024;
restated by ZATCA's April 2025 amendments guideline §2.12): an understatement
below **SAR 15,000** may be added to the net tax **in the return for the tax
period in which the error was discovered**. This repository had ALREADY
verified that reading from the primary text —
[`accounting-architecture-decision-pack.md`](../product/accounting-architecture-decision-pack.md)
(D-5, the Art. 63 table and "Current ZATCA rule — verified from the primary
text") — so the message contradicts our own recorded rule, not only the law.

**Consequence.** A user told to correct a closed period's return follows a
threshold that is a third of the real one and a filing period that is not the
one the regulation names. Recorded only; the message is not changed yet.

**CLOSED 2026-09-24 (Phase 13, 13E).** The message and its comment now state
the current rule — SAR 15,000, corrected in the return for the tax period in
which the error was discovered (Art. 63(3) as amended 19/11/2024) — and point
at the D-5 pack. `ap-period-correction.test.ts` used to assert `/5,000/`,
pinning the superseded rule green; it now asserts the current rule AND the
absence of "SAR 5,000" / "next return", and was run RED against the old
message before being kept. No other VAT behaviour changed.

🔴 **The lesson — a distinct failure mode: RESEARCH/DECISION-TO-CODE
PROPAGATION FAILURE — an approved, researched regulatory decision existed in
documentation but was never propagated into the live implementation.** The
SAR 15,000 rule had been read from the current Arabic regulation and recorded
in the D-5 accounting decision pack; the live code, written later, displayed
the superseded SAR 5,000 rule from the stale local English text, and a test
certified it. When a regulatory decision is recorded, grep the code, the UI
copy and the tests for the value it replaces in the same commit. Long form:
[`findings-and-lessons.md`](findings-and-lessons.md), "A RESEARCHED
REGULATORY DECISION THAT NEVER REACHED THE CODE".

### P13-N3 — CRITICAL: the repository's English Implementing Regulations are the 2021 edition

**What happens.** `docs/zatca/specs/KSA_VAT_Implementing_Regulations_EN.pdf`
and `.txt` are the Eighth Edition (09/11/2021) — byte-identical to the English
file ZATCA still serves. The prevailing ARABIC text on zatca.gov.sa (2025
edition) includes three later amendments (1444H/2022; Res. 23-4-1 of
15/06/2023; Res. 24-06-01 of 19/11/2024). Superseded or changed in the
articles the Phase 13 research read:
- **Art. 40** — ¶3 amended (2024); ¶7(d) amended (2023); ¶10–11 now count
  twelve months "from the month following the month of supply", with a
  financing-contract exception.
- **Art. 50** — ¶1–2 rewritten (2024): employee insurance and healthcare
  added to the blocked list unless a law requires it; catering deductible
  where a law requires it at the workplace; a restricted vehicle is now one
  designed to carry **10 persons or fewer**, with four exceptions.
- **Art. 53(1)(c)** — the English says "summary Tax Invoice"; the Arabic
  says **simplified** tax invoice (فاتورة ضريبية مبسطة) — a translation error,
  not an amendment.
- **Art. 54(6)** — new (2024): credit and debit notes issued by the 15th day
  of the following month.
- **Art. 63** — ¶1–4 amended (see P13-N2).

**Consequence.** Every design pack that quotes the local English file quotes
text that may no longer be the law; the fixed-assets pack's Art. 50 table
(restricted vehicles, "entertainment, private use") predates the 2024 list,
and `categories.input_vat_blocked` and any future Art. 50 work would inherit
it. ZATCA publishes no official English text that includes the 2022–2024
amendments; the research's English renderings of the amended Arabic are its
own translation (read from page images), not an official one.

**Documented 2026-09-24 (Phase 13, 13E)** — the stored version, the current
Arabic source and its amendments, the translation error, and the local
documents that rest on the English text are set out in
[`docs/zatca/README.md`](../zatca/README.md), "The English VAT Implementing
Regulations here are SUPERSEDED for amended articles". Still OPEN: no current
text is stored beside the English, and the packs listed there are not yet
re-checked.

**Not done, deliberately.** The source files were NOT replaced or edited: a
regulatory source is not silently swapped. **What would close it**: add the
current Arabic edition beside the English (named, dated, with its amendment
list), mark the English file as superseded for the articles above, and
re-check each pack that quotes Art. 40, 50, 53, 54 or 63 against the Arabic.

State: OPEN (recorded; nothing changed).

## THE DEMO SEED'S CUSTOMERS HAVE NO VAT NUMBER — OPEN, 2026-09-24 (found by Phase 13A)

**What happens.** `apps/api/src/services/demo/demoSeed.service.ts` creates its
customers with `vatNumber: "…"`, but the customer field is `taxNumber`; the
service's allow-list drops the unknown key and an `as never` cast hid the
mismatch from the typechecker. So the demo's customers have never had a VAT
number. The same defect on the demo's VENDORS was found when the Phase 13
evidence gate held the demo's bills (a tax invoice names its supplier's VAT
number), and was fixed there.

**Why not fixed here.** A buyer VAT number changes how the demo issues its
invoices (standard vs simplified, the buyer fields ZATCA then requires) —
outside Phase 13, and a behaviour change to the demo nobody asked for.

**What would close it.** `taxNumber` in the two customer creates, a run of the
demo seed and its test, and a look at the invoices it then issues. And the
class: an `as never` cast on a service call is a place a wrong key cannot be
seen — grep them.

State: OPEN.

## A PROMOTED CAPTURE IS ARCHIVED UNDER AN `.xml` NAME, WHATEVER IT IS — OPEN, 2026-09-24 (found during the Phase 13 browser walk; pre-existing, A1)

**What happens.** `services/capture/promotion.service.ts` names an inbound
capture with `archiveFileName()` — the OUTBOUND e-invoice convention — so a
promoted PDF or photograph lands in the archive as `BILL_<timestamp>_<bill>-<capture>.xml`.
The bytes are the original's and `captured_documents.content_type` is correct,
so the product serves it correctly (`GET /capture/:id/image` reads the type from
the row). **Consequence:** anyone reading the archive DIRECTLY — the "direct
audit link" `ArchiveStore.directLink` exists for — sees a file whose name
states a type it is not. Phase 13 made PDFs and WEBPs capturable, so more
archived files now carry a wrong extension.

**What would close it.** An inbound name that keeps the real extension (the
capture allow-list already maps type → extension), and a note on how existing
archived names are left (the archive has no rename — no delete, by design).

State: OPEN (recorded; not changed in Phase 13).

## THE INCOME STATEMENT'S TRANSACTIONS FALLBACK — CLOSED, 2026-10-01 (Phase 14, D14-06)

**What it was.** When a window had no journal lines, `reports.incomeStatement` fell back to
`transactions` — gross of VAT, a second truth beside the ledger, and the reason the P&L page
refused to compare two windows that answered from different sources (finding #9). Listed in
CLAUDE.md §5 "Traps" until this commit.

**How it closed.** Phase 14 reads every statement from ONE ledger seam (`ledgerBalances`): a window
with no GL lines reports zero, from the ledger, and `source` always reads `journal_entries`. Since A
(2026-08-17) every accepted transaction posts to the GL, so nothing the fallback used to show is
lost. Record: `docs/product/phase-14-15-reporting-budgeting-decision-pack.md` D14-06; tests:
`phase14-reporting-invariants.test.ts` (C — the P&L is the ledger), mutation M5.

State: CLOSED.

## G58 — CONCURRENT CREDIT NOTES COULD OVER-CREDIT ONE INVOICE — CLOSED 2026-10-11 (Phase 18 remediation batch 1, PR #194)

**What it was.** Found in Phase 18 discovery as contract gap G58, one of the "validated before lock"
gaps. Reproduced on 2026-10-11 by the owner-authorised S1 proof.

- **The mechanism.** Approval re-validated a credit note with `assertNoteIsValid` BEFORE taking any
  lock, and that check counted only notes already ISSUED. So two approvals against one invoice could
  both pass it before either committed. `lockCompanySequence` then serialised them AFTER the check,
  and the second over-credited the invoice.
- **Reproduced:** both approvals answered HTTP 200; SAR 1,840.00 of notes were issued against a
  SAR 1,150.00 invoice; SAR 690.00 went to `CUSTOMER_CREDITS`.
- **Triage:**
  - it ISSUES: a ZATCA-bound credit note, and an ICV;
  - it removes the correction: an issued note is undone only by a new document;
  - it hid the result: the excess read as an ordinary balance owed to the customer.

**How it closed.** `apps/api/src/services/invoices.approvable.ts` (+20 lines): for a `credit_note`,
`assertNoteIsValid` runs again immediately after `lockCompanySequence`. Every issuance in a company
holds that advisory lock until it commits, so the re-read sees every note issued before it.

- **No new lock is taken,** so the lock order, and the G40 invoice-row vs receipt inversion, are
  untouched.
- **A refusal (409 `note_over_credit`) comes before the ICV, the hash, the update and the posting,**
  so nothing is written and no ICV gap opens.
- **Unchanged:** the pre-lock check, debit notes, advance credit notes and the credit-note
  accounting.
- **No schema or migration change.** The database-guard option was not authorised.

**Tests.**

- `phase18-s1-g58-credit-note-race.test.ts`: the S1 proof, with its assertions unchanged.
- `g58-credit-note-ceiling-under-lock.test.ts`:
  - notes that fit are not refused;
  - three racing with room for two: two issue and one is refused with 409;
  - the refused approval leaves nothing behind, and no ICV gap;
  - five unforced rounds;
  - a bookkeeper still gets 403.
- **Mutation:** with the fix removed, the three race-dependent tests fail.

**Merged** by the owner on 2026-10-11 at 20:52:47Z: PR #194, merge commit
`cf0f0b69ef294bf45bce1d21efffe5969a06a379`, fix commit `b8d45324`.

**CI on the merge commit** (run 38174046269) concluded **success** on all five checks:

- `secrets`, `typecheck` and `build`;
- `test`: API 242/242 files, 2,406 passed and 4 skipped, including all 7 G58 tests; DB 58;
  zatca-tlv 10; web 127;
- `e2e (browser)`.

**Record:** owner decision register DR-46 and DR-48
(`docs/phase-18-owner-decision-register-2026-10-09.md`, untracked at the time of writing). DR-46
holds the full close-out, including the standing check.

**Still open around it.** None of these is part of this fix, and each needs its own owner
authorisation:

- the database-level ceiling;
- a note racing a *payment* of the same original;
- G64 and the other "validated before lock" gaps;
- the UI does not key on `note_over_credit`, and its message is English only. Both predate G58;
- the three other S1 defects (G60, DR-42/G55 and DR-41), which still reproduced when re-run on
  2026-10-13. *(2026-10-18: G55 has since been fixed by #195 and G60 by #197; DR-41 stays open.)*

State: CLOSED.

## G55 — ONE COMPANY COULD POST TO ANOTHER COMPANY'S BANK ACCOUNT — FIXED (Phase 18 remediation batch 2, PR #195)

**What it was.** Contract gap G55 (register DR-42, research OBS-2): in an organisation with two
companies, company A could post onto company B's bank account. Reproduced on 2026-10-11 by the
owner-authorised S1 proof, and again on 2026-10-13.

- **The mechanism.** Accounts are organisation-level, but a bank account belongs to one company and
  its GL leaf (`categories.bank_account_id`) is that bank's cash. Naming the BANK was
  company-bounded (`resolveBankLeaves` in `glPosting.ts`); naming its LEAF by account id passed the
  organisation check only.
- **Reproduced (S1):**
  - a manual journal (bookkeeper drafts, admin approves) credited B's bank: −SAR 100.00 in A's books;
  - a prepayment schedule created, activated and recognised by a **bookkeeper alone** did the same
    (−SAR 100.00 more);
  - B's own figure for that bank stayed 0.00;
  - another organisation's bank leaf was refused on both paths (G04).
- **Triage:**
  - it POSTS, through a bookkeeper path with no approver;
  - it partly removes the correction: a generically reversed recognition leaves its period marked
    recognised (OBS-4);
  - it HIDES the result: B's own figure reads 0.00.
- **Severity:** HIGH (owner, 2026-10-14).

**How it closed.** Owner-authorised 2026-10-14: register DR-42 options (a) + (b), application level
only.

- **The rule** (`assertBankLeavesInCompany` / `bankLeavesOutsideCompany`,
  `services/accounting/tenantReferences.ts`): an account id that is a bank's GL leaf must be a leaf
  of a bank of the company the entry is written in. It is an explicit predicate on the company, not
  RLS visibility; with no company context it matches no bank and refuses (fail closed).
- **Where it is held:**
  - drafting a manual journal: 422 `reference_not_found` on `lines[i].accountId`;
  - drafting a recognition schedule: 422 `balance_account_unknown` on `balanceAccountId`;
  - the posting seam `postJournalEntry`, for every caller that names an account by id (prepayment
    release, bills, categorised bank rows, assets, migration);
  - manual-journal APPROVAL, which never reaches the seam. It checks against the entry's own
    company, so a draft written before the rule is refused there too.
- **Deliberately NOT changed:**
  - the generic reversal: the mirror of an entry already on another company's bank is how that
    entry is corrected;
  - an inactive bank of the same company still passes. No new restriction (owner exclusion);
  - bank accounts are not refused as prepayment accounts in general (that is DR-33, not this fix);
  - the account pickers still offer the other company's bank, so the refusal is what the user
    meets, explained.
- **No database trigger, schema change or migration** (owner exclusion; register option (c) not
  taken).
- **The UI explains the refusal in both languages,** keyed on code + field
  (`apps/web/src/lib/accountRefusals.ts`). It is wired into the journal form (save, post), the
  approvals inbox, and the prepayment form (create, recognise).

**Tests.**

- `phase18-s1-dr42-cross-company-bank-leaf.test.ts`: the S1 proof. Assertions unchanged (header
  comment updated, the G58 precedent); 2 failed / 4 passed before the fix, 6/6 after.
- `g55-cross-company-bank-leaf.test.ts` (10):
  - the rule in companies A and B, and with no company context;
  - refusal at drafting on both paths, nothing written;
  - refusal at the seam before any write;
  - refusal at approval of a pre-rule draft;
  - refusal at recognition of a pre-rule schedule, and the month-end run reporting it skipped;
  - a reversal of a pre-rule posted entry still allowed;
  - the company's own inactive bank still posts;
  - company B on its own bank (movement in B, absence in A), and B naming A's leaf refused;
  - another organisation's leaf still G04's refusal, naming nothing.
- `apps/web/src/lib/accountRefusals.test.ts` (4): both error classes, both languages.
- `e2e/g55-cross-company-bank-leaf.spec.ts` (4): journal and prepayment, refused at save and
  explained. English on desktop names the bank; Arabic on a phone gives the line. Nothing is
  created, and A's own bank still saves.
- **Mutation:** removing each of the five enforcement points (seam, journal create, approval,
  schedule create, the explicit company predicate) fails its own test(s). Disabling the UI
  explanation turns the browser leg red.

**Existing records.** No existing record was rewritten; correction is by reversal. On the local
database (read-only, 2026-10-14) there were none:

- 0 journal lines on another company's bank leaf;
- 0 such schedules;
- no organisation with more than one company.

No hosted database exists. The query keys `journal_entry_lines → categories.bank_account_id →
bank_accounts.company_id` against `journal_entries.company_id` (and `recognition_schedules.company_id`).

**Still open around it, or worth knowing.** Anything here that changes behaviour needs its own owner
decision:

- **The database guard** (DR-42 option (c)).
- **The seam's other callers need no UI change today.** The bill account picker lists expense
  accounts only. A bank row's category excludes every bank leaf (and the server refuses one with
  422 `category_is_bank_account`). So their refusal at the seam is reachable only by a raw API
  call, where it answers in English.
- **Hiding the other company's bank in the pickers.** Not done; today the refusal is what the user
  meets.
- **No product path creates a second company today** (signup creates one, and every request acts as
  the first-created company). The defect was latent until an organisation has two.
- **G60, DR-41, DR-45 and the rest of Phase 18** remain unauthorised. *(As of 2026-10-14. G60 was
  authorised on 2026-10-15 and is fixed (#197); G08 (a) and (b) were authorised on 2026-10-17 and
  are fixed (#198).)*

**Merged** on the owner's explicit authorisation on 2026-10-14 at 17:24:13Z: PR #195, merge commit
`e67ad301724f3d6640d3cf6df4e977bc7302ccec`, PR head `9aedd0e2`. The merged tree is identical to the
head's. **CI on the merge commit** (run 38606362479) concluded **success** on all five checks.
*(Added 2026-10-18.)*

State: CLOSED on merge; the merge commit and its CI are recorded in the register's DR-42 close-out.

## G60 — A MONTH-END RUN COULD REPORT ENTRIES AS POSTED THAT DID NOT EXIST — FIXED (Phase 18 remediation batch 3)

**What it was.** Contract gap G60 (register DR-47; contract §22.3). The depreciation run
(`POST /api/assets/depreciation-runs`) and the recognition run (`POST /api/recognition-schedules/runs`)
post many items inside the request's one transaction and report the items that fail. A database
error in one item aborted that transaction; the run carried on and answered 200, listing as
"posted" entries the rollback had removed. COMMIT on an aborted transaction returns the tag
ROLLBACK and raises no error, so nothing reached the existing 500 `commit_failed` path.

- **Reproduced:** S1 on 2026-10-11, again on 2026-10-13, and on `main` fd27364e on 2026-10-15
  (owner-authorised run): each run answered 200 reporting one entry that did not exist; the
  fault-free control posted two entries, both present. The natural trigger is a bookkeeper's draft
  journal entry holding the number a run is about to use (user numbers are not reserved, SG-11).
- **Also seen (OBS-S1-1):** the skipped item's reason carried drizzle's "Failed query: insert
  into …" text — the SQL and its parameters, sent to the client.
- **Triage:** nothing posts that should not (the items stay due) and no correction is removed; it
  HIDES the result, which is the defect.
- **Reach:** the API only. No screen and no scheduled job calls either run; the screens act on one
  asset or one schedule at a time, and those paths fail honestly.
- **Severity:** HIGH (owner, 2026-10-15).

**How it closed.** Owner-authorised 2026-10-15: DR-47 option A, standalone batch 3.

- **`lib/savepoint.ts`** — `withSavepoint` runs one item between `SAVEPOINT` and `RELEASE`, in
  explicit SQL: drizzle's `transaction()` on the request's handle would COMMIT the request's
  transaction early. What the item throws is returned and its writes are rolled back; what the
  savepoint statements throw is re-thrown, so a run never carries on in an aborted transaction.
- **Depreciation run:** each asset in its own savepoint. A closed month still stops the whole run
  with 423.
- **Recognition run:** each schedule's reads and its recognition in its own savepoint, in id order
  (`ORDER BY id`). A closed month is still reported per schedule.
- **`lib/runItemFailure.ts`:** our own refusals pass through unchanged; a taken entry number is
  named (`entry_number_taken`); any other error gets a fixed sentence (`database_error`,
  `unknown`) and a server log entry.
- **No API schema change.** The depreciation run's `skipped[].code` can now read
  `entry_number_taken` or `database_error` where it read `unknown`.

**Evidence.**

- The S1 proof, unchanged: control passed and both proofs failed before; 3/3 after.
- `g60-run-item-savepoint.test.ts` (11): the item after a failed one still posts; the failed item
  leaves no entry, posted mark, asset event or audit row; one figure three ways (cost ÷ life or
  total ÷ periods, the run's total, the ledger lines); safe reasons; id order on a fixture whose
  physical order is not id order; isolation across two companies and two organisations; closed
  months unchanged; the helper on its own.
- Mutation: the savepoint removed turns both proofs and the run tests red; the reason mapper
  removed turns the four reason tests red; `ORDER BY` removed turns the order test red.
- Adjacent suites green: fixed assets (capitalisation, disposal, migration, report), Phase 11
  accruals and prepayments, Phase 16–17 audit fixes and asset reversal, G55, and the DR-42 proof.

**Not done — each needs its own authorisation.**

- **O-6 / option C, commit-result verification: OPEN.** A 2xx only when the COMMIT really
  committed is the class backstop, and it is not built. Its prerequisites: the statement import's
  truthful zero-insert 200 would become a 500; the metering insert (`ai/metered.ts`) and
  `transactionPosting.postMany` swallow errors inside a transaction; a rolled-back commit would page
  the critical "check database health" alert. DR-47's commit-verification criterion moved here
  (owner, 2026-10-15).
- **No browser leg:** no screen calls either run (owner waiver, 2026-10-15). A run screen would be
  separate work.
- **Closed months stay as they were:** the depreciation run stops; the recognition run reports each
  schedule. The difference is recorded, not changed.
- **SG-11** (reserved entry numbers), the natural trigger, is unchanged: a run now names the taken
  number instead of misreporting.

**Merged** on the owner's separate approval on 2026-10-16 at 14:21:06Z: PR #197 (`e88cc6fb` the fix,
`18343d2c` this record, `a198cfc9` the proof), merge commit
`f480a5691901bfdfbda79d3022d22d6697ff5c16`. The merged tree is identical to the PR head's.

**CI.** The PR's run (38903887298) and the run on the merge commit (38915055975) concluded
**success** on all five checks. On the merge commit:

- `secrets`, `typecheck` and `build`;
- `test`: API 246/246 files, 2,436 passed and 4 skipped, with the S1 proof 3/3 and
  `g60-run-item-savepoint.test.ts` 11/11; DB 58; zatca-tlv 10; web 131;
- `e2e (browser)`: 558 passed.

**Record:** owner decision register DR-47 (`docs/phase-18-owner-decision-register-2026-10-09.md`,
untracked at the time of writing), with DECIDED and CLOSE-OUT blocks added on 2026-10-18.

State: CLOSED. O-6, the class backstop, stays OPEN. *(The merge, CI, record and state lines were
added on 2026-10-18; everything above them was written before the merge.)*

## G08 — CONCURRENT ACTS ON ONE INVOICE COULD LOSE AN ICV OR DELETE AN ISSUED INVOICE — PARTLY FIXED (Phase 18, PR #198)

**What it was.** Contract gap G08 (HIGH): the generic approval engine is check-then-act. It loads a
document unlocked, checks its state, then acts with an unconditional update or delete. The contract
names three invoice cases: (a) a double approval re-stamps the ICV of a zero-total invoice in a
non-onboarded company; (b) a reject or delete removes a just-issued invoice; (c) a draft edit races
the approval. Bills, journal entries and payroll use the same engine shape.

- **Reproduced** by the owner-authorised Batch 4B proof on `main` `f480a569` (2026-10-16, two
  passes, the same failing assertions):
  - (a): both approvals succeeded. The invoice was re-stamped from ICV 3 to ICV 4, so ICV 3 left the
    company's sequence;
  - (b): approve 200 and reject 204. The issued invoice and its lines were deleted, and its GL entry
    stayed posted.
- **Found while writing the regression test, also red on `main`:** `DELETE /invoices/:id` queued
  behind an approval did the same damage as the reject; and an approval that lost to a reject or
  delete answered 500 (a TypeError on the empty update result; the transaction rolled back).
- **Triage:** it ISSUES (an ICV is consumed and a GL entry posts), and it HID the result (both racing
  requests reported success).

**How it closed (parts (a) and (b), invoices only).** Owner-authorised 2026-10-17: G08 remediation
only. Keep the lock order (company sequence, then the document); re-check after the sequence lock;
make deletion conditional on the invoice's status. The scoped behaviour change: the second of two
concurrent acts on one invoice answers 409 instead of succeeding, for the invoice approve, reject and
delete endpoints only.

- **Issuance** (`invoices.approvable.ts`): `issueInvoice` re-reads the invoice after
  `lockCompanySequence`, and refuses with 409 unless it is still unissued (`draft` or `submitted`,
  no hash).
- **The issuing update** (`markIssued`, `invoices.repository.ts`) applies only while the invoice is
  unissued. An empty result means a delete committed after the re-read, and answers 409.
- **Removal:** reject and `DELETE /invoices/:id` go through `removeUnissued`, which deletes only while
  the invoice is unissued, inside the DELETE statement itself. Reject accepts `draft` or `submitted`;
  DELETE accepts `draft` only.
- **No new lock.** The generic engine, the bill, journal-entry and payroll adapters, migrations and
  OpenAPI are unchanged.
- **What the loser now gets:** a second approval, "This invoice is already approved." (for a non-zero
  invoice it used to be the misleading `concurrent_conflict`); a reject or delete that lost, its
  sequential refusal; an approval that lost to a removal, "This invoice was rejected or deleted while
  it was being approved — nothing was issued." Sequential behaviour is unchanged.
- **As implemented:** "draft status" was read as unissued, so reject keeps working from the queue.
  The conditional issuing update goes slightly beyond the instruction: the re-read alone leaves a
  window, where mutation M2 showed a 500.

**Tests.**

- `phase18-s1b-g08-approval-race.test.ts`: the Batch 4B proof, byte-identical. It failed on
  `f480a569` and passes unchanged on the fix.
- `g08-invoice-approval-race.test.ts` (9): controls; the race losers compared with the sequential
  refusals; DELETE behind an approval; both directions of approve against reject or delete; unforced
  rounds. 7 of 9 failed on unfixed `main`.
- **Mutation:** removing the re-read, the empty-update refusal or the delete condition, or both the
  re-read and the update condition, each turns its matching tests red.

**Merged** on 2026-10-17 at 19:16:50Z, by the owner account: PR #198 (`af87b3aa` the fix,
`2f351105` the tests), merge commit `04f77e4debe4d8759302f8a364d23292e06d229b`. The merged tree is
identical to the PR head's.

**CI.** The PR's run (39056764551) and the run on the merge commit (39061773553) concluded
**success** on all five checks. On the merge commit:

- `secrets`, `typecheck` and `build`;
- `test`: API 248/248 files, 2,449 passed and 4 skipped, with the proof 4/4 and the regression file
  9/9; DB 58; zatca-tlv 10; web 131;
- `e2e (browser)`: 558 passed.

**Still open: G08 is PARTIAL.** None of these is authorised by the G08 batch; each needs its own
proof and authorisation:

- **(c), an edit racing the approval.** Issuance still stamps the totals, hash input and GL entry
  from the row loaded before the lock; the re-read checks state only. Unconfirmed: code reading.
- Further G08 residual risks (R1–R6) are tracked in the Phase 18 decision register.

**Record:** owner decision register DR-49 (`docs/phase-18-owner-decision-register-2026-10-09.md`,
untracked at the time of writing).

State: PARTIAL. Parts (a) and (b) are CLOSED for invoices; the residuals above are OPEN. *(2026-10-20:
the engine-wide compare-and-set landed as PR #202 — the next entry. Residual (c) is unchanged by it.)*

## G08 PR A — THE APPROVAL ENGINE'S COMPARE-AND-SET, ENGINE-WIDE — FIXED (Phase 18, PR #202)

**What it was.** The same check-then-act shape as the entry above, in the generic approval engine
rather than in one adapter: every hook acted on a document without a condition on the state the
engine had just checked. With #198 only the invoice approve, reject and delete endpoints were
conditional. A submit or send-back queued behind an invoice approval could still set an issued
invoice back to `draft` or `submitted`; a reject or delete queued behind an approval could still
remove a posted bill's or a journal entry's row; a payroll run could be approved twice. Reproduced
on `main` `ab9e0cb5` with forced interleavings: 50 of the 63 proof and regression tests were red
before the fix.

**How it closed.** Owner-authorised as PR A of the G08 remediation (the scoped statement of
2026-10-18); merged 2026-10-20.

- **Engine:** every hook receives the state the engine checked. An adapter that opts in
  (`compareAndSet: true`) writes only from that state, throws `TransitionNotApplied` when its write
  matched nothing, and the engine answers **409** from the record as it now is (gone, the sequential
  refusal, or "changed while it was being approved"). The request rolls back whole.
- **Invoices:** submit and send-back conditional on still unissued; issuance and reject conditional
  on the exact state checked.
- **Bills:** submit, send-back, reject and DELETE conditional; the posting's status write conditional
  on the checked state; supplier advance documents re-read their state under the payment lock.
- **Journal entries:** approve, reject and DELETE conditional on draft.
- **Payroll:** claim-first; submit, send-back and reject conditional.
- **No new lock, no migration, no OpenAPI change;** sequential behaviour is unchanged. The four other
  adapters stay as they were, named by a ratchet test that may only shrink.

**Test-only follow-up, in the same PR.** The four invoice race files detected "my second act has
queued" by counting lock waiters across the whole database, so under file parallelism another file's
race satisfied the check early and the queue order flipped (the product's answer was correct in every
run; the race asked for was not the one that ran). `helpers/g08rRace.ts` now counts waiters only
inside the holder's own wait tree (`pg_blocking_pids`); the four files use it, with race order and
every assertion unchanged, and a planted test (`g08r-lock-waiters-scope.test.ts`) proves a foreign
session's matching waiter is seen by the database-wide count and not by the scoped one.

**Tests.** 63 proof and regression tests across the engine, invoices, bills, journal entries and
payroll (commit `045c2fc5`), the fix (`91f5a0f2`, 22 of 22 mutations killed), the detector
(`27f34b0f`). Locally, at the PR head on an isolated PostgreSQL 16.15 database: the API suite 258
files, 2,486 passed, 32 skipped, 0 failed; DB 58; ZATCA TLV 10; web 131; typecheck and build;
gitleaks over the full history. The browser suite was not run locally and was verified by CI only.

**Merged** on 2026-10-20 at 15:27:58Z, by the owner account: PR #202, merge commit
`ba5c453ccf85ba8f2f52f6e0589bac70785a43a5` (parents `ab9e0cb5` and `27f34b0f`). The diff on `main`
is byte-identical to the PR's: 29 files, all under `apps/api/src`.

**CI.** The PR's run (39437509416) and the run on the merge commit (39448656010) concluded
**success** on all five checks. On the merge commit: `secrets`, `typecheck`, `build`; `test` (API
258 files, DB 10, ZATCA TLV 1, web 16, all passed); `e2e (browser)` 558 passed.

**Still open.** Residual (c) above, and the remaining G08 residuals, are tracked in the Phase 18
decision register. One test-reliability observation from the verification (a single reporting-plan
assertion that failed once and passed on every re-run, cause unproven) is tracked there too.

**Record:** owner decision register §10.9–§10.11 (`docs/phase-18-owner-decision-register-2026-10-09.md`,
untracked at the time of writing); evidence folder `2026-10-20-pr-a-verification` with its SHA-256
manifest.

State: CLOSED for the engine-wide compare-and-set; G08 as a whole stays PARTIAL (see the entry above).

## C7 and C8: answered 2026-11-06

C7 (inbound retention) and C8 (PDPL) left the CLAUDE.md §5 advisor table when their
answers arrived. The answers, their sources and the branches taken are in
[`advisor-questions.md`](../product/advisor-questions.md), Blocks A and B. What they
turned into is open and stays in §5: the retention register, deletion after retention,
controller or processor, official identity documents, and read-only permissions. Nothing
was built by the answers; B3's deletable staging and the archive's class distinction
are now required before inbound captures can be destroyed.

## A ZERO-RATED, EXEMPT OR OUT-OF-SCOPE INVOICE LINE CANNOT CARRY ITS REASON — CLOSED 2026-11-22 (with BR-KSA-49)

**Found** 2026-11-21, by BR-KSA-49's live verification pass run over real HTTP (standing rule 3): the invoice API's
line input had no `taxExemptionReasonCode` or text, so the request validator dropped them, and the invoice form could
not state a line's VAT category at all. An onboarded company was refused at issuance for every Z/E/O line
(`line_exemption_reason_missing`, the assembler); one not onboarded issued the line without its reason. Every earlier
test built the line through the service, below the layer that dropped it. Recorded in CLAUDE.md §5 (rank 2) until this
closed it.

**Closed:** ZATCA's reason list, once, in `@workspace/shared` `vatExemptionReasons` (XML Implementation Standard v1.2,
§11.2.4, pp. 32–33, English and Arabic as printed); the contract carries the code and text on every line and returns
them; a code must be on the list and belong to its line's category (422, named); a coded reason stores ZATCA's text,
VATEX-SA-OOS the taxpayer's; approval refuses a Z/E/O line without its reason, for every company, before the ICV; the
invoice form states each line's category and chooses the reason from the list in the reader's language
(`@workspace/shared` `invoiceFormLines.ts`, whose request builder the live ZATCA pass uses). Not covered: a quotation
converted into an invoice carries no reason (its lines have none) — the invoice's approval then names the missing one.

## READ-ONLY ROLES: FIELD- AND EXPORT-LEVEL PERMISSIONS (P5) — CLOSED BY PHASE 19B (2026-11-29)

Status (2026-11-29): built, awaiting the owner's acceptance of 19B. Current state authority: CLAUDE.md §2.

The advisor-package row "Read-only roles — field- and export-level permissions (P5)" left CLAUDE.md §5 in the commit
that recorded 19B's status. What closed it: field classes on every response with each role's grants (19.20), default
deny ON (an unclassified field is withheld from every non-admin and a test-lane 500), and the export act decided per
dataset with the same withholding in CSV and PDF (19.15, 19.21) — PRs #366–#406. Policies:
`docs/product/phase-19b-reporting-policies.md`. The decision record and the exit report live in the owner's evidence
folder (`2026-11-17-phase19-research/`).

## PAYROLL IGNORED THE END DATE — CLOSED IN PART 2026-11-23 (owner item 3)

**Found** 2026-11-22 by the S2a pre-removal review's probe (19B): a run took every `active` employee and nobody else,
so a leaver still marked active was paid a full month and GOSI every month, one marked `inactive` lost the final
part-month silently, and deleting an employee with a payroll line surfaced the foreign key as a 500. Recorded in
CLAUDE.md §5 (rank 2).

**Closed (owner's rule, 2026-11-23):** a run never pays an employee whose end date is before its month, whatever their
status, and names an active one (`ended_before_period`); an end date inside the month, the first and last day included,
is named (`ends_in_period`) and not paid, whatever the status; a run that would pay nobody is refused by name
(`payroll_nobody_payable`); deleting an employee on any run is a 409 in both languages (`employee_on_payroll_run`,
`nextStep: mark_inactive`). GO-12's leaving-month GOSI by days stays in code, tested at its functions, unused by a run.
**Still open (CLAUDE.md §5 rank 2):** how a final part-month is paid — the accountant, advisor Block N.
