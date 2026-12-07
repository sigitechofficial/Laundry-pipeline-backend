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

const COPY = Object.freeze({
  created: {
    subject: (n) => `We've received your request ${n}`,
    lead: (d) =>
      `Thanks for letting us know. Your ticket number is <strong>${esc(d.ticketNumber)}</strong>${d.promise ? ` and we'll reply within <strong>${esc(d.promise)}</strong>` : ''}.`,
  },
  reply: {
    subject: (n) => `New reply on your ticket ${n}`,
    lead: (d) => `Our support team has replied on ticket <strong>${esc(d.ticketNumber)}</strong>:`,
  },
  resolved: {
    subject: (n) => `Your ticket ${n} is resolved`,
    lead: (d) => `We've marked ticket <strong>${esc(d.ticketNumber)}</strong> as resolved.`,
  },
  compensation: {
    subject: (n) => `An update on your ticket ${n}`,
    lead: (d) => `We're sorry about the trouble with your order. On ticket <strong>${esc(d.ticketNumber)}</strong>:`,
  },
});

/**
 * Support ticket emails to the customer: ticket opened, a new reply, ticket resolved,
 * compensation given (credit, refund, coupon).
 * @param {Object} data
 * @param {'created'|'reply'|'resolved'|'compensation'} data.kind
 * @param {string} data.userName
 * @param {string} data.ticketNumber
 * @param {string} [data.subject] ticket subject (problem type)
 * @param {string} [data.orderNumber]
 * @param {string} [data.message] the reply or resolution note
 * @param {string} [data.promise] e.g. "8 working hours"
 * @param {number} [data.reopenDays]
 */
function generateSupportTicketTemplate(data) {
  const {
    kind = 'reply',
    userName = 'there',
    ticketNumber = '',
    subject = '',
    orderNumber = '',
    message = '',
    promise = '',
    reopenDays = 7,
    footerOptions = {},
  } = data;
  const copy = COPY[kind] || COPY.reply;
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
  const meta = [subject && `Problem: ${esc(subject)}`, orderNumber && `Order: ${esc(orderNumber)}`]
    .filter(Boolean)
    .join(' &middot; ');
  const messageHtml = message
    ? `<p style="font-size: 14px; color: #1D2740; line-height: 1.6; margin: 0 0 16px; font-family: Arial, sans-serif; background: #F7F9FC; border-left: 3px solid #124769; padding: 10px 12px; white-space: pre-line;">${esc(message)}</p>`
    : '';
  const after =
    kind === 'resolved'
      ? `Not solved? Reply in the app under <strong>Help &amp; support &rarr; My tickets</strong> within ${Number(reopenDays) || 7} days and we'll reopen it.`
      : 'You can read and answer the conversation in the Just Dry Cleaners app under <strong>Help &amp; support &rarr; My tickets</strong>. Please don\'t reply to this email.';
  const html = `
<!DOCTYPE html>
<html lang="en">
  <head>
    <meta charset="UTF-8">
    <meta name="viewport" content="width=device-width, initial-scale=1.0">
    <title>${esc(copy.subject(ticketNumber))}</title>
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
            <p style="font-size: 15px; color: #000; line-height: 1.6; margin-bottom: 12px; font-family: Arial, sans-serif;">${copy.lead({ ticketNumber, promise })}</p>
            ${meta ? `<p style="font-size: 13px; color: #5B6577; margin: 0 0 16px; font-family: Arial, sans-serif;">${meta}</p>` : ''}
            ${messageHtml}
            <p style="font-size: 14px; color: #000; line-height: 1.6; margin-bottom: 16px; font-family: Arial, sans-serif;">${after}</p>
            <p style="font-size: 14px; color: #000; margin-top: 10px; font-family: Arial, sans-serif; line-height: 1.8;">
              Kind regards,<br>
              Just Dry Cleaners Support
            </p>
          </td>
        </tr>
      </table>
      ${generateFooter(footerOptions)}
    </div>
  </body>
</html>
  `;
  return { subject: copy.subject(ticketNumber), html, inlineImages };
}

module.exports = generateSupportTicketTemplate;
