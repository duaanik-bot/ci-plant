# GST portal link — returns, e-invoice and e-way bills through a GSP (design, 2026-11-21)

Anik, 11-21: build the "Not connected" connections, the GST portal first; GSP: **Quicko**; and, on learning that Quicko shares its
API reference only after onboarding (an ISO 27001 audit of the ASP within 90 days of going live, an onboarding fee, per-call charges,
a yearly fee): **"Yes, build it now"** — build everything around the portal against a local stand-in, and write the thin Quicko
layer when Quicko's documents and sandbox keys arrive.

## Why

General Accounting is to hold the complete books and do the statutory work itself — under one roof, with full control and an audit
trail, beyond what Tally's subscription allows. Today GA prepares GSTR-1, GSTR-3B, the 2B match, IMS decisions, the IRP JSON and the
e-way bill JSON, and a person carries files to the portals. This build makes GA talk to the GST systems through a GSP, so preparing,
sending, filing (with the authorised signatory's OTP), pulling 2B and IMS, and getting IRNs and e-way bills happen from GA's screens.

## Goals

- **One link layer** for the three GST systems behind one GSP: the GST common portal (returns, 2B, IMS), the IRP (IRN) and the
  e-way bill system.
- **A local stand-in provider** that answers like the portals (OTPs, references, ARNs, IRNs, e-way bill numbers, their errors and
  time windows), so every flow works end to end in test mode today, with no network.
- **The provider seam** for Quicko: one module implementing the same interface, written once Quicko's documents arrive.
- **Flows:** GSTR-1 send (save to the portal), status, file with EVC; GSTR-3B send and file with EVC; GSTR-2B pull into the
  existing 2B import and match; IMS pull and push of the decisions GA records; IRN generate, cancel, fetch for posted sales,
  credit and debit notes; e-way bill generate, extend, cancel, update vehicle for posted sales.
- **Consent and credentials per GSTIN:** the GST portal session by OTP; the IRP and e-way bill API users (a username and
  password the taxpayer makes on those portals for the GSP).
- **Every call logged, every write audited, every send idempotent.**

## Non-goals (this build)

- The Quicko module's real calls (needs Quicko's API reference and keys).
- Printing the IRN's QR on the ERP's invoice and generating e-way bills from the ERP's Dispatch screen: invoices are printed and
  goods dispatched in the ERP, outside GA (a follow-up the owner decides; GA's link exposes the operations the ERP would call).
- DSC signing (EVC with the OTP only), GSTR-9 / GSTR-4 filing, any scheduled or automatic sending, TRACES, bank feeds, mail.

## Anti-goals (a failure even if it works)

- **A test result that looks real.** Test and sandbox results carry a TEST badge everywhere they show (screens, the voucher, the
  log), never mark a compliance item `filed_confirmed`, and a test IRN or e-way bill can never be taken for a valid one.
- **A live call nobody switched on.** Nothing reaches a real portal unless the book's mode is `live` — set by an admin with a
  typed confirmation, audited — and the provider's keys are present in the server's environment.
- **Secrets in code or in plain text.** Provider keys only in environment variables; GST portal usernames stored as they are;
  passwords and session tokens encrypted at rest with a key from the environment (`GA_GSP_TOKEN_KEY`), as the ERP keeps Gmail
  tokens (`GMAIL_TOKEN_KEY`). The server reports whether a variable is set, never its value.
- **A silent send.** Every send is a person's action from a screen; nothing runs on a schedule.

## Constraints

- GA's house rules: integer paise; dates `YYYY-MM-DD` text; routes written `r.<verb>('/general-accounting/…'` at column 0, each
  asking `gaRequire` before it reads, ending `next(gaMapDbError(e))`; new tables with `book_id`, RLS on with no policies, privileges
  revoked from `anon`/`authenticated`, the guarded realtime ping, registered for GA's table lists and wiring pins; a route that
  mints a number goes on `writeOnce.js` MINTING_POSTS; client code without `Object.hasOwn`/`.at(`, storage via `safeStorage.js`,
  server via `api.js` (which toasts every non-OK answer whose code it doesn't list).
- Production runs on Vercel with a one-client Postgres pool: no parallel heavy reads; a provider call is made **outside** any
  database transaction (a slow portal must never hold the pool's only client).
- Project rules: no commit, no push, no deploy; local preview only.
- Rights (caps.js): preparing, sending and filing returns, 2B and IMS — `compliance` (accountant, owner, advisor); IRN and e-way
  bill actions — `enter`; the mode and logins' removal — `admin`. The OTP itself goes to the authorised signatory's registered mobile:
  it is the control on filing.

## Approaches (chosen in the conversation)

1. **Build now against a local stand-in; write the Quicko module when its documents arrive** — picked by Anik (11-21). Everything a
   GSP doesn't decide gets built and tested now; switching GSPs later changes one module.
2. Wait for Quicko's documents — nothing to reshape, but nothing moves for weeks.
3. Compare GSPs first because of Quicko's ISO 27001 audit — quotes before code.

## The design

### Modes (per book; ga_connectors row `gsp`, `settings.mode`)

`off` (default: no link actions offered) · `test` (the stand-in; no network) · `sandbox` (the configured provider's sandbox) ·
`live` (the configured provider's production). The same mode covers the IRP and the e-way bill system (one GSP); the connectors
view shows the three rows with it. `live` sets `ga_connectors.status = 'configured'` for `gsp` (and the IRP and e-way bill rows), the
condition the existing trigger asks before a filing becomes `filed_confirmed`; leaving `live` sets it back. `sandbox` and `live` are
offered only when `GA_GSP_PROVIDER` names a provider whose module is ready and its variables are set.

### Providers

`server/src/ga-gsp/index.js` resolves the book's provider from its mode: `test` → the stand-in; `sandbox`/`live` → the module named by
`GA_GSP_PROVIDER` (`quicko`). Every provider implements the same async interface; each call takes `{ mode, gstin, login }` plus its
own input, and answers plain data or throws a `GspError { code, message, portal_code?, retry? }`:

- GST portal: `requestOtp`, `verifyOtp` (→ a session token and its expiry), `gstr1Save(payload)` (→ a reference),
  `returnStatus(reference)`, `gstr1Summary`, `requestEvcOtp(form, period, pan)`, `fileReturn(form, period, summary, evcOtp)`
  (→ ARN), `gstr3bSave(payload)`, `gstr2bGet(period)` (→ the 2B in the portal's JSON), `imsGet(filters)`, `imsSave(actions)`.
- IRP: `irnGenerate(einvoiceJson)` (→ IRN, ack number and date, signed invoice, signed QR), `irnCancel(irn, reasonCode, remark)`,
  `irnGet(irn)`.
- e-way bill: `ewbGenerate(json)` (→ number, date, valid until), `ewbExtend`, `ewbCancel(number, reasonCode, remark)`,
  `ewbUpdateVehicle`.

**The stand-in** (`ga-gsp/standin.js`) is deterministic and local: a fixed test OTP shown on screen in test mode; references and
ARNs derived from the GSTIN, form and period; an IRN computed the way the IRP computes it (SHA-256 of the supplier GSTIN, financial
year, document type and number); e-way bill numbers from a counter; the portals' main refusals (a malformed GSTIN, a session expired,
a duplicate IRN — answered with the existing one, an IRN or e-way bill cancelled after 24 hours, a return filed twice) and validity
by distance (one day per 200 km, the e-way bill rule) so the screens meet them. Its 2B is built from the book's own purchases (as if
the suppliers filed them) with one or two differences, so the match shows something to act on.

**Quicko** (`ga-gsp/quicko.js`): the interface, every call throwing `GSP_NOT_READY` ("Quicko's API reference arrives with
onboarding"), and the environment variables it will need. Nothing else until the documents arrive.

### Data (one migration)

- `ga_gst_logins` — per book, GSTIN and system (`gst`, `irp`, `ewb`): the username, the encrypted password (IRP/e-way bill) or
  session token (GST portal) and its expiry, status (`connected`, `expired`, `disconnected`), mode it was made in, who connected it
  and when.
- `ga_gst_requests` — every call: system, operation, subject (period / voucher / e-way bill number), mode, provider, an idempotency
  key for writes, status (`sent`, `accepted`, `rejected`, `failed`), the portal's reference (ARN, IRN, e-way bill number), the
  answer's non-secret summary, the error, who and when. Rows are never deleted.
- `ga_einvoices` — per voucher: IRN, ack number and date, signed QR and invoice, status (`active`, `cancelled`), cancel reason, mode.
  One active per voucher.
- `ga_ewaybills` — per voucher: number, date, valid until, transport (mode, distance, vehicle, transporter id and name, document),
  status (`active`, `cancelled`, `expired`), mode. One active per voucher.
- `ga_ims_actions` gains when an action was last sent to the portal and by which request.

### Operations (server, `ga-gst-link.js`)

Each reads what GA already builds (gaGstr1Data/gaGstr1Json, gaGstr3bData with a new pure `gaGstr3bJson` beside gaGstr1Json,
gaEinvoiceData/gaIrpJson with its `to_fill` list, gaEwbData/gaEwbJson), calls the provider **outside** a transaction, then records
the request and the result in one transaction (with the audit row). A send repeated with the same idempotency key answers what the
first did.

- GSTR-1: send (save), status, file (request EVC OTP → file with it → ARN). In `live`, the compliance item for the period becomes
  `filed_confirmed` by `gsp` with the ARN; in `test`/`sandbox` it stays where it is and the screen says "Test filing — nothing filed".
- GSTR-3B: send, file — the same.
- GSTR-2B: pull → an import through the existing `gaImport2b` (file name "GST portal" or "GST portal (test)").
- IMS: pull (shown, with the existing "record an action"); push the recorded actions not yet sent.
- IRN: generate for a posted sales/credit/debit note (refused while `to_fill` has gaps, or while an active IRN exists), cancel
  (within the portal's 24 hours), fetch.
- e-way bill: generate for a posted sale (transport details asked for), extend, cancel, update the vehicle.

### Screens

- **Compliance › Connectors:** the GST link panel — mode (with what each means; `live` behind a typed confirmation), whether each
  variable is set, and per GSTIN the three logins: connect (the OTP dialog for the GST portal; username and password for the IRP and
  e-way bill), disconnect, expiry. An activity list of `ga_gst_requests`.
- **Compliance › GST returns:** on GSTR-1 and GSTR-3B, Send to portal, the status, File with OTP; on GSTR-2B, Pull from portal; on
  IMS, Pull and Send actions. Each shows the TEST badge in test and sandbox.
- **The voucher's drawer** (posted sales, credit and debit notes): an "e-Invoice and e-way bill" section — Get IRN / Cancel IRN with
  the IRN, ack and QR text; Generate e-way bill (transport form) / Extend / Cancel / Update vehicle.

### Demo (local preview)

The demo book in `test` mode with CI's GSTIN connected through the stand-in, one GSTR-1 sent (not filed), one test IRN on a demo
invoice — so every screen has something to show.

## Left to the builder

Layout and wording within GA's style; the stand-in's internals beyond the behaviours named; indexes; how the activity list pages;
the exact encryption (AES-256-GCM with a random IV, as the ERP's Gmail token store does, is the expectation).

## Settled after the design check (11-21, the builder's calls)

- **The number sent is the number on the invoice as issued.** For vouchers the ERP or an import made, their `reference` (the ERP's or
  Tally's invoice number); for invoices made in GA, the voucher number (`gaDocNoOf`). The existing GSTR-1, IRP and e-way bill JSON
  and GSTR-1's documents-issued table follow the same rule — a fix to what they send today.
- **GA's link is the one place IRNs and e-way bills are made**; the ERP follow-up prints GA's IRN and QR, never makes its own.
- **Test results are kept apart.** Every row the link writes carries its mode. "One active IRN / e-way bill per voucher" and "one
  connected login" are per mode. A test or sandbox 2B pull is stored as a test import (origin `portal_test`) that never supersedes a
  real import and is shown apart from the match. A test IMS push never marks a decision as sent. A test IRN is derived with a TEST
  marker, so it can never equal the real IRN of the same invoice. Switching mode keeps the test rows, labelled. Test mode is allowed
  on any book (a CA may rehearse) and is always labelled.
- **GSTR-1 re-sends send what changed.** GA keeps what it sent for each period (in `ga_gst_requests`); a re-send sends the changes,
  with deletions for documents no longer in the books (the stand-in merges and deletes as the portal does). After GA files in `live`,
  later changes to the period join the GSTR-1A list like a filing recorded outside (`gaGstr1aData` counts `filed_confirmed` too).
  Sending GSTR-1A or amendment tables is not in this build: the list is shown and they are filed on the portal.
- **HSN quantities** go from item quantities where GA has them, else 0 with the existing warning; a send is never refused for it.
- **Logins:** `compliance` connects and disconnects (the OTP reaches the authorised signatory's mobile); `admin` changes the mode
  and removes any login.
- **Monthly filing** in this build; QRMP (IFF, quarterly 3B, PMT-06) if the owner's answer asks for it.
- **GSTR-3B:** GA sends the 3B and files it once the portal shows the liability set off. The set-off and the tax payment stay on the
  portal in this build (the stand-in models "set-off pending"; File with OTP says so) — pending the owner's answer.

## Open (the owner's) — asked 11-21

1. Turnover above ₹5 crore (e-invoicing applies), and monthly or quarterly (QRMP) filing.
2. Where IRNs and e-way bills are made: in the ERP's invoice and Dispatch screens — where the invoice is printed and goods leave;
   items and quantities from the ERP's invoice lines, the buyer's address from the party (the builder's pick) — or in GA's voucher
   screen. Until answered, the link gets the IRN and e-way bill operations (server and stand-in) and no screen.
3. GSTR-3B set-off and tax payment: on the portal for now (the builder's pick) or in GA, with its own approval step (it spends the
   business's money).

## Owner's answer read 11-21 (to open question 2)

Anik asked (11-21) for General Accounting's own invoicing and procurement, independent of the ERP's transactions and using the ERP's
masters. Read as the answer to question 2: IRNs and e-way bills are made from GA's own invoice. The link's IRN and e-way bill
operations are built (server only); their buttons come with GA's invoicing. Questions 1 and 3 stay open (monthly and the portal's
set-off are the defaults built).

## Before live — the Quicko module's acceptance list (from the build and its final review, 11-21)

Nothing below is reachable today: test mode's stand-in answers at once, and live cannot be switched on until the Quicko module is
written and its variables set. Each must be done, with a test, before a book goes live.

1. **A claimed request that never gets its answer** (the process dies, the GSP is late, Vercel's 30 s): put a deadline on the call
   under the function's limit and record it `failed` (retry); answer a stale `sent` row as "not known — check the portal" instead of
   busy; keep the ARN a "return already filed" refusal carries, and the e-way bill number a duplicate refusal carries, as the IRN's
   2150 is kept.
2. **GSTN's save is asynchronous** (P / PE / ER): move GSTR-1's "what was sent" forward only on a processed status (or warn at filing
   unless it is), and compare the portal's summary with the last send, table by table, before filing. Let the stand-in sometimes answer
   ER or IP so the tests meet it.
3. **GSTR-3B on the real portal:** an offset return is frozen (a save is refused), not reset — reword the Send-again confirmation and
   warn before re-sending a 3B last seen set off; send tables 5, 5.1 and 4D(1); file with the portal's summary.
4. **Whole tables:** confirm whether GSTN upserts B2CS / AT / TXPD / HSN rows by key; if it does, delete the rows that left the books.
5. **Exports:** the IRP's BuyerDtls Pin 999999, Stcd and Pos 96 and its ExpDtls; GSTR-1 6A's shipping bills (GA holds none yet).
6. **A call with no live session** is refused locally before it is claimed (a billed call in live otherwise).
7. **An empty live 2B pull** never silently supersedes a real import.
8. **The stand-in's memory** moves into the database before GA is deployed anywhere with more than one server instance.
9. Field shapes to check against Quicko's documents: `doc_det.doc_typ`, cdnur `pos` / `itm_det`, CDNR `inv_typ` for SEZ notes, HSN
   `uqc` for services, the e-way bill body's `userGstin` and `cessNonAdvol`.
