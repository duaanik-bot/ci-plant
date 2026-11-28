// General Accounting — Compliance: the tax profile, the rules registry, tax codes, the compliance calendar and the returns data.
// The router of the S3 slice (design 2026-11-20 §8.3), and only that slice adds routes to it. It is mounted in app.js
// right after the General Accounting router, behind requireAuth and moduleGate like every other.
//
// Its routes keep the module's rules (design §3, §9): each is written  r.<verb>('/general-accounting/…'  at column 0 with its
// handler inline (mint-routes-join-once.test.js reads them that way), asks gaRequire(req, cap, bookId) BEFORE it opens a
// transaction, does its work in tx((qc, oc) => …) with the logic in server/src/ga-compliance.js (and its two neighbours,
// ga-compliance-gst.js and ga-compliance-tds.js), audits every write, and ends
//   catch (e) { next(gaMapDbError(e)); }
// No route here mints a number (nothing here posts a voucher), so none is in client/src/lib/writeOnce.js MINTING_POSTS.
//
// Who may: reading is `view` (returns data are worked from the books every viewer may read); the calendar, the returns' imports,
// IMS, challans, tax codes and HSN are `compliance`; the profile is `compliance` or `admin`; a rule is proposed with
// `rule_propose` and reviewed or retired with `rule_review` (maker ≠ checker, in ga-compliance.js); a proposer may also withdraw
// (reject) their own proposal. A JSON download is an export: it needs the grant's can_export and writes an audit row. Every route
// refuses a grant limited to some departments (gaRequire's default): tax data is the whole book's.
import { Router } from 'express';
import { q, tx } from '../db.js';
import { gaRequire } from '../ga-access.js';
import { gaCan } from '../ga-rules.js';
import { gaError, gaMapDbError } from '../ga-errors.js';
import { gaIdOf } from '../ga-masters.js';
import { GA_SEED_RULES } from '../ga-tax-rules-seed.js';
import { plantDateStr } from '../plant-calendar.js';
import {
  gaBodyOf, gaBookOfRow, gaConnectorsView, gaCreateHsn, gaCreateTaxCode, gaGenerateCalendar, gaItemOwners, gaListCalendar, gaListHsn,
  gaListTaxCodes, gaListTaxRules, gaMoveItem, gaProposeTaxRule, gaRecordFiled, gaRetireTaxRule, gaReviewTaxRule, gaSaveTaxProfile,
  gaSeedRulesFor, gaSeedTaxCodes, gaSetItemOwner, gaTaxProfileView, gaTaxRuleView, gaUpcoming, gaUpdateHsn, gaUpdateTaxCode,
} from '../ga-compliance.js';
import {
  gaEinvoiceData, gaEinvoiceExport, gaEwbData, gaEwbExport, gaGstr1Data, gaGstr1Export, gaGstr1aData, gaGstr2bData, gaGstr3bData,
  gaGstr9Data, gaImport2b, gaInvertedData, gaItcRegister, gaRange, gaRecordIms, gaRule42Data,
} from '../ga-compliance-gst.js';
import {
  gaForm140Data, gaImport26as, gaLinkChallan, gaListChallans, gaRecordChallan, gaTcsRegister, gaTdsPayable, gaTdsReceivable, gaUnlinkChallan,
} from '../ga-compliance-tds.js';
import { gaLinkConnectorRows } from '../ga-gst-link.js';

const r = Router();

// ── Small pieces ─────────────────────────────────────────────────────────────────────────────────────────────────────────────────

// The book a path names. A book id is a whole number or the path names nothing at all.
function gaPathBook(req) {
  const id = gaIdOf(req.params.bookId);
  if (id == null) throw gaError(404, 'GA_NOT_FOUND');
  return id;
}
// The book a read names, ?book=<id>; the book a write names, body.book_id.
function gaQueryBook(req) {
  const id = gaIdOf(req.query.book);
  if (id == null) throw gaError(400, 'GA_BAD_INPUT', 'Say which book this is for.', { field: 'book' });
  return id;
}
function gaWriteBook(body) {
  const id = gaIdOf(body.book_id);
  if (id == null) throw gaError(400, 'GA_BAD_INPUT', 'Say which book this is for.', { field: 'book_id' });
  return id;
}
const gaActor = (req, grant) => ({ id: req.user.id, name: req.user.name, roles: grant.roles });
const gaText = value => (typeof value === 'string' && value.trim() ? value.trim() : null);

