// General Accounting — the tax and legal rules a book starts with (design 2026-11-20 §10, master design W1 additions for S3).
//
// Every row is seeded PROPOSED. A proposed rule drives nothing (gaActiveRules reads active rules only): a person with rule_review,
// other than the one who proposed it, reviews each one in Compliance › Rules, and only then is it active. Every row carries where
// it comes from (source_title, source_url, source_kind), when it was last checked (last_verified_on, verified_by) and how sure we
// are (confidence): 'verified' means the text was read on a government page (gov.in); 'needs_professional_confirmation' means a
// professional must confirm it before use (a secondary source, or an applicability that depends on the business's own facts).
//
// GA_SEED_RULES_DESIGN is EXACTLY the table of design §10, row for row. GA_SEED_RULES_ADDED are the rules the master design's W1
// additions need (GSTR-9, the 180-day and rule 42 ITC workings, TDS interest, the no-PAN rate, the tax-audit cash limits), each read
// on an official page by this slice on 2026-11-20 or marked to confirm. GA_SEED_RULES_IT2026 are the income-tax gaps the research of
// 2026-11-21 found (design 2026-11-21 §E): versions 2 of TCS on scrap, professional fees and contractors, the TDS natures and
// reference rules the registry lacked, and the income-tax dates for the calendar; each row carries its own change_reason. A rule's
// params are what the code reads (machine-readable); its title and applicability are what a person reads.
//
// The shapes the code reads (ga-compliance*.js, ga-arap-build.js and lib/general-accounting/compliance.js):
//   gst_rate        { hsn_prefixes: ['481910', …], rate }                      a supply whose HSN starts with a prefix takes `rate` %
//   tds_rate        { section, table_item, rates: { individual_huf, company, firm, other, no_pan }, threshold_single,
//                     threshold_aggregate, variants?: { name: { rates, threshold_…? } } }   thresholds in whole RUPEES, as the law
//                     states them; a variant the form picks is laid over the rule's params (a threshold set to null there is none)
//   tcs_rate        { section, table_item, rates: { …, no_pan } | rate, hsn_prefixes? }   the sales form's TCS takes rates by the
//                     buyer's kind (no_pan without a PAN), else `rate`; a line whose HSN starts with a prefix prompts TCS
//   a return or a payment that falls due (the calendar reads every active rule whose params name a `return`):
//                   { return, needs: 'gst' | 'tds', frequency: 'by_filing' | 'monthly' | 'quarterly' | 'annual',
//                     monthly: { due_day }, qrmp: { due_day } | { qrmp_due_day_by_state: { '03': 24, … } },
//                     quarterly: { due: { Q1: 'MM-DD', … } }, annual: { due: 'MM-DD' }, march_due: 'MM-DD',
//                     qrmp_payment: { return, due_day } }
//     by_filing follows the book's GST filing (monthly, or quarterly under QRMP); a monthly due day is in the month after the
//     period. A quarter's MM-DD is taken as written, in the year the FY starts unless it is Q4's or falls in January to March (then
//     the next): a statement's falls after its quarter (Q1 '07-31'), advance tax's inside it (Q1 '06-15'). An annual MM-DD falls in
//     the year after the FY starts. needs absent: on every book's calendar; 'tds': a book whose tax profile says it deducts TDS (the
//     TCS dates ride on it too: the calendar has no TCS switch).
//
// gaSeedTaxRules(qc, oc, { bookId, actor, source }) writes the rows a book does not have yet (by rule_key and version), each with
// its own `propose` audit row, a second version superseding the first. Run twice, it writes nothing the second time.
// It takes the transaction's qc / oc and nothing else (the pool is one client on Vercel).

import { gaAudit } from './ga-audit.js';

const DESIGN = 'Design §10 of the General Accounting build (checked 2026-11-20)';
const S3 = 'Compliance slice (S3): read on the official page on 2026-11-20';
const CHECKED = '2026-11-20';

const CBIC_RULE = (chapter, rule) => `https://taxinformation.cbic.gov.in/content/html/tax_repository/gst/rules/cgst_rules/active/chapter${chapter}/rule${rule}_v1.00.html`;
const ITD_RATES = 'https://wm.incometaxindia.gov.in/web/guest/w/tds-rates';
const ITD_TDS_FAQ = 'https://www.incometaxindia.gov.in/documents/d/guest/faqs-on-tax-deducted-source';
const ITD_TRANSITION = 'https://www.incometaxindia.gov.in/documents/81799/11848482/FAQs-on-Interplay-and-Transition.pdf';
const PIB_56 = 'https://static.pib.gov.in/WriteReadData/specificdocs/documents/2025/sep/doc202594627601.pdf';

// QRMP: the day GSTR-3B of a quarter is due, by the state of the principal place of business (CGST Rules r.61(1)(ii), its Table).
// Row 1 (the twenty-second): Chhattisgarh, Madhya Pradesh, Gujarat, Maharashtra, Karnataka, Goa, Kerala, Tamil Nadu, Telangana,
// Andhra Pradesh, the UTs of Daman and Diu and Dadra and Nagar Haveli, Puducherry, Andaman and Nicobar Islands, Lakshadweep.
// Row 2 (the twenty-fourth): Himachal Pradesh, Punjab, Uttarakhand, Haryana, Rajasthan, Uttar Pradesh, Bihar, Sikkim, Arunachal
// Pradesh, Nagaland, Manipur, Mizoram, Tripura, Meghalaya, Assam, West Bengal, Jharkhand, Odisha, the UTs of Jammu and Kashmir,
// Ladakh, Chandigarh, Delhi. A state code the Table does not name (97 Other Territory, 99 Centre Jurisdiction, 28 the undivided
// Andhra Pradesh) has no day here: the calendar says so rather than guessing.
const QRMP_3B_22 = ['22', '23', '24', '27', '29', '30', '32', '33', '36', '37', '25', '26', '34', '35', '31'];
const QRMP_3B_24 = ['02', '03', '05', '06', '08', '09', '10', '11', '12', '13', '14', '15', '16', '17', '18', '19', '20', '21', '01', '38', '04', '07'];
const QRMP_3B_DAY = Object.freeze(Object.fromEntries([...QRMP_3B_22.map(c => [c, 22]), ...QRMP_3B_24.map(c => [c, 24])]));

const tdsRates = (rate, noPan = 20) => ({ individual_huf: rate, company: rate, firm: rate, other: rate, no_pan: noPan });

