// General Accounting — Tally's stock items matched to the ERP's items (design docs/superpowers/specs/2026-11-27-ga-tally-items-orders-design.md
// §8.5; plan docs/superpowers/plans/2026-11-27-ga-tally-items-orders.md Task 4, rulings R2, R4). PURE: no I/O.
//
// A proposal says which ERP item a Tally item is, how sure it is, and why. The evidence, in this order:
//   1. a code: a token of Tally's name or aliases holding a letter and a digit (OC-101, KB889) equal to an ERP item's code, party item
//      code or internal code. One such item is confident; two are doubtful, naming both.
//   2. a board: a bought item whose name gives a GSM and a sheet size, equal to a board material's own GSM and sheet. Confident.
//   3. words: the overlap of the names' words (Jaccard), halved when the numbers in the two names differ. Confident when the best is 0.6 or
//      more, its numbers are the same and the next is at least 0.15 lower; doubtful when the best is 0.3 or more; none otherwise.
// Nothing is matched silently: a confident proposal is still a person's to confirm (Migration › Items), unless the real-books copy takes it
// unchecked (call 19). Which ERP list an item is matched against follows its use in the file (R2): an item sold, ordered or noted to a
// customer against the products of the ERP customers its parties link to (all products when none links); an item only bought against the
// materials, then the tools.

// The words a match ignores: what a carton's name says of every carton, and the small words.
const GA_ITEM_STOP = new Set(['carton', 'cartons', 'ctn', 'ctns', 'box', 'boxes', 'pack', 'of', 'the', 'and', 'for', 'with', 'x']);
// A strength or a pack size, which holds a letter and a digit but is no code: 200MG, 10X10, 23X36, 500ML.
const GA_NOT_A_CODE = /^\d+(?:\.\d+)?(?:X\d+(?:\.\d+)?)+$|^\d+(?:\.\d+)?(?:MG|MCG|ML|GM|G|GSM|KG|KGS|MM|CM|L|LTR|NOS|PCS)$/;
const GA_SERVICE_WORDS = /\b(services?|freight|charges?|labou?r|transport(?:ation)?|cartage)\b/i;

const tokensOf = name => String(name ?? '').toLowerCase().split(/[^a-z0-9]+/)
  .flatMap(t => t.split(/(?<=\d)(?=[a-z])|(?<=[a-z])(?=\d)/)).filter(Boolean);

// A name's words: lower case, letters only, the stop words and single letters left out, each once.
export function gaItemWords(name) {
  return [...new Set(tokensOf(name).filter(t => /^[a-z]+$/.test(t) && t.length > 1 && !GA_ITEM_STOP.has(t)))];
}

// Every number in a name, as written: 'Cefix 200 mg 10x10' → ['200', '10', '10'].
export function gaItemNumbers(name) {
  return String(name ?? '').match(/\d+(?:\.\d+)?/g) ?? [];
}

// The codes in some texts: upper-cased tokens holding both a letter and a digit (OC-101, KB889), each once.
export function gaItemCodesIn(texts) {
  const out = [];
  for (const text of texts ?? []) {
    for (const raw of String(text ?? '').toUpperCase().split(/[\s,;]+/)) {
      const t = raw.replace(/^[^A-Z0-9]+|[^A-Z0-9]+$/g, '');
      if (!/[A-Z]/.test(t) || !/\d/.test(t) || GA_NOT_A_CODE.test(t)) continue;
      if (!out.includes(t)) out.push(t);
    }
  }
  return out;
}
const codeKey = c => String(c ?? '').toUpperCase().replace(/[^A-Z0-9]/g, '');

// A board's GSM and sheet size from its name ('300 GSM 23x36', '23 x 36 300gsm'), the smaller side first; null unless it gives both.
export function gaBoardSpecOf(name) {
  const s = String(name ?? '');
  const gsm = /(\d+(?:\.\d+)?)\s*gsm\b/i.exec(s);
  const size = /(\d+(?:\.\d+)?)\s*[x×*]\s*(\d+(?:\.\d+)?)/i.exec(s);
  if (!gsm || !size) return null;
  const [a, b] = [Number(size[1]), Number(size[2])];
  return { gsm: Number(gsm[1]), w: Math.min(a, b), h: Math.max(a, b) };
}

// Which ERP list an item is matched against (R2): product when it was sold, ordered or noted to a customer; else material.
export function gaItemSideOf(usage) {
  const u = usage ?? {};
  return (u.sales ?? 0) + (u.orders ?? 0) + (u.credit_note ?? 0) > 0 ? 'product' : 'material';
}

