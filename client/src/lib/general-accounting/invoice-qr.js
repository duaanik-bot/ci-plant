// The IRN's QR on the printed tax invoice (own invoicing, plan docs/superpowers/plans/2026-11-23-ga-own-invoicing.md Task 22, ruling R6):
// drawn from the IRP's signed QR string with qrcode-generator (MIT, no dependencies), which is loaded only when a page has a QR to draw.
//
//   gaQrImageUrl(signedQr) -> Promise<string | null>   an SVG data URL for an <img>, null for no text
export async function gaQrImageUrl(text) {
  if (typeof text !== 'string' || text === '') return null;
  const { default: qrcode } = await import('qrcode-generator');
  const qr = qrcode(0, 'M');      // the smallest version that holds the text, medium error correction
  qr.addData(text);
  qr.make();
  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(qr.createSvgTag({ cellSize: 2, margin: 0, scalable: true }))}`;
}
