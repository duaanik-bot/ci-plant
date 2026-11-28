// General Accounting — numbering series (Core slice S8, master design row B4; Setup › Numbering).
//
// A voucher's number is minted when it posts and never before (ga-vouchers.js gaPostLocked), under the advisory lock of its NUMBER
// SERIES KEY, gaPrefix(book, type, year) = 'CI-SV-2627-', which gaVoucherCtx takes before it locks the voucher. That key is the series'
// identity (one book, one voucher type, one financial year) and stays what it was. What this module adds is the TEXT of the number:
//
//   • No series set (the default): today's format, the key and a four-digit counter, CI-SV-2627-0001, minted by helpers.js nextNumber
//     exactly as before. Nothing changes until someone sets a series.
//   • A series set for the type and year (ga_number_series): prefix · counter (zero-padded to `width`, from `start_no`) · suffix, e.g.
//     DCC/26-27/0001. `restart` 'yearly' is that year's series only; 'never' runs on into the years after it until a later year sets a
//     series of its own, and its count carries on (gaSeriesFor).
//
// The counter of a set series is the highest counter any voucher number of the books carries in that series' text, plus one, and never
// below `start_no`. The read covers every book, so a number already used can never be minted again, and it is made under a second
// advisory lock, on the series' text (gaMintFromSeries), which a series that runs on through several years shares. Lock order of a
// posting: the series key, the voucher row, its months and ledgers (ga-vouchers.js), then the text's lock: nothing that waits for a
// text's lock holds anything a posting waits for.
//
// Every voucher number is unique across the books (ga_vouchers.number UNIQUE), and a GST document's must be unique in its year by law,
// so a series is REFUSED when it is set if its numbers could ever be another's (gaSeriesConflicts): another series of any book (unless
// both run on, never restarting, in the same book and type: they are one count), a default series of any book, type and year, or a
// number already in the books. Capitals and small letters are the same letter here. Setting, changing and removing a series takes the
// configuration lock first (one change at a time, across the books), then the series key, so a change never lands in the middle of a
// posting of that series. Every change is audited (entity number_series).
//
// GST documents (sales, credit notes, debit notes): CGST Rules, 2017, rule 46(b) and rule 53(1A)(c), read on the CBIC tax information
// portal (official) on 2026-11-20 — at most 16 characters, letters, numerals, "-" and "/", unique for a financial year. A series that
// cannot meet it is refused when it is set (core.js gaSeriesCheck), and a posting whose number would pass 16 characters is refused
// before it is minted (gaCheckGstNumber), the default series included.
//
// The writes take the `qc` / `oc` of the transaction their route opened and use nothing else (the pool is one client on Vercel). The
// reads (gaNumberingView) go through the pool.

import { q, one } from './db.js';
import { gaAudit } from './ga-audit.js';
import { gaError } from './ga-errors.js';
import { gaIdOf, gaOptionalText } from './ga-masters.js';
import { GA_VOUCHER_TYPES, gaPrefix } from './ga-rules.js';
import { lockDocNumber, nextNumberFrom } from './helpers.js';
import { plantDateStr } from './plant-calendar.js';
import {
  GA_GST_NUMBER_MAX, GA_GST_NUMBER_RULE, GA_SERIES_TYPES, gaFySwap, gaGstNumberOk, gaIsGstDoc, gaSeriesCheck, gaSeriesClash, gaSeriesNumber,
  gaSeriesTypeLabel,
} from '../../client/src/lib/general-accounting/core.js';

const GA_SERIES_TEXT_LOCK = 764102;    // a series' text, while a number is minted from it
const GA_SERIES_CONFIG_LOCK = 764103;  // the one change of a series at a time, across the books
const GA_SERIES_COLS = `id, book_id, year_id, voucher_type, prefix, suffix, width, start_no, restart, notes, created_by_id, created_by,
  created_at, updated_by_id, updated_by, updated_at`;

const gaBad = (message, field) => gaError(400, 'GA_BAD_INPUT', message, field ? { field } : {});

function gaActor(actor) {
  const name = typeof actor?.name === 'string' ? actor.name.trim() : '';
  if (!name) throw new Error('A numbering write needs to know who is acting: pass { id, name }');
  return { id: Number.isSafeInteger(actor.id) ? actor.id : null, name };
}