// A service, freight or charge entered as an item in Tally: its group's or unit's words say so.
export function gaServiceItem({ group, unit } = {}) {
  return GA_SERVICE_WORDS.test(String(group ?? '')) || GA_SERVICE_WORDS.test(String(unit ?? ''));
}

const sortedNumbers = name => gaItemNumbers(name).map(n => String(Number(n))).sort();
const sameList = (a, b) => a.length === b.length && a.every((v, i) => v === b[i]);
const jaccard = (a, b) => {
  const A = new Set(a);
  const B = new Set(b);
  const union = new Set([...A, ...B]);
  if (!union.size) return 0;
  let both = 0;
  for (const w of A) if (B.has(w)) both += 1;
  return both / union.size;
};
const round2 = x => Math.round(x * 100) / 100;
const label = c => (c.code ? `${c.code} ${c.name}` : c.name);

// One name of the item against one candidate: { score, numbersSame, reason }.
function gaWordScore(itemName, candidate) {
  const words = gaItemWords(itemName);
  const theirs = gaItemWords(candidate.name);
  const numbers = sortedNumbers(itemName);
  const theirNumbers = sortedNumbers(candidate.name);
  const numbersSame = sameList(numbers, theirNumbers);
  const common = words.filter(w => theirs.includes(w));
  const j = jaccard(words, theirs);
  const score = numbersSame ? j : j / 2;
  const said = common.length ? `words in common: ${common.join(', ')}` : 'no words in common';
  const nums = numbersSame ? (numbers.length ? '; the same numbers' : '')
    : `; the numbers differ (${gaItemNumbers(itemName).join(' ') || 'none'} against ${gaItemNumbers(candidate.name).join(' ') || 'none'})`;
  return { score, numbersSame, reason: `${said}${nums}` };
}

// What a run reads of an ERP item, worked out once and kept with it for the run (final review M8: each ERP item's name was split into
// words again for every Tally item scored against it, 97% of a 7-second load on the real copy): its words, its numbers, its codes.
function gaCandidateKey(memo, c) {
  let k = memo.get(c);
  if (!k) {
    k = { words: new Set(gaItemWords(c.name)), numbers: sortedNumbers(c.name).join(' '),
      codes: [c.code, c.party_item_code, c.internal_code].filter(Boolean).map(codeKey) };
    memo.set(c, k);
  }
  return k;
}

