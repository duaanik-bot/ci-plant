-- HR & PAYROLL: one person sent back out of a submitted or approved month (owner's request, 2026-12-16).
--
-- "If we want to send it back, we should be able to send only one particular person back, not the whole list … my
-- accounts also … I, MD, will get the notification: earlier this was in the field, now this change has been made …
-- whether I approve it or not."
--
--   hr.line_changes   one row per send-back of one person in one month:
--     status 'open'       sent back; their inputs can be corrected, their payment approval is undone
--            'pending'    corrected and worked out again; waiting for an HR admin (the MD) to approve or reject
--            'approved'   the correction stands (the payment approval it had is given back)
--            'rejected'   the inputs are put back as they were
--            'cancelled'  nothing was changed, or the whole month was sent back to draft
--     before / after      the person's run_inputs before the first correction and now; changes = field → {from, to}
--     pay_before / after  their pay before and now
--     undone              the payment approvals taken back by it (theirs, and a main account's it moved)
-- At most one live (open or pending) row per person per month.
--
-- Idempotent and lock-free on a replay: the catalogue is read first. Nothing is dropped or rewritten.
set local lock_timeout = '1s';

do $$
begin
  if to_regclass('hr.line_changes') is null then
    create table hr.line_changes (
      id            integer generated always as identity primary key,
      run_id        integer not null references hr.runs (id) on delete cascade,
      person_id     integer not null references hr.people (id) on delete cascade,
      status        text not null default 'open'
                    check (status in ('open', 'pending', 'approved', 'rejected', 'cancelled')),
      reason        text not null,
      opened_by     integer,
      opened_at     timestamptz not null default now(),
      before        jsonb not null,
      after         jsonb,
      changes       jsonb not null default '{}'::jsonb,
      pay_before    jsonb,
      pay_after     jsonb,
      undone        jsonb not null default '[]'::jsonb,
      change_reason text,
      changed_by    integer,
      changed_at    timestamptz,
      decided_by    integer,
      decided_at    timestamptz,
      decision_note text
    );
    create unique index line_changes_live_uq on hr.line_changes (run_id, person_id) where status in ('open', 'pending');
    create index line_changes_status_idx on hr.line_changes (status, id);
    create index line_changes_person_idx on hr.line_changes (person_id);
    alter table hr.line_changes enable row level security;
    -- As every hr table: nothing for PUBLIC or Supabase's API roles (done once, so a replay changes nothing).
    revoke all on hr.line_changes from public;
    revoke all on sequence hr.line_changes_id_seq from public;
    if exists (select 1 from pg_catalog.pg_roles where rolname = 'anon') then
      revoke all on hr.line_changes from anon;
      revoke all on sequence hr.line_changes_id_seq from anon;
    end if;
    if exists (select 1 from pg_catalog.pg_roles where rolname = 'authenticated') then
      revoke all on hr.line_changes from authenticated;
      revoke all on sequence hr.line_changes_id_seq from authenticated;
    end if;
  end if;
end
$$;
