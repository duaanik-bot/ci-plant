# GST portal link Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** General Accounting talks to the GST portal, the IRP and the e-way bill system through a GSP — today through a local stand-in,
later through Quicko — with logins per GSTIN, a request log, and the GST returns flows on GA's screens.

**Architecture:** A provider interface (`server/src/ga-gsp/`) with a deterministic local stand-in and a Quicko placeholder; a link core
(`server/src/ga-gst-link.js`) that holds the book's mode, the logins (secrets sealed with `GA_GSP_TOKEN_KEY`), and records every
call (made outside any transaction) in `ga_gst_requests`; operations built on the GST data GA already prepares
(`server/src/ga-compliance-gst.js`); screens in Compliance › Connectors and Compliance › GST returns.

**Tech Stack:** Express + Postgres (embedded locally), React 18 + Tailwind, node:test (pure) and `GA_PG=1` suites (real Postgres).

**Spec:** `docs/superpowers/specs/2026-11-21-ga-gst-portal-link-design.md` (read it whole: the "Settled after the design check"
section binds every task).

## Global Constraints

- No `git commit`, push or deploy (project CLAUDE.md); leave everything on disk.
- GA house rules: integer paise; `YYYY-MM-DD` text dates; routes `r.<verb>('/general-accounting/…'` at column 0, `gaRequire` before
  any read, `catch (e) { next(gaMapDbError(e)); }`; new tables: `book_id`, RLS on with no policies, privileges revoked from
  `anon`/`authenticated`, the guarded realtime ping, registered in db.js `init()`, `client/src/lib/general-accounting/tables.js`,
  the migration pins and wiring pins; a route that mints a number goes on `client/src/lib/writeOnce.js` MINTING_POSTS (mint-routes test).
- Client: no `Object.hasOwn`, no `.at(`, storage via `lib/safeStorage.js`, server via `api.js` (it toasts every non-OK answer
  whose code is not in HANDLED_CODES).
