// Express app builder — routers + middleware only. No DB init, no seed, no
// listen. Local dev (index.js) and the Vercel serverless function (api/index.js)
// both import this and wire up their own lifecycle around it.
import express from 'express';
import cors from 'cors';
import { authRouter, requireAuth, usersRouter } from './auth.js';
import { moduleGate } from './access.js';
import masters from './routes/masters.js';
import boardRates from './routes/board-rates.js';
import plateRates from './routes/plate-rates.js';
import board from './routes/board.js';
import orders from './routes/orders.js';
import poimport from './routes/import.js';
import production from './routes/production.js';
import inventory from './routes/inventory.js';
import procurement from './routes/procurement.js';
import dispatch from './routes/dispatch.js';
import dashboard from './routes/dashboard.js';
import floor from './routes/floor.js';
import billing from './routes/billing.js';
import directInvoice from './routes/direct-invoice.js';
import accounts from './routes/accounts.js';
import workflow from './routes/workflow.js';
import fg from './routes/fg.js';
import gangs from './routes/gangs.js';
import extrasheets from './routes/extrasheets.js';
import tooling from './routes/tooling.js';
import toolingProcurement from './routes/tooling-procurement.js';
import plates from './routes/plates.js';
import shadecards from './routes/shadecards.js';
import timeline from './routes/timeline.js';
import logbook from './routes/logbook.js';
import coa from './routes/coa.js';
import coaRegister from './routes/coa-register.js';
import costing from './routes/costing.js';
import enquiries from './routes/enquiries.js';
import artworkRegister from './routes/artwork-register.js';
import sizing from './routes/sizing.js';
import enquiryRobot from './routes/enquiry-robot.js';
import artworkRobot from './routes/artwork-robot.js';
import artworkFlow from './routes/artwork-flow.js';
import artworkExport from './routes/artwork-export.js';
import fluenceMail from './routes/fluence-mail.js';
import gmailLink from './routes/gmail-link.js';
import masterHistory from './routes/master-history.js';
import notifications from './routes/notifications.js';
import chat from './routes/chat.js';
import writeons from './routes/writeons.js';
import verification from './routes/verification.js';
import fluence from './routes/fluence.js';
import productParts from './routes/product-parts.js';
import avs from './routes/avs.js';
import avsSwitch from './routes/avs-switch.js';
import avsIntake from './routes/avs-intake.js';
import drafts from './routes/drafts.js';
import avsRobot from './routes/avs-robot.js';
import avsDocs from './routes/avs-docs.js';
import kitStudio from './routes/kitstudio.js';
import hr from './routes/hr.js';
import hrPayroll from './routes/hr-payroll.js';
import hrLedgers from './routes/hr-ledgers.js';
import finance from './routes/finance.js';
import general_accounting from './routes/general-accounting.js';
import gaPlanning from './routes/ga-planning.js';
import gaArap from './routes/ga-arap.js';
import gaCompliance from './routes/ga-compliance.js';
import gaIntegrations from './routes/ga-integrations.js';
import gaBanking from './routes/ga-banking.js';
import gaReportsExt from './routes/ga-reports-ext.js';
import gaCollab from './routes/ga-collab.js';
import gaIntake from './routes/ga-intake.js';
import gaCore from './routes/ga-core.js';
import gaShell from './routes/ga-shell.js';
import gaAssets from './routes/ga-assets.js';
import gaGstLink from './routes/ga-gst-link.js';
import gaHsn from './routes/ga-hsn.js';
import gaTrade from './routes/ga-trade.js';
import { dataTablesMiddleware } from './data-tables.js';
import { heartbeatMiddleware } from './realtime-heartbeat.js';

const app = express();
app.use(cors({ exposedHeaders: ['X-Data-Tables', 'X-Data-Wrote'] }));
// Before everything else under /api, so the ledger sees every statement a request
// runs and stamps X-Data-Tables / X-Data-Wrote as the body goes out (data-tables.js).
app.use('/api', dataTablesMiddleware);