// The financial years a default series can ever name: 2000-01 to 2099-00, as ga-masters.js allows a year label.
const GA_FY_SHORTS = Object.freeze(Array.from({ length: 100 }, (_, i) => {
  const from = 2000 + i;
  return `${String(from % 100).padStart(2, '0')}${String((from + 1) % 100).padStart(2, '0')}`;
}));

// ── Minting (called by ga-vouchers.js gaPostLocked, inside the posting's transaction) ───────────────────────────────

// The series set for a posting, or null for the default: the voucher's book and type, in the year of its month (ctx.year, from
// gaVoucherCtx). The year's own series if it has one; else the latest earlier year's, when that one never restarts (it runs on);
// else none. The Opening voucher always takes the default.
export async function gaSeriesFor(oc, ctx) {
  const type = ctx?.v?.voucher_type;
  if (!GA_SERIES_TYPES.includes(type) || ctx?.year?.id == null) return null;
  const row = await oc(
    `SELECT s.prefix, s.suffix, s.width, s.start_no, s.restart, s.year_id
       FROM ga_number_series s JOIN ga_years y ON y.id = s.year_id
      WHERE s.book_id = $1 AND s.voucher_type = $2
        AND y.start_date <= (SELECT start_date FROM ga_years WHERE id = $3)
      ORDER BY y.start_date DESC LIMIT 1`, [ctx.v.book_id, type, ctx.year.id]);
  if (!row) return null;
  return row.year_id === ctx.year.id || row.restart === 'never' ? row : null;
}

// The highest counter any voucher number of the books carries in a series' text (capitals and small letters alike), or 0. `run` is
// the transaction's oc, or the pool's one for a preview.
async function gaTopCounter(run, { prefix, suffix }) {
  const row = await run(
    `SELECT MAX(substr(number, length($1) + 1, length(number) - length($1) - length($2))::numeric) AS top
       FROM ga_vouchers
      WHERE number IS NOT NULL AND length(number) > length($1) + length($2)
        AND upper(left(number, length($1))) = upper($1)
        AND upper(right(number, length($2))) = upper($2)
        AND substr(number, length($1) + 1, length(number) - length($1) - length($2)) ~ '^[0-9]+$'`, [prefix, suffix]);
  return row?.top == null ? 0 : Number(row.top);
}

// The next number of a set series, minted: the text's lock, then the highest counter in the books plus one, never below the first
// number. The caller holds the series key (gaVoucherCtx) and the voucher row.
export async function gaMintFromSeries(oc, ctx, series) {
  await oc('SELECT pg_advisory_xact_lock($1, hashtext($2))', [GA_SERIES_TEXT_LOCK, `${series.prefix.toUpperCase()}|${series.suffix.toUpperCase()}`]);
  const top = await gaTopCounter(oc, series);
  return gaSeriesNumber(series, Math.max(series.start_no, top + 1));
}

// A GST document's number past 16 characters, or with a character the rule does not take, refused before it is written (409). Any
// other voucher's number passes. The default series meets the rule for a book code of two or three letters below 1,00,000 vouchers a
// year; a four-letter book code needs a series of its own for its GST documents.
export function gaCheckGstNumber(type, number) {
  if (!gaIsGstDoc(type)) return;
  if (gaGstNumberOk(number)) return;
  throw gaError(409, 'GA_BAD_INPUT', `This ${gaSeriesTypeLabel(type).toLowerCase()} would be numbered ${number}, which is ${String(number).length} `
    + `characters. A GST document number is ${GA_GST_NUMBER_MAX} at most, of letters, numerals, "-" and "/" (${GA_GST_NUMBER_RULE.title}). `
    + 'Set a shorter series in Setup › Numbering, then post it.', { field: 'number' });
}

// ── Setting a series ─────────────────────────────────────────────────────────────────────────────────────────────────

