// ─── One person sent back out of a submitted or approved month (owner's request 2026-12-16) ─────────────────
// "If we want to send it back, we should be able to send only one particular person back, not the whole list."
//
//   sendBackLine     opens the person: their payment approval is undone, so nothing is paid on figures being corrected.
//                    The month, and everyone else in it, stays exactly as it is.
//   saveReopened     a correction of their inputs: only their line (with its main / sub-accounts, whose pay moves
//                    together) is worked out again under the month's frozen policy. From an HR admin (the MD) it stands at
//                    once; from anyone else it is 'pending' and every HR admin is told, with before → after in the bell.
//   decideLineChange the MD's answer. Approve: it stands, and the payment approvals it took back are given again.
//                    Reject: the inputs go back to what they were, the line is worked out again, and the approvals
//                    are given again when the pay is what it was.
//   cancelSendBack   an opened person with nothing changed is closed again as they were.
//
// While a row is open or pending the line cannot be approved for payment (routes/hr-payroll.js lines/approval), so it
// cannot be paid, and the month cannot be finalised (hr/runs.js). Sending the whole month back to draft closes it.
// All of it runs in the caller's transaction, after the run's row is locked. Everything is in hr.audit_log.
import { hrAudit } from './audit.js';
import { levelAtLeast } from './access.js';
import { applyWithImpact, familyOf, recalcRun } from './runs.js';
import { notify } from '../helpers.js';

export const LIVE = ['open', 'pending'];
const REOPENABLE = new Set(['submitted', 'approved']);
const MONEY = ['gross', 'advance_given', 'advance_recovery', 'loan_recovery', 'net', 'payable'];
const MONEY_SQL = MONEY.map((c) => `l.${c}::text AS ${c}`).join(', ');

const fail = (status, code, message, more = {}) => Object.assign(new Error(message), { status, body: { code, ...more } });
const label = (m) => new Date(`${m}-01T00:00:00Z`).toLocaleString('en-GB', { month: 'long', year: 'numeric', timeZone: 'UTC' });
const payOf = (l) => (l ? Object.fromEntries(MONEY.map((c) => [c, l[c]])) : null);
const samePay = (a, b) => (!a && !b) || Boolean(a && b && MONEY.every((c) => a[c] === b[c]));
const userId = (req) => Number(req.user?.id) || null;
const userName = (req) => (typeof req.user?.name === 'string' && req.user.name.trim()) || 'Someone';

// The MD's level: an HR admin decides, and an HR admin's own correction needs nobody's approval.
export const canDecide = (req) => levelAtLeast(req.hr?.level, 'admin');

export async function liveChange(qc, runId, personId) {
  const [row] = await qc(
    `SELECT * FROM hr.line_changes WHERE run_id = $1 AND person_id = $2 AND status IN ('open', 'pending') FOR UPDATE`,
    [runId, personId]);
  return row ?? null;
}

const linesOf = (qc, runId, ids) => qc(
  `SELECT l.id, l.person_id, l.approval_status, l.approved_by, l.approved_at, l.approval_note, l.payment_status, ${MONEY_SQL}
     FROM hr.run_lines l WHERE l.run_id = $1 AND l.person_id = ANY($2::int[]) ORDER BY l.person_id FOR UPDATE OF l`, [runId, ids]);

// Takes back a line's approval for payment and returns what is needed to give it again.
async function undoApproval(qc, req, run, line, pay, why) {
  await qc(
    `UPDATE hr.run_lines SET approval_status = 'unapproved', approved_by = NULL, approved_at = NULL, approval_note = $2
      WHERE id = $1`, [line.id, why.slice(0, 500)]);
  const was = { approved_by: line.approved_by, approved_at: line.approved_at, approval_note: line.approval_note };
  await hrAudit(qc, req, 'run_line', line.id, 'unapprove', {
    month: run.month, run_id: run.id, person_id: line.person_id, from: 'approved', to: 'unapproved', reason: why, via: 'person-send-back', was,
  });
  return { person_id: line.person_id, pay, ...was };
}

