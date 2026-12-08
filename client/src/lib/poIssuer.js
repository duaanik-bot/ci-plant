// Who a vendor PO is issued by, and where the goods go (8 Dec 2026).
//
// A PO can be booked under Darbi Print Pack instead of Colour Impressions. That
// changes the paper only: letterhead, Bill To, GSTIN and signatory become
// Darbi's. Everything physical stays Colour Impressions — the material is
// still delivered to CI's works, received into CI's stock.
//
// po.company      the company_profile row (Colour Impressions), as always.
// po.booked_under the billing entity the PO was booked under, or absent.

const HOUSE_TAGLINE = 'Manufacturers of Printed Packaging Cartons — Pharma & FMCG';

const joinAddr = (...parts) => parts.filter(Boolean).join(', ');

export function poIssuer(po) {
  const co = po?.company || {};
  const house = {
    name: co.name || 'Colour Impressions',
    tagline: HOUSE_TAGLINE,
    address: joinAddr(co.address, co.city, co.state),
    gstin: co.gstin || '',
    state_code: co.state_code || '',
  };
  const be = po?.booked_under;
  if (!be || !be.name || be.name === house.name) {
    return { issuer: house, billTo: house, deliverTo: house, booked: false };
  }
  // An entity's address already carries its town, state and PIN (see the
  // billing_entities seed); city/state are added only when it does not.
  const addr = String(be.address || '');
  const unlessNamed = v => (v && !addr.includes(v) ? v : '');
  const issuer = {
    name: be.name,
    tagline: be.tagline || HOUSE_TAGLINE,
    address: joinAddr(addr, unlessNamed(be.city), unlessNamed(be.state)),
    gstin: be.gstin || '',
    state_code: be.state_code || '',
  };
  return { issuer, billTo: issuer, deliverTo: house, booked: true };
}
