import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  gaActiveRule, gaGstSplit, gaHalves, gaRateE4, gaRateText, gaTaxOn, gaTdsAmount, GA_TDS_KINDS,
} from './ga-tax.js';
import {
  GA_IN_STATES, GA_IN_STATE_CODES, gaDeducteeKind, gaGstinCheckChar, gaGstinProblem, gaInStateName, gaIsGstin, gaIsInStateCode, gaIsPan,
  gaPanFromGstin, gaPanProblem, gaStateOfGstin, gaTaxId,
} from './ga-tax-in.js';
import { isValidGstin } from './billing-entity.js';

// The tax arithmetic (ga-tax.js) and India's identities (ga-tax-in.js), design 2026-11-20 §8.0 item 4. Both PURE. Every GSTIN and PAN
// here is INVENTED: built from made-up PANs with gaGstinCheckChar, never a real registration.

const refusal = (status, code, field) => e => {
  assert.equal(e.status, status, e.message);
  assert.equal(e.body.code, code, e.message);
  if (field !== undefined) assert.equal(e.body.field, field, e.message);
  assert.ok(e.message.length > 0);
  return true;
};

// A GSTIN for an invented PAN: state, PAN, entity number, Z, and the check character worked out here.
const gstinOf = (state, pan, entity = '1') => {
  const first14 = `${state}${pan}${entity}Z`;
  return first14 + gaGstinCheckChar(first14);
};

// ── India: state codes ─────────────────────────────────────────────────────────────────────────────────────────────

test('the GST state codes are 01 to 38, 97 and 99, each with its name', () => {
  const codes = [...GA_IN_STATE_CODES];
  assert.deepEqual(codes, Object.keys(GA_IN_STATES).sort(), 'the same codes, in order');
  assert.ok(Object.isFrozen(GA_IN_STATE_CODES));
  assert.equal(codes.length, 40);
  assert.deepEqual(codes.slice(0, 38), Array.from({ length: 38 }, (_, i) => String(i + 1).padStart(2, '0')));
  assert.deepEqual(codes.slice(38), ['97', '99']);
  assert.ok(Object.isFrozen(GA_IN_STATES));
  for (const code of codes) assert.match(GA_IN_STATES[code], /^[A-Z]/, code);
  assert.equal(gaInStateName('03'), 'Punjab');
  assert.equal(gaInStateName('04'), 'Chandigarh');
  assert.equal(gaInStateName('38'), 'Ladakh');
  assert.equal(gaInStateName('97'), 'Other Territory');
  assert.equal(gaInStateName('99'), 'Centre Jurisdiction');
  for (const not of ['00', '39', '96', '98', '3', '003', 3, null, undefined, 'constructor', '__proto__', '']) {
    assert.equal(gaIsInStateCode(not), false, String(not));
    assert.equal(gaInStateName(not), null, String(not));
  }
});

// ── India: GSTIN and PAN ───────────────────────────────────────────────────────────────────────────────────────────

test('gaGstinCheckChar: the mod-36 check over the first 14 characters, the same sum the ERP checks its invoices with', () => {
  const made = [
    gstinOf('03', 'AAAPZ1234C'), gstinOf('04', 'BCDFZ9876K', '2'), gstinOf('27', 'QWEHA4321M', 'A'), gstinOf('07', 'ZZZCZ0001Z', 'Z'),
    gstinOf('33', 'MNOPT5555T', '9'), gstinOf('97', 'GHIJK1010L'), gstinOf('99', 'AAAGZ0000A', '3'), gstinOf('01', 'XYZFY2468Q', 'B'),
  ];
  for (const g of made) {
    assert.equal(g.length, 15, g);
    assert.equal(gaIsGstin(g), true, g);
    assert.equal(gaGstinProblem(g), null, g);
    // billing-entity.js isValidGstin is the ERP's own invoice validator, which takes the states 01 to 39: it agrees on each of those
    if (g < '4') assert.equal(isValidGstin(g), true, `the ERP's validator agrees: ${g}`);
  }
  // the check character is the 15th of 36 code points, and every other one fails
  const g = made[0];
  const others = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ'.split('').filter(c => c !== g[14]);
  assert.equal(others.length, 35);
  for (const c of others) assert.match(gaGstinProblem(g.slice(0, 14) + c), /last character does not check/, c);
  // one mistyped character anywhere in the first 14 is caught (a single change always moves the sum)
  for (let i = 2; i < 12; i++) {
    const swapped = g.slice(0, i) + (/[0-9]/.test(g[i]) ? String((Number(g[i]) + 1) % 10) : (g[i] === 'Z' ? 'Y' : 'Z')) + g.slice(i + 1);
    assert.equal(gaIsGstin(swapped), false, `position ${i + 1}: ${swapped}`);
  }
  assert.throws(() => gaGstinCheckChar('03AAAPZ1234C1'), /first 14 characters/);
  assert.throws(() => gaGstinCheckChar('03aaapz1234c1z'), /first 14 characters/);
});