// Gives back the approvals a change took. `samePayOnly`: only where the pay is what was approved then (a rejected or
// cancelled change); else the decider is approving the new pay. Returns the people left unapproved.
async function giveBack(qc, req, run, undone, { samePayOnly, note }) {
  const left = [];
  const lines = new Map((await linesOf(qc, run.id, undone.map((u) => u.person_id))).map((l) => [l.person_id, l]));
  for (const u of undone) {
    const line = lines.get(u.person_id);
    if (!line || line.approval_status === 'approved') continue;
    if (line.payable === null || line.payable.startsWith('-') || (samePayOnly && !samePay(payOf(line), u.pay))) { left.push(u.person_id); continue; }
    await qc(
      `UPDATE hr.run_lines SET approval_status = 'approved', approved_by = $2, approved_at = $3, approval_note = $4 WHERE id = $1`,
      samePayOnly ? [line.id, u.approved_by, u.approved_at, u.approval_note] : [line.id, userId(req), new Date(), note]);
    await hrAudit(qc, req, 'run_line', line.id, 'approve', {
      month: run.month, run_id: run.id, person_id: u.person_id, from: 'unapproved', to: 'approved', reason: note,
      payable: line.payable, payment_status: line.payment_status, via: 'person-send-back',
    });
  }
  return left;
}

const nameOf = async (qc, id) => (await qc(`SELECT coalesce(nullif(btrim(display_name), ''), name) AS name FROM hr.people WHERE id = $1`, [id]))[0]?.name ?? `#${id}`;
const linkTo = (month, personId) => `/hr?tab=payroll&month=${month}&person=${personId}`;
const readBells = (qc, id) => qc(
  `SELECT to_regclass('public.notifications') IS NOT NULL AS ok`).then(([r]) => (r.ok
  ? qc(`UPDATE public.notifications SET read_at = now() WHERE ref_table = 'hr.line_changes' AND ref_id = $1 AND read_at IS NULL`, [id]) : null));

const audit = (qc, req, change, run, action, detail = {}) => hrAudit(qc, req, 'line_change', change.id, action, {
  month: run.month, run_id: run.id, person_id: change.person_id, run_status: run.status, ...detail,
});

// ── Send one person back ──
export async function sendBackLine(qc, req, { run, personId, before, reason }) {
  if (!REOPENABLE.has(run.status)) {
    throw fail(409, 'RUN_STATE', run.status === 'finalised'
      ? `${label(run.month)} is finalised: unlock the month first (that sends nobody back), then send back only this person`
      : `${label(run.month)} is a draft: this person can be changed as it is`);
  }
  const live = await liveChange(qc, run.id, personId);
  if (live) {
    throw fail(409, 'LINE_CHANGE_LIVE', live.status === 'open'
      ? 'This person is already sent back' : 'A change for this person is already waiting for approval');
  }
  const [line] = await linesOf(qc, run.id, [personId]);
  if (line?.payment_status === 'paid') {
    throw fail(409, 'LINE_PAID', `Already marked paid in ${label(run.month)}: mark the line unpaid before sending this person back`);
  }
  const pay = payOf(line);
  const undone = line?.approval_status === 'approved'
    ? [await undoApproval(qc, req, run, line, pay, `Sent back for correction: ${reason}`)] : [];
  const [change] = await qc(
    `INSERT INTO hr.line_changes (run_id, person_id, reason, opened_by, before, pay_before, undone)
     VALUES ($1, $2, $3, $4, $5::jsonb, $6::jsonb, $7::jsonb) RETURNING *`,
    [run.id, personId, reason, userId(req), JSON.stringify(before), JSON.stringify(pay), JSON.stringify(undone)]);
  await audit(qc, req, change, run, 'send_back', { reason });
  return change;
}

