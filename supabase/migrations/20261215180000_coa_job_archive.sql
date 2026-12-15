-- COA MAKER — "Move to register" (owner, 15 Dec 2026): once a job is done, a person clears it off the "Make COAs from
-- invoices" panel so the panel is free for the next run. Nothing is deleted: the job, its invoices, its COA PDFs and
-- the Drive files all stay, and the COAs are already in coa_register (the run files them there). A filed job leaves
-- the panel's list and is seen again under "Filed jobs".
--
--   archived_at / archived_by   when and by whom the job was filed; NULL = still on the panel.
--
-- Two nullable columns on coa_jobs, nothing else. Replayed by db.js init(): idempotent.
set local lock_timeout = '1s';

ALTER TABLE coa_jobs ADD COLUMN IF NOT EXISTS archived_at timestamptz;
ALTER TABLE coa_jobs ADD COLUMN IF NOT EXISTS archived_by text;