// The profile is the compliance team's or the admin's: gaRequire asks one capability at a time, so it is asked for view and the
// roles it answers say which door was used.
async function gaRequireProfile(req, bookId) {
  const grant = await gaRequire(req, 'view', bookId);
  if (!gaCan(grant.roles, 'compliance') && !gaCan(grant.roles, 'admin')) throw gaError(403, 'GA_FORBIDDEN');
  return grant;
}
// A download of returns data is an export: the grant's can_export says whether this login may take one.
async function gaRequireExport(req, bookId) {
  const grant = await gaRequire(req, 'view', bookId);
  if (grant.can_export !== true) throw gaError(403, 'GA_FORBIDDEN', 'This login may not export from these books. Ask the MD.');
  return grant;
}

// ── The tax profile ──────────────────────────────────────────────────────────────────────────────────────────────────────────────

r.get('/general-accounting/books/:bookId/tax-profile', async (req, res, next) => {
  try {
    const bookId = gaPathBook(req);
    await gaRequire(req, 'view', bookId);
    res.json(await gaTaxProfileView(q, bookId));
  } catch (e) { next(gaMapDbError(e)); }
});

r.put('/general-accounting/books/:bookId/tax-profile', async (req, res, next) => {
  try {
    const bookId = gaPathBook(req);
    const grant = await gaRequireProfile(req, bookId);
    const body = gaBodyOf(req.body);
    res.json(await tx((qc, oc) => gaSaveTaxProfile(qc, oc, bookId, body, gaActor(req, grant))));
  } catch (e) { next(gaMapDbError(e)); }
});

// ── The rules registry ───────────────────────────────────────────────────────────────────────────────────────────────────────────

r.get('/general-accounting/tax-rules', async (req, res, next) => {
  try {
    const bookId = gaQueryBook(req);
    await gaRequire(req, 'view', bookId);
    const rules = await gaListTaxRules(q, bookId, { area: gaText(req.query.area), status: gaText(req.query.status) });
    const have = new Set(rules.map(r => `${r.rule_key}#${r.version}`));
    // How many of the sourced rules (the seed) the book does not have yet: the page offers "Propose the sourced rules" while any are missing.
    const seed_missing = req.query.area || req.query.status ? null : GA_SEED_RULES.filter(s => !have.has(`${s.rule_key}#${s.version}`)).length;
    res.json({ rules, today: plantDateStr(), seed_missing });
  } catch (e) { next(gaMapDbError(e)); }
});

r.get('/general-accounting/tax-rules/:id', async (req, res, next) => {
  try {
    const { id, bookId } = await gaBookOfRow(q, 'tax_rule', req.params.id);
    if (bookId == null) throw gaError(404, 'GA_NOT_FOUND');
    await gaRequire(req, 'view', bookId);
    res.json(await gaTaxRuleView(q, id));
  } catch (e) { next(gaMapDbError(e)); }
});

// Propose a version of a rule (a new key starts at version 1). It drives nothing until another person reviews it.
r.post('/general-accounting/tax-rules', async (req, res, next) => {
  try {
    const body = gaBodyOf(req.body);
    const bookId = gaWriteBook(body);
    const grant = await gaRequire(req, 'rule_propose', bookId);
    res.json({ rule: await tx((qc, oc) => gaProposeTaxRule(qc, oc, bookId, body, gaActor(req, grant))) });
  } catch (e) { next(gaMapDbError(e)); }
});

// Approve (rule_review, never the proposer) or reject (rule_review, or the proposer withdrawing their own) a proposed rule.
r.post('/general-accounting/tax-rules/:id/review', async (req, res, next) => {
  try {
    const { id, bookId } = await gaBookOfRow(q, 'tax_rule', req.params.id);
    const body = gaBodyOf(req.body);
    const grant = await gaRequire(req, 'view', bookId);
    const reviewer = gaCan(grant.roles, 'rule_review');
    if (body.decision === 'reject' && !reviewer) {
      const rule = (await q('SELECT proposed_by_id FROM ga_tax_rules WHERE id = $1', [id]))[0];
      if (!(gaCan(grant.roles, 'rule_propose') && rule?.proposed_by_id === req.user.id)) throw gaError(403, 'GA_FORBIDDEN');
    } else if (!reviewer) {
      throw gaError(403, 'GA_FORBIDDEN', 'Reviewing a rule needs the rule-review right. Ask the MD.');
    }
    res.json(await tx((qc, oc) => gaReviewTaxRule(qc, oc, id, body, gaActor(req, grant))));
  } catch (e) { next(gaMapDbError(e)); }
});

