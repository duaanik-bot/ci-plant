# HSN/SAC directory — research notes (2026-11-21, before design)

Anik (11-21): "go to the website where you can find all the HSN and link up this software with that HSN system so that whenever we
type in the code of a particular product, its narration [shows]".

## What exists

- **GA today:** `ga_hsn_codes` (migration 20261120133000_ga_compliance.sql) — per book, the business's OWN codes: code (2–8 digits),
  description, goods/services, `gst_rule_key` (the rate rule), UQC, active. Typed by hand; no official directory behind it.
- **ERP:** `hsn_code` on `materials` and `po_lines`; `hsn` on `billing_entities`; direct invoices carry HSN per line. No directory.

## The official source (verified 11-21 by a research agent; URLs opened)

- **GSTN's HSN/SAC master:** `https://tutorial.gst.gov.in/downloads/HSN_SAC.xlsx` — linked as "Download HSN Directory in Excel
  Format" from the portal's search page. 668 KB; server Last-Modified 18 Nov 2026, ETag `"6afda4b1-a333a"`; no version field.
  Sheets `HSN_MSTR` (HSN_CD, HSN_Description — 21,935 codes: 98 at 2 digits, 1,348 at 4, 5,773 at 6, 14,709 at 8) and `SAC_MSTR`
  (SAC_CD, SAC_Description — 681). Code and description only: **no rates, no units, no dates.**
  Clean on load: five codes lost a leading zero (30559, 40210, 90121, 3074330, 5119110), two hold a space ("2307 00", "2514 00"),
  `_x000D_` / `~` in descriptions, ~190 newer codes appended out of order, SAC stored as numbers.
- **The portal's search** (`https://services.gst.gov.in/services/searchhsnsac`) has no public API: a captcha guards it, and GSTN's
  terms (`https://www.gst.gov.in/policies/termsandconditions`) forbid scraping. "Linked to the website" = the directory inside GA plus a
  "Verify on the GST portal" link that opens that page. (The e-way bill API's GetHsnDetailsByHsnCode exists but needs direct access or a
  paid GSP — the Quicko link could use it later.)
- **Use limits:** GSTN content may be downloaded but not redistributed or reused commercially without written permission; acknowledge the
  source. In-house use is fine.
- **Rates:** only as PDF notifications on `https://taxinformation.cbic.gov.in/` — goods 9/2025-CT(R) of 17.09.2025 (from 22.09.2025,
  replacing 1/2017); services 15/2025-CT(R) (amending 11/2017). Later amendments not confirmed.
- **Digits:** invoices — turnover ≤ ₹5 cr: 4 digits, above: 6 (Notification 78/2020-CT, from 1.4.2021). GSTR-1 Table 12 — 4 or 6 by the
  same split since 1.11.2022; since the May 2025 period HSN is picked from a dropdown and its description fills from the master; B2B and
  B2C separate; Table 13 mandatory (GSTN advisory 1.5.2025).
- **Samples (description verbatim; rate per 9/2025, total GST):** 481910 corrugated cartons — 5%; 481920 folding cartons of
  non-corrugated board — 5%; other 4819 — 18%; 4821 labels — 18%; 4911 other printed matter — 18%; 3215 printing ink — 18%; 4810 coated
  paper/board — 18%; 4823 — 18% (moulded trays etc. 5%). Job work printing (heading 9988, 15/2025): printing of ch. 48/49 goods taxed
  at 5% or nil — 5%; other job work — 18%. 998912 "Printing and reproduction services of recorded media, on a fee or contract basis":
  rate not verified. 998817 is animal feed — not printing; paper job work is 998832. Which code each product takes is the CA's call.

The downloaded file and inspection scripts sit in the session scratchpad (`dl_hsnsac/HSN_SAC.xlsx`) — re-download from the URL above to
build.

## Design (to propose to Anik)

1. A reference directory (all books share it) loaded from the official file, cleaned as above, with its source URL, file date and ETag.
2. Wherever a code is typed in GA (the book's HSN list today; invoice and purchase lines when built), the official description shows as
   you type, with the 4- and 6-digit parent descriptions beside an 8-digit code; a "Verify on the GST portal" link.
3. Rates stay in GA's own list (`ga_hsn_codes.gst_rule_key`), set by the business/CA with the notification number.
4. "Check for a new list": compares the file's date/ETag; shows what changed (new, renamed, gone) before applying; gone codes inactive.