- A provider call never runs inside a database transaction (production's pool has one client). Calls go out, then one transaction
  records the request, the result and the audit row.
- Nothing reaches a real portal unless the book's mode is `live` (admin, typed confirmation, audited) and `GA_GSP_PROVIDER`'s module
  is ready with its variables set. Test and sandbox results are labelled TEST and never confirm a filing.
- Fictional data only in tests and demo (invented GSTINs with valid check digits via `gaGstinCheckChar`).

## Review Focus

1. A test-mode action touching a real record: a test 2B pull superseding a real import, a test IMS push marking decisions sent, a test
   IRN filling the live slot, a test filing changing a compliance item. Expected: none of these ever happens.
2. A slow or failing provider while the pool's single client is held: the call must be outside any transaction; a failure records a
   `failed` request and changes nothing else.
3. The same send twice (double click, two tabs): the idempotency key answers what the first did; no second IRN, ARN or e-way bill.
4. A live-mode attempt with a variable missing or the Quicko module not ready: refused plainly, nothing sent, nothing recorded as sent.
5. Secrets: no password, token or key ever in an API answer, a log line, the audit row or the database unsealed.

---

### Task 1: The link foundation — data, providers, logins, request log

**Files:**
- Create: `supabase/migrations/20261121120000_ga_gst_link.sql`, `server/src/ga-gsp/index.js`, `server/src/ga-gsp/standin.js`,
  `server/src/ga-gsp/quicko.js`, `server/src/ga-gst-link.js`, `server/src/routes/ga-gst-link.js`
- Modify: `server/src/db.js` (register the migration), `server/src/app.js` (mount the router), `client/src/lib/general-accounting/tables.js`,
  `client/src/lib/general-accounting/compliance.js` (GA_CONNECTORS `gsp` env names: `GA_GSP_PROVIDER`, `GA_GSP_BASE_URL`,
  `GA_GSP_API_KEY`, `GA_GSP_API_SECRET`, `GA_GSP_TOKEN_KEY`; the IRP and e-way bill rows say they go through the GSP),
  `server/src/ga-compliance.js` (`gaConnectorsView`: the three rows show the link's mode and the logins' state), test pins
- Test: `server/src/ga-gst-link.test.js` (pure: stand-in, modes, sealing), `server/src/ga-pg-gst-link.test.js` (GA_PG)

**Interfaces (produced, used by Tasks 2–4):**
- Tables: `ga_gst_logins(book_id, gstin, system 'gst'|'irp'|'ewb', mode 'test'|'sandbox'|'live', username, secret_enc, token_enc,
  token_expires_at, status 'connected'|'expired'|'disconnected', connected_by_id/by/at, disconnected_by_id/by/at, created_*)`, one
  connected per (book, gstin, system, mode); `ga_gst_requests(book_id, gstin, system, operation, subject, mode, provider,
  idempotency_key UNIQUE per book, status 'sent'|'accepted'|'rejected'|'failed', reference, summary jsonb, error, error_code,
  made_by_id/by, created_at, finished_at)`; `ga_einvoices(book_id, voucher_id, mode, irn, ack_no, ack_date, signed_qr,
  signed_invoice, status 'active'|'cancelled', cancel_reason, cancelled_at, request_id, created_*)` one active per (voucher, mode);
  `ga_ewaybills(book_id, voucher_id, mode, ewb_no, ewb_date, valid_upto, transport jsonb, status 'active'|'cancelled', cancel_reason,
  cancelled_at, request_id, created_*)` one active per (voucher, mode); `ga_ims_actions` + `pushed_at`, `pushed_request_id`;
  `ga_gstr2b_imports` + `origin 'file'|'portal'|'portal_test'` (a `portal_test` import never supersedes, never feeds the match).
- `ga-gsp/index.js`: `gaGspProvider(mode, env = process.env) -> provider`; `gaGspReady(env) -> { provider, ready, missing: [names] }`.
- Provider interface (every method async, `ctx = { mode, gstin, login }`): `requestOtp`, `verifyOtp -> { token, expires_at }`,
  `gstr1Save`, `returnStatus`, `requestEvcOtp`, `fileReturn -> { arn }`, `gstr3bSave`, `liabilityStatus`, `gstr2bGet`, `imsGet`,
  `imsSave`, `irnGenerate`, `irnCancel`, `irnGet`, `ewbGenerate`, `ewbExtend`, `ewbCancel`, `ewbUpdateVehicle`; errors as
  `GspError { code, message, portal_code?, retry? }`. The stand-in's fixed test OTP: `GA_STANDIN_OTP = '575757'`.
- `ga-gst-link.js`: `gaLinkView(q, bookId, grant)`, `gaSetLinkMode(qc, oc, bookId, { mode, confirm }, actor, { env })`,
  `gaRequestGstOtp(bookId, { gstin, username }, actor)`, `gaVerifyGstOtp(bookId, { gstin, username, otp }, actor)`,
  `gaConnectPortalUser(bookId, { gstin, system, username, password }, actor)`, `gaDisconnectLogin(bookId, loginId, actor)`,
  `gaLinkCall(bookId, { system, operation, gstin, subject, idempotencyKey, input }, actor, run) -> { request, result }` (the one
  path every operation uses: provider call outside a transaction, then record + audit in one), `gaLinkRequests(q, bookId, { page })`,
  `gaSealSecret(text)`, `gaOpenSecret(sealed)` (AES-256-GCM, `GA_GSP_TOKEN_KEY`, 64 hex).

- [ ] Write failing pure tests: the stand-in's OTP, references, ARN, the IRN with a TEST marker (≠ the real IRN algorithm's), e-way bill
  validity (one day per 200 km), cancel windows (24 h), refusals; `gaGspReady` reporting missing variables; seal/open round trip and
  refusal without a key. Run: `cd server && node --test src/ga-gst-link.test.js` → FAIL.
- [ ] Write failing pg tests: the migration's tables, constraints, RLS and revokes; connecting a GST login in test mode by OTP; a wrong
  OTP refused; IRP/e-way bill logins sealed at rest (the column never holds the password); `gaLinkCall` records `accepted` and
  `failed` requests and answers a repeated idempotency key with the first result; `live` refused without the variables or without the
  confirmation; mode changes audited; no secret in any answer. Run: `env -u DATABASE_URL GA_PG=1 node --test --test-concurrency=1
  src/ga-pg-gst-link.test.js` → FAIL.