// Why a series' numbers could be another's, as sentences: [{ kind, message }], empty when none could. `self` is the series as it would
// be kept with its book, type and year ({ book_id, voucher_type, year: { id, label, short, start_date, end_date }, prefix, suffix,
// restart }); `exceptId` the row it replaces. Read in the caller's transaction, under the configuration lock.
export async function gaSeriesConflicts(qc, self, { exceptId = null } = {}) {
  const out = [];
  const shown = gaSeriesNumber({ ...self, width: self.width ?? 4 }, 1);
  const books = await qc('SELECT id, code, name FROM ga_books ORDER BY id');
  const bookOf = new Map(books.map(b => [b.id, b]));

  // Every other series set, in any book.
  const rows = await qc(
    `SELECT s.id, s.book_id, s.voucher_type, s.prefix, s.suffix, s.restart, y.label AS year_label
       FROM ga_number_series s JOIN ga_years y ON y.id = s.year_id
      WHERE s.id IS DISTINCT FROM $1::int ORDER BY s.id`, [exceptId]);
  for (const r of rows) {
    if (!gaSeriesClash(self, r)) continue;
    const oneCount = self.restart === 'never' && r.restart === 'never' && r.book_id === self.book_id && r.voucher_type === self.voucher_type;
    if (oneCount) continue;
    const owner = bookOf.get(r.book_id);
    out.push({
      kind: 'series',
      message: `${shown} could also be a number of ${owner?.code ?? 'another book'}'s ${gaSeriesTypeLabel(r.voucher_type).toLowerCase()} series for `
        + `${r.year_label} (${gaSeriesNumber({ ...r, width: 4 }, 1)}…). A number is used once across the books: give this series other text`
        + (r.book_id === self.book_id && r.voucher_type === self.voucher_type ? ', or let both run on (never restart) as one count.' : '.'),
    });
  }

  // Every default series of every book, type and year, but this one's own (whose numbers this series simply follows on from).
  for (const b of books) {
    for (const type of Object.keys(GA_VOUCHER_TYPES)) {
      for (const short of GA_FY_SHORTS) {
        if (b.id === self.book_id && type === self.voucher_type && short === self.year.short) continue;
        const prefix = gaPrefix(b.code, type, short);
        if (!gaSeriesClash(self, { prefix, suffix: '' })) continue;
        out.push({
          kind: 'default',
          message: `${shown} could also be a number of ${b.code}'s default ${gaSeriesTypeLabel(type).toLowerCase()} series (${prefix}0001…). `
            + 'Give this series text that no default number can have.',
        });
        break;
      }
    }
  }

  // Numbers already in the books that read as this series' and are not its own: its own are this book's numbers of this type, in this
  // year for a series that restarts, or in any year for one that runs on.
  const taken = await qc(
    `SELECT v.number, v.book_id, v.voucher_type, v.voucher_date
       FROM ga_vouchers v
      WHERE v.number IS NOT NULL AND length(v.number) > length($1) + length($2)
        AND upper(left(v.number, length($1))) = upper($1) AND upper(right(v.number, length($2))) = upper($2)
        AND substr(v.number, length($1) + 1, length(v.number) - length($1) - length($2)) ~ '^[0-9]+$'
        AND NOT (v.book_id = $3 AND v.voucher_type = $4 AND ($5::boolean OR (v.voucher_date >= $6 AND v.voucher_date <= $7)))
      ORDER BY v.id LIMIT 3`,
    [self.prefix, self.suffix, self.book_id, self.voucher_type, self.restart === 'never', self.year.start_date, self.year.end_date]);
  for (const t of taken) {
    out.push({
      kind: 'numbers',
      message: `${t.number} is already a number in ${bookOf.get(t.book_id)?.code ?? 'another book'}'s books (a ${gaSeriesTypeLabel(t.voucher_type).toLowerCase()} `
        + `dated ${t.voucher_date}), and it reads as this series'. Give this series other text.`,
    });
  }
  return out;
}