r.post('/general-accounting/tax-rules/:id/retire', async (req, res, next) => {
  try {
    const { id, bookId } = await gaBookOfRow(q, 'tax_rule', req.params.id);
    const grant = await gaRequire(req, 'rule_review', bookId);
    const body = gaBodyOf(req.body);
    res.json({ rule: await tx((qc, oc) => gaRetireTaxRule(qc, oc, id, body, gaActor(req, grant))) });
  } catch (e) { next(gaMapDbError(e)); }
});

// The sourced rules (design §10 and the S3 additions) the book does not have yet, proposed by whoever pressed the button.
r.post('/general-accounting/books/:bookId/tax-rules/seed', async (req, res, next) => {
  try {
    const bookId = gaPathBook(req);
    const grant = await gaRequire(req, 'rule_propose', bookId);
    res.json(await tx((qc, oc) => gaSeedRulesFor(qc, oc, bookId, gaActor(req, grant))));
  } catch (e) { next(gaMapDbError(e)); }
});

// ── Tax codes and HSN/SAC ────────────────────────────────────────────────────────────────────────────────────────────────────────

r.get('/general-accounting/tax-codes', async (req, res, next) => {
  try {
    const bookId = gaQueryBook(req);
    await gaRequire(req, 'view', bookId);
    res.json(await gaListTaxCodes(q, bookId));
  } catch (e) { next(gaMapDbError(e)); }
});

r.post('/general-accounting/tax-codes', async (req, res, next) => {
  try {
    const body = gaBodyOf(req.body);
    const bookId = gaWriteBook(body);
    const grant = await gaRequire(req, 'compliance', bookId);
    res.json(await tx((qc, oc) => gaCreateTaxCode(qc, oc, bookId, body, gaActor(req, grant))));
  } catch (e) { next(gaMapDbError(e)); }
});

r.put('/general-accounting/tax-codes/:id', async (req, res, next) => {
  try {
    const { id, bookId } = await gaBookOfRow(q, 'tax_code', req.params.id);
    const grant = await gaRequire(req, 'compliance', bookId);
    const body = gaBodyOf(req.body);
    res.json(await tx((qc, oc) => gaUpdateTaxCode(qc, oc, id, body, gaActor(req, grant))));
  } catch (e) { next(gaMapDbError(e)); }
});

r.post('/general-accounting/books/:bookId/tax-codes/seed', async (req, res, next) => {
  try {
    const bookId = gaPathBook(req);
    const grant = await gaRequire(req, 'compliance', bookId);
    res.json(await tx((qc, oc) => gaSeedTaxCodes(qc, oc, bookId, gaActor(req, grant))));
  } catch (e) { next(gaMapDbError(e)); }
});

r.get('/general-accounting/hsn-codes', async (req, res, next) => {
  try {
    const bookId = gaQueryBook(req);
    await gaRequire(req, 'view', bookId);
    res.json(await gaListHsn(q, bookId));
  } catch (e) { next(gaMapDbError(e)); }
});

r.post('/general-accounting/hsn-codes', async (req, res, next) => {
  try {
    const body = gaBodyOf(req.body);
    const bookId = gaWriteBook(body);
    const grant = await gaRequire(req, 'compliance', bookId);
    res.json({ code: await tx((qc, oc) => gaCreateHsn(qc, oc, bookId, body, gaActor(req, grant))) });
  } catch (e) { next(gaMapDbError(e)); }
});

r.put('/general-accounting/hsn-codes/:id', async (req, res, next) => {
  try {
    const { id, bookId } = await gaBookOfRow(q, 'hsn_code', req.params.id);
    const grant = await gaRequire(req, 'compliance', bookId);
    const body = gaBodyOf(req.body);
    res.json({ code: await tx((qc, oc) => gaUpdateHsn(qc, oc, id, body, gaActor(req, grant))) });
  } catch (e) { next(gaMapDbError(e)); }
});

// ── The compliance calendar ──────────────────────────────────────────────────────────────────────────────────────────────────────

