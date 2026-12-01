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
    return null;
  }
}

/**
 * An order's new pickup / delivery time, or its cancellation, for the
 * customer's calendar. The .ics attachment updates (or removes) the events
 * they already added; this text says what changed.
 * @param {Object} data
 * @param {string} data.userName
 * @param {string} data.orderNumber
 * @param {'new'|'update'|'cancel'} data.kind
 * @param {{label:string, when:string, changed:boolean}[]} data.legs
 */
function generateCalendarUpdateTemplate(data) {
  const { userName = 'there', orderNumber = '', kind = 'update', legs = [], footerOptions = {} } = data;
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
  const cancel = kind === 'cancel';
  const rows = legs
    .map(
      (l) => `<tr>
        <td style="padding: 8px 0; font-size: 14px; color: #5B6478; width: 90px; font-family: Arial, sans-serif; vertical-align: top;">${esc(l.label)}</td>
        <td style="padding: 8px 0; font-size: 14px; color: ${cancel ? '#5B6478' : '#1D2740'}; font-family: Arial, sans-serif; ${cancel ? 'text-decoration: line-through;' : ''}">
          ${l.changed && !cancel ? '<strong>' : ''}${esc(l.when)}${l.changed && !cancel ? '</strong> <span style="color:#124769; font-size:12px;">(new)</span>' : ''}
        </td>
      </tr>`
    )
    .join('');
  const fresh = kind === 'new';
  const intro = fresh
    ? `Your next recurring order <strong>#${esc(orderNumber)}</strong> is booked. Open the attached calendar file to add its pickup and delivery to your calendar.`
    : cancel
    ? `Order <strong>#${esc(orderNumber)}</strong> has been cancelled. Open the attached calendar file and the pickup and delivery will be removed from your calendar.`
    : `The time of order <strong>#${esc(orderNumber)}</strong> has changed. Open the attached calendar file to move it in your calendar; if you added it from the app, tap <strong>Add to calendar</strong> on the order again.`;
  const html = `
<!DOCTYPE html>
<html lang="en">
  <head>
    <meta charset="UTF-8">
    <meta name="viewport" content="width=device-width, initial-scale=1.0">
    <title>Order #${esc(orderNumber)} - Just Dry Cleaners</title>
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
            <p style="font-size: 15px; color: #000; line-height: 1.6; margin-bottom: 16px; font-family: Arial, sans-serif;">${intro}</p>
            <table cellpadding="0" cellspacing="0" width="100%" style="margin: 0 0 16px; border-top: 1px solid #E6E9F0; border-bottom: 1px solid #E6E9F0;">${rows}</table>
            <p style="font-size: 14px; color: #000; margin-top: 10px; font-family: Arial, sans-serif; line-height: 1.8;">
              Kind regards,<br>
              Just Dry Cleaners team
            </p>
          </td>
        </tr>
      </table>
      ${generateFooter(footerOptions)}
    </div>
  </body>
</html>
  `;
  return {
    subject: fresh
      ? `Next order #${orderNumber} - add it to your calendar`
      : cancel
      ? `Order #${orderNumber} cancelled - remove it from your calendar`
      : `New time for order #${orderNumber} - update your calendar`,
    html,
    inlineImages,
  };
}

module.exports = generateCalendarUpdateTemplate;