// The facts a series is set against: its book (FOR KEY SHARE), its year (one of the book's), and the type. 400 for a type that takes
// no series, 404 for a year that is not the book's.
async function gaSeriesPlace(oc, { book_id, year_id, voucher_type }) {
  const bookId = gaIdOf(book_id);
  if (bookId == null) throw gaBad('Say which book the series is for.', 'book_id');
  if (typeof voucher_type !== 'string' || !GA_SERIES_TYPES.includes(voucher_type)) {
    throw gaBad(`A series is set for one of: ${GA_SERIES_TYPES.map(gaSeriesTypeLabel).join(', ')}. The Opening voucher keeps the default.`, 'voucher_type');
  }
  const yearId = gaIdOf(year_id);
  if (yearId == null) throw gaBad('Say which financial year the series is for.', 'year_id');
  const book = await oc('SELECT id, code, name FROM ga_books WHERE id = $1 FOR KEY SHARE', [bookId]);
  if (!book) throw gaError(404, 'GA_NOT_FOUND');
  const year = await oc('SELECT id, label, short, start_date, end_date FROM ga_years WHERE id = $1 AND book_id = $2', [yearId, bookId]);
  if (!year) throw gaError(404, 'GA_NOT_FOUND', "That financial year isn't one of this book's.");
  return { book, year, type: voucher_type };
}

// How many of the year's vouchers of the type are already numbered, and the first and last of them: what a series set mid-year is
// told (a warning: the GST rule allows more than one series in a year).
async function gaYearNumbers(run, { bookId, type, year }) {
  const row = await run(
    `WITH v AS (SELECT id, number, posted_at FROM ga_vouchers
                 WHERE book_id = $1 AND voucher_type = $2 AND number IS NOT NULL AND voucher_date >= $3 AND voucher_date <= $4)
     SELECT (SELECT COUNT(*)::int FROM v) AS n,
            (SELECT number FROM v ORDER BY posted_at, id LIMIT 1) AS first,
            (SELECT number FROM v ORDER BY posted_at DESC, id DESC LIMIT 1) AS last`,
    [bookId, type, year.start_date, year.end_date]);
  return { count: row?.n ?? 0, first: row?.first ?? null, last: row?.last ?? null };
}

const gaSeriesOut = row => (row ? { ...row } : null);

// Set (make or change) the series of a book's voucher type for a financial year (body: { book_id, year_id, voucher_type, prefix, suffix,
// width, start_no, restart, notes }). Refused, in this order: the fields (400, core.js gaSeriesCheck's sentences, the field named); a
// series whose numbers could be another's (409 GA_EXISTS, gaSeriesConflicts' first sentence, all of them in `conflicts`). Answers
// { series, warnings, next_number }. The admin's (the route asks). `source` is the audit row's.
export async function gaSaveSeries(qc, oc, input, actor, { source = 'ui' } = {}) {
  const by = gaActor(actor);
  const body = input ?? {};
  const { book, year, type } = await gaSeriesPlace(oc, body);
  const checked = gaSeriesCheck(body, { type, year: year.label });
  if (checked.problems.length) throw gaBad(checked.problems[0].message, checked.problems[0].field);
  const notes = gaOptionalText(body.notes, 'notes', 500);

  await oc('SELECT pg_advisory_xact_lock($1, hashtext($2))', [GA_SERIES_CONFIG_LOCK, 'ga-number-series']);
  await lockDocNumber(gaPrefix(book.code, type, year.short), oc);
  const before = await oc(
    `SELECT ${GA_SERIES_COLS} FROM ga_number_series WHERE book_id = $1 AND year_id = $2 AND voucher_type = $3 FOR UPDATE`,
    [book.id, year.id, type]);
  const self = { ...checked.series, book_id: book.id, voucher_type: type, year };
  const conflicts = await gaSeriesConflicts(qc, self, { exceptId: before?.id ?? null });
  if (conflicts.length) throw gaError(409, 'GA_EXISTS', conflicts[0].message, { field: 'prefix', conflicts });

  const s = checked.series;
  const same = before && before.prefix === s.prefix && before.suffix === s.suffix && before.width === s.width
    && before.start_no === s.start_no && before.restart === s.restart && (before.notes ?? null) === notes;
  let row = before;
  if (!before) {
    row = await oc(
      `INSERT INTO ga_number_series (book_id, year_id, voucher_type, prefix, suffix, width, start_no, restart, notes,
                                     created_by_id, created_by, updated_by_id, updated_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $10, $11) RETURNING ${GA_SERIES_COLS}`,
      [book.id, year.id, type, s.prefix, s.suffix, s.width, s.start_no, s.restart, notes, by.id, by.name]);
  } else if (!same) {
    row = await oc(
      `UPDATE ga_number_series SET prefix = $2, suffix = $3, width = $4, start_no = $5, restart = $6, notes = $7,
              updated_by_id = $8, updated_by = $9, updated_at = now()
        WHERE id = $1 RETURNING ${GA_SERIES_COLS}`,
      [before.id, s.prefix, s.suffix, s.width, s.start_no, s.restart, notes, by.id, by.name]);
  }
  if (!before || !same) {
    await gaAudit(qc, {
      bookId: book.id, entity: 'number_series', entityId: row.id, action: before ? 'edit' : 'create', userId: by.id, userName: by.name, source,
      before: before ? { ...gaSeriesOut(before), year: year.label } : null, after: { ...gaSeriesOut(row), year: year.label },
    });
  }

  const warnings = [...checked.warnings];
  const used = await gaYearNumbers(oc, { bookId: book.id, type, year });
  const top = await gaTopCounter(oc, s);
  const next = gaSeriesNumber(s, Math.max(s.start_no, top + 1));
  if (used.count > 0 && top === 0) {
    warnings.push({
      kind: 'mid_year',
      message: `${used.count} ${gaSeriesTypeLabel(type).toLowerCase()} voucher${used.count === 1 ? ' is' : 's are'} already numbered in ${year.label}`
        + `${used.first ? ` (${used.first}${used.last && used.last !== used.first ? ` … ${used.last}` : ''})` : ''}. From now on new ones are numbered `
        + `${next} onwards: two series in one year, which the GST rule allows ("in one or multiple series").`,
    });
  }
  return { series: gaSeriesOut(row), warnings, next_number: next };
}