// ── design §10, row for row ──────────────────────────────────────────────────────────────────────────────────────────────────────
export const GA_SEED_RULES_DESIGN = Object.freeze([
  {
    rule_key: 'IN.GST.RATE.4819', version: 1, area: 'gst_rate',
    title: 'Cartons, boxes and cases of paper or paperboard (HSN 4819 10, 4819 20): GST 12%',
    params: { hsn_prefixes: ['481910', '481920'], rate: 12 },
    applicability: 'Supplies of goods under HSN 4819 10 or 4819 20 before 22 September 2025. The window is seeded from 1 April 2025, '
      + 'as far back as these books need; the rate notification\'s number is still to confirm.',
    effective_from: '2025-04-01', effective_to: '2025-09-21',
    source_title: 'PIB: annexure to the recommendations of the 56th GST Council meeting', source_url: PIB_56, source_kind: 'official',
    last_verified_on: CHECKED, verified_by: DESIGN, confidence: 'verified',
  },
  {
    rule_key: 'IN.GST.RATE.4819', version: 2, area: 'gst_rate', supersedes_version: 1,
    title: 'Cartons, boxes and cases of paper or paperboard (HSN 4819 10, 4819 20): GST 5%',
    params: { hsn_prefixes: ['481910', '481920'], rate: 5, references: ['https://www.pib.gov.in/FactsheetDetails.aspx?Id=149265'] },
    applicability: 'Supplies of goods under HSN 4819 10 or 4819 20 from 22 September 2025.',
    effective_from: '2025-09-22', effective_to: null,
    source_title: 'PIB: annexure to the recommendations of the 56th GST Council meeting, and the PIB factsheet', source_url: PIB_56,
    source_kind: 'official', last_verified_on: CHECKED, verified_by: DESIGN, confidence: 'verified',
  },
  {
    rule_key: 'IN.GST.RATE.4810', version: 1, area: 'gst_rate',
    title: 'Coated paper and paperboard (HSN 4810): GST 18%',
    params: { hsn_prefixes: ['4810'], rate: 18 },
    applicability: 'Supplies of goods under HSN 4810 from 22 September 2025. Read on a secondary source only: confirm the rate against '
      + 'the rate notification before use.',
    effective_from: '2025-09-22', effective_to: null,
    source_title: 'Secondary source (a taxguru article on "GST 2.0"); not yet read on an official page', source_url: null, source_kind: 'secondary',
    last_verified_on: CHECKED, verified_by: DESIGN, confidence: 'needs_professional_confirmation',
  },
  {
    rule_key: 'IN.GST.SUPPLY.SPLIT', version: 1, area: 'gst_supply',
    title: 'Intra-State or inter-State: CGST + SGST, or IGST',
    params: {
      compare: 'supplier_state_vs_place_of_supply', same_state: ['cgst', 'sgst'], different_state: ['igst'],
      place_of_supply_goods: 'where the movement of the goods terminates (IGST Act s.10); for an unregistered buyer, the address on record',
      references: [
        'https://taxinformation.cbic.gov.in/content/html/tax_repository/gst/acts/2017_IGST_Act/active/chapteriv/section8_v1.00.html',
        'https://taxinformation.cbic.gov.in/content/html/tax_repository/gst/acts/2017_IGST_Act/active/chapterv/section10_v1.00.html',
      ],
    },
    applicability: 'Every supply: where the supplier\'s location and the place of supply are in the same State or Union territory the '
      + 'supply is intra-State and carries CGST and SGST; where they differ it is inter-State and carries IGST.',
    effective_from: '2017-07-01', effective_to: null,
    source_title: 'IGST Act 2017, sections 7, 8 and 10 (CBIC tax information portal)',
    source_url: 'https://taxinformation.cbic.gov.in/content/html/tax_repository/gst/acts/2017_IGST_Act/active/chapteriv/section7_v1.00.html',
    source_kind: 'official', last_verified_on: CHECKED, verified_by: DESIGN, confidence: 'verified',
  },
  {
    rule_key: 'IN.GST.RETURN.GSTR1', version: 1, area: 'gst_return',
    title: 'GSTR-1: by the 11th of the next month (monthly), by the 13th after the quarter (QRMP)',
    params: {
      return: 'GSTR-1', needs: 'gst', frequency: 'by_filing', monthly: { due_day: 11 }, qrmp: { due_day: 13 },
      b2cl_invoice_value_over: 100000, amendments_in: 'GSTR-1A', references: [CBIC_RULE(8, 59)],
    },
    applicability: 'Every regular GST registration. Invoices to unregistered buyers in another State above ₹1,00,000 are reported '
      + 'invoice by invoice (B2CL, CGST Rules r.59(4)); the rest to unregistered buyers in consolidated form (B2CS). A filed GSTR-1 '
      + 'may be amended in GSTR-1A before GSTR-3B of the period is filed (r.59(1) proviso). Window seeded from 1 April 2025.',
    effective_from: '2025-04-01', effective_to: null,
    source_title: 'GST portal FAQ on Form GSTR-1 (due dates); CGST Rules r.59 (contents, GSTR-1A)',
    source_url: 'https://tutorial.gst.gov.in/userguide/returns/GSTR_1.htm', source_kind: 'official',
    last_verified_on: CHECKED, verified_by: S3, confidence: 'verified',
  },
  {
    rule_key: 'IN.GST.RETURN.GSTR3B', version: 1, area: 'gst_return',
    title: 'GSTR-3B: by the 20th of the next month (monthly); QRMP by the 22nd or 24th after the quarter, by State (Punjab: 24th)',
    params: {
      return: 'GSTR-3B', needs: 'gst', frequency: 'by_filing', monthly: { due_day: 20 },
      qrmp: { qrmp_due_day_by_state: QRMP_3B_DAY }, qrmp_payment: { return: 'PMT-06', due_day: 25 },
    },
    applicability: 'Every regular GST registration. Under QRMP the tax of the first two months of a quarter is paid in FORM GST PMT-06 '
      + 'by the 25th of the next month (r.61(3)). Window seeded from 1 April 2025.',
    effective_from: '2025-04-01', effective_to: null,
    source_title: 'CGST Rules r.61 (CBIC tax information portal)', source_url: CBIC_RULE(8, 61), source_kind: 'official',
    last_verified_on: CHECKED, verified_by: S3, confidence: 'verified',
  },
  {
    rule_key: 'IN.GST.RETURN.3B_LOCK', version: 1, area: 'gst_return',
    title: 'GSTR-3B: the liability auto-filled from GSTR-1/1A is not editable; correct it through GSTR-1A',
    params: { liability_from: ['GSTR-1', 'GSTR-1A'], editable: false, correct_through: 'GSTR-1A' },
    applicability: 'From the July 2025 tax period.',
    effective_from: '2025-07-01', effective_to: null,
    source_title: 'GSTN advisory: non-editable auto-populated liability in GSTR-3B',
    source_url: 'https://www.mahagst.gov.in/public/uploads/gstnadvisory/1760596521_352%20Advisory%20regarding%20non-editable%20of%20auto-populated%20liability%20in%20GSTR-3B.pdf',
    source_kind: 'official', last_verified_on: CHECKED, verified_by: DESIGN, confidence: 'verified',
  },
  {
    rule_key: 'IN.GST.ITC.IMS', version: 1, area: 'itc',
    title: 'IMS: inward invoices and credit notes are accepted, rejected or kept pending; a credit note may ask for an ITC reduction',
    params: { actions: ['accept', 'reject', 'pending'], credit_note_itc_reduction: true },
    applicability: 'From the October 2025 tax period. Actions are recorded in General Accounting; on the portal they are taken by the '
      + 'taxpayer (or a GSP once connected).',
    effective_from: '2025-10-01', effective_to: null,
    source_title: 'GSTN FAQ (15 October 2025)',
    source_url: 'https://tutorial.gst.gov.in/downloads/news/creative_faq_on_gstr9_for_24_25_dt_15_oct_25_v6_final.pdf',
    source_kind: 'official', last_verified_on: CHECKED, verified_by: DESIGN, confidence: 'verified',
  },
  {
    rule_key: 'IN.GST.EINV.THRESHOLD', version: 1, area: 'einvoice',
    title: 'e-Invoice (IRN) mandatory where the aggregate turnover (PAN-wide) exceeded ₹5 crore in any financial year since 2017-18',
    params: { aato_over: 50000000, since_fy: '2017-18', documents: ['invoice', 'credit_note', 'debit_note'], recipients: ['b2b', 'sez', 'export'] },
    applicability: 'Depends on the business\'s turnover: confirm the aggregate turnover of every year since 2017-18 before relying on it.',
    effective_from: '2023-08-01', effective_to: null,
    source_title: 'e-Invoice portal: e-invoicing mandatory for businesses with AATO above ₹5 crore (Notification 10/2023-CT)',
    source_url: 'https://einvoice6.gst.gov.in/content/e-invoicing-mandatory-for-business-with-aato-of-rs-5-cr/', source_kind: 'official',
    last_verified_on: CHECKED, verified_by: DESIGN, confidence: 'verified',
  },
  {
    rule_key: 'IN.GST.EINV.30DAY', version: 1, area: 'einvoice',
    title: 'AATO ₹10 crore and above: an e-invoice cannot be reported to the IRP more than 30 days after the document date',
    params: { aato_at_least: 100000000, max_days: 30, documents: ['invoice', 'credit_note', 'debit_note'] },
    applicability: 'Businesses with an aggregate annual turnover of ₹10 crore or more.',
    effective_from: '2025-04-01', effective_to: null,
    source_title: 'GSTN advisory: time limit for reporting e-invoices on the IRP, threshold lowered to AATO ₹10 crore',
    source_url: 'https://www.mahagst.gov.in/public/uploads/gstnadvisory/1760531580_293%20Advisory%20Time%20Limit%20for%20Reporting%20e%20Invoice%20on%20the%20IRP%20Portal%20%20Lowering%20of%20Threshold%20to%20AATO%2010%20Crores%20and%20Above.pdf',
    source_kind: 'official', last_verified_on: CHECKED, verified_by: DESIGN, confidence: 'verified',
  },
  {
    rule_key: 'IN.GST.EWB.THRESHOLD', version: 1, area: 'ewaybill',
    title: 'e-Way bill when the consignment value exceeds ₹50,000 (exceptions in r.138(14))',
    params: { consignment_value_over: 50000, exceptions: 'CGST Rules r.138(14)' },
    applicability: 'Movement of goods in relation to a supply, for other reasons, or inward from an unregistered person. Window seeded '
      + 'from 1 April 2025.',
    effective_from: '2025-04-01', effective_to: null,
    source_title: 'CGST Rules r.138 (CBIC tax information portal)', source_url: CBIC_RULE(16, 138), source_kind: 'official',
    last_verified_on: CHECKED, verified_by: DESIGN, confidence: 'verified',
  },
  {
    rule_key: 'IN.GST.REFUND.INVERTED', version: 1, area: 'itc',
    title: 'Refund of unutilised ITC from an inverted duty structure (CGST Act s.54(3); formula of r.89(5))',
    params: {
      formula: 'r89_5',
      text: 'Maximum Refund Amount = {(Turnover of inverted rated supply of goods and services) x Net ITC ÷ Adjusted Total Turnover} '
        + '- {tax payable on such inverted rated supply of goods and services x (Net ITC ÷ ITC availed on inputs and input services)}',
      net_itc: 'input tax credit availed on inputs during the relevant period',
    },
    applicability: 'Whether a refund can be claimed, for which period and on which supplies, is for the CA: the working only gathers '
      + 'the figures the formula needs from the books. The formula was read on CBIC on 2026-11-20; the design marks the rule to confirm.',
    effective_from: '2025-04-01', effective_to: null,
    source_title: 'CGST Rules r.89(5) (CBIC tax information portal)', source_url: CBIC_RULE(10, 89), source_kind: 'official',
    last_verified_on: CHECKED, verified_by: S3, confidence: 'needs_professional_confirmation',
  },
  {
    rule_key: 'IN.TDS.ACT2025', version: 1, area: 'other',
    title: 'TDS under the Income-tax Act 2025, s.393, for credits and payments on or after 1 April 2026; the 1961 Act before',
    params: { act: 'Income-tax Act, 2025', section: '393', from: '2026-04-01', before: 'Income-tax Act, 1961' },
    applicability: 'Every deduction: the Act in force on the date of the credit or payment decides.',
    effective_from: '2026-04-01', effective_to: null,
    source_title: 'Income Tax Department: FAQs on the interplay and transition to the Income-tax Act 2025', source_url: ITD_TRANSITION,
    source_kind: 'official', last_verified_on: CHECKED, verified_by: DESIGN, confidence: 'verified',
  },
  {
    rule_key: 'IN.TDS.393.CONTRACT', version: 1, area: 'tds_rate',
    title: 'Payments to contractors (s.393(1) Table item 6(i)): 1% individual/HUF, 2% others; none up to ₹30,000 a payment and ₹1,00,000 in the year',
    params: { section: '393(1)', table_item: '6(i)', rates: { individual_huf: 1, company: 2, firm: 2, other: 2, no_pan: 20 },
      threshold_single: 30000, threshold_aggregate: 100000 },
    applicability: 'A deductor liable to deduct (see IN.TDS.APPLICABILITY) paying a resident contractor. Without a valid PAN: the higher '
      + 'of the rate and 20% (s.397(2), IN.TDS.NOPAN).',
    effective_from: '2026-04-01', effective_to: null,
    source_title: 'Income Tax Department: TDS rates (tax year 2026-27); FAQs on TDS', source_url: ITD_RATES, source_kind: 'official',
    last_verified_on: CHECKED, verified_by: DESIGN, confidence: 'verified',
  },
  {
    rule_key: 'IN.TDS.393.PROF', version: 1, area: 'tds_rate',
    title: 'Fees for professional or technical services (s.393(1) Table item 6(iii)): 10%; 2% for fees for technical services; threshold ₹50,000 in the year',
    params: { section: '393(1)', table_item: '6(iii)', rates: tdsRates(10), threshold_single: null, threshold_aggregate: 50000,
      variants: { technical_services: { rates: tdsRates(2) } } },
    applicability: 'A deductor liable to deduct paying a resident for professional or technical services. Pick the technical-services '
      + 'variant for fees for technical services.',
    effective_from: '2026-04-01', effective_to: null,
    source_title: 'Income Tax Department: TDS rates (tax year 2026-27); FAQs on TDS', source_url: ITD_RATES, source_kind: 'official',
    last_verified_on: CHECKED, verified_by: DESIGN, confidence: 'verified',
  },
  {
    rule_key: 'IN.TDS.393.RENT', version: 1, area: 'tds_rate',
    title: 'Rent (s.393(1) Table item 2(ii)): 2% plant, machinery or equipment; 10% land, building or furniture; threshold ₹50,000 a month',
    params: { section: '393(1)', table_item: '2(ii)', rates: tdsRates(10), threshold_single: null, threshold_aggregate: null,
      threshold_monthly: 50000, variants: { land_building: { rates: tdsRates(10) }, plant_machinery: { rates: tdsRates(2) } } },
    applicability: 'A deductor liable to deduct paying rent to a resident. The default rates are for land, building or furniture; pick '
      + 'the plant-and-machinery variant for equipment.',
    effective_from: '2026-04-01', effective_to: null,
    source_title: 'Income Tax Department: TDS rates (tax year 2026-27); FAQs on TDS', source_url: ITD_RATES, source_kind: 'official',
    last_verified_on: CHECKED, verified_by: DESIGN, confidence: 'verified',
  },
  {
    rule_key: 'IN.TDS.393.COMMISSION', version: 1, area: 'tds_rate',
    title: 'Commission (not insurance) or brokerage (s.393(1) Table item 1(ii)): 2%; threshold ₹20,000',
    params: { section: '393(1)', table_item: '1(ii)', rates: tdsRates(2), threshold_single: null, threshold_aggregate: 20000,
      references: ['https://www.incometaxindia.gov.in/documents/20117/42998/Section-393_2026-04-01_05-15-05_249d73_en.pdf/e3e175fc-b0b9-b1b1-b533-083cff93fcbd?version=13.0&t=1775043916602'] },
    applicability: 'A deductor liable to deduct paying commission or brokerage to a resident. Commission paid by an individual or HUF '
      + 'not otherwise liable falls under item 6(ii), above ₹50 lakh in the year: confirm.',
    effective_from: '2026-04-01', effective_to: null,
    source_title: 'Income Tax Department: TDS rates (tax year 2026-27); text of section 393', source_url: ITD_RATES, source_kind: 'official',
    last_verified_on: CHECKED, verified_by: DESIGN, confidence: 'verified',
  },
  {
    rule_key: 'IN.TDS.393.GOODS', version: 1, area: 'tds_rate',
    title: 'Purchase of goods (s.393(1) Table item 8(ii)): 0.1% of purchases from a resident seller above ₹50 lakh in the year, by a buyer whose turnover exceeded ₹10 crore',
    params: { section: '393(1)', table_item: '8(ii)', rates: tdsRates(0.1, 5), threshold_single: null, threshold_aggregate: 5000000,
      buyer_turnover_over: 100000000, on: 'the amount above the threshold, at credit or payment (advances included)' },
    applicability: 'Only a buyer whose turnover exceeded ₹10 crore in the preceding year: confirm the turnover. Without the seller\'s '
      + 'valid PAN the rate is 5% (s.397(2)).',
    effective_from: '2026-04-01', effective_to: null,
    source_title: 'Income Tax Department: TDS on purchase of goods', source_url: 'https://wm.incometaxindia.gov.in/w/tds-on-purchase-of-goods',
    source_kind: 'official', last_verified_on: CHECKED, verified_by: DESIGN, confidence: 'verified',
  },
  {
    rule_key: 'IN.TDS.APPLICABILITY', version: 1, area: 'other',
    title: 'Whether an individual or HUF must deduct TDS depends on the previous year\'s turnover',
    params: { question: 'tds_deductor', deductor_kinds: ['individual_huf'] },
    applicability: 'Both books\' PANs are of individuals. Whether each must deduct, and under which items, is to confirm with the CA; '
      + 'the tax profile\'s "TDS deductor" stays To confirm until then.',
    effective_from: '2026-04-01', effective_to: null,
    source_title: 'To confirm with the CA', source_url: null, source_kind: null,
    last_verified_on: null, verified_by: null, confidence: 'needs_professional_confirmation',
  },
  {
    rule_key: 'IN.TDS.RETURN.F140', version: 1, area: 'tds_return',
    title: 'Form 140 (was 26Q), quarterly statement of non-salary TDS: due 31 July, 31 October, 31 January and, for Q4, 31 May',
    params: { return: 'Form 140', needs: 'tds', frequency: 'quarterly', replaces: '26Q',
      quarterly: { due: { Q1: '07-31', Q2: '10-31', Q3: '01-31', Q4: '05-31' } } },
    applicability: 'A deductor of non-salary TDS. The Q4 date is to confirm.',
    effective_from: '2026-04-01', effective_to: null,
    source_title: 'Income Tax Department: Form 140; FAQs on forms', source_url: 'https://www.incometaxindia.gov.in/documents/d/guest/fn-140',
    source_kind: 'official', last_verified_on: CHECKED, verified_by: DESIGN, confidence: 'verified',
  },
  {
    rule_key: 'IN.TDS.DEPOSIT', version: 1, area: 'tds_deposit',
    title: 'TDS deposit (non-government deductor, by challan): within 7 days from the end of the month of deduction; March\'s by 30 April',
    params: { return: 'TDS deposit', needs: 'tds', frequency: 'monthly', monthly: { due_day: 7 }, march_due: '04-30',
      rule: 'Income-tax Rules 2026 r.218 (was r.30)', references: [ITD_TRANSITION] },
    applicability: 'A deductor that is not a Government office, paying by challan.',
    effective_from: '2026-04-01', effective_to: null,
    source_title: 'Income-tax Rules 2026, rule 218', source_url: 'https://www.incometaxindia.gov.in/w/rule-218-1', source_kind: 'official',
    last_verified_on: CHECKED, verified_by: DESIGN, confidence: 'verified',
  },
  {
    rule_key: 'IN.TCS.SCRAP', version: 1, area: 'tcs_rate',
    title: 'TCS on the sale of scrap (paper waste)',
    params: { rate: null, goods: 'scrap', note: 'rate and section under the Income-tax Act 2025 to confirm' },
    applicability: 'Not confirmed: whether TCS applies to the plant\'s paper-waste sales, at what rate and under which section, is to '
      + 'confirm with the CA. No TCS is computed while the rate is blank.',
    effective_from: '2026-04-01', effective_to: null,
    source_title: 'Not confirmed', source_url: null, source_kind: null,
    last_verified_on: null, verified_by: null, confidence: 'needs_professional_confirmation',
  },
]);