r.get('/general-accounting/compliance/calendar', async (req, res, next) => {
  try {
    const bookId = gaQueryBook(req);
    await gaRequire(req, 'view', bookId);
    const from = gaText(req.query.from);
    const to = gaText(req.query.to);
    const range = from || to ? gaRange(from, to) : {};
    res.json(await gaListCalendar(q, bookId, { ...range, include_set_aside: ['1', 'true'].includes(req.query.all) }));
  } catch (e) { next(gaMapDbError(e)); }
});

// What falls due in the next days (30 unless asked), and what is overdue: for the Overview and the Gateway.
r.get('/general-accounting/compliance/upcoming', async (req, res, next) => {
  try {
    const bookId = gaQueryBook(req);
    await gaRequire(req, 'view', bookId);
    const days = Number.parseInt(req.query.days, 10);
    res.json(await gaUpcoming(q, bookId, { days: Number.isInteger(days) ? days : 30 }));
  } catch (e) { next(gaMapDbError(e)); }
});

r.get('/general-accounting/compliance/owners', async (req, res, next) => {
  try {
    const bookId = gaQueryBook(req);
    await gaRequire(req, 'view', bookId);
    res.json({ owners: await gaItemOwners(q, bookId) });
  } catch (e) { next(gaMapDbError(e)); }
});

r.post('/general-accounting/books/:bookId/compliance/generate', async (req, res, next) => {
  try {
    const bookId = gaPathBook(req);
    const grant = await gaRequire(req, 'compliance', bookId);
    res.json(await tx((qc, oc) => gaGenerateCalendar(qc, oc, bookId, gaActor(req, grant))));
  } catch (e) { next(gaMapDbError(e)); }
});

r.put('/general-accounting/compliance-items/:id/status', async (req, res, next) => {
  try {
    const { id, bookId } = await gaBookOfRow(q, 'compliance_item', req.params.id);
    const grant = await gaRequire(req, 'compliance', bookId);
    const body = gaBodyOf(req.body);
    res.json({ item: await tx((qc, oc) => gaMoveItem(qc, oc, id, body, gaActor(req, grant))) });
  } catch (e) { next(gaMapDbError(e)); }
});

// "Record as filed": a filing made on the government portal, with its acknowledgement and date (and evidence, if any). Never
// "filed and confirmed": only a configured integration confirms (the GST link, filing in live mode: routes/ga-gst-link.js).
r.post('/general-accounting/compliance-items/:id/record-filed', async (req, res, next) => {
  try {
    const { id, bookId } = await gaBookOfRow(q, 'compliance_item', req.params.id);
    const grant = await gaRequire(req, 'compliance', bookId);
    const body = gaBodyOf(req.body);
    res.json({ item: await tx((qc, oc) => gaRecordFiled(qc, oc, id, body, gaActor(req, grant))) });
  } catch (e) { next(gaMapDbError(e)); }
});

r.put('/general-accounting/compliance-items/:id/owner', async (req, res, next) => {
  try {
    const { id, bookId } = await gaBookOfRow(q, 'compliance_item', req.params.id);
    const grant = await gaRequire(req, 'compliance', bookId);
    const body = gaBodyOf(req.body);
    res.json({ item: await tx((qc, oc) => gaSetItemOwner(qc, oc, id, body, gaActor(req, grant))) });
  } catch (e) { next(gaMapDbError(e)); }
});

// ── GST returns data (prepared, never filed) ─────────────────────────────────────────────────────────────────────────────────────

r.get('/general-accounting/gst/gstr1', async (req, res, next) => {
  try {
    const bookId = gaQueryBook(req);
    await gaRequire(req, 'view', bookId);
    res.json(await gaGstr1Data(q, bookId, { period: req.query.period }));
  } catch (e) { next(gaMapDbError(e)); }
});

r.post('/general-accounting/gst/gstr1/export', async (req, res, next) => {
  try {
    const body = gaBodyOf(req.body);
    const bookId = gaWriteBook(body);
    const grant = await gaRequireExport(req, bookId);
    res.json(await tx(qc => gaGstr1Export(qc, bookId, body, gaActor(req, grant))));
  } catch (e) { next(gaMapDbError(e)); }
});

r.get('/general-accounting/gst/gstr1a', async (req, res, next) => {
  try {
    const bookId = gaQueryBook(req);
    await gaRequire(req, 'view', bookId);
    res.json(await gaGstr1aData(q, bookId, { period: gaText(req.query.period) }));
  } catch (e) { next(gaMapDbError(e)); }
});

