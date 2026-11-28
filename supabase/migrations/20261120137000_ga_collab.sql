-- GENERAL ACCOUNTING — Collaboration and access (S7a, design 2026-11-20 §8.7; master design rows A "stakeholders", B32, B63, C4):
-- grants with the nine roles, scope, expiry and title; comments, tasks, documents and history on any record; My work.
--
-- This slice's own migration. The Foundation (20261120130000_ga_extensions.sql) already made everything this slice keeps its data
-- in — ga_access's scope, expires_on and title; ga_comments (append-only, ga_comment_guard), ga_tasks, ga_documents and ga_links —
-- so this file adds no table and no column. It adds what the slice's reads and its two promises need:
--
--   indexes            My work (comments by their author, tasks by who gave them, compliance items by their owner), the book's
--                      documents newest first
--   ga_link_guard      a hard stop: a document attached to a POSTED voucher stays attached (posted entries are immutable, and the
--                      evidence behind one is part of it), and a link is never moved to another record or document — it is taken off
--                      and attached again, each audited by the app
--   ga_document_guard  a hard stop: a document's file, once kept, is never replaced — its bytes, size and SHA-256 stay as they were
--                      uploaded (an audit-grade copy); a new file is a new document. It fires only on an UPDATE that names one of
--                      those columns, so a change of status or notes (the inbox's) never reads the file at all.
-- Each raises SQLSTATE P0001 with a GA_ code in DETAIL, as the core's hard stops do (ga-errors.js gaMapDbError turns it into a 409).
-- The app refuses the same things first, in its own words (ga-collab.js); the database is the last stop.
--
-- No table is added here, so nothing is reported for GA_EXT_TABLES, and there is no realtime block of its own (every table this
-- slice writes already carries the Foundation's).
--
-- NOT applied to any remote database: local preview only until Anik says so.
--
-- Mirrored locally by server/src/db.js init(), which replays it after 20261120130000_ga_extensions.sql and the slices
-- before it — so it must stay idempotent: CREATE INDEX IF NOT EXISTS, CREATE OR REPLACE FUNCTION, CREATE OR REPLACE TRIGGER.
--
-- LOCKS: each index takes its table's SHARE lock while it builds (these tables are small); a trigger takes its table's SHARE ROW
-- EXCLUSIVE lock for a moment.
set local lock_timeout = '1s';

-- ─── Indexes for the reads of My work and the documents list ──────────────────────────────────────────────

CREATE INDEX IF NOT EXISTS idx_ga_comments_author ON ga_comments (author_id, book_id);
CREATE INDEX IF NOT EXISTS idx_ga_comments_book_record ON ga_comments (book_id, entity, entity_id, id);
CREATE INDEX IF NOT EXISTS idx_ga_tasks_created_by ON ga_tasks (created_by_id, status);
CREATE INDEX IF NOT EXISTS idx_ga_documents_book_uploaded ON ga_documents (book_id, uploaded_at);
CREATE INDEX IF NOT EXISTS idx_ga_collab_compliance_owner ON ga_compliance_items (owner_user_id, status);

-- ─── ga_link_guard: what is attached to a posted voucher stays; a link is never moved ──────────────────────

create or replace function ga_link_guard()
returns trigger
language plpgsql
set search_path = ''
as $$
declare
  shown text;
begin
  if tg_op = 'UPDATE' and (new.document_id is distinct from old.document_id or new.entity is distinct from old.entity
      or new.entity_id is distinct from old.entity_id or new.book_id is distinct from old.book_id) then
    raise exception using
      message = 'A document''s link to a record is never moved: take the document off and attach it again.',
      detail = 'GA_LINK_MOVE',
      errcode = 'P0001';
  end if;
  if old.entity = 'voucher' then
    select coalesce(v.number, '#' || v.id::text) into shown
      from public.ga_vouchers v
     where v.id = old.entity_id and v.status = 'posted';
    if found then
      raise exception using
        message = pg_catalog.format('Voucher %s is posted. The documents attached to it stay with it.', shown),
        detail = 'GA_POSTED_IMMUTABLE',
        errcode = 'P0001';
    end if;
  end if;
  if tg_op = 'DELETE' then
    return old;
  end if;
  return new;
end;
$$;

create or replace trigger ga_link_guard before update or delete on ga_links
  for each row execute function ga_link_guard();

-- ─── ga_document_guard: a kept file is never replaced ─────────────────────────────────────────────────────

create or replace function ga_document_guard()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if old.content is not null and (new.content is distinct from old.content or new.sha256 is distinct from old.sha256
      or new.size_bytes is distinct from old.size_bytes) then
    raise exception using
      message = 'A document''s file is kept as it was uploaded. Upload the new file as a new document.',
      detail = 'GA_DOCUMENT_FIXED',
      errcode = 'P0001';
  end if;
  return new;
end;
$$;

create or replace trigger ga_document_guard before update of content, sha256, size_bytes on ga_documents
  for each row execute function ga_document_guard();