// ── what the master design's W1 additions need, read on official pages by this slice ─────────────────────────────────────────────
const ITAUDIT_APPLIES = 'For the tax-audit exception report. Whether a tax audit applies to the book, and how the CA reads a case, are to confirm.';
export const GA_SEED_RULES_ADDED = Object.freeze([
  {
    rule_key: 'IN.GST.RETURN.GSTR9', version: 1, area: 'gst_return',
    title: 'GSTR-9, the annual return: by 31 December after the end of the financial year',
    params: { return: 'GSTR-9', needs: 'gst', frequency: 'annual', annual: { due: '12-31' }, gstr9c_aato_over: 50000000 },
    applicability: 'Every regular registration, except those the second proviso to s.44 lets off by notification: confirm whether the '
      + 'book must file for the year. Above ₹5 crore aggregate turnover, GSTR-9C as well (r.80(3)).',
    effective_from: '2025-04-01', effective_to: null,
    source_title: 'CGST Rules r.80 (CBIC tax information portal)', source_url: CBIC_RULE(8, 80), source_kind: 'official',
    last_verified_on: CHECKED, verified_by: S3, confidence: 'verified',
  },
  {
    rule_key: 'IN.GST.ITC.R37', version: 1, area: 'itc',
    title: 'ITC on an inward supply not paid for within 180 days of the invoice is reversed, in proportion, with interest; re-availed on payment',
    params: { days: 180, proportionate: true, interest: 'CGST Act s.50', reverse_in: 'GSTR-3B of the tax period after the 180 days',
      excludes: ['reverse_charge'] },
    applicability: 'Inward supplies other than those under reverse charge (r.37(1)). The register flags the bills; the reversal is the '
      + 'CA\'s to confirm.',
    effective_from: '2025-04-01', effective_to: null,
    source_title: 'CGST Rules r.37 (CBIC tax information portal)', source_url: CBIC_RULE(5, 37), source_kind: 'official',
    last_verified_on: CHECKED, verified_by: S3, confidence: 'verified',
  },
  {
    rule_key: 'IN.GST.ITC.R42', version: 1, area: 'itc',
    title: 'Common credit attributed between taxable and exempt supplies (r.42): C1, C2, D1 = (E/F) × C2, D2 = 5% of C2, C3',
    params: { formula: 'r42', non_business_share: 5,
      text: 'C1 = T - (T1 + T2 + T3); C2 = C1 - T4; D1 = (E / F) x C2; D2 = 5% of C2 (where common credit is also used for non-business); C3 = C2 - (D1 + D2)' },
    applicability: 'A book that makes exempt supplies, or uses common inputs for non-business purposes. The working takes T1 to T4 from '
      + 'the person preparing it; r.43 (capital goods) is not worked here. Confirm with the CA.',
    effective_from: '2025-04-01', effective_to: null,
    source_title: 'CGST Rules r.42 (CBIC tax information portal)', source_url: CBIC_RULE(5, 42), source_kind: 'official',
    last_verified_on: CHECKED, verified_by: S3, confidence: 'needs_professional_confirmation',
  },
  {
    rule_key: 'IN.TDS.INTEREST', version: 1, area: 'tds_deposit',
    title: 'Interest on TDS: 1% a month or part of a month for late deduction; 1.5% a month or part of a month for late payment after deduction',
    params: { section: '398(3)(a)', late_deduction_rate_pm: 1, late_payment_rate_pm: 1.5, month_count: 'calendar_month_or_part' },
    applicability: 'Simple interest, to be paid before the statement is furnished (s.398(3)(b)). How the months are counted is to '
      + 'confirm with the CA: the working counts each calendar month touched, from the date of deduction to the date of payment.',
    effective_from: '2026-04-01', effective_to: null,
    source_title: 'Income-tax Act 2025, section 398', source_url: 'https://wm.incometaxindia.gov.in/w/section-398-6', source_kind: 'official',
    last_verified_on: CHECKED, verified_by: S3, confidence: 'verified',
  },
  {
    rule_key: 'IN.TDS.NOPAN', version: 1, area: 'tds_rate',
    title: 'No valid PAN: TDS at the highest of the rate, the rates in force, and 20% (5% for s.393(1) Table items 8(ii) and 8(v))',
    params: { section: '397(2)(b)(i)', no_pan_rate: 20, no_pan_rate_items: { '8(ii)': 5, '8(v)': 5 },
      tcs: { section: '397(2)(b)(ii)', twice_the_rate_or: 5, cap: 20 } },
    applicability: 'Every deduction where the deductee has not furnished a valid PAN; not a non-resident in the cases of s.397(2)(c).',
    effective_from: '2026-04-01', effective_to: null,
    source_title: 'Income-tax Act 2025, section 397', source_url: 'https://wm.incometaxindia.gov.in/w/section-397-5', source_kind: 'official',
    last_verified_on: CHECKED, verified_by: S3, confidence: 'verified',
  },
  {
    rule_key: 'IN.ITAUDIT.CASH_PAYMENT', version: 1, area: 'other',
    title: 'Expenditure paid otherwise than by bank or a specified online mode above ₹10,000 to a person in a day is not deductible (₹35,000 for goods carriages)',
    params: { section: '36(4)', limit: 10000, goods_carriage_limit: 35000, compare: 'exceeds', per: 'person_per_day' },
    applicability: ITAUDIT_APPLIES, effective_from: '2026-04-01', effective_to: null,
    source_title: 'Income-tax Act 2025, section 36(4) and (6)', source_url: 'https://wm.incometaxindia.gov.in/w/section-36-178',
    source_kind: 'official', last_verified_on: CHECKED, verified_by: S3, confidence: 'verified',
  },
  {
    rule_key: 'IN.ITAUDIT.CASH_RECEIPT', version: 1, area: 'other',
    title: 'No receipt of ₹2,00,000 or more from a person in a day, for one transaction or one event, except by bank or a prescribed electronic mode',
    params: { section: '186(1)', limit: 200000, compare: 'at_least', per: ['person_per_day', 'single_transaction', 'one_event'] },
    applicability: ITAUDIT_APPLIES, effective_from: '2026-04-01', effective_to: null,
    source_title: 'Income-tax Act 2025, section 186', source_url: 'https://wm.incometaxindia.gov.in/w/section-186-41', source_kind: 'official',
    last_verified_on: CHECKED, verified_by: S3, confidence: 'verified',
  },
  {
    rule_key: 'IN.ITAUDIT.CASH_LOAN_TAKEN', version: 1, area: 'other',
    title: 'No loan, deposit or specified sum of ₹20,000 or more taken or accepted except by bank or a prescribed electronic mode',
    params: { section: '185(1)', limit: 20000, compare: 'at_least' },
    applicability: ITAUDIT_APPLIES, effective_from: '2026-04-01', effective_to: null,
    source_title: 'Income-tax Act 2025, section 185', source_url: 'https://wm.incometaxindia.gov.in/w/section-185-77', source_kind: 'official',
    last_verified_on: CHECKED, verified_by: S3, confidence: 'verified',
  },
  {
    rule_key: 'IN.ITAUDIT.CASH_LOAN_REPAID', version: 1, area: 'other',
    title: 'No loan, deposit or specified advance of ₹20,000 or more repaid except by bank or a prescribed electronic mode',
    params: { section: '188(1)', limit: 20000, compare: 'at_least' },
    applicability: ITAUDIT_APPLIES, effective_from: '2026-04-01', effective_to: null,
    source_title: 'Income-tax Act 2025, section 188', source_url: 'https://wm.incometaxindia.gov.in/w/section-188-79', source_kind: 'official',
    last_verified_on: CHECKED, verified_by: S3, confidence: 'verified',
  },
  {
    rule_key: 'IN.ITAUDIT.MSME', version: 1, area: 'other',
    title: 'Payables to micro and small enterprises unpaid beyond 45 days (15 without a written agreement): deduction only when paid',
    params: { days: 45, days_without_agreement: 15, compare: 'exceeds', basis: 'MSMED Act 2006 s.15',
      section: null, note: 'the section of the Income-tax Act 2025 that carries over s.43B(h) of the 1961 Act is to confirm' },
    applicability: 'Vendors registered as micro or small enterprises. The time limits are the MSMED Act\'s (s.15: the agreed day, at most '
      + '45 days from acceptance; without a written agreement, the day after 15 days), read on the DC-MSME page on 2026-11-20. Which '
      + 'section of the Income-tax Act 2025 disallows a late payment, and how, is to confirm with the CA before the report relies on it.',
    effective_from: '2026-04-01', effective_to: null,
    source_title: 'DC-MSME: FAQs on delayed payments to MSEs (MSMED Act 2006 s.15)', source_url: 'https://dcmsme.gov.in/old/faq/faq.htm',
    source_kind: 'official', last_verified_on: CHECKED, verified_by: S3, confidence: 'needs_professional_confirmation',
  },
]);