r.get('/general-accounting/gst/gstr3b', async (req, res, next) => {
  try {
    const bookId = gaQueryBook(req);
    await gaRequire(req, 'view', bookId);
    res.json(await gaGstr3bData(q, bookId, { period: req.query.period }));
  } catch (e) { next(gaMapDbError(e)); }
});

r.get('/general-accounting/gst/gstr2b', async (req, res, next) => {
  try {
    const bookId = gaQueryBook(req);
    await gaRequire(req, 'view', bookId);
    res.json(await gaGstr2bData(q, bookId, { period: req.query.period }));
  } catch (e) { next(gaMapDbError(e)); }
});

r.post('/general-accounting/gst/gstr2b/import', async (req, res, next) => {
  try {
    const body = gaBodyOf(req.body);
    const bookId = gaWriteBook(body);
    const grant = await gaRequire(req, 'compliance', bookId);
    res.json(await tx((qc, oc) => gaImport2b(qc, oc, bookId, body, gaActor(req, grant))));
  } catch (e) { next(gaMapDbError(e)); }
});

r.post('/general-accounting/gst/ims', async (req, res, next) => {
  try {
    const body = gaBodyOf(req.body);
    const bookId = gaWriteBook(body);
    const grant = await gaRequire(req, 'compliance', bookId);
    res.json({ ims: await tx((qc, oc) => gaRecordIms(qc, oc, bookId, body, gaActor(req, grant))) });
  } catch (e) { next(gaMapDbError(e)); }
});

r.get('/general-accounting/gst/itc', async (req, res, next) => {
  try {
    const bookId = gaQueryBook(req);
    await gaRequire(req, 'view', bookId);
    const range = gaRange(req.query.from, req.query.to);
    res.json(await gaItcRegister(q, bookId, { ...range, asOn: gaText(req.query.as_on) || plantDateStr() }));
  } catch (e) { next(gaMapDbError(e)); }
});

r.get('/general-accounting/gst/rule42', async (req, res, next) => {
  try {
    const bookId = gaQueryBook(req);
    await gaRequire(req, 'view', bookId);
    res.json(await gaRule42Data(q, bookId, { period: req.query.period }));
  } catch (e) { next(gaMapDbError(e)); }
});

r.get('/general-accounting/gst/inverted', async (req, res, next) => {
  try {
    const bookId = gaQueryBook(req);
    await gaRequire(req, 'view', bookId);
    res.json(await gaInvertedData(q, bookId, gaRange(req.query.from, req.query.to)));
  } catch (e) { next(gaMapDbError(e)); }
});

r.get('/general-accounting/gst/gstr9', async (req, res, next) => {
  try {
    const bookId = gaQueryBook(req);
    await gaRequire(req, 'view', bookId);
    res.json(await gaGstr9Data(q, bookId, { fy: req.query.fy }));
  } catch (e) { next(gaMapDbError(e)); }
});

r.get('/general-accounting/gst/einvoice', async (req, res, next) => {
  try {
    const bookId = gaQueryBook(req);
    await gaRequire(req, 'view', bookId);
    res.json(await gaEinvoiceData(q, bookId, gaRange(req.query.from, req.query.to)));
  } catch (e) { next(gaMapDbError(e)); }
});

r.post('/general-accounting/gst/einvoice/export', async (req, res, next) => {
  try {
    const body = gaBodyOf(req.body);
    const bookId = gaWriteBook(body);
    const grant = await gaRequireExport(req, bookId);
    res.json(await tx(qc => gaEinvoiceExport(qc, bookId, body, gaActor(req, grant))));
  } catch (e) { next(gaMapDbError(e)); }
});

r.get('/general-accounting/gst/ewaybill', async (req, res, next) => {
  try {
    const bookId = gaQueryBook(req);
    await gaRequire(req, 'view', bookId);
    res.json(await gaEwbData(q, bookId, gaRange(req.query.from, req.query.to)));
  } catch (e) { next(gaMapDbError(e)); }
});

r.post('/general-accounting/gst/ewaybill/export', async (req, res, next) => {
  try {
    const body = gaBodyOf(req.body);
    const bookId = gaWriteBook(body);
    const grant = await gaRequireExport(req, bookId);
    res.json(await tx(qc => gaEwbExport(qc, bookId, body, gaActor(req, grant))));
  } catch (e) { next(gaMapDbError(e)); }
});