// A Tally item's proposal among some ERP items (see the top of this file): { grade: 'confident' | 'doubtful' | 'none', decision: 'match'
// for a confident match ('ledger_lines' for a service), else null; best: the candidate proposed or null; candidates: up to five, best
// first, each with its score and reason; reason }. `item` is { name, aliases, group, unit, side }; a candidate is { source, id, code,
// name, party_item_code, kind, customer_id, gsm, sheet_w, sheet_h } (and internal_code where the ERP keeps one). `memo` keeps what is
// read of each candidate across the items of one run (gaProposeItems).
export function gaProposeItem(item, candidates, { memo = new WeakMap() } = {}) {
  if (gaServiceItem(item)) return { grade: 'confident', decision: 'ledger_lines', best: null, candidates: [], reason: 'a service in Tally' };
  const list = Array.isArray(candidates) ? candidates : [];
  const names = [item.name, ...(item.aliases ?? [])].filter(Boolean);

  // 1. A code.
  const codes = gaItemCodesIn(names);
  if (codes.length) {
    const keys = new Set(codes.map(codeKey));
    const hits = list.filter(c => gaCandidateKey(memo, c).codes.some(k => keys.has(k)));
    const codeOf = c => codes.find(k => [c.code, c.party_item_code, c.internal_code].some(x => x && codeKey(x) === codeKey(k))) ?? codes[0];
    if (hits.length === 1) {
      const reason = `the same code ${codeOf(hits[0])}`;
      return { grade: 'confident', decision: 'match', best: { ...hits[0], score: 1, reason }, candidates: [{ ...hits[0], score: 1, reason }], reason };
    }
    if (hits.length > 1) {
      const code = codeOf(hits[0]);
      const shown = hits.slice(0, 5).map(c => ({ ...c, score: 1, reason: `the code ${code}` }));
      return { grade: 'doubtful', decision: null, best: shown[0], candidates: shown,
        reason: `the code ${code} is on ${hits.length} items: ${hits.slice(0, 5).map(label).join(', ')}` };
    }
  }

  // 2. A board, by its GSM and sheet size.
  const spec = item.side === 'material' ? gaBoardSpecOf(item.name) : null;
  if (spec) {
    const boards = list.filter(c => c.source === 'material' && c.kind === 'board' && Number(c.gsm) === spec.gsm
      && c.sheet_w != null && c.sheet_h != null && Math.min(c.sheet_w, c.sheet_h) === spec.w && Math.max(c.sheet_w, c.sheet_h) === spec.h);
    if (boards.length === 1) {
      const reason = 'the same GSM and size';
      return { grade: 'confident', decision: 'match', best: { ...boards[0], score: 1, reason }, candidates: [{ ...boards[0], score: 1, reason }], reason };
    }
    if (boards.length > 1) {
      const shown = boards.slice(0, 5).map(c => ({ ...c, score: 1, reason: 'the same GSM and size' }));
      return { grade: 'doubtful', decision: null, best: shown[0], candidates: shown, reason: `${boards.length} boards have the same GSM and size` };
    }
  }

  // 3. Words, and the numbers in the names. Each candidate scores its best against the item's name and aliases (the first name of the
  //    best score), as gaWordScore scores it; only the five shown are told why.
  const mine = names.map(n => ({ name: n, words: gaItemWords(n), numbers: sortedNumbers(n).join(' ') }));
  const scored = [];
  list.forEach((c, at) => {
    const theirs = gaCandidateKey(memo, c);
    let score = 0;
    let numbersSame = false;
    let name = null;
    for (const n of mine) {
      let both = 0;
      for (const w of n.words) if (theirs.words.has(w)) both += 1;
      if (!both) continue;
      const j = both / (n.words.length + theirs.words.size - both);
      const same = n.numbers === theirs.numbers;
      const s = same ? j : j / 2;
      if (s > score) { score = s; numbersSame = same; name = n.name; }
    }
    if (score > 0) scored.push({ c, at, score, numbersSame, name });
  });
  scored.sort((a, b) => b.score - a.score || a.at - b.at);
  const shown = scored.slice(0, 5).map(s => ({ ...s.c, score: round2(s.score), reason: gaWordScore(s.name, s.c).reason }));
  const [first, second] = scored;
  if (first && first.score >= 0.6 && first.numbersSame && (!second || first.score - second.score >= 0.15)) {
    return { grade: 'confident', decision: 'match', best: shown[0], candidates: shown, reason: shown[0].reason };
  }
  if (first && first.score >= 0.3) {
    const close = second && first.score - second.score < 0.15 ? `; ${label(second.c)} comes as close` : '';
    return { grade: 'doubtful', decision: null, best: shown[0], candidates: shown, reason: `not sure: ${shown[0].reason}${close}` };
  }
  const what = item.side === 'product' ? 'products' : 'materials and tools';
  return { grade: 'none', decision: null, best: null, candidates: shown, reason: `nothing close among ${list.length.toLocaleString('en-IN')} ${what}` };
}

// Every item's proposal: Map<source_key, proposal>. `items` are { source_key, name, aliases, group, unit, usage }; `erp` is { products,
// materials, tools } in the candidates' shape; `partyCustomer(name)` answers the ERP customer a Tally party links to (a sibling ledger
// answers its primary's, Task 6), or null.
export function gaProposeItems(items, erp, { partyCustomer = () => null } = {}) {
  const out = new Map();
  const memo = new WeakMap();            // each ERP item read once for the whole run (final review M8)
  for (const item of items ?? []) {
    const side = gaItemSideOf(item.usage);
    let candidates;
    if (side === 'product') {
      const customers = new Set((item.usage?.parties ?? []).filter(p => p.side === 'sales').map(p => partyCustomer(p.name)).filter(id => id != null));
      const products = erp?.products ?? [];
      candidates = customers.size ? products.filter(p => customers.has(p.customer_id)) : products;
    } else {
      candidates = [...(erp?.materials ?? []), ...(erp?.tools ?? [])];
    }
    out.set(item.source_key, gaProposeItem({ name: item.name, aliases: item.aliases ?? [], group: item.group, unit: item.unit, side }, candidates, { memo }));
  }
  return out;
}

// The customer a draft product of an item would sit under (call 17): the party it was sold to on the most lines (a tie to the first by
// name), with that party's ERP customer (null when it has none yet). Null when nobody bought it.
export function gaDraftCustomerOf(usage, partyCustomer = () => null) {
  const sold = (usage?.parties ?? []).filter(p => p.side === 'sales' && p.name)
    .sort((a, b) => (b.lines ?? 0) - (a.lines ?? 0) || a.name.localeCompare(b.name));
  if (!sold.length) return null;
  return { party: sold[0].name, customer_id: partyCustomer(sold[0].name) ?? null };
}
