const { sendEmailViaAPI } = require('./zeptomailApi');
const { generateBookingConfirmationTemplate } = require('./email');

/**
 * Send booking confirmation email using ZeptoMail API with inline images
 * @param {Object} params
 * @param {string} params.email - Recipient email address
 * @param {string} params.userName - Customer's first name
 * @param {string} params.orderNumber - Order tracking number
 * @param {string} params.address - Pickup street address
 * @param {string} params.postcode - Pickup postcode
 * @param {string} params.pickupDate - Collection date (formatted)
 * @param {string} params.pickupTimeFrom - Collection time from
 * @param {string} params.pickupTimeTo - Collection time to
 * @param {string} params.dropoffDate - Delivery date (formatted)
 * @param {string} params.dropoffTimeFrom - Delivery time from
 * @param {string} params.dropoffTimeTo - Delivery time to
 * @param {number} params.upfrontAmount - Minimum order hold amount
 * @param {string} params.currency - Currency symbol of the booking (required)
 * @param {string} params.viewBookingLink - Link to view booking
 * @param {number} [params.bookingId] - attaches the order's pickup and delivery as an .ics
 */
/**
 * The order's pickup and delivery as an .ics, read when the mail is sent (so a
 * change made before then is already in it), and how to record that the
 * customer's calendar got these times. Null when it cannot be built: the email
 * still goes out without it.
 */
async function confirmationCalendar(bookingId, orderNumber, deps = {}) {
  try {
    const cal = deps.cal || require('../services/calendar/bookingCalendarService');
    const changes = deps.calendarChanges || require('../services/calendar/calendarChangeService');
    const loaded = await cal.loadBookingCalendar(bookingId, {}, deps);
    if (!loaded || cal.isCancelled(loaded.booking)) return null;
    const sequence = await changes.nextSequence(bookingId, deps);
    const ics = cal.customerIcs(loaded, { method: 'REQUEST', sequence });
    return {
      attachment: cal.icsAttachment(ics, { filename: `order-${orderNumber || bookingId}.ics` }),
      recordSent: () =>
        changes
          .recordState(bookingId, cal.fingerprint(loaded.booking), 'confirmation', deps, { sequence })
          .catch((err) => console.warn('[calendar] record failed:', err?.message || err)),
    };
  } catch (err) {
    console.warn(`[calendar] confirmation .ics for booking ${bookingId} failed:`, err?.message || err);
    return null;
  }
}

module.exports = async function (params, deps = {}) {
  const {
    email,
    userName = 'Customer',
    orderNumber = '',
    address = '',
    postcode = '',
    pickupDate = '',
    pickupTimeFrom = '',
    pickupTimeTo = '',
    dropoffDate = '',
    dropoffTimeFrom = '',
    dropoffTimeTo = '',
    upfrontAmount = 0,
    currency,
    viewBookingLink,
    bookingId = null
  } = params;

  console.log("📧 Sending Booking Confirmation Email via ZeptoMail API");
  console.log("   To:", email);
  console.log("   Order:", orderNumber);

  try {
    const fromEmail = process.env.FROM_EMAIL || 'noreply@serviprapp.com';
    const fromName = process.env.FROM_NAME || 'Just Dry Cleaners';

    const { subject, html, inlineImages } = generateBookingConfirmationTemplate({
      userName,
      email,
      orderNumber,
      address,
      postcode,
      pickupDate,
      pickupTimeFrom,
      pickupTimeTo,
      dropoffDate,
      dropoffTimeFrom,
      dropoffTimeTo,
      upfrontAmount,
      currency,
      viewBookingLink: viewBookingLink || 'https://prodlaundry.sigisolutions.net/my-bookings',
      footerOptions: {
        helpCentreLink: 'https://prodlaundry.sigisolutions.net/help',
        downloadAppLink: 'https://prodlaundry.sigisolutions.net/download',
        unsubscribeLink: 'https://prodlaundry.sigisolutions.net/unsubscribe'
      }
    });

    console.log(`📎 Prepared ${inlineImages?.length || 0} inline images for booking confirmation email`);

    const calendar = bookingId ? await confirmationCalendar(bookingId, orderNumber, deps) : null;

    await (deps.sendEmailViaAPI || sendEmailViaAPI)({
      from: {
        address: fromEmail,
        name: fromName
      },
      to: email,
      subject,
      html,
      inlineImages,
      ...(calendar ? { attachments: [calendar.attachment] } : {})
    });

    if (calendar) await calendar.recordSent();

    console.log(`✅ Booking confirmation email sent successfully via ZeptoMail API`);
    return { success: true, message: 'Booking confirmation email sent successfully' };
  } catch (error) {
    console.error(`❌ Error in booking confirmation mail:`, error.message || error.error);
    console.error("Error details:", error.details || error);
    throw error;
  }
};