// ── TDS and TCS data ─────────────────────────────────────────────────────────────────────────────────────────────────────────────

r.get('/general-accounting/tds/payable', async (req, res, next) => {
  try {
    const bookId = gaQueryBook(req);
    await gaRequire(req, 'view', bookId);
    const range = gaRange(req.query.from, req.query.to);
    res.json(await gaTdsPayable(q, bookId, { ...range, asOn: gaText(req.query.as_on) || plantDateStr() }));
  } catch (e) { next(gaMapDbError(e)); }
});

r.get('/general-accounting/tds/challans', async (req, res, next) => {
  try {
    const bookId = gaQueryBook(req);
    await gaRequire(req, 'view', bookId);
    res.json(await gaListChallans(q, bookId, { fy: req.query.fy }));
  } catch (e) { next(gaMapDbError(e)); }
});

r.post('/general-accounting/tds/challans', async (req, res, next) => {
  try {
    const body = gaBodyOf(req.body);
    const bookId = gaWriteBook(body);
    const grant = await gaRequire(req, 'compliance', bookId);
    res.json({ challan: await tx((qc, oc) => gaRecordChallan(qc, oc, bookId, body, gaActor(req, grant))) });
  } catch (e) { next(gaMapDbError(e)); }
});

r.post('/general-accounting/tds/challans/:id/links', async (req, res, next) => {
  try {
    const { id, bookId } = await gaBookOfRow(q, 'tds_challan', req.params.id);
    const grant = await gaRequire(req, 'compliance', bookId);
    const body = gaBodyOf(req.body);
    res.json(await tx((qc, oc) => gaLinkChallan(qc, oc, id, body, gaActor(req, grant))));
  } catch (e) { next(gaMapDbError(e)); }
});

r.post('/general-accounting/tds/challan-links/:id/unlink', async (req, res, next) => {
  try {
    const { id, bookId } = await gaBookOfRow(q, 'tds_challan_link', req.params.id);
    const grant = await gaRequire(req, 'compliance', bookId);
    const body = gaBodyOf(req.body);
    res.json(await tx((qc, oc) => gaUnlinkChallan(qc, oc, id, body, gaActor(req, grant))));
  } catch (e) { next(gaMapDbError(e)); }
});

r.get('/general-accounting/tds/form140', async (req, res, next) => {
  try {
    const bookId = gaQueryBook(req);
    await gaRequire(req, 'view', bookId);
    res.json(await gaForm140Data(q, bookId, { fy: req.query.fy, quarter: req.query.quarter }));
  } catch (e) { next(gaMapDbError(e)); }
});

r.get('/general-accounting/tds/receivable', async (req, res, next) => {
  try {
    const bookId = gaQueryBook(req);
    await gaRequire(req, 'view', bookId);
    res.json(await gaTdsReceivable(q, bookId, { fy: req.query.fy }));
  } catch (e) { next(gaMapDbError(e)); }
});

r.post('/general-accounting/tds/26as/import', async (req, res, next) => {
  try {
    const body = gaBodyOf(req.body);
    const bookId = gaWriteBook(body);
    const grant = await gaRequire(req, 'compliance', bookId);
    res.json(await tx((qc, oc) => gaImport26as(qc, oc, bookId, body, gaActor(req, grant))));
  } catch (e) { next(gaMapDbError(e)); }
});

r.get('/general-accounting/tds/tcs', async (req, res, next) => {
  try {
    const bookId = gaQueryBook(req);
    await gaRequire(req, 'view', bookId);
    res.json(await gaTcsRegister(q, bookId, gaRange(req.query.from, req.query.to)));
  } catch (e) { next(gaMapDbError(e)); }
});

// ── Connectors ───────────────────────────────────────────────────────────────────────────────────────────────────────────────────

// Every connector, with what it needs and whether its environment variables are set — never their values. The GSP, IRP and e-way bill
// rows show the GST portal link's mode and their logins' state (ga-gst-link.js); every other one is Not connected.
r.get('/general-accounting/connectors', async (req, res, next) => {
  try {
    const bookId = gaQueryBook(req);
    await gaRequire(req, 'view', bookId);
    res.json(await gaConnectorsView(q, bookId, { link: await gaLinkConnectorRows(q, bookId) }));
  } catch (e) { next(gaMapDbError(e)); }
});

export default r;