// ── the income-tax research of 2026-11-21 (design 2026-11-21 §E) ─────────────────────────────────────────────────────────────────
// Read on the Income Tax Department's pages of the Income-tax Act, 2025 and the Income-tax Rules, 2026 marked "Year 2026" (they carry
// the Finance Act 2026 changes), and two PIB Budget releases (docs/superpowers/specs/2026-11-21-ga-income-tax-research-report.md, its
// Sources: IT_SRC holds each page exactly as the report gives it). Only the gaps of the registry: a point it already held is not
// repeated. `verified` only where that point's text was read on the page; a point the report marks UNCONFIRMED, or a Finance Act 2026
// change (the pages do not show an amendment's date), or one whose applicability to these books was not read, is
// needs_professional_confirmation and its applicability says what to confirm. Each row carries its own change_reason; a version 2
// says what changed from version 1.
const IT_CHECKED = '2026-11-21';
const IT_READ = 'Income-tax research (read on the official page on 2026-11-21)';
const IT_SRC = Object.freeze({
  s29: 'https://wm.incometaxindia.gov.in/web/guest/w/section-29-207',
  s35: 'https://wm.incometaxindia.gov.in/w/section-35-181',
  s36: 'https://www.incometaxindia.gov.in/w/section-36-178',
  s37: 'https://wm.incometaxindia.gov.in/w/section-37-176',
  s63: 'https://www.incometaxindia.gov.in/w/section-63-130',
  s146: 'https://wm.incometaxindia.gov.in/w/section-146-91',
  s187: 'https://www.incometaxindia.gov.in/w/section-187-77',
  s199: 'https://wm.incometaxindia.gov.in/w/section-199-78',
  s200: 'https://www.incometaxindia.gov.in/w/section-200-77',
  s201: 'https://www.incometaxindia.gov.in/w/section-201-76',
  s205: 'https://wm.incometaxindia.gov.in/w/section-205-76',
  s206: 'https://www.incometaxindia.gov.in/w/section-206-77',
  s263: 'https://wm.incometaxindia.gov.in/w/section-263-74',
  s392: 'https://wm.incometaxindia.gov.in/w/section-392-6',
  s393: 'https://wm.incometaxindia.gov.in/w/section-393-6',
  s394: 'https://wm.incometaxindia.gov.in/w/section-394-6',
  s395: 'https://www.incometaxindia.gov.in/w/section-395-6',
  s397: 'https://www.incometaxindia.gov.in/w/section-397-6',
  s402: 'https://www.incometaxindia.gov.in/w/section-402-6',
  s404: 'https://www.incometaxindia.gov.in/w/section-404-6',
  s408: 'https://www.incometaxindia.gov.in/w/section-408-6',
  s423: 'https://www.incometaxindia.gov.in/w/section-423-6',
  s424: 'https://www.incometaxindia.gov.in/w/section-424-6',
  s425: 'https://www.incometaxindia.gov.in/w/section-425-6',
  s427: 'https://www.incometaxindia.gov.in/w/section-427-6',
  s428: 'https://www.incometaxindia.gov.in/w/section-428-6',
  s448: 'https://wm.incometaxindia.gov.in/web/guest/w/section-448-6',
  s449: 'https://wm.incometaxindia.gov.in/web/guest/w/section-449-6',
  s452: 'https://www.incometaxindia.gov.in/w/section-452-6',
  s461: 'https://www.incometaxindia.gov.in/w/section-461-6',
  s465: 'https://www.incometaxindia.gov.in/w/section-465-6',
  r25: 'https://www.incometaxindia.gov.in/w/rule-25-9',
  r47: 'https://www.incometaxindia.gov.in/w/rule-47-5',
  r212: 'https://www.incometaxindia.gov.in/w/rule-212-1',
  r215: 'https://wm.incometaxindia.gov.in/w/rule-215-1',
  r218: 'https://wm.incometaxindia.gov.in/w/rule-218-1',
  r219: 'https://wm.incometaxindia.gov.in/w/rule-219-1',
  r220: 'https://wm.incometaxindia.gov.in/w/rule-220-1',
  tdsrates: 'https://wm.incometaxindia.gov.in/w/tds-rates',
  taxrates: 'https://www.incometaxindia.gov.in/w/tax-rates%E2%80%8B',
  pib1: 'https://www.pib.gov.in/PressReleasePage.aspx?PRID=2221458',
  pib2: 'https://www.pib.gov.in/PressReleasePage.aspx?PRID=2221416',
});
const QUARTERLY_STATEMENTS = Object.freeze({ Q1: '07-31', Q2: '10-31', Q3: '01-31', Q4: '05-31' });   // rule 219, Forms 138/140/143/144
const QUARTERLY_CERTIFICATES = Object.freeze({ Q1: '08-15', Q2: '11-15', Q3: '02-15', Q4: '06-15' }); // rule 215: 15 days after each
const NO_TCS_SWITCH = 'The calendar has no TCS switch: these items follow the tax profile\'s "deducts TDS"; set them aside if the book collects no TCS.';
const FOR_AUDIT = 'For the tax audit report; not worked out in General Accounting.';
const itRule = row => Object.freeze({
  effective_from: '2026-04-01', effective_to: null, source_kind: 'official', last_verified_on: IT_CHECKED, verified_by: IT_READ, ...row,
});
const itNew = what => `Proposed from the income-tax research of 2026-11-21 (design 2026-11-21 §E): ${what}`;