- [ ] Implement; both suites PASS; then `npm test`, the GA_PG suites, `npm run build -w client`, `node scripts/build-baseline.mjs --check`.

### Task 2: The returns flows — GSTR-1, GSTR-3B, 2B, IMS

**Files:** Modify `server/src/ga-gst-link.js` (or create `server/src/ga-gst-returns.js`), `server/src/ga-compliance-gst.js`
(`gaDocNoOf` for the document number; `gaGstr1aData` counts `filed_confirmed`), `client/src/lib/general-accounting/compliance.js`
(`gaGstr3bJson`; the JSON builders use `gaDocNoOf`), `server/src/routes/ga-gst-link.js`. Test: pure + pg files of Task 1 (new tests).

**Interfaces (consumes Task 1):** `gaLinkCall`, the provider interface, the tables. **Produces:** `gaGstr1Send(bookId, { period }, actor)`,
`gaGstr1File(bookId, { period, evc_otp }, actor)`, `gaReturnEvcOtp(bookId, { form, period }, actor)`, `gaGstr3bSend`,
`gaGstr3bFile`, `gaGstr2bPull(bookId, { period }, actor)`, `gaImsPull(bookId, { from, to }, actor)`, `gaImsPush(bookId, actor)`,
and their routes under `/general-accounting/books/:bookId/gst-link/...`.

- [ ] Failing tests, then implementation, for: the document number rule (ERP and imported vouchers report `reference`); a first send
  and a re-send that deletes a document reversed since; filing in `test` leaves the compliance item untouched and answers TEST; filing
  in `live` (pg test with a configured fake provider) sets `filed_confirmed` by `gsp` with the ARN; 3B file refused while the
  stand-in's set-off is pending, with the plain sentence; a test 2B pull stored as `portal_test`, never superseding; a test IMS push
  never marks decisions sent; GSTR-1A lists changes after a `filed_confirmed` filing. Then the full verification of Task 1.

### Task 3: The screens — the link panel and the GST returns buttons

**Files:** Create `client/src/components/general-accounting/compliance/GstLinkPanel.jsx` (+ a pure `client/src/lib/general-accounting/gstLink.js`
for labels, statuses and the TEST badge rules); modify `ConnectorsTab.jsx` (the panel on the GSP row), `GstTab.jsx` (Send to portal,
status, File with OTP on GSTR-1 and 3B; Pull on 2B; Pull and Send on IMS), `server/src/ga-shell.test.js` or a new client test file
(the source-level checks GA's tests use).

- [ ] Failing tests (pure helpers; source checks: TEST badge wherever a result shows in test/sandbox, the OTP dialog, the live
  confirmation text, no secret field ever echoed), then the screens; then the full verification; then the browser: connect CI's GSTIN
  in test mode, send GSTR-1, file it with the test OTP (TEST result, item unchanged), pull 2B (shown apart), push IMS.

### Task 4: IRN and e-way bill operations (server and stand-in) — screens wait for the owner's answer

**Files:** `server/src/ga-gst-link.js` (or `ga-gst-docs.js`), routes, tests. **Produces:** `gaIrnGenerate(bookId, { voucher_id, details? })`,
`gaIrnCancel`, `gaIrnGet`, `gaEwbGenerate(bookId, { voucher_id, transport })`, `gaEwbExtend`, `gaEwbCancel`, `gaEwbUpdateVehicle`.

- [ ] Failing tests then implementation: refused while `to_fill` has gaps (with what is missing); one active per voucher and mode; a
  duplicate answered with the existing IRN; cancel windows; test rows never in the live slot. No screen until the owner answers the
  design's open question 2.

### Task 5: Demo and the final check

- [ ] `ga-dev.mjs`: the demo book in `test` mode, CI's GSTIN connected through the stand-in, one GSTR-1 sent (not filed).
- [ ] Rebuild the local preview, re-set the demo password, walk the screens, fresh whole-branch review, fix Important findings.