// ── Their inputs corrected ──
// write() stores the inputs. `changes` is against what they were when sent back, so several saves read as one change.
export async function saveReopened(qc, req, { run, change, after, changes, reason, write }) {
  const pid = change.person_id;
  if (!Object.keys(changes).length && change.status === 'open') throw fail(400, 'NO_CHANGE', 'Nothing is different: change a field, or cancel the send-back');
  const scope = await familyOf(qc, [pid]);
  const was = await linesOf(qc, run.id, scope);
  const own = was.find((l) => l.person_id === pid);
  if (own?.payment_status === 'on_hold' && after.include === false) {
    throw fail(409, 'LINE_ON_HOLD', 'This person is on hold: release the hold before leaving them out of the month');
  }
  await recompute(qc, req, run, pid, write, reason);

  const now = new Map((await linesOf(qc, run.id, scope)).map((l) => [l.person_id, l]));
  const undone = [...(change.undone ?? [])];
  for (const l of was) {
    const n = now.get(l.person_id);
    if (samePay(payOf(l), payOf(n))) continue;
    if (l.payment_status === 'paid') {
      throw fail(409, 'LINE_PAID', `${await nameOf(qc, l.person_id)}'s pay moves with this change and is already marked paid in `
        + `${label(run.month)}: mark that line unpaid first`, { person_ids: [l.person_id] });
    }
    if (l.approval_status !== 'approved' || !n) continue;
    const back = await undoApproval(qc, req, run, l, payOf(l), `Pay moved by a correction: ${reason}`);
    if (!undone.some((u) => u.person_id === l.person_id)) undone.push(back);
  }

  const mine = canDecide(req);
  if (!Object.keys(changes).length) {                          // typed back to what it was: nothing is left to approve
    await giveBack(qc, req, run, undone, { samePayOnly: true, note: 'Correction taken back: entries as they were' });
    const [closed] = await qc(
      `UPDATE hr.line_changes SET status = 'cancelled', decided_by = $2, decided_at = now(), decision_note = 'Put back as it was' WHERE id = $1 RETURNING *`,
      [change.id, userId(req)]);
    await audit(qc, req, closed, run, 'cancel', { reason });
    await readBells(qc, closed.id);
    return closed;
  }
  const [saved] = await qc(
    `UPDATE hr.line_changes SET status = 'pending', after = $2::jsonb, changes = $3::jsonb, pay_after = $4::jsonb, undone = $5::jsonb,
            change_reason = $6, changed_by = $7, changed_at = now() WHERE id = $1 RETURNING *`,
    [change.id, JSON.stringify(after), JSON.stringify(changes), JSON.stringify(payOf(now.get(pid))), JSON.stringify(undone), reason, userId(req)]);
  await audit(qc, req, saved, run, 'change', { reason, changes, pay_before: saved.pay_before, pay_after: saved.pay_after });
  await readBells(qc, saved.id);
  if (mine) return decide(qc, req, { run, change: saved, action: 'approve', note: reason });

  const admins = await qc(
    `SELECT a.user_id FROM hr.access a JOIN public.users u ON u.id = a.user_id WHERE a.level = 'admin' AND u.active = 1 ORDER BY a.user_id`);
  // No amount in the words: a phone shows them locked. The bell lists every field, before → after, with Approve / Reject.
  await notify(admins.map((a) => a.user_id), {
    kind: 'hr_line_change',
    title: `Payroll change to approve: ${await nameOf(qc, pid)}`,
    body: `${userName(req)} changed their ${label(run.month)} entries. Open the bell to see before and after, then approve or reject.`,
    link: linkTo(run.month, pid), refTable: 'hr.line_changes', refId: saved.id,
  }, qc);
  return saved;
}

// The person's line worked out again after write(), in this month and in later open months that read its balances.
async function recompute(qc, req, run, personId, write, remark) {
  await applyWithImpact(qc, req, { personIds: [personId], month: run.month, remark, what: 'Correcting one person', approved: true }, async () => {
    await write();
    await recalcRun(qc, run, { personIds: [personId], reopened: true });
  });
}

// ── The MD's answer ──
export async function decideLineChange(qc, req, { run, change, action, note = null, restore }) {
  if (!canDecide(req)) throw fail(403, 'HR_LEVEL', 'Only an HR admin (the MD) can approve or reject a payroll change');
  if (change.status !== 'pending') {
    throw fail(409, 'LINE_CHANGE_STATE', change.status === 'open' ? 'Nothing has been changed yet' : `This change is already ${change.status}`);
  }
  if (action === 'reject') await recompute(qc, req, run, change.person_id, restore, `Change rejected${note ? `: ${note}` : ''}`);
  return decide(qc, req, { run, change, action, note });
}