// One route posts a whole document's OCR word boxes, which is legitimately far
// larger than any other body here: a 3-page purchase order is already ~100KB of
// coordinates, and body-parser's default ceiling is 100KB. Left at the default
// it rejected the very documents the OCR path exists to read, as a bare 413
// with no explanation. The ceiling is raised for that ONE path rather than
// globally — every other route keeps the tighter default, and the real guard on
// this one is the word/page count checked inside the route.
const standardJson = express.json();
const ocrJson = express.json({ limit: '12mb' });
const OCR_PATH = '/api/orders/import/parse-ocr';
// The AVS check's report (findings, problem points, photos) in one post: up to
// a few hundred KB, so it gets its own ceiling too (routes/avs-robot.js).
const AVS_FILE_PATH = '/api/avs/robot/file-report';
const avsFileJson = express.json({ limit: '4mb' });
// A Tally upload (Finance → Opening Balances) posts a whole trial balance, list of
// accounts and bills outstanding as parsed rows, and the accountant's confirmation
// of its matches lists every one of those rows again: a few thousand rows run well
// past 100KB. Both get their own ceiling; the real guard is the row counts checked
// inside the routes (finance-import.js).
const FIN_IMPORT_PATHS = /^\/api\/finance\/imports(\/\d+\/matches)?$/;
const finImportJson = express.json({ limit: '4mb' });
// General Accounting is a clone of Finance with its own ga_* tables; its Tally upload gets the same ceiling.
const GA_IMPORT_PATHS = /^\/api\/general-accounting\/imports(\/\d+\/matches)?$/;
// General Accounting's files (design 2026-11-20 §8.0 item 8): a document in the inbox is up to 15 MB and travels as base64 in JSON
// (about 20 MB), and a bank statement or a Tally / spreadsheet migration file posts as parsed rows, so those four families of
// path get 25 MB. The real guards are the size and row checks inside their routes.
const GA_FILE_PATHS = /^\/api\/general-accounting\/(documents|intake|bank-statements|migration)(\/|$)/;
const gaFileJson = express.json({ limit: '25mb' });
// GSTN's HSN/SAC file uploaded by hand (routes/ga-hsn.js, design 2026-11-21 §D) travels as base64 in JSON: about 0.9 MB for GSTN's
// 0.7 MB file. 4 MB, not 25: Vercel refuses a request body over 4.5 MB, so a larger ceiling here could never be reached in production.
// The real guard is the 3 MB check of the file inside the route (ga-hsn-directory.js gaHsnUploadOf).
const GA_HSN_UPLOAD_PATH = /^\/api\/general-accounting\/books\/\d+\/hsn-directory\/upload$/;
const gaHsnFileJson = express.json({ limit: '4mb' });
app.use((req, res, next) => (req.path === OCR_PATH ? ocrJson
  : req.path === AVS_FILE_PATH ? avsFileJson
    : (FIN_IMPORT_PATHS.test(req.path) || GA_IMPORT_PATHS.test(req.path)) ? finImportJson
      : GA_FILE_PATHS.test(req.path) ? gaFileJson
        : GA_HSN_UPLOAD_PATH.test(req.path) ? gaHsnFileJson : standardJson)(req, res, next));