export const GA_SEED_RULES_IT2026 = Object.freeze([
  // ── corrected versions ──
  itRule({
    rule_key: 'IN.TCS.SCRAP', version: 2, area: 'tcs_rate', supersedes_version: 1,
    title: 'TCS on the sale of scrap (s.394(1) Table item 4): 2% (was 1%), 5% without the buyer\'s PAN; none against the buyer\'s Form 127',
    params: {
      section: '394(1)', table_item: '4', rate: 2, rates: { individual_huf: 2, company: 2, firm: 2, other: 2, no_pan: 5 }, goods: 'scrap',
      hsn_prefixes: ['4707'], exempt_with: 'Form 127', when: 'debit_or_receipt_earlier', no_pan_section: '397(2)(b)(ii)', was: '206C(1)',
      references: [IT_SRC.s402, IT_SRC.r212, IT_SRC.s397, IT_SRC.pib2],
    },
    applicability: 'A seller of scrap (s.402(31); the seller is defined in s.402(33), which takes in any company) — the plant\'s paper and board '
      + 'waste — collects TCS when the buyer is debited or pays, whichever is earlier: 2% (Finance Act 2026; 1% under s.206C(1) of the 1961 '
      + 'Act), or 5% when the buyer gives no PAN (s.397(2)(b)(ii)). None when a resident buyer gives Form 127 saying the scrap is for '
      + 'manufacturing, not trading (s.394(2), rule 212); a copy of it goes to the CCIT or CIT by the 7th of the next month, and a copy not '
      + 'delivered costs ₹500 a day, up to the tax (s.465). Buyers left out: PSUs, Government, clubs, and retail buyers for personal use '
      + '(s.402(6) Table item 2). A sales line whose HSN starts 4707 (recovered (waste and scrap) paper or paperboard, in GSTN\'s list) prompts '
      + 'TCS on the invoice; the person applies it. To confirm with the CA: the day the 2% takes effect (taken as 1 April 2026: the page does '
      + 'not show the amendment\'s date); whether this book\'s proprietor is a seller under s.402(33); and the base (the form collects on the '
      + 'invoice value unless told to use the taxable value). The department\'s "TCS rates" page still shows 1% under the 1961 numbering.',
    source_title: 'Income-tax Act, 2025, section 394 (Year 2026 text, with the Finance Act 2026 changes); sections 397 and 402; Income-tax Rules, 2026, rule 212',
    source_url: IT_SRC.s394, confidence: 'needs_professional_confirmation',
    change_reason: 'Version 2, from the income-tax research of 2026-11-21: version 1 left the rate blank to confirm; s.394(1) Table item 4 of the '
      + 'Income-tax Act 2025 gives 2% (Finance Act 2026), 5% without the buyer\'s PAN, none against Form 127. It names HSN 4707, so a scrap line '
      + 'prompts TCS.',
  }),
  itRule({
    rule_key: 'IN.TDS.393.PROF', version: 2, area: 'tds_rate', supersedes_version: 1,
    title: 'Fees (s.393(1) Table item 6(iii)): professional 10%, technical 2%, royalty incl. software licence 10%, over ₹50,000 a year; directors\' fees 10%, no threshold',
    params: {
      section: '393(1)', table_item: '6(iii)', sub_item: '6(iii)(a)', rates: tdsRates(10), threshold_single: null, threshold_aggregate: 50000,
      variants: {
        technical_services: { rates: tdsRates(2), sub_item: '6(iii)(b)' },
        royalty: { rates: tdsRates(10), sub_item: '6(iii)(d)' },
        directors_fees: { rates: tdsRates(10), threshold_aggregate: null, sub_item: '6(iii)(c)' },
        call_centre: { rates: tdsRates(2), sub_item: '6(iii)(a)' },
      },
      references: [IT_SRC.tdsrates, IT_SRC.s402],
    },
    applicability: 'A deductor liable to deduct (see IN.TDS.APPLICABILITY) paying a resident. The rule\'s own rates are for fees for professional '
      + 'services (item 6(iii)(a); professional services as s.402(28) defines them). Pick the Kind on the form for fees for technical services '
      + '(6(iii)(b), 2%), royalty, a software licence included (6(iii)(d), 10%), a director\'s fees or commission other than salary (6(iii)(c), '
      + '10%, with no threshold), or a payee that runs only a call centre (2%). The form counts the ₹50,000 over the tax year, every fee under '
      + 'this rule to the vendor together. To confirm with the CA: whether the ₹50,000 applies to each kind of fee separately, as under s.194J '
      + 'of the 1961 Act — the Table states it once for items (a), (b), (d) and (e). Without a valid PAN: 20% (s.397(2)(b)(i)).',
    source_title: 'Income-tax Act, 2025, section 393 (Year 2026 text), Table item 6(iii); Income Tax Department: TDS rates',
    source_url: IT_SRC.s393, confidence: 'needs_professional_confirmation',
    change_reason: 'Version 2, from the income-tax research of 2026-11-21: version 1 had professional (10%) and technical (2%) fees only; this '
      + 'splits the fees by Table item — royalty, a software licence included, 10%; directors\' fees 10% with no threshold; a call-centre payee '
      + '2% — and keeps ₹50,000 in the year for the rest.',
  }),
  itRule({
    rule_key: 'IN.TDS.393.CONTRACT', version: 2, area: 'tds_rate', supersedes_version: 1,
    title: 'Contractors (s.393(1) Table item 6(i)): 1% individual/HUF, 2% others, over ₹30,000 a sum or ₹1,00,000 a year; job work, manpower, transporters',
    params: {
      section: '393(1)', table_item: '6(i)', rates: { individual_huf: 1, company: 2, firm: 2, other: 2, no_pan: 20 },
      threshold_single: 30000, threshold_aggregate: 100000, work: '402(47)',
      job_work_own_material: 'goods', job_work_base: 'the invoice without the material when the material is shown separately; else the whole invoice',
      manpower_supply: 'work',
      transporter_nil: { max_goods_carriages: 10, needs: 'declaration with PAN', section: '393(4) Table item 8', report: 'the particulars' },
      references: [IT_SRC.s402, IT_SRC.pib1],
    },
    applicability: 'A deductor liable to deduct (see IN.TDS.APPLICABILITY) paying a resident contractor or sub-contractor for work (s.402(47); a '
      + 'contract includes a sub-contract, s.402(10)): advertising, transport other than by rail, catering, job work, and manpower supply '
      + '(s.402(47)(f), added by the Finance Act 2026). Job work done outside — printing, lamination, die-cutting — is work only when the job '
      + 'worker uses material bought from the payer: TDS is then on the invoice without the material when the material is shown separately, '
      + 'otherwise on the whole invoice. A job worker using its own material sells goods (s.402(47)(e)(A)): not this rule. A transporter owning '
      + 'ten goods carriages or fewer that gives a declaration with its PAN: no TDS (s.393(4) Table item 8), but its particulars are reported. '
      + 'Without a valid PAN: the higher of the rate and 20% (s.397(2), IN.TDS.NOPAN). To confirm with the CA: the day from which manpower '
      + 'supply counts as work (the page does not show the Finance Act 2026 amendment\'s date).',
    source_title: 'Income-tax Act, 2025, section 393 (Table item 6(i); sub-section (4), Table item 8) and section 402(47) (Year 2026 text); PIB Budget release',
    source_url: IT_SRC.s393, confidence: 'needs_professional_confirmation',
    change_reason: 'Version 2, from the income-tax research of 2026-11-21: the rates and thresholds of version 1 unchanged; adds what counts as '
      + 'work — job work with the payer\'s material (with the job worker\'s own it is a purchase of goods), manpower supply (Finance Act 2026) — '
      + 'and no TDS for a transporter with ten goods carriages or fewer that gives a declaration with its PAN.',
  }),
  // ── TDS natures a form picks ──
  itRule({
    rule_key: 'IN.TDS.393.INTEREST_OTHER', version: 1, area: 'tds_rate',
    title: 'Interest other than on securities (s.393(1) Table item 5(iii)): 10%, the rate in force for tax year 2026-27; over ₹10,000',
    params: { section: '393(1)', table_item: '5(iii)', rates: tdsRates(10), threshold_single: null, threshold_aggregate: 10000, was: '194A',
      references: [IT_SRC.tdsrates] },
    applicability: 'A deductor liable to deduct (see IN.TDS.APPLICABILITY) paying a resident interest other than on securities. The rate is the '
      + 'rate in force, 10% for tax year 2026-27; the form counts the ₹10,000 over the tax year. Without a valid PAN: 20% (s.397(2)(b)(i)).',
    source_title: 'Income-tax Act, 2025, section 393 (Year 2026 text), Table item 5(iii); Income Tax Department: TDS rates',
    source_url: IT_SRC.s393, confidence: 'verified',
    change_reason: itNew('interest other than on securities, s.393(1) Table item 5(iii), a TDS nature the registry did not hold.'),
  }),
  itRule({
    rule_key: 'IN.TDS.393.BENEFIT', version: 1, area: 'tds_rate',
    title: 'A benefit or perquisite given to a business associate (s.393(1) Table item 8(iv)): 10% of its value; over ₹20,000',
    params: { section: '393(1)', table_item: '8(iv)', rates: tdsRates(10), threshold_single: null, threshold_aggregate: 20000, was: '194R',
      on: 'the value of the benefit or perquisite' },
    applicability: 'A deductor liable to deduct (see IN.TDS.APPLICABILITY) giving a resident business associate a benefit or perquisite (a gift, '
      + 'say) worth over ₹20,000: TDS of 10% of its value. The TDS is the business associate\'s — the one who receives the benefit or '
      + 'perquisite — never the shop or supplier the gift was bought from: the gift seller\'s bill carries no TDS under this rule. The form '
      + 'counts the ₹20,000 over the tax year. Without a valid PAN: 20% (s.397(2)(b)(i)).',
    source_title: 'Income-tax Act, 2025, section 393 (Year 2026 text), Table item 8(iv)', source_url: IT_SRC.s393, confidence: 'verified',
    change_reason: itNew('benefits or gifts to business associates, s.393(1) Table item 8(iv), a TDS nature the registry did not hold.'),
  }),
  // ── reference rules: TDS and TCS ──
  itRule({
    rule_key: 'IN.TDS.392.SALARY', version: 1, area: 'other',
    title: 'TDS on salary (s.392(1), was s.192): at the average rate of tax on the estimated salary, at the rates in force; deducted when paid',
    params: { section: '392(1)', was: '192', rate_basis: 'the average rate of income-tax on the estimated salary, at the rates in force',
      threshold: null, at: 'payment', statement: 'Form 138', certificate: 'Form 130' },
    applicability: 'An employer paying salary; there is no threshold. Recorded for reference: General Accounting does not work out TDS on salary. '
      + 'The quarterly statement is Form 138 (IN.TDS.RETURN.F138), the certificate Form 130 by 15 June (IN.TDS.CERT.F130).',
    source_title: 'Income-tax Act, 2025, section 392 (Year 2026 text)', source_url: IT_SRC.s392, confidence: 'verified',
    change_reason: itNew('TDS on salary, s.392, as a reference rule.'),
  }),
  itRule({
    rule_key: 'IN.TDS.393.NONRESIDENT', version: 1, area: 'other',
    title: 'Non-residents (s.393(2) Table item 17, was s.195): royalty and technical fees 20%, other income 35% (foreign company) or 30%; surcharge, 4% cess',
    params: {
      section: '393(2)', table_item: '17', was: '195',
      rates_in_force: { royalty_and_technical_fees: 20, other_income_foreign_company: 35, other_income_others: 30 }, surcharge: 'at the rates in force',
      cess_pct: 4, threshold: null, statement: 'Form 144', before_remitting: { file: 'Form 145', certificate: 'Form 146', rule: '220' },
      no_form_145_for_purpose_codes: ['S0101', 'S0102'], references: [IT_SRC.tdsrates, IT_SRC.r220],
    },
    applicability: 'A payment to a non-resident: tax at the rates in force, plus surcharge and 4% cess, with no threshold; the quarterly statement '
      + 'is Form 144 (IN.TDS.RETURN.F144). Before remitting, file Form 145 and get the accountant\'s certificate in Form 146 (rule 220); import '
      + 'payments (purpose codes S0101 and S0102) need no Form 145. Not worked out in General Accounting. To confirm with the CA: how a tax '
      + 'treaty (DTAA) rate is applied, and rule 217 — the research did not check them.',
    source_title: 'Income-tax Act, 2025, section 393(2) Table item 17 (Year 2026 text); Income Tax Department: TDS rates; Income-tax Rules, 2026, rule 220',
    source_url: IT_SRC.s393, confidence: 'needs_professional_confirmation',
    change_reason: itNew('payments to non-residents, s.393(2), with Forms 144, 145 and 146, as a reference rule.'),
  }),
  itRule({
    rule_key: 'IN.TDS.395.CERTIFICATE', version: 1, area: 'other',
    title: 'Lower or nil deduction certificate (s.395(1), was s.197; TCS s.395(3), was s.206C(9)): deduct or collect at its rate while it is valid',
    params: { section: '395(1)', was: '197', tcs_section: '395(3)', tcs_was: '206C(9)', deduct_at: 'the rate in the certificate, while it is valid',
      automated_route: '395(6)' },
    applicability: 'A vendor (or, for TCS, a buyer) that holds a lower or nil deduction certificate: deduct (or collect) at the certificate\'s '
      + 'rate while it is valid. General Accounting\'s lower-deduction certificates apply a certificate\'s rate up to its limit while it is '
      + 'valid. s.395(6) adds an automated route to the certificate (Finance Act 2026). To confirm with the CA: the day that route takes effect '
      + '(the page does not show it).',
    source_title: 'Income-tax Act, 2025, section 395 (Year 2026 text)', source_url: IT_SRC.s395, confidence: 'needs_professional_confirmation',
    change_reason: itNew('lower or nil deduction and collection certificates, s.395, as a reference rule.'),
  }),
  itRule({
    rule_key: 'IN.TDS.LATE_FEE', version: 1, area: 'other',
    title: 'Late TDS or TCS statement (s.427, was s.234E): a fee of ₹200 a day, up to the TDS or TCS amount, paid before the statement is filed',
    params: { section: '427', was: '234E', fee_per_day: 200, cap: 'the TDS or TCS amount of the statement', pay: 'before the statement is filed' },
    applicability: 'A deductor or collector whose quarterly statement (Form 138, 140, 143 or 144) is filed after its due date.',
    source_title: 'Income-tax Act, 2025, section 427 (Year 2026 text)', source_url: IT_SRC.s427, confidence: 'verified',
    change_reason: itNew('the fee for a late TDS or TCS statement, s.427.'),
  }),
  itRule({
    rule_key: 'IN.TDS.PENALTY', version: 1, area: 'other',
    title: 'Late or wrong TDS or TCS statement (s.461, was s.271H): a penalty of ₹10,000 to ₹1,00,000; none if paid up and filed within a month',
    params: { section: '461', was: '271H', min: 10000, max: 100000,
      none_if: 'the tax, the fee and the interest are paid and the statement is filed within one month of its due date' },
    applicability: 'A deductor or collector whose statement is late or wrong. No penalty when the tax, the fee and the interest are paid and the '
      + 'statement is filed within one month of its due date.',
    source_title: 'Income-tax Act, 2025, section 461 (Year 2026 text)', source_url: IT_SRC.s461, confidence: 'verified',
    change_reason: itNew('the penalty for a late or wrong TDS or TCS statement, s.461.'),
  }),
  itRule({
    rule_key: 'IN.TDS.FAILURE', version: 1, area: 'other',
    title: 'Failure to deduct TDS (s.448, was s.271C) or to collect TCS (s.449, was s.271CA): a penalty equal to the tax not deducted or collected',
    params: { sections: { deduct: '448', collect: '449' }, was: { deduct: '271C', collect: '271CA' },
      penalty: 'equal to the tax not deducted or not collected', references: [IT_SRC.s449] },
    applicability: 'A deductor that fails to deduct, or a collector that fails to collect. Interest for the delay is separate (s.398(3), '
      + 'IN.TDS.INTEREST).',
    source_title: 'Income-tax Act, 2025, sections 448 and 449 (Year 2026 text)', source_url: IT_SRC.s448, confidence: 'verified',
    change_reason: itNew('the penalties for failing to deduct or collect, s.448 and s.449.'),
  }),
  itRule({
    rule_key: 'IN.TDS.RECEIVABLE.GOODS', version: 1, area: 'other',
    title: 'TDS customers deduct from our sales: 0.1% above ₹50 lakh a year by a buyer over ₹10 crore turnover (item 8(ii)); 1% or 2% on job work (item 6(i))',
    params: {
      goods: { section: '393(1)', table_item: '8(ii)', rate: 0.1, over: 5000000, buyer_turnover_over: 100000000 },
      job_work: { section: '393(1)', table_item: '6(i)', individual_huf: 1, others: 2, when: 'we print on board the customer supplies' },
      track: 'by section', references: [IT_SRC.s402],
    },
    applicability: 'What a customer deducts from what it pays us, for the TDS receivable (tax code TDS-RECEIVABLE): 0.1% of what a buyer whose '
      + 'turnover exceeded ₹10 crore in the preceding tax year buys from us above ₹50 lakh in the tax year (s.393(1) Table item 8(ii) and its '
      + 'Note 1; the buyer, s.402(6)); 1% where the payee is an individual or HUF, 2% otherwise, when we print on board the customer supplies, '
      + 'which is work (Table item 6(i), s.402(47)(e)). Kept by section, so the credits a customer reports can be matched to it and the section.',
    source_title: 'Income-tax Act, 2025, sections 393 (Table items 6(i) and 8(ii)) and 402 (Year 2026 text)', source_url: IT_SRC.s393, confidence: 'verified',
    change_reason: itNew('the TDS our customers deduct from our sales, by section, as a reference rule.'),
  }),
  itRule({
    rule_key: 'IN.IT.TRANSITION', version: 1, area: 'other',
    title: 'The Income-tax Act, 2025 from 1 April 2026: an amount paid, credited or received up to 31 March 2026 stays under the 1961 Act',
    params: { act: 'Income-tax Act, 2025', from: '2026-04-01', before: 'Income-tax Act, 1961', amounts: ['paid', 'credited', 'received'],
      tax_year: { replaces: ['previous year', 'assessment year'] }, tds_under_393: 'IN.TDS.ACT2025' },
    applicability: 'Every amount — TCS on what is received and TDS on salary as much as TDS under s.393, which IN.TDS.ACT2025 holds: what was paid, '
      + 'credited or received up to 31 March 2026 stays under the Income-tax Act, 1961; from 1 April 2026 the 2025 Act applies, and its "tax '
      + 'year" replaces the previous year and the assessment year. To confirm with the CA: this was read only as a search excerpt of the Income '
      + 'Tax Department\'s transition FAQ (the FAQ itself, a PDF, could not be opened).',
    source_title: 'Income Tax Department: FAQs on the transition to the Income-tax Act, 2025 (a search excerpt only)', source_url: null,
    source_kind: 'secondary', verified_by: 'Income-tax research (a search excerpt, 2026-11-21; the FAQ was not opened)',
    confidence: 'needs_professional_confirmation',
    change_reason: itNew('the transition for every amount, received ones and salary included (IN.TDS.ACT2025 holds TDS under s.393 only).'),
  }),
  // ── on the compliance calendar ──
  itRule({
    rule_key: 'IN.TDS.RETURN.F138', version: 1, area: 'tds_return',
    title: 'Form 138 (was 24Q), quarterly statement of TDS on salary: due 31 July, 31 October, 31 January and, for Q4, 31 May',
    params: { return: 'Form 138', needs: 'tds', frequency: 'quarterly', replaces: '24Q', quarterly: { due: { ...QUARTERLY_STATEMENTS } },
      section: '397(3)(b)', rule: '219' },
    applicability: 'A deductor of TDS on salary (s.392); on the calendar of a book whose tax profile says it deducts TDS. A late statement: '
      + 'IN.TDS.LATE_FEE.',
    source_title: 'Income-tax Rules, 2026, rule 219 (quarterly statements)', source_url: IT_SRC.r219, confidence: 'verified',
    change_reason: itNew('Form 138, the salary TDS statement, on the calendar.'),
  }),
  itRule({
    rule_key: 'IN.TDS.RETURN.F144', version: 1, area: 'tds_return',
    title: 'Form 144 (was 27Q), quarterly statement of TDS on payments to non-residents: due 31 July, 31 October, 31 January and, for Q4, 31 May',
    params: { return: 'Form 144', needs: 'tds', frequency: 'quarterly', replaces: '27Q', quarterly: { due: { ...QUARTERLY_STATEMENTS } },
      section: '397(3)(b)', rule: '219' },
    applicability: 'A deductor of TDS on payments to non-residents (s.393(2), IN.TDS.393.NONRESIDENT); on the calendar of a book whose tax profile '
      + 'says it deducts TDS. A late statement: IN.TDS.LATE_FEE.',
    source_title: 'Income-tax Rules, 2026, rule 219 (quarterly statements)', source_url: IT_SRC.r219, confidence: 'verified',
    change_reason: itNew('Form 144, the non-resident TDS statement, on the calendar.'),
  }),
  itRule({
    rule_key: 'IN.TCS.RETURN.F143', version: 1, area: 'tds_return',
    title: 'Form 143 (was 27EQ), quarterly statement of TCS: due 31 July, 31 October, 31 January and, for Q4, 31 May, as the TDS statements',
    params: { return: 'Form 143', needs: 'tds', frequency: 'quarterly', replaces: '27EQ', quarterly: { due: { ...QUARTERLY_STATEMENTS } },
      section: '397(3)(b)', rule: '219' },
    applicability: `A collector of TCS (IN.TCS.SCRAP). TCS statements now fall due on the TDS statements' days (under the 1961 Act they were due on the 15th). ${NO_TCS_SWITCH}`,
    source_title: 'Income-tax Rules, 2026, rule 219 (quarterly statements)', source_url: IT_SRC.r219, confidence: 'verified',
    change_reason: itNew('Form 143, the TCS statement, on the calendar.'),
  }),
  itRule({
    rule_key: 'IN.TDS.CERT.F130', version: 1, area: 'tds_return',
    title: 'Form 130 (was Form 16), the certificate of TDS on salary: by 15 June after the tax year',
    params: { return: 'Form 130', needs: 'tds', frequency: 'annual', annual: { due: '06-15' }, replaces: '16', section: '395(4)', rule: '215',
      references: [IT_SRC.s465] },
    applicability: 'An employer that deducted TDS on salary in the tax year. Generated from the Income Tax Department\'s portal (rule 215). A '
      + 'certificate not issued in time costs ₹500 a day, up to the tax (s.465).',
    source_title: 'Income-tax Rules, 2026, rule 215 (certificates)', source_url: IT_SRC.r215, confidence: 'verified',
    change_reason: itNew('Form 130, the salary TDS certificate, on the calendar.'),
  }),
  itRule({
    rule_key: 'IN.TDS.CERT.F131', version: 1, area: 'tds_return',
    title: 'Form 131 (was 16A), the TDS certificate other than for salary: within 15 days of the statement\'s due date — 15 Aug, 15 Nov, 15 Feb, 15 Jun',
    params: { return: 'Form 131', needs: 'tds', frequency: 'quarterly', replaces: '16A', quarterly: { due: { ...QUARTERLY_CERTIFICATES } },
      days_after_statement: 15, section: '395(4)', rule: '215', references: [IT_SRC.s465] },
    applicability: 'A deductor of TDS other than on salary, for each quarter\'s deductions: within 15 days of the quarter\'s statement due date '
      + '(31 July, 31 October, 31 January, 31 May). Generated from the Income Tax Department\'s portal (rule 215). A certificate not issued in '
      + 'time costs ₹500 a day, up to the tax (s.465).',
    source_title: 'Income-tax Rules, 2026, rule 215 (certificates)', source_url: IT_SRC.r215, confidence: 'verified',
    change_reason: itNew('Form 131, the non-salary TDS certificate, on the calendar.'),
  }),
  itRule({
    rule_key: 'IN.TCS.CERT.F133', version: 1, area: 'tds_return',
    title: 'Form 133 (was 27D), the TCS certificate: within 15 days of the TCS statement\'s due date — 15 Aug, 15 Nov, 15 Feb, 15 Jun',
    params: { return: 'Form 133', needs: 'tds', frequency: 'quarterly', replaces: '27D', quarterly: { due: { ...QUARTERLY_CERTIFICATES } },
      days_after_statement: 15, statement: 'Form 143', section: '395(4)', rule: '215', references: [IT_SRC.s465] },
    applicability: 'A collector of TCS, for each quarter\'s collections: within 15 days of the quarter\'s Form 143 due date. Generated from the '
      + `Income Tax Department's portal (rule 215). A certificate not issued in time costs ₹500 a day, up to the tax (s.465). ${NO_TCS_SWITCH}`,
    source_title: 'Income-tax Rules, 2026, rule 215 (certificates)', source_url: IT_SRC.r215, confidence: 'verified',
    change_reason: itNew('Form 133, the TCS certificate, on the calendar.'),
  }),
  itRule({
    rule_key: 'IN.TCS.DEPOSIT', version: 1, area: 'tds_deposit',
    title: 'TCS deposit (a collector other than the Government): by the 7th of the next month; March\'s by 30 April',
    params: { return: 'TCS deposit', needs: 'tds', frequency: 'monthly', monthly: { due_day: 7 }, march_due: '04-30', section: '397(3)(a)',
      rule: 'Income-tax Rules 2026 r.218(2) (was r.37CA)' },
    applicability: `A collector of TCS (IN.TCS.SCRAP) that is not a Government office. Rule 218(2) puts March's TCS, like March's TDS, at 30 April (it was 7 April). ${NO_TCS_SWITCH}`,
    source_title: 'Income-tax Rules, 2026, rule 218', source_url: IT_SRC.r218, confidence: 'verified',
    change_reason: itNew('the TCS deposit on the calendar.'),
  }),
  itRule({
    rule_key: 'IN.IT.ADVANCE_TAX', version: 1, area: 'calendar',
    title: 'Advance tax (s.408): 15% of the year\'s tax by 15 June, 45% by 15 September, 75% by 15 December, 100% by 15 March',
    params: { return: 'Advance tax', frequency: 'quarterly', quarterly: { due: { Q1: '06-15', Q2: '09-15', Q3: '12-15', Q4: '03-15' } },
      instalments_pct: { Q1: 15, Q2: 45, Q3: 75, Q4: 100 }, section: '408', was: '211', who: '404', tax_at_least: 10000,
      paid_by_march_31_counts: true, references: [IT_SRC.s404] },
    applicability: 'Whoever\'s tax for the tax year is ₹10,000 or more (s.404). The percentages are of the year\'s tax, paid in all by each date; '
      + 'a payment by 31 March counts as paid in the year (s.408). Each date falls inside its quarter. Interest: IN.IT.ADVANCE_TAX.INTEREST. On '
      + 'every book\'s calendar (it needs no switch); advance tax is the taxpayer\'s, so where one person owns more than one book, set aside the '
      + 'items of all but one.',
    source_title: 'Income-tax Act, 2025, sections 404 and 408 (Year 2026 text)', source_url: IT_SRC.s408, confidence: 'verified',
    change_reason: itNew('the advance-tax instalments on the calendar.'),
  }),
  itRule({
    rule_key: 'IN.IT.RETURN.F26', version: 1, area: 'calendar',
    title: 'Form 26 (was 3CA/3CB/3CD), the tax audit report: by 30 September after the tax year; 31 October with a transfer-pricing report',
    params: { return: 'Form 26', frequency: 'annual', annual: { due: '09-30' }, replaces: ['3CA', '3CB', '3CD'], section: '63(5)(a)', rule: '47',
      with_transfer_pricing: '10-31', parts: 'Part A or B, with Parts C and D', references: [IT_SRC.r47] },
    applicability: 'A business whose accounts must be audited (s.63, IN.ITAUDIT.APPLICABILITY). Due one month before the return: 30 September, or '
      + '31 October where a transfer-pricing report is needed (move the item then). Part A or B, with Parts C and D (rule 47); it can be revised '
      + 'when a later payment changes a disallowance under s.35 or s.37. On every book\'s calendar (it needs no switch): set it aside for a year '
      + 'with no tax audit.',
    source_title: 'Income-tax Act, 2025, section 63 (Year 2026 text); Income-tax Rules, 2026, rule 47', source_url: IT_SRC.s63, confidence: 'verified',
    change_reason: itNew('Form 26, the tax audit report, on the calendar.'),
  }),
  itRule({
    rule_key: 'IN.IT.RETURN.ITR', version: 1, area: 'calendar',
    title: 'Return of income of a company (s.263(1)(c), was s.139(1)): by 31 October after the tax year; 30 November with a transfer-pricing report',
    params: { return: 'Income-tax return', frequency: 'annual', annual: { due: '10-31' }, section: '263(1)(c)', was: '139(1)',
      with_transfer_pricing: '11-30', transfer_pricing_report: '172' },
    applicability: 'The date read is a company\'s return. Both books\' PANs are of individuals (IN.TDS.APPLICABILITY): to confirm with the CA the '
      + 'due date of the proprietor\'s return before relying on this item. On every book\'s calendar once approved (it needs no switch). After the '
      + 'due date: IN.IT.RETURN.LATE.',
    source_title: 'Income-tax Act, 2025, section 263 (Year 2026 text)', source_url: IT_SRC.s263, confidence: 'needs_professional_confirmation',
    change_reason: itNew('the return of income on the calendar, at the date read for a company.'),
  }),
  // ── reference rules: income tax ──
  itRule({
    rule_key: 'IN.IT.ADVANCE_TAX.INTEREST', version: 1, area: 'other',
    title: 'Advance-tax interest: 1% a month if under 90% is paid (s.424); 3% on a shortfall at the June, September, December dates, 1% at March (s.425)',
    params: {
      shortfall: { section: '424', was: '234B', rate_pm: 1, paid_below_pct: 90 },
      deferment: { section: '425', was: '234C', rate_pct: 3, at: ['06-15', '09-15', '12-15'], march_rate_pct: 1, none_if_paid_pct: { '06-15': 12, '09-15': 36 } },
      references: [IT_SRC.s425],
    },
    applicability: 'A taxpayer liable to advance tax (IN.IT.ADVANCE_TAX). s.424: 1% a month when the advance tax paid is less than 90% of the tax '
      + 'assessed. s.425: 3% on the shortfall at each of the June, September and December dates, and 1% at March; none when at least 12% was '
      + 'paid by 15 June and 36% by 15 September. Not worked out in General Accounting.',
    source_title: 'Income-tax Act, 2025, sections 424 and 425 (Year 2026 text)', source_url: IT_SRC.s424, confidence: 'verified',
    change_reason: itNew('the interest on advance tax paid short or late, s.424 and s.425.'),
  }),
  itRule({
    rule_key: 'IN.IT.RETURN.LATE', version: 1, area: 'other',
    title: 'After the due date: belated return within 9 months, revised within 12 (₹5,000 fee after 9), updated within 48; late fee ₹5,000, interest 1% a month',
    params: {
      belated: { section: '263(4)', within_months: 9 },
      revised: { section: '263(5)', within_months: 12, fee: 5000, fee_after_months: 9, fee_section: '428(b)' },
      updated: { section: '263(6)', within_months: 48 },
      late_fee: { section: '428(a)', was: '234F', fee: 5000 }, late_interest: { section: '423', was: '234A', rate_pm: 1 },
      references: [IT_SRC.s428, IT_SRC.s423],
    },
    applicability: 'A return after its due date (IN.IT.RETURN.ITR): a belated return within 9 months, a revised one within 12 months (a fee of '
      + '₹5,000 after 9 months, s.428(b)), an updated one within 48 months (s.263(4) to (6)). A late return costs a fee of ₹5,000 (s.428(a)) and '
      + 'interest of 1% a month (s.423). Not worked out in General Accounting.',
    source_title: 'Income-tax Act, 2025, sections 263, 423 and 428 (Year 2026 text)', source_url: IT_SRC.s263, confidence: 'verified',
    change_reason: itNew('belated, revised and updated returns, the late fee and the interest.'),
  }),
  itRule({
    rule_key: 'IN.ITAUDIT.APPLICABILITY', version: 1, area: 'other',
    title: 'Tax audit (s.63, was s.44AB): turnover over ₹1 crore, or over ₹10 crore where cash receipts and cash payments are each 5% or less',
    params: { section: '63', was: '44AB', turnover_over: 10000000, turnover_over_low_cash: 100000000, cash_share_at_most_pct: 5,
      cash_includes: 'a cheque that is not account-payee' },
    applicability: 'A business. Above ₹10 crore the audit is compulsory whatever the cash share; above ₹1 crore it is compulsory unless cash '
      + 'receipts and cash payments are each 5% or less (a cheque that is not account-payee counts as cash). Whether a book is under audit for '
      + 'a year is to confirm with the CA from that year\'s turnover and cash share. The report: Form 26 (IN.IT.RETURN.F26); not getting audited: '
      + 'IN.ITAUDIT.NOT_AUDITED_FEE.',
    source_title: 'Income-tax Act, 2025, section 63 (Year 2026 text)', source_url: IT_SRC.s63, confidence: 'verified',
    change_reason: itNew('who must have the accounts audited, s.63.'),
  }),
  itRule({
    rule_key: 'IN.ITAUDIT.NOT_AUDITED_FEE', version: 1, area: 'other',
    title: 'Tax audit missed (s.428(c), was s.271B): a fee of ₹75,000, or ₹1,50,000 when more than one month late',
    params: { section: '428(c)', was: '271B', fee: 75000, fee_more_than_one_month_late: 150000,
      replaces: 'the 1961 Act\'s penalty of 0.5% of turnover, up to ₹1.5 lakh' },
    applicability: 'A business that s.63 requires to be audited and that misses the audit. A fixed fee replaces the 1961 Act\'s penalty of 0.5% of '
      + 'turnover, capped at ₹1.5 lakh.',
    source_title: 'Income-tax Act, 2025, section 428 (Year 2026 text)', source_url: IT_SRC.s428, confidence: 'verified',
    change_reason: itNew('the fee for a missed tax audit, s.428(c).'),
  }),
  itRule({
    rule_key: 'IN.ITDISALLOW.TDS_DEFAULT', version: 1, area: 'other',
    title: 'TDS not deducted, or not paid by the return\'s due date (s.35, was s.40(a)): 30% of a payment to a resident, 100% to a non-resident, disallowed',
    params: { section: '35', clauses: ['35(b)(i)', '35(b)(ii)', '35(c)'], was: ['40(a)(ia)', '40(a)(i)', '40(a)(iii)'], resident_pct: 30,
      non_resident_pct: 100, allowed_in: 'the tax year the tax is paid' },
    applicability: `An expense on which TDS was due: 30% of a payment to a resident, and all of one to a non-resident, is not deductible when the TDS was not deducted, or was not paid by the return's due date. It is allowed in the year the tax is paid. ${FOR_AUDIT}`,
    source_title: 'Income-tax Act, 2025, section 35 (Year 2026 text)', source_url: IT_SRC.s35, confidence: 'verified',
    change_reason: itNew('the disallowance for TDS not deducted or not paid, s.35.'),
  }),
  itRule({
    rule_key: 'IN.ITDISALLOW.STATUTORY_DUES', version: 1, area: 'other',
    title: 'Statutory dues deductible only when paid (s.37, was s.43B): taxes, GST included, employer PF, leave encashment, bank interest — by the return date',
    params: {
      section: '37', subsections: '37(1) to (3)', was: '43B',
      dues: ['taxes, GST included (s.37(2)(a))', 'the employer\'s PF and other fund contributions', 'leave encashment', 'interest to banks and financial institutions'],
      paid_by: 'the return due date', msme: { section: '37(2)(g)', with: '37(3)', paid_by_return_date_helps: false, rule: 'IN.ITAUDIT.MSME' },
    },
    applicability: 'Taxes (GST included), the employer\'s PF and other fund contributions, leave encashment, and interest to banks and financial '
      + 'institutions are deductible only when paid, and paying by the return due date is enough. Not so for a payable to a micro or small '
      + 'enterprise (s.37(2)(g) and (3)): deductible only in the year it is actually paid; paying before the return due date does not help (see '
      + `IN.ITAUDIT.MSME, whose 2025 Act section this names). ${FOR_AUDIT}`,
    source_title: 'Income-tax Act, 2025, section 37 (Year 2026 text)', source_url: IT_SRC.s37, confidence: 'verified',
    change_reason: itNew('statutory dues deductible only when paid, s.37.'),
  }),
  itRule({
    rule_key: 'IN.ITDISALLOW.EMPLOYEE_PF', version: 1, area: 'other',
    title: 'Employees\' PF and ESI contributions deducted from pay: deductible if deposited by the return\'s due date (s.29(1)(e), Finance Act 2026)',
    params: { section: '29(1)(e)', was: '36(1)(va)', deposit_by: 'the return due date', before: 'the due date under the PF or ESI law' },
    applicability: 'An employer that deducts its employees\' PF and ESI contributions from their pay: deductible when deposited by the return due '
      + 'date (it was the due date under the PF or ESI law). To confirm with the CA: the day this Finance Act 2026 change takes effect (the page '
      + `does not show it). ${FOR_AUDIT}`,
    source_title: 'Income-tax Act, 2025, section 29 (Year 2026 text)', source_url: IT_SRC.s29, confidence: 'needs_professional_confirmation',
    change_reason: itNew('employees\' PF and ESI contributions, s.29(1)(e).'),
  }),
  itRule({
    rule_key: 'IN.ITDISALLOW.RELATED_PARTY', version: 1, area: 'other',
    title: 'Payments to related parties (s.36(2), was s.40A(2)): what exceeds fair value is disallowed',
    params: { section: '36(2)', with: '36(3)', was: '40A(2)', disallowed: 'the excess over fair value' },
    applicability: `An expense paid to a related party (s.36(2) and (3)): the excess over its fair value is not deductible. ${FOR_AUDIT}`,
    source_title: 'Income-tax Act, 2025, section 36 (Year 2026 text)', source_url: IT_SRC.s36, confidence: 'verified',
    change_reason: itNew('payments to related parties above fair value, s.36(2).'),
  }),
  itRule({
    rule_key: 'IN.IT.COMPANY_RATE', version: 1, area: 'other',
    title: 'Company tax: 30%, or 25% up to ₹400 crore turnover (surcharge 7% or 12%, cess 4%); regimes of 25% (s.199), 22% (s.200), 15% (s.201)',
    params: {
      normal: { rate_pct: 30, rate_pct_turnover_upto_400_crore: 25, turnover_limit: 4000000000, surcharge_pct: [7, 12], cess_pct: 4,
        read_for: 'AY 2026-27 under the 1961 Act' },
      regimes: {
        s199: { rate_pct: 25, was: '115BA', for: 'companies set up on or after 1 March 2016 that only manufacture' },
        s200: { rate_pct: 22, was: '115BAA', irrevocable: true, depreciation_cap_pct: 40, mat: false, s146_allowed: true, surcharge_pct: 10,
          surcharge_confirmed: false },
        s201: { rate_pct: 15, was: '115BAB', closed: true, for: 'companies set up from 1 October 2019 that began manufacturing by 31 March 2024' },
      },
      references: [IT_SRC.s200, IT_SRC.s201, IT_SRC.s205, IT_SRC.r25, IT_SRC.taxrates],
    },
    applicability: 'A company only. Both books\' PANs are of individuals (IN.TDS.APPLICABILITY), so none of this applies unless a book\'s '
      + 'business is a company. Under s.200 the option is irrevocable, most deductions are lost (s.146 stays), depreciation is capped at 40% and '
      + 'there is no MAT; s.201 is closed to new companies. The normal rates were read for AY 2026-27 under the 1961 Act only. To confirm with '
      + 'the CA: the rates for tax year 2026-27, the base year of the ₹400 crore limit, and the 10% surcharge under s.200. Recorded now; used '
      + 'when a screen needs it.',
    source_title: 'Income-tax Act, 2025, sections 199, 200, 201 and 205 (Year 2026 text); Income-tax Rules, 2026, rule 25; Income Tax Department: Tax rates',
    source_url: IT_SRC.s199, confidence: 'needs_professional_confirmation',
    change_reason: itNew('the company tax rates and regimes, s.199 to s.201, as a reference rule.'),
  }),
  itRule({
    rule_key: 'IN.IT.MAT', version: 1, area: 'other',
    title: 'MAT (s.206, was s.115JB): 14% of book profit as a final tax; credit held at 31 March 2026 only after moving to s.200 or s.201, 25% a year',
    params: { section: '206', was: ['115JB', '115JAA'], rate_pct_of_book_profit: 14, final_tax: true,
      credit: { held_on: '2026-03-31', usable_after_moving_to: ['200', '201'], cap_pct_of_year_tax: 25, within_years: 15 },
      references: [IT_SRC.pib1, IT_SRC.pib2] },
    applicability: 'A company only (IN.IT.COMPANY_RATE): both books\' PANs are of individuals. MAT is 14% of book profit and a final tax: MAT credit '
      + 'no longer reduces later tax. Credit held at 31 March 2026 can be used only after moving to the s.200 or s.201 regime, up to 25% of each '
      + 'year\'s tax, within 15 years. To confirm with the CA: the day this Finance Act 2026 change takes effect (the section page does not show '
      + 'it).',
    source_title: 'Income-tax Act, 2025, section 206 (Year 2026 text); PIB Budget releases', source_url: IT_SRC.s206, confidence: 'needs_professional_confirmation',
    change_reason: itNew('MAT at 14% as a final tax, s.206, as a reference rule.'),
  }),
  itRule({
    rule_key: 'IN.IT.EMPLOYMENT_DEDUCTION', version: 1, area: 'other',
    title: 'Deduction for additional employee cost (s.146, was s.80JJAA): 30% of it for 3 years, for new employees paid ₹25,000 a month or less',
    params: { section: '146', was: '80JJAA', deduction_pct: 30, years: 3, pay_at_most_per_month: 25000, days_at_least: 240,
      pf: 'a recognised provident fund', paid_through: 'a bank', requires: ['a tax audit', 'an accountant\'s report (Form 34)'] },
    applicability: 'A business that adds employees: 30% of the cost of the additional employees for 3 years, for employees who earn ₹25,000 a month '
      + 'or less, work 240 days, are in a recognised provident fund and are paid through a bank. It needs a tax audit and an accountant\'s '
      + 'report, and it stays under the s.200 regime. To confirm with the CA: the report\'s form (Form 34 was read only in a search excerpt) and '
      + 'whether the book\'s new employees qualify.',
    source_title: 'Income-tax Act, 2025, section 146 (Year 2026 text)', source_url: IT_SRC.s146, confidence: 'needs_professional_confirmation',
    change_reason: itNew('the deduction for additional employee cost, s.146, as a reference rule.'),
  }),
  itRule({
    rule_key: 'IN.IT.E_PAYMENT_ACCEPT', version: 1, area: 'other',
    title: 'Offer electronic modes of payment (s.187, was s.269SU) once the turnover was over ₹50 crore the year before; penalty ₹5,000 a day (s.452)',
    params: { section: '187', was: '269SU', turnover_over: 500000000, penalty: { section: '452', was: '271DB', per_day: 5000 },
      references: [IT_SRC.s452] },
    applicability: 'A business whose turnover was over ₹50 crore in the year before must offer the prescribed electronic modes of payment; not '
      + 'doing so costs ₹5,000 a day (s.452). To confirm with the CA: the prescribed electronic modes (their full list was not read). Recorded '
      + 'for reference.',
    source_title: 'Income-tax Act, 2025, sections 187 and 452 (Year 2026 text)', source_url: IT_SRC.s187, confidence: 'needs_professional_confirmation',
    change_reason: itNew('accepting electronic payments above ₹50 crore turnover, s.187, as a reference rule.'),
  }),
]);