// ── The switch from Tally (design 2026-11-21 own invoicing §8.11, §10.4) ──────────────────────────────────────────

const GA_SWITCH_TYPES = Object.freeze(['sales', 'credit_note', 'debit_note']);

// The book's switch: the first of the month from which General Accounting, not Tally, issues its sales invoices, credit notes and debit notes
// (ga_arap_settings.own_invoicing_from, or null), the year it falls in, that year's series of the three types, and the highest counter of
// the sales series' text in the books (an imported Tally invoice carries its own number, so the next one GA gives is past it). A read.
export async function gaSwitchView(rd, bookId) {
  const date = (await rd('SELECT own_invoicing_from FROM ga_arap_settings WHERE book_id = $1', [bookId]))[0]?.own_invoicing_from ?? null;
  const day = date ?? plantDateStr();
  const year = (await rd(`SELECT id, label, short, start_date, end_date FROM ga_years WHERE book_id = $1 AND start_date <= $2 AND end_date >= $2`,
    [bookId, day]))[0] ?? null;
  const rows = year ? await rd(`SELECT ${GA_SERIES_COLS} FROM ga_number_series WHERE book_id = $1 AND year_id = $2 AND voucher_type = ANY($3::text[])`,
    [bookId, year.id, [...GA_SWITCH_TYPES]]) : [];
  const series = Object.fromEntries(GA_SWITCH_TYPES.map(t => [t, gaSeriesOut(rows.find(r => r.voucher_type === t) ?? null)]));
  const oneRow = async (sql, args) => (await rd(sql, args))[0] ?? null;   // gaTopCounter reads one row, as the posting's oc gives it
  return { date, year, series, top: { sales: series.sales ? await gaTopCounter(oneRow, series.sales) : null } };
}

