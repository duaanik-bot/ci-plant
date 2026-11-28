-- GENERAL ACCOUNTING — the GST portal link (design docs/superpowers/specs/2026-11-21-ga-gst-portal-link-design.md, plan Task 1): the
-- request log, the logins per GSTIN, e-invoices and e-way bills, and what the returns flows mark on the tables they already use.
--
--   ga_gst_requests   every call General Accounting makes to the GST portal, the IRP or the e-way bill system through the book's
--                     provider (the local stand-in in test mode, the configured GSP in sandbox and live): which call, for which
--                     GSTIN and subject (a period, a voucher, an e-way bill number), in which mode, by whom, its idempotency key,
--                     what was sent and what came back (both without their secrets), and how it ended — sent (claimed, no answer
--                     yet), accepted, rejected (the system refused) or failed (no answer). Never deleted, and its answer is written
--                     once (ga_gst_request_guard).
--   ga_gst_logins     per book, GSTIN, system ('gst' the GST portal, 'irp', 'ewb') and mode: the login the link holds — the GST
--                     portal's session by OTP, the IRP's and the e-way bill system's API user. A password and a session are kept
--                     only sealed (AES-256-GCM with the server's GA_GSP_TOKEN_KEY, server/src/ga-gst-link.js gaSealSecret), and a
--                     test-mode login only the stand-in's own 'test:' session and never a password: ga_gst_logins_sealed refuses
--                     anything else, so no secret ever sits in a column unsealed. One connected per (book, GSTIN, system, mode).
--   ga_einvoices      a voucher's IRN, its acknowledgement and the signed QR and invoice; one active per voucher and mode
--   ga_ewaybills      a voucher's e-way bill: number, date, the last day it is valid (it lapses at that day's midnight, IST), the
--                     transport; one active per voucher and mode
-- and, on the tables the returns flows already use:
--   ga_ims_actions.pushed_at, pushed_request_id   when an action was last sent to the portal, and by which request: only ever an
--                                                 accepted live push (ga_ims_pushed_guard), so a test push never marks it sent
--   ga_gstr2b_imports.origin, request_id          'file' (a download brought in by hand, every import so far), 'portal' (pulled
--                                                 live) or 'portal_test' (pulled in test or sandbox: never supersedes, never feeds
--                                                 the match), and the pull it came from: the origin is its request's
--                                                 (ga_gstr2b_origin_guard)
--
-- Test results are kept apart from real ones (the design's "Settled after the design check"). Every row the link writes carries its
-- mode; the one-connected and one-active rules are per mode; and a row's mode is its request's: each row that a request made points
-- at it through (request_id, mode) as well as (request_id, book_id), so a test IRN, e-way bill or login can never stand in a live
-- slot. Leaving a mode keeps its rows, labelled by it.
--
-- The conventions are the core migration's (20261120120000_general_accounting_core.sql): INTEGER identities, book_id on every row,
-- dates 'YYYY-MM-DD' TEXT with the format CHECK, who did a thing a bare users.id (*_by_id) and the name as it was (*_by), created_* on
-- every row, a row kept in its own book by a composite foreign key onto its parent's (id, book_id). Nothing here holds money (the
-- amounts are the vouchers'). Three new hard stops, each raising SQLSTATE P0001 with a GA_ code in DETAIL as the core's do:
--   ga_gst_request_guard     a request is never deleted; a 'sent' row takes its answer once, and nothing it asked is rewritten
--   ga_ims_pushed_guard      an IMS action is marked sent only by an accepted live push of its own book (GA_TEST_APART)
--   ga_gstr2b_origin_guard   a GSTR-2B import's origin is its request's: a file none, a portal pull a live one, a test pull a test or
--                            sandbox one, each of its own book and period (GA_TEST_APART)
-- and the request log refuses TRUNCATE (ga_no_truncate, the core's function). Row-level security is on for every new table, with no
-- policies, and every privilege is revoked from Supabase's anon and authenticated roles where they exist; each new table carries the
-- guarded realtime ping (as 20261120130000_ga_extensions.sql does). Nothing here points at an ERP table. The tables are listed in
-- client/src/lib/general-accounting/tables.js GA_SLICE_TABLES.
--
-- NOT applied to any remote database: local preview only until Anik says so.
--
-- Mirrored locally by server/src/db.js init(), which replays it after the earlier General Accounting migrations — so it must stay
-- idempotent: CREATE … IF NOT EXISTS, ADD COLUMN IF NOT EXISTS, CREATE OR REPLACE for the functions and the triggers.
--
-- LOCKS: the new columns of ga_ims_actions and ga_gstr2b_imports, and the triggers on them, take those tables' locks for a moment;
-- the new tables lock only the tables they reference (ga_books, ga_vouchers, ga_gst_requests), for the length of the CREATE.
set local lock_timeout = '1s';

-- ─── The request log ─────────────────────────────────────────────────────────────────────────────────────────────────────────────

CREATE TABLE IF NOT EXISTS ga_gst_requests (
  id INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  book_id INTEGER NOT NULL REFERENCES ga_books(id),
  gstin TEXT NOT NULL CHECK (gstin ~ '^[0-9]{2}[0-9A-Z]{13}$'),
  system TEXT NOT NULL CHECK (system IN ('gst', 'irp', 'ewb')),
  operation TEXT NOT NULL CHECK (operation ~ '^[a-z][A-Za-z0-9]{1,40}$'),     -- the provider's call: gstr1Save, irnGenerate, …
  subject TEXT CHECK (length(subject) <= 200),                               -- a period, a voucher, an e-way bill number, a username
  mode TEXT NOT NULL CHECK (mode IN ('test', 'sandbox', 'live')),
  provider TEXT NOT NULL CHECK (provider ~ '^[a-z][a-z0-9_]{1,30}$'),       -- 'standin' in test mode; the GSP's name otherwise
  login_id INTEGER,                                                          -- the ga_gst_logins row the call used, bare (it may be replaced)
  idempotency_key TEXT CHECK (idempotency_key ~ '^[A-Za-z0-9][A-Za-z0-9_.:-]{7,99}$'),
  status TEXT NOT NULL CHECK (status IN ('sent', 'accepted', 'rejected', 'failed')),
  reference TEXT CHECK (length(reference) <= 100),                           -- the system's: a reference, an ARN, an IRN, an e-way bill number
  payload JSONB,                                                             -- what was sent, without its secrets
  summary JSONB,                                                             -- what came back, without its secrets
  error TEXT CHECK (length(error) <= 1000),
  error_code TEXT CHECK (error_code ~ '^[A-Z][A-Z0-9_]{1,60}$'),
  portal_code TEXT CHECK (length(portal_code) <= 40),
  made_by_id INTEGER,
  made_by TEXT,
  created_by_id INTEGER,
  created_by TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  finished_at TIMESTAMPTZ,
  UNIQUE (book_id, idempotency_key),         -- a send's key, once per book: the same send twice is answered with what the first did
  UNIQUE (id, book_id),                      -- the target of the *_request_book_fk keys
  UNIQUE (id, mode),                         -- the target of the *_request_mode_fk keys
  CONSTRAINT ga_gst_requests_finished CHECK ((status = 'sent') = (finished_at IS NULL)),
  CONSTRAINT ga_gst_requests_refusal_coded CHECK (status NOT IN ('rejected', 'failed') OR error_code IS NOT NULL)
);
CREATE INDEX IF NOT EXISTS idx_ga_gst_requests_book_id ON ga_gst_requests (book_id, id);
CREATE INDEX IF NOT EXISTS idx_ga_gst_requests_subject ON ga_gst_requests (book_id, system, operation, subject);

-- ─── The logins ──────────────────────────────────────────────────────────────────────────────────────────────────────────────────

CREATE TABLE IF NOT EXISTS ga_gst_logins (
  id INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  book_id INTEGER NOT NULL REFERENCES ga_books(id),
  gstin TEXT NOT NULL CHECK (gstin ~ '^[0-9]{2}[0-9A-Z]{13}$'),
  system TEXT NOT NULL CHECK (system IN ('gst', 'irp', 'ewb')),
  mode TEXT NOT NULL CHECK (mode IN ('test', 'sandbox', 'live')),
  username TEXT NOT NULL CHECK (btrim(username) <> '' AND length(username) <= 100),   -- kept as it is: a username is no secret
  secret_enc TEXT,                           -- the IRP's or e-way bill system's API password, sealed; never in test mode, never for 'gst'
  token_enc TEXT,                            -- the session the system gave: sealed in sandbox and live, the stand-in's 'test:' one in test
  token_expires_at TIMESTAMPTZ,
  status TEXT NOT NULL DEFAULT 'connected' CHECK (status IN ('connected', 'expired', 'disconnected')),
  request_id INTEGER NOT NULL,               -- the call that made it
  connected_by_id INTEGER,
  connected_by TEXT,
  connected_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  disconnected_by_id INTEGER,
  disconnected_by TEXT,
  disconnected_at TIMESTAMPTZ,
  created_by_id INTEGER,
  created_by TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  -- What a login may hold, mode by mode: in test mode no password and only the stand-in's own session; otherwise only sealed values
  -- (the shape gaSealSecret writes: v1.<iv>.<tag>.<body>, each base64). A password or a session in plain text is refused here.
  CONSTRAINT ga_gst_logins_sealed CHECK (
    (mode = 'test' AND secret_enc IS NULL AND (token_enc IS NULL OR token_enc ~ '^test:'))
    OR (mode <> 'test'
        AND (secret_enc IS NULL OR secret_enc ~ '^v1\.[A-Za-z0-9+/=]+\.[A-Za-z0-9+/=]+\.[A-Za-z0-9+/=]+$')
        AND (token_enc IS NULL OR token_enc ~ '^v1\.[A-Za-z0-9+/=]+\.[A-Za-z0-9+/=]+\.[A-Za-z0-9+/=]+$'))),
  CONSTRAINT ga_gst_logins_gst_has_no_password CHECK (system <> 'gst' OR secret_enc IS NULL),   -- the GST portal's is a session by OTP
  CONSTRAINT ga_gst_logins_connected_has_session CHECK (status <> 'connected' OR token_enc IS NOT NULL),
  CONSTRAINT ga_gst_logins_disconnected_holds_nothing CHECK (status <> 'disconnected'
    OR (secret_enc IS NULL AND token_enc IS NULL AND disconnected_at IS NOT NULL)),
  CONSTRAINT ga_gst_logins_request_book_fk FOREIGN KEY (request_id, book_id) REFERENCES ga_gst_requests (id, book_id),
  CONSTRAINT ga_gst_logins_request_mode_fk FOREIGN KEY (request_id, mode) REFERENCES ga_gst_requests (id, mode)
);
CREATE UNIQUE INDEX IF NOT EXISTS ga_gst_logins_one_connected ON ga_gst_logins (book_id, gstin, system, mode) WHERE status = 'connected';
CREATE INDEX IF NOT EXISTS idx_fk_ga_gst_logins_book_id ON ga_gst_logins (book_id, gstin, system, mode, id);
CREATE INDEX IF NOT EXISTS idx_fk_ga_gst_logins_request ON ga_gst_logins (request_id, book_id);

-- ─── e-Invoices ──────────────────────────────────────────────────────────────────────────────────────────────────────────────────

CREATE TABLE IF NOT EXISTS ga_einvoices (
  id INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  book_id INTEGER NOT NULL REFERENCES ga_books(id),
  voucher_id INTEGER NOT NULL,
  mode TEXT NOT NULL CHECK (mode IN ('test', 'sandbox', 'live')),
  irn TEXT NOT NULL CHECK (irn ~ '^[0-9a-f]{64}$'),
  ack_no TEXT CHECK (ack_no ~ '^[0-9]{1,20}$'),
  ack_date TEXT CHECK (ack_date ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'),
  ack_at TIMESTAMPTZ,                        -- the moment of the acknowledgement: the IRP's 24 hours to cancel run from it
  signed_qr TEXT,
  signed_invoice TEXT,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'cancelled')),
  cancel_reason TEXT CHECK (length(cancel_reason) <= 200),
  cancelled_at TIMESTAMPTZ,
  cancelled_by_id INTEGER,
  cancelled_by TEXT,
  request_id INTEGER NOT NULL,               -- the call that got it
  created_by_id INTEGER,
  created_by TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT ga_einvoices_cancel_shape CHECK ((status = 'cancelled') = (cancelled_at IS NOT NULL)),
  CONSTRAINT ga_einvoices_voucher_book_fk FOREIGN KEY (voucher_id, book_id) REFERENCES ga_vouchers (id, book_id),
  CONSTRAINT ga_einvoices_request_book_fk FOREIGN KEY (request_id, book_id) REFERENCES ga_gst_requests (id, book_id),
  CONSTRAINT ga_einvoices_request_mode_fk FOREIGN KEY (request_id, mode) REFERENCES ga_gst_requests (id, mode)
);
CREATE UNIQUE INDEX IF NOT EXISTS ga_einvoices_one_active ON ga_einvoices (voucher_id, mode) WHERE status = 'active';
CREATE UNIQUE INDEX IF NOT EXISTS ga_einvoices_irn_key ON ga_einvoices (book_id, mode, irn);
CREATE INDEX IF NOT EXISTS idx_fk_ga_einvoices_voucher ON ga_einvoices (voucher_id, book_id);
CREATE INDEX IF NOT EXISTS idx_fk_ga_einvoices_request ON ga_einvoices (request_id, book_id);

-- ─── e-Way bills ─────────────────────────────────────────────────────────────────────────────────────────────────────────────────

CREATE TABLE IF NOT EXISTS ga_ewaybills (
  id INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  book_id INTEGER NOT NULL REFERENCES ga_books(id),
  voucher_id INTEGER NOT NULL,
  mode TEXT NOT NULL CHECK (mode IN ('test', 'sandbox', 'live')),
  ewb_no TEXT NOT NULL CHECK (ewb_no ~ '^[0-9]{12}$'),
  ewb_date TEXT CHECK (ewb_date ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'),
  ewb_at TIMESTAMPTZ,                        -- the moment it was made: the 24 hours to cancel run from it
  valid_upto TEXT CHECK (valid_upto ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'),     -- the last day it is valid: it lapses at that day's midnight (IST)
  transport JSONB NOT NULL DEFAULT '{}'::jsonb CONSTRAINT ga_ewaybills_transport_object CHECK (jsonb_typeof(transport) = 'object'),
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'cancelled', 'expired')),
  cancel_reason TEXT CHECK (length(cancel_reason) <= 200),
  cancelled_at TIMESTAMPTZ,
  cancelled_by_id INTEGER,
  cancelled_by TEXT,
  request_id INTEGER NOT NULL,               -- the call that made it
  updated_by_id INTEGER,                     -- the last extension or change of vehicle
  updated_by TEXT,
  updated_at TIMESTAMPTZ,
  created_by_id INTEGER,
  created_by TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT ga_ewaybills_cancel_shape CHECK ((status = 'cancelled') = (cancelled_at IS NOT NULL)),
  CONSTRAINT ga_ewaybills_voucher_book_fk FOREIGN KEY (voucher_id, book_id) REFERENCES ga_vouchers (id, book_id),
  CONSTRAINT ga_ewaybills_request_book_fk FOREIGN KEY (request_id, book_id) REFERENCES ga_gst_requests (id, book_id),
  CONSTRAINT ga_ewaybills_request_mode_fk FOREIGN KEY (request_id, mode) REFERENCES ga_gst_requests (id, mode)
);
CREATE UNIQUE INDEX IF NOT EXISTS ga_ewaybills_one_active ON ga_ewaybills (voucher_id, mode) WHERE status = 'active';
CREATE UNIQUE INDEX IF NOT EXISTS ga_ewaybills_no_key ON ga_ewaybills (book_id, mode, ewb_no);
CREATE INDEX IF NOT EXISTS idx_fk_ga_ewaybills_voucher ON ga_ewaybills (voucher_id, book_id);
CREATE INDEX IF NOT EXISTS idx_fk_ga_ewaybills_request ON ga_ewaybills (request_id, book_id);

-- ─── What the returns flows mark on the tables they already use ──────────────────────────────────────────────────────────────────

ALTER TABLE ga_ims_actions ADD COLUMN IF NOT EXISTS pushed_at TIMESTAMPTZ;
ALTER TABLE ga_ims_actions ADD COLUMN IF NOT EXISTS pushed_request_id INTEGER REFERENCES ga_gst_requests(id);
CREATE INDEX IF NOT EXISTS idx_fk_ga_ims_actions_pushed_request_id ON ga_ims_actions (pushed_request_id);

ALTER TABLE ga_gstr2b_imports ADD COLUMN IF NOT EXISTS origin TEXT NOT NULL DEFAULT 'file' CHECK (origin IN ('file', 'portal', 'portal_test'));
ALTER TABLE ga_gstr2b_imports ADD COLUMN IF NOT EXISTS request_id INTEGER REFERENCES ga_gst_requests(id);
CREATE INDEX IF NOT EXISTS idx_fk_ga_gstr2b_imports_request_id ON ga_gstr2b_imports (request_id);

-- ─── Hard stop: the request log is kept as it happened ───────────────────────────────────────────────────────────────────────────
--
-- Runs with an empty search_path, as the core's functions do. A request is claimed 'sent' before anything leaves the machine, and
-- answered once (accepted, rejected or failed) with what came back: that one update passes, if it changes nothing of what was asked.
-- Every other change, and every delete, is refused.
create or replace function ga_gst_request_guard()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if tg_op = 'UPDATE' and old.status = 'sent' and new.status <> 'sent'
     and (to_jsonb(new) - array['status', 'reference', 'summary', 'error', 'error_code', 'portal_code', 'finished_at'])
       = (to_jsonb(old) - array['status', 'reference', 'summary', 'error', 'error_code', 'portal_code', 'finished_at']) then
    return new;
  end if;
  raise exception using
    message = 'The GST link''s request log is kept as it happened: a request is never deleted, and its answer is written once.',
    detail = 'GA_REQUEST_LOGGED',
    errcode = 'P0001';
end;
$$;

create or replace trigger ga_gst_request_guard before update or delete on ga_gst_requests
  for each row execute function ga_gst_request_guard();
create or replace trigger ga_no_truncate before truncate on ga_gst_requests
  for each statement execute function ga_no_truncate();

-- ─── Hard stop: an IMS action is marked sent only by a live push ─────────────────────────────────────────────────────────────────
--
-- Empty search_path, tables named with their schema. Looks only at a row whose push changes: recording an action (ga-compliance-gst.js
-- gaRecordIms) passes untouched.
create or replace function ga_ims_pushed_guard()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if new.pushed_request_id is not null
     and (tg_op = 'INSERT' or new.pushed_request_id is distinct from old.pushed_request_id) then
    if not exists (select 1 from public.ga_gst_requests r
                    where r.id = new.pushed_request_id and r.book_id = new.book_id and r.mode = 'live'
                      and r.operation = 'imsSave' and r.status = 'accepted') then
      raise exception using
        message = 'An IMS action is marked sent to the GST portal only by an accepted live push of its own book. A test or sandbox push never marks it.',
        detail = 'GA_TEST_APART',
        errcode = 'P0001';
    end if;
  end if;
  return new;
end;
$$;

create or replace trigger ga_ims_pushed_guard before insert or update on ga_ims_actions
  for each row execute function ga_ims_pushed_guard();

-- ─── Hard stop: a GSTR-2B import's origin is its request's ───────────────────────────────────────────────────────────────────────
--
-- Empty search_path, tables named with their schema. A file brought in by hand names no request; a pull names the accepted gstr2bGet
-- request of its own book and period that brought it — a live one for 'portal', a test or sandbox one for 'portal_test' — so a test pull
-- can never be filed as the portal's (which supersedes and feeds the match), nor a file pass for a pull. Looks only at a row whose origin
-- or request changes: superseding an import passes untouched.
create or replace function ga_gstr2b_origin_guard()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if tg_op = 'INSERT' or new.origin is distinct from old.origin or new.request_id is distinct from old.request_id then
    if (new.origin = 'file' and new.request_id is not null)
       or (new.origin <> 'file' and not exists (
             select 1 from public.ga_gst_requests r
              where r.id = new.request_id and r.book_id = new.book_id and r.operation = 'gstr2bGet' and r.status = 'accepted'
                and r.subject = new.period_key
                and ((new.origin = 'portal' and r.mode = 'live') or (new.origin = 'portal_test' and r.mode in ('test', 'sandbox'))))) then
      raise exception using
        message = 'A GSTR-2B import comes from a file brought in, or from the accepted pull of its own book and period: a live pull for the portal''s, a test or sandbox pull for a test one.',
        detail = 'GA_TEST_APART',
        errcode = 'P0001';
    end if;
  end if;
  return new;
end;
$$;

create or replace trigger ga_gstr2b_origin_guard before insert or update on ga_gstr2b_imports
  for each row execute function ga_gstr2b_origin_guard();

-- Row-level security, as the core migration: on, with no policies, and the Supabase API roles revoked where they exist
-- (a local database has neither).
alter table ga_gst_requests enable row level security;
alter table ga_gst_logins enable row level security;
alter table ga_einvoices enable row level security;
alter table ga_ewaybills enable row level security;
do $$
begin
  if exists (select 1 from pg_catalog.pg_roles where rolname = 'anon') then
    revoke all on table ga_gst_requests, ga_gst_logins, ga_einvoices, ga_ewaybills from anon;
  end if;
  if exists (select 1 from pg_catalog.pg_roles where rolname = 'authenticated') then
    revoke all on table ga_gst_requests, ga_gst_logins, ga_einvoices, ga_ewaybills from authenticated;
  end if;
end
$$;

-- Realtime: same guarded block as the core migration (and 20260918120000_fluence_realtime_ping.sql). ga_ims_actions and
-- ga_gstr2b_imports have theirs already.
do $$
declare
  target_table text;
begin
  if pg_catalog.to_regprocedure('public.ci_erp_realtime_ping()') is null then
    return;
  end if;
  foreach target_table in array array[
    'ga_gst_requests', 'ga_gst_logins', 'ga_einvoices', 'ga_ewaybills'
  ] loop
    execute pg_catalog.format(
      'create or replace trigger ci_erp_realtime_ping after insert or update or delete on public.%I for each row execute function public.ci_erp_realtime_ping()',
      target_table);
    execute pg_catalog.format(
      'create or replace trigger ci_erp_realtime_ping_truncate after truncate on public.%I for each statement execute function public.ci_erp_realtime_ping()',
      target_table);
  end loop;
end
$$;
