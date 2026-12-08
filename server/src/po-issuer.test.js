// A vendor PO booked under Darbi Print Pack (8 Dec 2026): the paper is Darbi's,
// the delivery stays Colour Impressions'.
import test from 'node:test';
import assert from 'node:assert/strict';
import { poIssuer } from '../../client/src/lib/poIssuer.js';
import { poBookedUnderId } from './billing-entity.js';

const CI = { name: 'Colour Impressions', address: 'Vill Shamdo Road', city: 'Rajpura', state: 'Punjab', gstin: '03BCMPD4475P1Z7', state_code: '03' };
const DARBI = {
  id: 2, name: 'Darbi Print Pack', tagline: 'Manufacturers of Printed Packaging Cartons — Pharma & FMCG',
  address: 'Village Dhakansu, Near Vijay Soap Factory, Rajpura–Chandigarh Road, Rajpura, Punjab 140401',
  city: 'Rajpura', state: 'Punjab', state_code: '03', gstin: '03AXRPD1246K2ZI',
};

test('a PO with no booking prints as Colour Impressions, exactly as before', () => {
  const r = poIssuer({ company: CI });
  assert.equal(r.booked, false);
  assert.equal(r.issuer.name, 'Colour Impressions');
  assert.equal(r.issuer.address, 'Vill Shamdo Road, Rajpura, Punjab');
  assert.equal(r.issuer.gstin, '03BCMPD4475P1Z7');
  assert.equal(r.billTo, r.issuer);
  assert.equal(r.deliverTo, r.issuer);
});

test('a PO booked under Darbi: letterhead and Bill To are Darbi, delivery stays at CI works', () => {
  const r = poIssuer({ company: CI, booked_under: DARBI });
  assert.equal(r.booked, true);
  assert.equal(r.issuer.name, 'Darbi Print Pack');
  assert.equal(r.issuer.gstin, '03AXRPD1246K2ZI');
  assert.equal(r.billTo.name, 'Darbi Print Pack');
  assert.equal(r.deliverTo.name, 'Colour Impressions');
  assert.equal(r.deliverTo.gstin, '03BCMPD4475P1Z7');
  // The entity address already names its town and state: not repeated.
  assert.equal(r.issuer.address, DARBI.address);
});

test('an entity address without its town gets city and state added', () => {
  const r = poIssuer({ company: CI, booked_under: { ...DARBI, address: 'Village Dhakansu' } });
  assert.equal(r.issuer.address, 'Village Dhakansu, Rajpura, Punjab');
});

test('a booking that names the house company is no booking', () => {
  assert.equal(poIssuer({ company: CI, booked_under: { ...DARBI, name: 'Colour Impressions' } }).booked, false);
});

// poBookedUnderId against a fake one(): the rows a billing_entities lookup returns.
const rows = { 1: { id: 1, is_default: 1, active: 1 }, 2: { id: 2, is_default: 0, active: 1 }, 3: { id: 3, is_default: 0, active: 0 } };
const oc = async (_sql, [id]) => rows[id] || null;

test('blank or Colour Impressions stores NULL; Darbi stores its id', async () => {
  assert.equal(await poBookedUnderId(undefined, oc), null);
  assert.equal(await poBookedUnderId('', oc), null);
  assert.equal(await poBookedUnderId(null, oc), null);
  assert.equal(await poBookedUnderId('1', oc), null);
  assert.equal(await poBookedUnderId('2', oc), 2);
  assert.equal(await poBookedUnderId(2, oc), 2);
});

test('an unknown, inactive or malformed company is refused, never printed under a wrong name', async () => {
  for (const bad of ['99', '3', 'darbi', '-1', '1.5']) {
    await assert.rejects(poBookedUnderId(bad, oc), e => e.status === 400, String(bad));
  }
});
