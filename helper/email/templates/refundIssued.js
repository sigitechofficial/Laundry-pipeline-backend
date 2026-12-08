const generateFooter = require('../partials/footer');
const fs = require('fs');
const path = require('path');

const esc = (value) =>
  String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');

function loadImage(filePath, cid) {
  try {
    if (!filePath || !fs.existsSync(filePath)) return null;
    const ext = path.extname(filePath).toLowerCase();
    const mimeType = ext === '.png' ? 'image/png' : 'image/jpeg';
    return { content: fs.readFileSync(filePath).toString('base64'), mime_type: mimeType, cid };
  } catch (error) {
    console.error(`   ❌ Error loading ${cid}:`, error.message);
    return null;
  }
}

/**
 * Refund email to the customer (card refund or cash refund recorded).
 * @param {Object} data
 * @param {string} data.userName
 * @param {string} data.orderNumber
 * @param {string} data.amount       e.g. "£42.00"
 * @param {'card'|'cash'|'mixed'} [data.channel]
 * @param {string} [data.why]        e.g. "the items returned uncleaned"
 * @param {Array<{label: string, amount: string}>} [data.lines] what the refund is for
 */
function generateRefundIssuedTemplate(data) {
  const {
    userName = 'there',
    orderNumber = '',
    amount = '',
    channel = 'card',
    why = '',
    lines = [],
    footerOptions = {},
  } = data;
  const inlineImages = [];
  const brand = {
    logo: path.join(__dirname, '../../images/laundry Logo.png'),
    appStore: path.join(__dirname, '../../images/apple store logo.png'),
    playStore: path.join(__dirname, '../../images/play store logo.png'),
    facebook: path.join(__dirname, '../../images/facebook icon.png'),
    instagram: path.join(__dirname, '../../images/instagram icon.png'),
    tiktok: path.join(__dirname, '../../images/tiktok.png'),
  };
  for (const [cid, filePath] of Object.entries(brand)) {
    const img = loadImage(filePath, cid);
    if (img) inlineImages.push(img);
  }
  const isCash = channel === 'cash' || channel === 'mixed';
  const subject = `Refund of ${amount} on order ${orderNumber}`;
  const lead = isCash
    ? `We've recorded a cash refund of <strong>${esc(amount)}</strong> on order <strong>${esc(orderNumber)}</strong>${why ? ` for ${esc(why)}` : ''}. Please collect it from the shop or your driver.`
    : `We've refunded <strong>${esc(amount)}</strong> to your card for order <strong>${esc(orderNumber)}</strong>${why ? ` for ${esc(why)}` : ''}.`;
  const rows = (Array.isArray(lines) ? lines : [])
    .filter((l) => l && l.label)
    .map(
      (l) =>
        `<tr><td style="padding: 4px 0; font-size: 14px; color: #1D2740; font-family: Arial, sans-serif;">${esc(l.label)}</td><td align="right" style="padding: 4px 0; font-size: 14px; color: #1D2740; font-family: Arial, sans-serif;">${esc(l.amount)}</td></tr>`
    )
    .join('');
  const table = rows
    ? `<table cellpadding="0" cellspacing="0" width="100%" style="margin: 0 0 16px; background: #F7F9FC; border-left: 3px solid #124769; padding: 8px 12px;">${rows}</table>`
    : '';
  const after = isCash
    ? 'You can see this refund on the order in the Just Dry Cleaners app. Please don\'t reply to this email.'
    : 'Card refunds usually take 5–10 working days to show on your statement, depending on your bank. You can see this refund on the order in the Just Dry Cleaners app. Please don\'t reply to this email.';
  const html = `
<!DOCTYPE html>
<html lang="en">
  <head>
    <meta charset="UTF-8">
    <meta name="viewport" content="width=device-width, initial-scale=1.0">
    <title>${esc(subject)}</title>
    <style>
      * { box-sizing: border-box; }
      body { margin: 0; padding: 0; background-color: #f4f4f4; font-family: Arial, sans-serif; }
      .email-container { max-width: 500px; margin: 20px auto; background-color: #ffffff; padding: 30px 20px; }
      @media (max-width: 520px) { .email-container { width: 100% !important; padding: 20px 15px !important; } }
    </style>
  </head>
  <body>
    <div class="email-container">
      <table align="center" cellpadding="0" cellspacing="0" width="100%" style="margin-bottom: 30px;">
        <tr><td align="center"><img src="cid:logo" alt="Just Dry Cleaners" style="height: 60px; width: auto; display: block; margin: 0 auto;" /></td></tr>
      </table>
      <table align="center" cellpadding="0" cellspacing="0" width="100%">
        <tr>
          <td style="padding: 0 20px;">
            <h2 style="font-size: 18px; color: #124769; margin-bottom: 16px; font-family: Arial, sans-serif; font-weight: normal;">Hi ${esc(userName)},</h2>
            <p style="font-size: 15px; color: #000; line-height: 1.6; margin-bottom: 12px; font-family: Arial, sans-serif;">${lead}</p>
            ${table}
            <p style="font-size: 14px; color: #000; line-height: 1.6; margin-bottom: 16px; font-family: Arial, sans-serif;">${after}</p>
            <p style="font-size: 14px; color: #000; margin-top: 10px; font-family: Arial, sans-serif; line-height: 1.8;">
              Kind regards,<br>
              Just Dry Cleaners
            </p>
          </td>
        </tr>
      </table>
      ${generateFooter(footerOptions)}
    </div>
  </body>
</html>
  `;
  return { subject, html, inlineImages };
}

module.exports = generateRefundIssuedTemplate;
