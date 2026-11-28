# Income-tax rules for a printing and packaging company — research and gap list (2026-11-21, before design)

Anik (11-21): go to the income-tax site, find the rules for our industry, and put them into the system wherever relevant.

Source: a research agent read the Income-tax Act, 2025 section pages and the Income-tax Rules, 2026 pages ("Year 2026", with the Finance
Act 2026 changes) on incometaxindia.gov.in, plus two PIB Budget releases. It could not open PDFs (the consolidated Act, the Finance Act
2026 text, the transition FAQ, Form 26), so effective dates of the 2026 amendments are not shown and a few points are unconfirmed. Every
item below carries its section; the full report with URLs is in the session transcript (task "Research income-tax rules", 11-21).

## What GA already holds (server/src/ga-tax-rules-seed.js, ga-assets.js)

TDS 393 CONTRACT / PROF / RENT / COMMISSION / GOODS, ACT2025 mapping, APPLICABILITY, DEPOSIT, INTEREST, NOPAN, RETURN.F140; TCS SCRAP
(rate BLANK, "to confirm"); IT audit CASH_PAYMENT / CASH_RECEIPT / CASH_LOAN_TAKEN / CASH_LOAN_REPAID / MSME; depreciation
ITDEP.BLOCK.PLANT / BLOCK.COMPUTERS / ADDITIONAL / HALF_RATE / CAP40; GST rules.

## Gaps and corrections found (proposed as new rules or versions, each for Anik/CA approval)

**Correct now**
- **TCS on scrap — s.394(1) Table Sl.4: 2%** (Finance Act 2026; was 1% under 206C(1)). Collected on debit or receipt, whichever is
  earlier; none if a resident buyer gives **Form 127** (scrap for manufacturing, not trading; copy to CCIT/CIT by the 7th); 5% without PAN
  (397(2)(b)(ii)). Effective date assumed 1-4-2026 (footnote not visible). The department's "TCS rates" page still shows 1961 numbers.

**TDS (s.392, s.393 tables)**
- Salaries 392(1); Form 138 quarterly; Form 130 by 15 June.
- Split fees: professional 10% (T6(iii)(a)), technical 2% (T6(iii)(b)), royalty incl. software licence 10% (T6(iii)(d)) — ₹50,000;
  director's fees/commission 10%, no threshold (T6(iii)(c)). Whether ₹50,000 is per category: unconfirmed.
- Interest other than securities 10% over ₹10,000 (T5(iii)). Benefits/gifts to business associates 10% over ₹20,000 (T8(iv)).
- Contract rule notes: job work counts as "work" only when the job worker uses material bought from the payer (402(47)(e)); with its own
  material it is a purchase of goods; TDS on the invoice net of separately shown material. Manpower supply is now "work" (402(47)(f), FA
  2026). Transporter with ≤10 goods carriages + declaration with PAN: nil (393(4) Sl.8), particulars reported.
- Non-residents 393(2) Sl.17 (royalty/FTS 20%; others 35% foreign co / 30%; + surcharge + 4% cess); Form 144; Forms 145/146 before
  remitting (Rule 220; import purpose codes S0101/S0102 exempt). DTAA handling unconfirmed.
- Lower/nil certificates (395).
- Deposits by the 7th; **March by 30 April** (Rule 218, TDS and TCS). Statements (Rule 219): Form 138 salary, 140 resident, 144
  non-resident, 143 TCS — due 31 Jul, 31 Oct, 31 Jan, 31 May. Certificates (Rule 215): Form 130 by 15 June; 131 and 133 within 15 days of
  the statement due date. Late statement fee ₹200/day capped at the tax (s.427); penalty ₹10,000–1,00,000 (s.461); interest 1% / 1.5% a
  month (s.398(3)); failure to deduct/collect = penalty equal to the tax (s.448/449).

**Depreciation (s.33, Rule 25, Appendix I)** — add blocks: buildings 10% (residential 5%, temporary 40%); furniture and fittings 10%;
motor cars 15%; pollution-control / energy-saving / solar 40%; intangibles 25%. Actual cost excludes GST credit claimed, subsidies and
any cash payment over ₹10,000 a day (s.39). Printing, die-cutting and lamination machines have no special entry: 15%.

**Disallowances and limits** — TDS default: 30% of a resident payment, 100% non-resident, allowed when paid (s.35); statutory dues
(GST, employer PF, leave encashment, bank interest) only when paid, by the return due date (s.37); employees' PF/ESI share if deposited
by the return due date (s.29(1)(e), FA 2026); related-party excess (s.36(2)); MSME (37(2)(g)): only in the year actually paid — paying by
the return date does not help; cash payment limit ₹10,000 a day (₹35,000 goods-carriage hire) (s.36(4)); cash receipt ₹2 lakh (s.186,
penalty s.451); cash loans ₹20,000 (s.185, s.450).

**Audit and returns** — tax audit over ₹1 crore, or ₹10 crore when cash receipts and payments are each ≤5% (s.63); Form 26 due 30 Sept (31
Oct with TP); not audited: fee ₹75,000, ₹1,50,000 after a month (s.428(c)); company return 31 Oct (30 Nov with TP) (s.263); belated 9
months, revised 12 months (₹5,000 fee after 9), updated 48 months; late return fee ₹5,000, interest 1% a month.

**Advance tax** — 15% by 15 June, 45% by 15 Sept, 75% by 15 Dec, 100% by 15 March (s.408); interest s.424 (1% a month below 90%) and
s.425 (3% at June/Sept/Dec, 1% at March).

**Company tax** — normal 25% (turnover ≤ ₹400 cr) or 30%; s.199 25% (new manufacturing since 1-3-2016); s.200 22% (irrevocable, 40%
depreciation cap, no MAT, s.146 still allowed); s.201 closed; MAT 14% of book profit as a final tax, old credit only after moving to
s.200/201, ≤25% of each year's tax, within 15 years (s.206). Tax year 2026-27 rates: unconfirmed.

**Other** — s.146 (old 80JJAA): 30% of additional employee cost for 3 years (≤ ₹25,000 a month, 240 days, PF, bank-paid; Form 34);
s.187 accept electronic payments above ₹50 crore turnover (penalty ₹5,000 a day); TDS customers deduct from our sales: 0.1% (393 T8(ii))
from buyers above ₹10 crore buying over ₹50 lakh from us, 1%/2% when we print on board the customer supplies — tracked under TDS ›
Receivable; transition: amounts paid/credited/received up to 31-3-2026 stay under the 1961 Act.

## Unconfirmed (CA to confirm)
Effective dates of the Finance Act 2026 changes; tax year 2026-27 company rates and the s.200 surcharge; Rule 26's cash exceptions and
prescribed electronic modes; DTAA handling; ₹50,000 per category for fees; MSMED Act s.15 days; whether "TDS on the amount excluding GST"
guidance carries into the 2025 Act.