test('gaGstinProblem: the shape, then the state code, then the check character, each in a sentence', () => {
  const good = gstinOf('03', 'AAAPZ1234C');
  assert.match(gaGstinProblem(''), /fifteen characters/);
  assert.match(gaGstinProblem(null), /fifteen characters/);
  for (const shape of [good.slice(0, 14), `${good}X`, `3${good.slice(1)}`.replace(/^3/, 'X'), `${good.slice(0, 12)}0Z${good[14]}`,
    `${good.slice(0, 13)}Y${good[14]}`, `${good.slice(0, 2)}1AAPZ1234C1Z${good[14]}`]) {
    assert.match(gaGstinProblem(shape), /isn't a GSTIN: a GSTIN is the two-digit state code/, shape);
  }
  // a shape whose first two digits are no state: built with its own check character, so only the state is wrong
  for (const state of ['00', '39', '45', '96', '98']) {
    assert.match(gaGstinProblem(gstinOf(state, 'AAAPZ1234C')), new RegExp(`${state} is not a state code`), state);
  }
  // typed in lower case, with spaces around it: the same GSTIN
  assert.equal(gaIsGstin(`  ${good.toLowerCase()}  `), true);
  assert.equal(gaTaxId(`  ${good.toLowerCase()}  `), good);
  assert.equal(gaIsGstin(42), false);
});

test('the PAN: its shape, the one inside a GSTIN, the state a GSTIN is registered in, and what its 4th letter says', () => {
  assert.equal(gaIsPan('AAAPZ1234C'), true);
  assert.equal(gaIsPan(' aaapz1234c '), true, 'trimmed and upper-cased');
  for (const bad of ['AAAPZ1234', 'AAAPZ12345', 'AAA1Z1234C', 'AAAPZ123CC', '', null, 12345]) {
    assert.ok(gaPanProblem(bad), String(bad));
    assert.equal(gaIsPan(bad), false, String(bad));
  }
  const g = gstinOf('27', 'QWEHA4321M', 'A');
  assert.equal(gaPanFromGstin(g), 'QWEHA4321M', 'characters 3 to 12');
  assert.equal(gaStateOfGstin(g), '27');
  assert.equal(gaPanFromGstin(`${g.slice(0, 14)}0`), null, 'not a GSTIN, no PAN');
  assert.equal(gaStateOfGstin('nonsense'), null);
  // the 4th letter
  for (const [pan, kind] of [['ABCPE1234F', 'individual_huf'], ['ABCHE1234F', 'individual_huf'], ['ABCCE1234F', 'company'],
    ['ABCFE1234F', 'firm'], ['ABCAE1234F', 'other'], ['ABCTE1234F', 'other'], ['ABCGE1234F', 'other'], ['ABCBE1234F', 'other'],
    ['ABCLE1234F', 'other'], ['ABCJE1234F', 'other'], [' abcpe1234f', 'individual_huf']]) {
    assert.equal(gaDeducteeKind(pan), kind, pan);
  }
  for (const bad of ['ABCP1234F', '', null, undefined]) assert.equal(gaDeducteeKind(bad), null, String(bad));
  assert.deepEqual([...GA_TDS_KINDS], ['individual_huf', 'company', 'firm', 'other'], 'the four kinds a TDS rule\'s rates are given for');
});

// ── The arithmetic ─────────────────────────────────────────────────────────────────────────────────────────────────

test('a rate: a percentage with at most four decimals, as a number or its text; anything else is refused, never rounded', () => {
  for (const [rate, e4] of [[18, 180000], ['18', 180000], [2.5, 25000], ['0.1', 1000], [0.1, 1000], [0, 0], ['12.3456', 123456],
    [28, 280000], ['999.9999', 9999999], ['018', 180000]]) {
    assert.equal(gaRateE4(rate), e4, String(rate));
  }
  assert.equal(gaRateText(180000), '18.0000');
  assert.equal(gaRateText(1000), '0.1000');
  assert.equal(gaRateText(123456), '12.3456');
  for (const bad of ['0.12345', -1, '-5', 1000, '1000', NaN, Infinity, '1e2', 1e-7, 0.1 + 0.2, '', ' ', null, undefined, '18%', [18], {}]) {
    assert.throws(() => gaRateE4(bad), refusal(400, 'GA_BAD_INPUT', 'rate'), String(bad));
  }
});

test('gaTaxOn: whole paise, rounded half up to the paisa', () => {
  assert.equal(gaTaxOn(1001, 5), 50, '₹10.01 at 5% is 50.05 paise: 50');
  assert.equal(gaTaxOn(1010, 5), 51, '₹10.10 at 5% is 50.5 paise: 51, the half goes up');
  assert.equal(gaTaxOn(1009, 5), 50, '50.45 paise: 50');
  assert.equal(gaTaxOn(99, 18), 18, '17.82 paise: 18');
  assert.equal(gaTaxOn(1000000, 18), 180000, '₹10,000 at 18% is ₹1,800 exactly');
  assert.equal(gaTaxOn(0, 18), 0);
  assert.equal(gaTaxOn(12345, 0), 0);
  assert.equal(gaTaxOn(100, '0.1'), 0, '0.1 paise: 0');
  assert.equal(gaTaxOn(500, '0.1'), 1, '0.5 paise: 1');
  // the largest amount a line holds, at a four-decimal rate: BigInt, so no float ever carries it
  assert.equal(gaTaxOn(99999999999999, '12.3456'), 12345600000000, 'exact at the top of the range: 12,345,599,999,999.877 paise, up');
  assert.equal(gaTaxOn(99999999999999, 18), 17999999999999 + 1, '17,999,999,999,999.82 paise, up');
  for (const bad of [-1, 1.5, '100', NaN, null, 1e15]) assert.throws(() => gaTaxOn(bad, 18), refusal(400, 'GA_BAD_AMOUNT', 'taxable_paise'), String(bad));
});

test('gaGstSplit: intra-state is CGST and SGST, inter-state IGST; the odd paisa goes to CGST, and CGST + SGST is always the IGST', () => {
  // ₹1,000 at 5% between Punjab and Punjab, and Punjab and Haryana
  assert.deepEqual(gaGstSplit({ taxable_paise: 100000, rate: 5, supplier_state: '03', place_of_supply: '03' }),
    { supply: 'intra', tax_paise: 5000, cgst_paise: 2500, sgst_paise: 2500, igst_paise: 0 });
  assert.deepEqual(gaGstSplit({ taxable_paise: 100000, rate: 5, supplier_state: '03', place_of_supply: '06' }),
    { supply: 'inter', tax_paise: 5000, cgst_paise: 0, sgst_paise: 0, igst_paise: 5000 });
  // ₹10.10 at 5% is 51 paise: 26 CGST and 25 SGST
  assert.deepEqual(gaGstSplit({ taxable_paise: 1010, rate: 5, supplier_state: '04', place_of_supply: '04' }),
    { supply: 'intra', tax_paise: 51, cgst_paise: 26, sgst_paise: 25, igst_paise: 0 });
  assert.deepEqual(gaHalves(1), { cgst_paise: 1, sgst_paise: 0 });
  assert.deepEqual(gaHalves(0), { cgst_paise: 0, sgst_paise: 0 });
  assert.deepEqual(gaHalves(7), { cgst_paise: 4, sgst_paise: 3 });
  // over many amounts and rates: the split never loses or makes a paisa, and CGST is SGST or one paisa more
  for (const rate of [5, 12, 18, 28, '0.1', '0.25', 3, '1.5']) {
    for (let taxable = 0; taxable < 5000; taxable += 37) {
      const intra = gaGstSplit({ taxable_paise: taxable, rate, supplier_state: '03', place_of_supply: '03' });
      const inter = gaGstSplit({ taxable_paise: taxable, rate, supplier_state: '03', place_of_supply: '07' });
      assert.equal(intra.cgst_paise + intra.sgst_paise, inter.igst_paise, `${taxable} at ${rate}%`);
      assert.ok(intra.cgst_paise - intra.sgst_paise === 0 || intra.cgst_paise - intra.sgst_paise === 1, `${taxable} at ${rate}%`);
      assert.equal(intra.tax_paise, gaTaxOn(taxable, rate));
    }
  }
  // the state codes are two digits; which ones are real is ga-tax-in's to say
  for (const [field, bad] of [['supplier_state', '3'], ['supplier_state', 3], ['place_of_supply', ''], ['place_of_supply', null], ['place_of_supply', 'PB']]) {
    const args = { taxable_paise: 100, rate: 18, supplier_state: '03', place_of_supply: '03', [field]: bad };
    assert.throws(() => gaGstSplit(args), refusal(400, 'GA_BAD_INPUT', field), `${field} ${String(bad)}`);
  }
});

test('gaTdsAmount: the rate of the deductee\'s kind, the no-PAN rate without a PAN, the law\'s "others" for a kind the rule leaves out', () => {
  // the shape of IN.TDS.393.CONTRACT: 1% individual/HUF, 2% others; no TDS up to ₹30,000 single and ₹1,00,000 in the year
  const contract = { rates: { individual_huf: 1, other: 2, no_pan: 20 }, threshold_single: 30000, threshold_aggregate: 100000 };
  const base = 5000000;                                     // ₹50,000
  assert.deepEqual(gaTdsAmount({ base_paise: base, params: contract, deductee_kind: 'individual_huf' }), {
    amount_paise: 50000, rate: 1, rate_key: 'individual_huf', threshold_single_paise: 3000000, threshold_aggregate_paise: 10000000, over_single: true,
  });
  for (const kind of ['company', 'firm', 'other']) {
    const out = gaTdsAmount({ base_paise: base, params: contract, deductee_kind: kind });
    assert.deepEqual([out.amount_paise, out.rate, out.rate_key], [100000, 2, 'other'], `${kind} takes the "others" rate`);
  }
  const noPan = gaTdsAmount({ base_paise: base, params: contract, deductee_kind: 'company', has_pan: false });
  assert.deepEqual([noPan.amount_paise, noPan.rate, noPan.rate_key], [1000000, 20, 'no_pan']);
  // a rule that names a kind's own rate uses it
  const all = { rates: { individual_huf: 1, company: 2, firm: 2.5, other: 3, no_pan: 20 } };
  assert.deepEqual(GA_TDS_KINDS.map(kind => gaTdsAmount({ base_paise: 100000, params: all, deductee_kind: kind }).amount_paise), [1000, 2000, 2500, 3000]);
  // the thresholds are information: a payment under the single threshold still has its amount worked out, and says so
  const small = gaTdsAmount({ base_paise: 2000000, params: contract, deductee_kind: 'other' });
  assert.deepEqual([small.amount_paise, small.over_single], [40000, false]);
  assert.equal(gaTdsAmount({ base_paise: 3000000, params: contract, deductee_kind: 'other' }).over_single, false, 'up to the threshold is not over it');
  assert.equal(gaTdsAmount({ base_paise: 3000001, params: contract, deductee_kind: 'other' }).over_single, true);
  const none = gaTdsAmount({ base_paise: 100, params: { rates: { other: 10 } } });
  assert.deepEqual([none.threshold_single_paise, none.threshold_aggregate_paise, none.over_single, none.rate_key], [null, null, null, 'other']);
  // rounding: half up to the paisa (₹10.05 at 10% is 100.5 paise)
  assert.equal(gaTdsAmount({ base_paise: 1005, params: { rates: { other: 10 } } }).amount_paise, 101);
  assert.equal(gaTdsAmount({ base_paise: 1004, params: { rates: { other: 10 } } }).amount_paise, 100);
  // a rule that cannot be read is refused, never guessed
  assert.throws(() => gaTdsAmount({ base_paise: 100, params: {} }), refusal(400, 'GA_BAD_INPUT', 'params.rates'));
  assert.throws(() => gaTdsAmount({ base_paise: 100, params: { rates: { company: 2 } }, deductee_kind: 'firm' }), refusal(400, 'GA_BAD_INPUT', 'params.rates.other'));
  assert.throws(() => gaTdsAmount({ base_paise: 100, params: { rates: { other: 2 } }, has_pan: false }), refusal(400, 'GA_BAD_INPUT', 'params.rates.no_pan'));
  assert.throws(() => gaTdsAmount({ base_paise: 100, params: { rates: { other: '2.123456' } } }), refusal(400, 'GA_BAD_INPUT', 'params.rates.other'));
  assert.throws(() => gaTdsAmount({ base_paise: 100, params: { rates: { other: 2 }, threshold_single: 30000.5 } }),
    refusal(400, 'GA_BAD_INPUT', 'params.threshold_single'));
  assert.throws(() => gaTdsAmount({ base_paise: 100, params: contract, deductee_kind: 'trust' }), refusal(400, 'GA_BAD_INPUT', 'deductee_kind'));
  assert.throws(() => gaTdsAmount({ base_paise: -5, params: contract }), refusal(400, 'GA_BAD_AMOUNT', 'base_paise'));
});

test('gaActiveRule: the rule of a key in force on a day, both ends of its window included, the newest version where two overlap', () => {
  const rules = [
    { id: 1, rule_key: 'IN.GST.RATE.4819', version: 1, status: 'active', effective_from: '2025-04-01', effective_to: '2025-09-21', params: { rate: 12 } },
    { id: 2, rule_key: 'IN.GST.RATE.4819', version: 2, status: 'active', effective_from: '2025-09-22', effective_to: null, params: { rate: 5 } },
    { id: 3, rule_key: 'IN.GST.RATE.4819', version: 3, status: 'proposed', effective_from: '2026-01-01', effective_to: null, params: { rate: 0 } },
    { id: 4, rule_key: 'IN.GST.RATE.4810', version: 1, status: 'active', effective_from: '2025-09-22', effective_to: null, params: { rate: 18 } },
  ];
  const rateOn = (key, day) => gaActiveRule(rules, key, day)?.params.rate ?? null;
  assert.equal(rateOn('IN.GST.RATE.4819', '2025-04-01'), 12, 'the first day of the window');
  assert.equal(rateOn('IN.GST.RATE.4819', '2025-09-21'), 12, 'the last day of the window');
  assert.equal(rateOn('IN.GST.RATE.4819', '2025-09-22'), 5, 'the next rule from the day it starts');
  assert.equal(rateOn('IN.GST.RATE.4819', '2026-11-20'), 5, 'a proposed rule never drives a calculation');
  assert.equal(rateOn('IN.GST.RATE.4819', '2025-03-31'), null, 'before any window');
  assert.equal(rateOn('IN.GST.RATE.4810', '2026-11-20'), 18);
  assert.equal(rateOn('IN.GST.RATE.9999', '2026-11-20'), null);
  // two windows overlapping: the higher version wins; rows that carry no status are taken as already filtered to the active
  const overlap = [
    { id: 10, rule_key: 'K', version: 1, effective_from: '2026-04-01', effective_to: null },
    { id: 11, rule_key: 'K', version: 2, effective_from: '2026-04-01', effective_to: null },
  ];
  assert.equal(gaActiveRule(overlap, 'K', '2026-11-20').id, 11);
  assert.equal(gaActiveRule(null, 'K', '2026-11-20'), null);
  assert.equal(gaActiveRule([null, undefined, {}], 'K', '2026-11-20'), null);
});