// Make the switch (PUT /general-accounting/numbering-switch, an admin's): { book_id, date, sales, credit_note, debit_note, reason }. The date is
// the first of a month in one of the book's years; each series ({ prefix, suffix, width, start_no }, restarting yearly) is set for that year
// through gaSaveSeries, with every check it makes — a series of digits only is refused, and so is one whose numbers could be another's —
// and all of it in the route's one transaction, so a refusal of any saves none. The sales series is set in Tally's text, from one past
// Tally's last invoice, cancelled ones counted; the notes start series of their own. Audited with the reason. Answers the view, the
// series' warnings, and their next numbers.
export async function gaSaveSwitch(qc, oc, input, actor) {
  const by = gaActor(actor);
  const body = input ?? {};
  const bookId = gaIdOf(body.book_id);
  if (bookId == null) throw gaBad('Say which book the switch is for.', 'book_id');
  if (typeof body.date !== 'string' || !/^[0-9]{4}-[0-9]{2}-01$/.test(body.date)) {
    throw gaBad('The switch is on the first of a month, written YYYY-MM-01.', 'date');
  }
  const reason = gaOptionalText(body.reason, 'reason', 500);
  if (!reason) throw gaError(400, 'GA_REASON_REQUIRED', 'Say why: the switch is kept in the activity log.', { field: 'reason' });
  const year = await oc(`SELECT id, label FROM ga_years WHERE book_id = $1 AND start_date <= $2 AND end_date >= $2`, [bookId, body.date]);
  if (!year) throw gaBad('That date is in no financial year of this book.', 'date');
  await oc('SELECT pg_advisory_xact_lock($1, hashtext($2))', [GA_SERIES_CONFIG_LOCK, 'ga-number-series']);
  const was = await oc('SELECT own_invoicing_from FROM ga_arap_settings WHERE book_id = $1 FOR UPDATE', [bookId]);
  const saved = {};
  const warnings = [];
  const next = {};
  for (const type of GA_SWITCH_TYPES) {
    const s = body[type];
    if (s == null || typeof s !== 'object' || Array.isArray(s)) throw gaBad(`Give the ${gaSeriesTypeLabel(type).toLowerCase()} series.`, type);
    const done = await gaSaveSeries(qc, oc, {
      book_id: bookId, year_id: year.id, voucher_type: type, prefix: s.prefix ?? '', suffix: s.suffix ?? '', width: s.width, start_no: s.start_no,
      restart: 'yearly', notes: 'Set with the switch from Tally',
    }, actor);
    saved[type] = done.series;
    next[type] = done.next_number;
    warnings.push(...done.warnings.map(w => ({ ...w, voucher_type: type })));
  }
  await oc(
    `INSERT INTO ga_arap_settings (book_id, own_invoicing_from, created_by_id, created_by) VALUES ($1, $2, $3, $4)
     ON CONFLICT (book_id) DO UPDATE SET own_invoicing_from = EXCLUDED.own_invoicing_from, updated_by_id = $3, updated_by = $4, updated_at = now()
     RETURNING book_id`, [bookId, body.date, by.id, by.name]);
  await gaAudit(qc, {
    bookId, entity: 'numbering_switch', entityId: bookId, action: 'set', userId: by.id, userName: by.name, reason,
    before: { date: was?.own_invoicing_from ?? null }, after: { date: body.date, year: year.label, series: saved },
  });
  return { ...await gaSwitchView(qc, bookId), warnings, next_numbers: next };
}

// Remove a book's series for a type and year (body: { reason }, required): its numbers stay as they are, and the next posting of that
// type in that year takes the series an earlier year runs on with, or the default. Audited with the reason. The admin's.
export async function gaDeleteSeries(qc, oc, id, actor, { reason } = {}) {
  const by = gaActor(actor);
  const seriesId = gaIdOf(id);
  if (seriesId == null) throw gaError(404, 'GA_NOT_FOUND');
  const why = gaOptionalText(reason, 'reason', 500);
  const seen = await oc(
    `SELECT s.id, s.book_id, s.voucher_type, b.code, y.short, y.label FROM ga_number_series s
       JOIN ga_books b ON b.id = s.book_id JOIN ga_years y ON y.id = s.year_id WHERE s.id = $1`, [seriesId]);
  if (!seen) throw gaError(404, 'GA_NOT_FOUND');
  if (!why) throw gaError(400, 'GA_REASON_REQUIRED', 'Say why the series is removed: it is kept in the activity log.');
  await oc('SELECT pg_advisory_xact_lock($1, hashtext($2))', [GA_SERIES_CONFIG_LOCK, 'ga-number-series']);
  await lockDocNumber(gaPrefix(seen.code, seen.voucher_type, seen.short), oc);
  const before = await oc(`SELECT ${GA_SERIES_COLS} FROM ga_number_series WHERE id = $1 FOR UPDATE`, [seriesId]);
  if (!before) throw gaError(404, 'GA_NOT_FOUND');
  await oc('DELETE FROM ga_number_series WHERE id = $1 RETURNING id', [seriesId]);
  await gaAudit(qc, {
    bookId: before.book_id, entity: 'number_series', entityId: seriesId, action: 'delete', userId: by.id, userName: by.name, reason: why,
    before: { ...gaSeriesOut(before), year: seen.label }, after: null,
  });
  return { removed: gaSeriesOut(before) };
}

