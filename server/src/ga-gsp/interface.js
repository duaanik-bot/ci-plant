// General Accounting — the GST link's provider interface (design docs/superpowers/specs/2026-11-21-ga-gst-portal-link-design.md): the
// calls every provider answers, the GST system each belongs to, and the one error a provider throws. A provider is the local stand-in
// (standin.js, test mode) or a GSP's module (quicko.js), chosen by ./index.js; the link (../ga-gst-link.js) is the only caller.
//
// A provider is an object with a `name` and one async method per call, each called as  method(ctx, input):
//   ctx    { mode, gstin, login, now } — the book's mode ('test' | 'sandbox' | 'live'), the GSTIN the call is for, the login the link
//          holds for that GSTIN and the call's system ({ id, username, token, expires_at, secret() }, or null), and the moment of the
//          call. secret() opens the IRP's or e-way bill system's sealed API password, only when a provider asks for it.
//   input  the call's own fields:
//     the GST portal  requestOtp { username } · verifyOtp { username, otp } → { token, expires_at } · gstr1Save { period, payload }
//                     → { reference } · gstr1Summary { period } · returnStatus { reference } · requestEvcOtp { form, period, pan } ·
//                     fileReturn { form, period, summary, evc_otp } → { arn, filed_at } · gstr3bSave { period, payload } → { reference }
//                     · liabilityStatus { period } → { pending, payable_paise } · gstr2bGet { period, purchases } → the 2B as the
//                     portal's JSON · imsGet { purchases, filters } → { documents } · imsSave { actions } → { reference }
//     the IRP and     authenticate { system, username, password } → { token, expires_at } (their API user's session)
//     e-way bills     irnGenerate { einvoice } → { irn, ack_no, ack_date, ack_at, signed_invoice, signed_qr } · irnCancel { irn,
//                     reason_code, remark } · irnGet { irn } · ewbGenerate { ewb } → { ewb_no, ewb_date, ewb_at, valid_upto } ·
//                     ewbExtend { ewb_no, remaining_km, reason_code, remark, from_place } · ewbCancel { ewb_no, reason_code, remark } ·
//                     ewbUpdateVehicle { ewb_no, vehicle_no, from_place, reason_code, remark }
//   Periods are General Accounting's month keys ('2026-11'); a return's form is 'GSTR1' or 'GSTR3B'; dates 'YYYY-MM-DD'.
// Each answers plain data, or throws a GspError. Nothing a provider answers is trusted to be free of secrets: the link strips the
// known secret fields (ga-gst-link.js gaNonSecret) before anything is stored or shown.
//
// Pure: no database, no network.

// Every call, and the system it is made to: 'gst' the GST common portal, 'irp' the Invoice Registration Portal, 'ewb' the e-way bill
// system. The API user's login serves the IRP and the e-way bill system alike.
export const GA_GSP_CALLS = Object.freeze({
  requestOtp: 'gst', verifyOtp: 'gst',
  gstr1Save: 'gst', gstr1Summary: 'gst', returnStatus: 'gst', requestEvcOtp: 'gst', fileReturn: 'gst',
  gstr3bSave: 'gst', liabilityStatus: 'gst',
  gstr2bGet: 'gst', imsGet: 'gst', imsSave: 'gst',
  authenticate: 'irp|ewb',
  irnGenerate: 'irp', irnCancel: 'irp', irnGet: 'irp',
  ewbGenerate: 'ewb', ewbExtend: 'ewb', ewbCancel: 'ewb', ewbUpdateVehicle: 'ewb',
});
export const GA_GSP_METHODS = Object.freeze(Object.keys(GA_GSP_CALLS));
const has = (o, k) => Object.prototype.hasOwnProperty.call(o, k);

// The systems a call may be made to: [] for a name that is not a call.
export const gaGspSystemsOf = method => (typeof method === 'string' && has(GA_GSP_CALLS, method) ? GA_GSP_CALLS[method].split('|') : []);

// What a provider throws. `code` is the provider's word for the refusal (GSP_WRONG_OTP, GSP_DUPLICATE_IRN, GSP_NOT_READY, …),
// `message` a plain sentence for the screen — shown, kept with the request and audited, so never a secret, a URL or a raw answer —,
// `portal_code` the system's own error code where it gave one, `retry` true when nothing is known to have happened there (no answer:
// the link records the call 'failed', not 'rejected'), and `details` what the system said with its refusal (the existing IRN of a
// duplicate, say). Anything else a provider throws is a fault inside the call: the link keeps none of its words.
export class GspError extends Error {
  constructor(code, message, { portal_code = null, retry = false, details = null } = {}) {
    super(message);
    this.name = 'GspError';
    this.code = code;
    this.portal_code = portal_code;
    this.retry = retry === true;
    this.details = details;
  }
}
