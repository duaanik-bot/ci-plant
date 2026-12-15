-- COA MAKER — staff upload Tally sales invoices in CI Plant and press Make COAs; Claude makes the Certificates of
-- Analysis in the cloud, exactly as the coa-colour-impressions skill makes them (owner, 15 Dec 2026: staff will no
-- longer have Claude accounts of their own). CI Plant only takes the invoices, starts the run, shows its progress and
-- hands the finished PDFs back. It never makes a COA itself.
--
--   coa_jobs          one row per press of Make COAs: who, its status and progress (the run writes them through
--                     routes/coa-robot.js), the run's one-time pass (sha256 only), the Drive folders, the ready mail.
--   coa_job_invoices  the invoice PDFs as uploaded, kept so the run can fetch them, and where they went in Drive.
--   coa_job_coas      the COA PDFs the run made for the job — the ZIP and the one-by-one downloads read these.
--
-- NOT YET APPLIED to colour-impressions-prod: it needs the owner's go-ahead (a named migration `coa_maker`).
-- No foreign key leaves these tables, as with the COA register. Replayed by db.js init(): idempotent.
set local lock_timeout = '1s';

CREATE TABLE IF NOT EXISTS coa_jobs (
  id               integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  status           text NOT NULL DEFAULT 'uploading'
                   CHECK (status IN ('uploading', 'queued', 'working', 'done', 'failed', 'cancelled')),
  progress         text,
  progress_pct     integer NOT NULL DEFAULT 0 CHECK (progress_pct BETWEEN 0 AND 100),
  queued_by        integer,
  queued_by_name   text,
  created_at       timestamptz NOT NULL DEFAULT now(),
  queued_at        timestamptz,
  claimed_at       timestamptz,
  claimed_by       text,
  -- the run's last word (claim, progress, a COA filed): a run silent for two hours is taken as dead
  last_seen_at     timestamptz,
  finished_at      timestamptz,
  -- the start: 'waiting' (not started yet), 'turn' (waits for the run before it), 'cloud', 'failed', 'not_linked'
  fire_status      text,
  fire_error       text,
  fired_at         timestamptz,
  session_url      text,
  pass_sha256      text,
  pass_until       timestamptz,
  -- what the run reports: [{ invoice, url }] — one COA folder per invoice
  folders          jsonb NOT NULL DEFAULT '[]'::jsonb,
  summary          text,
  error            text,
  -- the "COAs are ready" mail: 'none', 'waiting', 'sending', 'sent', 'failed', 'gave_up'
  mail_status      text NOT NULL DEFAULT 'none',
  mail_to          text,
  mail_error       text,
  mail_tries       integer NOT NULL DEFAULT 0,
  mail_claimed_at  timestamptz,
  mailed_at        timestamptz,
  mail_message_id  text,
  cancelled_by     text
);
CREATE INDEX IF NOT EXISTS coa_jobs_status ON coa_jobs (status, id);

CREATE TABLE IF NOT EXISTS coa_job_invoices (
  id             integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  job_id         integer NOT NULL REFERENCES coa_jobs(id) ON DELETE CASCADE,
  file_name      text NOT NULL,
  bytes          bytea NOT NULL,
  size_bytes     integer NOT NULL,
  sha256         text NOT NULL,
  drive_file_id  text,
  drive_error    text,
  created_at     timestamptz NOT NULL DEFAULT now(),
  UNIQUE (job_id, sha256)
);
ALTER TABLE coa_job_invoices ALTER COLUMN bytes SET STORAGE EXTERNAL;

CREATE TABLE IF NOT EXISTS coa_job_coas (
  job_id         integer NOT NULL REFERENCES coa_jobs(id) ON DELETE CASCADE,
  coa_no         text NOT NULL,
  file_name      text NOT NULL,
  invoice_no     text,
  product        text,
  bytes          bytea NOT NULL,
  size_bytes     integer NOT NULL,
  sha256         text NOT NULL,
  drive_file_id  text,
  created_at     timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (job_id, coa_no)
);
ALTER TABLE coa_job_coas ALTER COLUMN bytes SET STORAGE EXTERNAL;

-- Same lock-down as the other private tables: the server connects as owner.
ALTER TABLE coa_jobs ENABLE ROW LEVEL SECURITY;
ALTER TABLE coa_job_invoices ENABLE ROW LEVEL SECURITY;
ALTER TABLE coa_job_coas ENABLE ROW LEVEL SECURITY;
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
    REVOKE ALL ON coa_jobs, coa_job_invoices, coa_job_coas FROM anon, authenticated;
  END IF;
END $$;

-- The progress bar moves on its own: the jobs announce their changes on the realtime feed like every table a screen
-- reads (20261017120000_coa_register.sql). Guarded: a database without the realtime function skips it.
do $$
declare
  target_table text;
begin
  if pg_catalog.to_regprocedure('public.ci_erp_realtime_ping()') is null then
    return;
  end if;
  foreach target_table in array array['coa_jobs', 'coa_job_coas'] loop
    execute pg_catalog.format(
      'create or replace trigger ci_erp_realtime_ping after insert or update or delete on public.%I for each row execute function public.ci_erp_realtime_ping()',
      target_table);
    execute pg_catalog.format(
      'create or replace trigger ci_erp_realtime_ping_truncate after truncate on public.%I for each statement execute function public.ci_erp_realtime_ping()',
      target_table);
  end loop;
end
$$;