// Carry a year's series into the next (the year-end close, and Setup › Numbering): each series of `fromYear` that restarts every 1 April,
// for a type the next year has no series of, is set for `toYear` with the year in its text moved on (2026-27 → 2027-28, 26-27 → 27-28,
// 2627 → 2728, …: core.js gaFySwap) and its count from 1. One whose text names no year is skipped (its numbers would repeat), and so is
// one refused as a clash: each is listed with why. A series that never restarts needs nothing: it runs on by itself. Answers
// { carried: [{ voucher_type, from, to }], skipped: [{ voucher_type, reason }], running: [{ voucher_type, series }] }.
export async function gaCarrySeries(qc, oc, { bookId, fromYearId, toYearId }, actor) {
  const from = await oc('SELECT id, label, short, start_date, end_date FROM ga_years WHERE id = $1 AND book_id = $2', [fromYearId, bookId]);
  const to = await oc('SELECT id, label, short, start_date, end_date FROM ga_years WHERE id = $1 AND book_id = $2', [toYearId, bookId]);
  if (!from || !to) throw gaError(404, 'GA_NOT_FOUND', "That financial year isn't one of this book's.");
  if (to.start_date <= from.start_date) throw gaBad('A series is carried into a later year.', 'to_year_id');
  const rows = await qc(`SELECT ${GA_SERIES_COLS} FROM ga_number_series WHERE book_id = $1 AND year_id = $2 ORDER BY id`, [bookId, from.id]);
  const have = new Set((await qc('SELECT voucher_type FROM ga_number_series WHERE book_id = $1 AND year_id = $2', [bookId, to.id])).map(r => r.voucher_type));
  const out = { carried: [], skipped: [], running: [] };
  for (const r of rows) {
    const label = gaSeriesTypeLabel(r.voucher_type);
    if (r.restart === 'never') { out.running.push({ voucher_type: r.voucher_type, series: gaSeriesNumber(r, 1) }); continue; }
    if (have.has(r.voucher_type)) { out.skipped.push({ voucher_type: r.voucher_type, reason: `${to.label} already has a ${label.toLowerCase()} series.` }); continue; }
    const prefix = gaFySwap(r.prefix, from.label, to.label);
    const suffix = gaFySwap(r.suffix, from.label, to.label);
    if (!prefix.changed && !suffix.changed) {
      out.skipped.push({ voucher_type: r.voucher_type, reason: `The ${label.toLowerCase()} series ${gaSeriesNumber(r, 1)} names no year, so ${to.label} needs text of its own: set it in Setup › Numbering.` });
      continue;
    }
    try {
      const made = await gaSaveSeries(qc, oc, {
        book_id: bookId, year_id: to.id, voucher_type: r.voucher_type, prefix: prefix.text, suffix: suffix.text, width: r.width, start_no: 1,
        restart: 'yearly', notes: `Carried forward from ${from.label}`,
      }, actor);
      out.carried.push({ voucher_type: r.voucher_type, from: gaSeriesNumber(r, 1), to: gaSeriesNumber(made.series, 1) });
    } catch (e) {
      if (!(e?.status >= 400 && e.status < 500)) throw e;
      out.skipped.push({ voucher_type: r.voucher_type, reason: e.message });
    }
  }
  return out;
}

// ── The screen's read (Setup › Numbering) ────────────────────────────────────────────────────────────────────────────

// The next number of the default series, previewed (nothing is locked or minted).
async function gaDefaultNext(prefix) {
  const row = await one(
    `SELECT number AS n FROM ga_vouchers WHERE left(number, length($1)) = $1 AND substr(number, length($1) + 1) ~ '^[0-9]+$'
      ORDER BY length(number) DESC, number DESC LIMIT 1`, [prefix]);
  return nextNumberFrom(prefix, row?.n ? [row.n] : []);
}

