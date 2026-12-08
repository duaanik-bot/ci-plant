-- Which company a vendor PO is booked under (owner, 8 Dec 2026: "While we are raising the purchase order, you will then
-- ask me with a dropdown whether you want to book it from Colour or Darbi").
--
-- Everything stays Colour Impressions: receiving, stock, numbering. Only the official PO paper — letterhead, Bill To,
-- GSTIN and signatory — can be issued as another billing entity (Darbi Print Pack). The PO freezes the entity it was
-- raised under, as invoices and COAs do.
--
-- NULL means Colour Impressions, so every PO that exists today prints exactly as it did. Additive; idempotent.
ALTER TABLE purchase_orders ADD COLUMN IF NOT EXISTS
  billing_entity_id INTEGER REFERENCES billing_entities(id);

CREATE INDEX IF NOT EXISTS idx_fk_purchase_orders_billing_entity_id
  ON purchase_orders (billing_entity_id);
