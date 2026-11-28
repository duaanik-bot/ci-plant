// General Accounting — India (design 2026-11-20 §5, §8.0 item 4): what the arithmetic of ga-tax.js needs to know about Indian
// GST and TDS identities. PURE: no pg, no await. Another jurisdiction adds a module of its own beside this one.
//
//   GA_IN_STATES      the GST state codes, as a GSTIN's first two digits carry them: 01 to 38, 97 (Other Territory) and
//                     99 (Centre Jurisdiction), with their names; GA_IN_STATE_CODES the same codes in order
//   gaGstinProblem    why a GSTIN is not one (its shape, its state code, its PAN, its check character), or null
//   gaPanProblem      why a PAN is not one, or null
//   gaPanFromGstin    the PAN inside a GSTIN: characters 3 to 12
//   gaDeducteeKind    what a PAN says its holder is, by its 4th letter, in the four kinds a TDS rule's rates are given for
//
// A GSTIN, for a regular taxpayer, is 15 characters: the state code (2 digits), the holder's PAN (10), the entity number of
// that PAN in the state (1 to 9, then A to Z), the letter Z, and a check character. The check character is the mod-36 one
// GSTN uses, over the code points 0-9 then A-Z: from the left, the first 14 characters' code points are multiplied by 1, 2,
// 1, 2…; each product is folded (quotient by 36 plus remainder by 36) and added up; the check character is the one whose code
// point is (36 - sum mod 36) mod 36. It is the same sum the ERP's own billing-entity.js checks invoices' GSTINs with.
//
// Identities are compared as typed: what a person enters is first trimmed and upper-cased (gaTaxId), and a value that is not
// text is no identity at all.

const GA_GSTIN_CHARS = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ';
const GA_GSTIN_SHAPE = /^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z][1-9A-Z]Z[0-9A-Z]$/;
const GA_PAN_SHAPE = /^[A-Z]{5}[0-9]{4}[A-Z]$/;

// The GST state codes and their names.
export const GA_IN_STATES = Object.freeze({
  '01': 'Jammu and Kashmir', '02': 'Himachal Pradesh', '03': 'Punjab', '04': 'Chandigarh', '05': 'Uttarakhand', '06': 'Haryana',
  '07': 'Delhi', '08': 'Rajasthan', '09': 'Uttar Pradesh', '10': 'Bihar', '11': 'Sikkim', '12': 'Arunachal Pradesh',
  '13': 'Nagaland', '14': 'Manipur', '15': 'Mizoram', '16': 'Tripura', '17': 'Meghalaya', '18': 'Assam', '19': 'West Bengal',
  '20': 'Jharkhand', '21': 'Odisha', '22': 'Chhattisgarh', '23': 'Madhya Pradesh', '24': 'Gujarat',
  '25': 'Daman and Diu', '26': 'Dadra and Nagar Haveli and Daman and Diu', '27': 'Maharashtra',
  '28': 'Andhra Pradesh (before the division)', '29': 'Karnataka', '30': 'Goa', '31': 'Lakshadweep', '32': 'Kerala',
  '33': 'Tamil Nadu', '34': 'Puducherry', '35': 'Andaman and Nicobar Islands', '36': 'Telangana', '37': 'Andhra Pradesh',
  '38': 'Ladakh', '97': 'Other Territory', '99': 'Centre Jurisdiction',
});

// The codes in order, 01 to 99. (An object's own keys do not keep this order: '10' to '99' read as numbers and come first.)
export const GA_IN_STATE_CODES = Object.freeze(Object.keys(GA_IN_STATES).sort());

const gaOwn = (object, key) => typeof key === 'string' && Object.prototype.hasOwnProperty.call(object, key);

// Whether a two-digit code is a GST state code, and its name (null for none).
export const gaIsInStateCode = code => gaOwn(GA_IN_STATES, code);
export const gaInStateName = code => (gaIsInStateCode(code) ? GA_IN_STATES[code] : null);

// What a person typed, as a GSTIN or a PAN is compared: trimmed and upper-cased. Not text is ''.
export const gaTaxId = value => (typeof value === 'string' ? value.trim().toUpperCase() : '');

// The check character for the first 14 characters of a GSTIN (see the header). Anything else is a bug in the caller.
export function gaGstinCheckChar(first14) {
  if (typeof first14 !== 'string' || !/^[0-9A-Z]{14}$/.test(first14)) {
    throw new Error('gaGstinCheckChar takes the first 14 characters of a GSTIN, digits and capital letters');
  }
  let sum = 0;
  for (let i = 0; i < 14; i++) {
    const product = GA_GSTIN_CHARS.indexOf(first14[i]) * (i % 2 === 0 ? 1 : 2);
    sum += Math.floor(product / 36) + (product % 36);
  }
  return GA_GSTIN_CHARS[(36 - (sum % 36)) % 36];
}

// Why this is not a PAN, in a sentence, or null when it is one.
export function gaPanProblem(value) {
  const pan = gaTaxId(value);
  if (!pan) return 'A PAN is ten characters: five letters, four digits and a letter.';
  if (!GA_PAN_SHAPE.test(pan)) return `${pan} isn't a PAN: a PAN is five letters, four digits and a letter, like ABCPE1234F.`;
  return null;
}
export const gaIsPan = value => gaPanProblem(value) === null;

// Why this is not a GSTIN, in a sentence, or null when it is one: the shape first, then the state code, then the check
// character. The PAN inside is a PAN whenever the shape holds.
export function gaGstinProblem(value) {
  const gstin = gaTaxId(value);
  if (!gstin) return 'A GSTIN is fifteen characters, starting with the two-digit state code.';
  if (!GA_GSTIN_SHAPE.test(gstin)) {
    return `${gstin} isn't a GSTIN: a GSTIN is the two-digit state code, the PAN, the entity number, Z and a check character.`;
  }
  if (!gaIsInStateCode(gstin.slice(0, 2))) return `${gstin} isn't a GSTIN: ${gstin.slice(0, 2)} is not a state code.`;
  if (gaGstinCheckChar(gstin.slice(0, 14)) !== gstin[14]) {
    return `${gstin} isn't a GSTIN: its last character does not check. Look for a mistyped character.`;
  }
  return null;
}
export const gaIsGstin = value => gaGstinProblem(value) === null;

// The PAN inside a GSTIN (characters 3 to 12), or null when the value is not a GSTIN.
export const gaPanFromGstin = value => (gaIsGstin(value) ? gaTaxId(value).slice(2, 12) : null);

// The state code a GSTIN is registered in, or null when the value is not a GSTIN.
export const gaStateOfGstin = value => (gaIsGstin(value) ? gaTaxId(value).slice(0, 2) : null);

// What a PAN says its holder is, by its 4th letter, in the kinds a TDS rule's rates are given for: P (an individual) and H (a
// Hindu undivided family) are individual_huf, C a company, F a firm (an LLP too); every other letter (A, B, G, J, L, T, …) is
// other. null when the value is not a PAN.
export function gaDeducteeKind(value) {
  if (!gaIsPan(value)) return null;
  const letter = gaTaxId(value)[3];
  if (letter === 'P' || letter === 'H') return 'individual_huf';
  if (letter === 'C') return 'company';
  if (letter === 'F') return 'firm';
  return 'other';
}