export const GA_SEED_RULES = Object.freeze([...GA_SEED_RULES_DESIGN, ...GA_SEED_RULES_ADDED, ...GA_SEED_RULES_IT2026]);

// Write the seed into one book (see the header). `actor` is { id, name } of who seeds it (null id for the system), `source` the
// audit row's ('system' for a setup, 'ui' for the button). Answers { created: [ { rule_key, version, id } ], skipped }.
export async function gaSeedTaxRules(qc, oc, { bookId, actor = { id: null, name: 'system' }, source = 'system' } = {}) {
  if (!Number.isSafeInteger(bookId) || bookId < 1) throw new Error('gaSeedTaxRules needs the book id');
  const by = { id: Number.isSafeInteger(actor?.id) ? actor.id : null, name: typeof actor?.name === 'string' && actor.name.trim() ? actor.name.trim() : 'system' };
  // One seed at a time per book, so two presses cannot both find a key missing.
  await oc('SELECT pg_advisory_xact_lock(764103, $1)', [bookId]);
  const have = new Map((await qc('SELECT id, rule_key, version FROM ga_tax_rules WHERE book_id = $1', [bookId]))
    .map(r => [`${r.rule_key}#${r.version}`, r.id]));
  const created = [];
  let skipped = 0;
  for (const seed of GA_SEED_RULES) {
    const key = `${seed.rule_key}#${seed.version}`;
    if (have.has(key)) { skipped += 1; continue; }
    const supersedes = seed.supersedes_version ? have.get(`${seed.rule_key}#${seed.supersedes_version}`) ?? null : null;
    // A row that says why it exists (the income-tax rows; a version 2 says what changed) keeps its own reason; the earlier rows, the
    // build's.
    const reason = seed.change_reason ?? 'Seeded from the sourced rules of the General Accounting build (design §10 and the S3 additions)';
    const row = await oc(
      `INSERT INTO ga_tax_rules (book_id, jurisdiction, area, rule_key, version, title, params, applicability, effective_from, effective_to,
                                 source_title, source_url, source_kind, last_verified_on, verified_by, confidence, status,
                                 proposed_by_id, proposed_by, change_reason, supersedes_id, created_by_id, created_by)
       VALUES ($1, 'IN', $2, $3, $4, $5, $6::jsonb, $7, $8, $9, $10, $11, $12, $13, $14, $15, 'proposed', $16, $17, $18, $19, $16, $17)
       RETURNING id, rule_key, version, status`,
      [bookId, seed.area, seed.rule_key, seed.version, seed.title, JSON.stringify(seed.params), seed.applicability, seed.effective_from,
        seed.effective_to, seed.source_title, seed.source_url, seed.source_kind, seed.last_verified_on, seed.verified_by, seed.confidence,
        by.id, by.name, reason, supersedes]);
    have.set(key, row.id);
    created.push({ rule_key: row.rule_key, version: row.version, id: row.id });
    await gaAudit(qc, {
      bookId, entity: 'tax_rule', entityId: row.id, action: 'propose', userId: by.id, userName: by.name, source,
      reason: seed.change_reason ?? 'Seeded from the sourced rules of the General Accounting build',
      after: { ...seed, status: 'proposed', supersedes_id: supersedes },
    });
  }
  return { created, skipped };
}