async function decide(qc, req, { run, change, action, note }) {
  const ok = action === 'approve';
  const left = await giveBack(qc, req, run, change.undone ?? [], {
    samePayOnly: !ok, note: ok ? `Change approved${note ? `: ${note}` : ''}`.slice(0, 500) : 'Change rejected: back as it was approved',
  });
  const [done] = await qc(
    `UPDATE hr.line_changes SET status = $2, decided_by = $3, decided_at = now(), decision_note = $4 WHERE id = $1 RETURNING *`,
    [change.id, ok ? 'approved' : 'rejected', userId(req), note]);
  await audit(qc, req, done, run, ok ? 'approve_change' : 'reject_change', { reason: note, changes: change.changes, left_unapproved: left });
  await readBells(qc, done.id);
  if (change.changed_by && change.changed_by !== userId(req)) {
    await notify([change.changed_by], {
      kind: 'hr_line_change_decided',
      title: `Payroll change ${ok ? 'approved' : 'rejected'}: ${await nameOf(qc, change.person_id)}`,
      body: `${userName(req)} ${ok ? 'approved' : 'rejected'} your ${label(run.month)} change${ok ? '.' : '; the entries are back as they were.'}`,
      link: linkTo(run.month, change.person_id), refTable: 'hr.line_changes', refId: done.id,
    }, qc);
  }
  return { ...done, left_unapproved: left };
}

// ── Closed without a change ──
export async function cancelSendBack(qc, req, { run, change }) {
  if (change.status !== 'open') throw fail(409, 'LINE_CHANGE_STATE', 'The change is already saved and waits for approval: it can no longer be cancelled');
  const left = await giveBack(qc, req, run, change.undone ?? [], { samePayOnly: true, note: 'Send-back cancelled: nothing was changed' });
  const [done] = await qc(`UPDATE hr.line_changes SET status = 'cancelled', decided_by = $2, decided_at = now() WHERE id = $1 RETURNING *`,
    [change.id, userId(req)]);
  await audit(qc, req, done, run, 'cancel', { left_unapproved: left });
  return done;
}

// The whole month goes back to draft: whatever was open or waiting is closed; the entries stay as they are now.
export async function closeForDraft(qc, req, run) {
  const rows = await qc(
    `UPDATE hr.line_changes SET status = 'cancelled', decided_by = $2, decided_at = now(), decision_note = 'The whole month was sent back to draft'
      WHERE run_id = $1 AND status IN ('open', 'pending') RETURNING *`, [run.id, userId(req)]);
  for (const c of rows) {
    await audit(qc, req, c, run, 'cancel', { reason: c.decision_note });
    await readBells(qc, c.id);
  }
}

// ── Reading ──
const VIEW = `
  SELECT c.id, c.run_id, r.month, r.status AS run_status, c.person_id, p.code, coalesce(nullif(btrim(p.display_name), ''), p.name) AS name, p.department,
         c.status, c.reason, c.opened_by, ou.name AS opened_by_name, c.opened_at, c.changes, c.pay_before, c.pay_after, c.change_reason,
         c.changed_by, cu.name AS changed_by_name, c.changed_at, c.decided_by, du.name AS decided_by_name, c.decided_at, c.decision_note
    FROM hr.line_changes c
    JOIN hr.runs r ON r.id = c.run_id
    JOIN hr.people p ON p.id = c.person_id
    LEFT JOIN public.users ou ON ou.id = c.opened_by
    LEFT JOIN public.users cu ON cu.id = c.changed_by
    LEFT JOIN public.users du ON du.id = c.decided_by`;

// The latest row of each person in the month (a cancelled one says nothing).
export const changesOfRun = (qx, runId, exclude = []) => qx(
  `SELECT * FROM (SELECT DISTINCT ON (v.person_id) v.* FROM (${VIEW} WHERE c.run_id = $1 AND c.status <> 'cancelled' AND c.person_id <> ALL($2::int[])) v
     ORDER BY v.person_id, v.id DESC) x ORDER BY x.person_id`, [runId, exclude]);

export const pendingChanges = (qx, exclude = []) => qx(
  `${VIEW} WHERE c.status = 'pending' AND c.person_id <> ALL($1::int[]) ORDER BY c.changed_at DESC, c.id DESC`, [exclude]);

// The answers to this login's own changes in the last 3 days.
export const decidedForMe = (qx, me, exclude = []) => qx(
  `${VIEW} WHERE c.status IN ('approved', 'rejected') AND c.changed_by = $1 AND c.decided_by <> $1 AND c.decided_at > now() - interval '3 days'
     AND c.person_id <> ALL($2::int[]) ORDER BY c.decided_at DESC LIMIT 10`, [me, exclude]);