// A book's numbering for one financial year (?year, else the year that holds today, else the latest): for every type a series can be
// set for, and the Opening voucher, what numbers it now: the year's own series, one that runs on from an earlier year, or the default;
// the next number a posting would take (a preview: nothing is minted); how many of the year's vouchers of the type are numbered, and the
// last; and whether it is a GST document. With the book's years and the rule, cited.
export async function gaNumberingView(bookId, { year: yearId } = {}) {
  const book = await one('SELECT id, code, name FROM ga_books WHERE id = $1', [bookId]);
  if (!book) throw gaError(404, 'GA_NOT_FOUND');
  const years = await q('SELECT id, label, short, start_date, end_date FROM ga_years WHERE book_id = $1 ORDER BY start_date', [bookId]);
  const asked = gaIdOf(yearId);
  if (yearId != null && yearId !== '' && asked == null) throw gaBad('year must be a financial year id.', 'year');
  const today = plantDateStr();
  const year = (asked != null ? years.find(y => y.id === asked) : null)
    ?? years.find(y => y.start_date <= today && today <= y.end_date) ?? years[years.length - 1] ?? null;
  if (asked != null && (!year || year.id !== asked)) throw gaError(404, 'GA_NOT_FOUND', "That financial year isn't one of this book's.");
  if (!year) return { book, years, year: null, types: [], rule: GA_GST_NUMBER_RULE };

  const rows = await q(
    `SELECT ${GA_SERIES_COLS.split(',').map(c => `s.${c.trim()}`).join(', ')}, y.label AS year_label, y.start_date AS year_start
       FROM ga_number_series s JOIN ga_years y ON y.id = s.year_id
      WHERE s.book_id = $1 AND y.start_date <= $2 ORDER BY y.start_date DESC, s.id`, [bookId, year.start_date]);
  const types = [];
  for (const type of [...GA_SERIES_TYPES, 'opening']) {
    const latest = rows.find(r => r.voucher_type === type) ?? null;
    const own = latest && latest.year_id === year.id ? latest : null;
    const carried = !own && latest?.restart === 'never' ? latest : null;
    const series = own ?? carried;
    const defaultPrefix = gaPrefix(book.code, type, year.short);
    const next = series ? gaSeriesNumber(series, Math.max(series.start_no, (await gaTopCounter(one, series)) + 1)) : await gaDefaultNext(defaultPrefix);
    const used = await gaYearNumbers(one, { bookId, type, year });
    types.push({
      voucher_type: type, label: gaSeriesTypeLabel(type), gst_document: gaIsGstDoc(type), settable: GA_SERIES_TYPES.includes(type),
      source: own ? 'own' : carried ? 'carried' : 'default',
      series: series ? gaSeriesOut(series) : null,
      carried_from: carried ? carried.year_label : null,
      default_prefix: defaultPrefix,
      next_number: next,
      next_too_long: gaIsGstDoc(type) && next.length > GA_GST_NUMBER_MAX,
      used,
    });
  }
  return { book, years, year, types, rule: GA_GST_NUMBER_RULE };
}

// ── Demo (local preview only) ────────────────────────────────────────────────────────────────────────────────────────

// The Core slice's demo records, made through this module's own writes so they are real, audited changes: the demo book's sales series
// "DCC/<yy-yy>/" with a four-digit counter, for the financial year that holds today (2026-27 on the preview: DCC/26-27/0001…). The
// features are left at their defaults. `actors` names the logins of the demo; the admin (or the MD) sets the series.
export async function gaSeedCoreDemo(qc, oc, { bookId, actors = {} } = {}) {
  const actor = actors.admin ?? actors.md ?? actors.owner ?? Object.values(actors)[0];
  if (!actor) throw new Error('gaSeedCoreDemo needs an actor: pass actors.admin (or actors.md)');
  const today = plantDateStr();
  const year = await oc(
    `SELECT id, label FROM ga_years WHERE book_id = $1
      ORDER BY (start_date <= $2 AND end_date >= $2) DESC, start_date DESC LIMIT 1`, [bookId, today]);
  if (!year) throw new Error(`gaSeedCoreDemo: book ${bookId} has no financial year`);
  const yy = `${year.label.slice(2, 4)}-${year.label.slice(5, 7)}`;
  const made = await gaSaveSeries(qc, oc, {
    book_id: bookId, year_id: year.id, voucher_type: 'sales', prefix: `DCC/${yy}/`, suffix: '', width: 4, start_no: 1, restart: 'yearly',
    notes: 'Demo sales series (Demo)',
  }, actor);
  return { series: [made.series] };
}
