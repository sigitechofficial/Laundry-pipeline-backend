const { sendEmailViaAPI } = require('./zeptomailApi');
const { generateRefundIssuedTemplate } = require('./email');

/**
 * Refund email to the customer (queued through the email outbox).
 * Payload: { email, userName, orderNumber, amount, channel, why, lines }
 */
module.exports = async function (payload = {}) {
  const fromEmail = process.env.FROM_EMAIL || 'noreply@serviprapp.com';
  const fromName = process.env.FROM_NAME || 'Just Dry Cleaners';
  const { subject, html, inlineImages } = generateRefundIssuedTemplate({
    ...payload,
    footerOptions: {
      helpCentreLink: 'https://prodlaundry.sigisolutions.net/help',
      downloadAppLink: 'https://prodlaundry.sigisolutions.net/download',
      unsubscribeLink: 'https://prodlaundry.sigisolutions.net/unsubscribe',
    },
  });
  await sendEmailViaAPI({
    from: { address: fromEmail, name: fromName },
    to: payload.email,
    subject,
    html,
    inlineImages,
  });
  return { success: true, message: 'Refund email sent' };
};