app.get('/api/health', (_req, res) => res.json({ ok: true }));
app.use('/api', authRouter);          // login is public
// The AVS check fetches photos kept in CI Plant with its own key, not a login.
app.use('/api', avsRobot);
// The enquiry desk's jobs, for the same AVS robot with the same key (routes/enquiry-robot.js).
app.use('/api', enquiryRobot);
// The artwork register's intake, for the same AVS robot with the same key (routes/artwork-robot.js).
app.use('/api', artworkRobot);
// The CorelDRAW button on a designer's PC uploads its export with that PC's key, not a login (routes/artwork-flow.js).
app.use('/api', artworkExport);
// Google's way back after an admin connects a desk mailbox's Gmail (signed state, no login token on that redirect).
app.use('/api', gmailLink);
app.use('/api', requireAuth);         // everything below needs a token
app.use('/api', heartbeatMiddleware); // keeps the browsers' change feed provably alive
// The modules ticked for a login in Masters → Users hold on the server too: a
// login with only Fluence ticked (a customer's) reaches the Fluence module and
// nothing of the plant. A switched-off login is refused here even on a live token.
app.use('/api', moduleGate);
app.use('/api', usersRouter);
app.use('/api', masters);
app.use('/api', boardRates);
app.use('/api', plateRates);
app.use('/api', board);
app.use('/api', orders);
app.use('/api', poimport);
app.use('/api', production);
app.use('/api', inventory);
app.use('/api', procurement);
app.use('/api', dispatch);
app.use('/api', dashboard);
app.use('/api', floor);
app.use('/api', billing);
app.use('/api', directInvoice);
app.use('/api', accounts);
app.use('/api', workflow);
app.use('/api', fg);
app.use('/api', gangs);
app.use('/api', extrasheets);
app.use('/api', tooling);
app.use('/api', toolingProcurement);
app.use('/api', plates);
app.use('/api', shadecards);
app.use('/api', timeline);
app.use('/api', logbook);
app.use('/api', coa);
app.use('/api', coaRegister);   // COA Register — the Drive register, mirrored in
app.use('/api', costing);       // Costing — new-product costing, Size Library, bulk batches (tick-only)
app.use('/api', enquiries);     // Enquiry desk — mailbox enquiries → costing → final price → quotation (Costing tick)
app.use('/api', artworkRegister); // Artwork register — artwork mails filed by the office AVS: jobs, versions, files, threads (Artwork tick)
app.use('/api', artworkFlow); // Artwork workflow — Send for approval, Send email, decide, release, delete, designer uploads (Artwork tick)
app.use('/api', fluenceMail);  // Fluence › From Fluence mail — readings from Fluence's mails: apply, undo, acknowledge
app.use('/api', sizing);        // Size proposals and KLDs — die check, layouts, the KLD and its Drive copy (Costing tick)
app.use('/api', masterHistory);
app.use('/api', notifications);
app.use('/api', chat);
app.use('/api', writeons);
app.use('/api', verification);
// Fluence-only: prescription & kit master. Reads and writes fluence_* tables only.
app.use('/api', fluence);
// "Made in parts": an outer carton's parts on the Product Master (product_parts).
// Saving the list re-syncs the carton's open order lines (carton-parts-db.js).
app.use('/api', productParts);
// AVS — carton checks run in Claude; reports live in the Supabase schema avs.
// Reads those reports and records QA's final decision in avs.decisions only.
app.use('/api', avs);
// Planning's per-job AVS switch (printing waits for QA's release), and the photo
// sets people upload for Claude to check (to Google Drive, then the AVS routine).
app.use('/api', avsSwitch);
app.use('/api', avsIntake);
// Draft sales orders and draft masters keyed in by the AVS order intake: the
// Drafts chip, and Confirm (draft → pending, so Planning sees it).
app.use('/api', drafts);
// Remove a photo before Verify, documents with a set, re-check with them (5 Oct 2026).
app.use('/api', avsDocs);
// Kit Studio: carton sizing, layouts and draft kits on top of the Fluence master.
// Owns kit_studio_*; writes the Fluence master through, with its revisions.
app.use('/api', kitStudio);
// HR & Payroll: private. Every /api/hr route is behind the HR access guard (hr.access, read fresh on each
// request, never the JWT) and states its own minimum level. People, pay setups, aliases, settings, pay
// channels, access, audit and the dashboard (routes/hr.js); writes go to hr.audit_log, never audit_log.
app.use('/api', hr);
// HR & Payroll runs, behind the same guard: the monthly Excel import, the run's lifecycle, payments, payslips and
// variance (routes/hr-payroll.js).
app.use('/api', hrPayroll);
// HR & Payroll ledgers, behind the same guard: employee loans, advances, one-time and recurring adjustments, and
// the one-time load from the salary workbook (routes/hr-ledgers.js).
app.use('/api', hrLedgers);
// Finance: the books of account (fin_*). Each route is authorised by the login's own Finance grant, never
// by the plant role (finance-access.js), and the router sits after moduleGate like every other.
app.use('/api', finance);
// General Accounting: a separate clone of Finance (ga_* tables, its own grants), for the complete books.
app.use('/api', general_accounting);
// General Accounting's slices (design 2026-11-20 §8.1–§8.8), each a router of its own, right after the module's own router so a
// path the core answers is answered there first. Each authorises itself by its General Accounting grant, as the core's routes do.
app.use('/api', gaPlanning);      // S1 Planning: dimensions, ledger fields, budgets, recurring journals
app.use('/api', gaArap);          // S2 Receivables and payables
app.use('/api', gaCompliance);    // S3 Compliance: tax rules, codes, calendar, returns data
app.use('/api', gaIntegrations);  // S4 Integrations and automation
app.use('/api', gaBanking);       // S5 Cash and banking
app.use('/api', gaReportsExt);    // S6 Reports, overview, exports
app.use('/api', gaCollab);        // S7a Collaboration and access
app.use('/api', gaIntake);        // S7b Assisted entry and migration
// Added by the master design (2026-11-20 §4): S8 core, S9 the Gateway's shell, S10 fixed assets.
app.use('/api', gaCore);          // S8 Core: numbering series, year-end close, feature switches, consolidation
app.use('/api', gaShell);         // S9 Shell: the Gateway's attention strip and global search
app.use('/api', gaAssets);        // S10 Fixed assets: register, depreciation, disposal
// The GST portal link (design 2026-11-21): the book's mode, the logins per GSTIN, the request log — and, on it, the returns, IRN and
// e-way bill flows.
app.use('/api', gaGstLink);
// GSTN's HSN/SAC list (design 2026-11-21 §D): the lookup every code field uses, and a new file of GSTN's checked, reviewed and applied.
app.use('/api', gaHsn);
app.use('/api', gaTrade);          // GA's own invoicing: trade masters, the item lookup, sales orders (plan 2026-11-23)

// Central error handler — business errors carry .status; structured errors
// (e.g. tolerance decisions) carry .body so the UI can offer choices.
app.use((err, _req, res, _next) => {
  const status = err.status || 500;
  if (status === 500) console.error(err);
  res.status(status).json({ error: err.message || 'Server error', ...(err.body || {}) });
});

export default app;
