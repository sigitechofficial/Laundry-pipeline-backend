const { sendEmailViaAPI } = require('./zeptomailApi');
const { generateCalendarUpdateTemplate } = require('./email');

/**
 * New time / cancellation of an order, with an .ics that updates or removes the
 * events in the customer's calendar (queued by services/calendar/calendarChangeService).
 * The order is read when the mail is sent, so the email always has its latest times.
 * @param {Object} params
 * @param {number} params.bookingId
 * @param {'new'|'update'|'cancel'} params.kind (new: the next order of a recurring series)
 * @param {string[]} [params.legs] legs whose time changed ('pickup' | 'delivery')
 */
module.exports = async function ({ bookingId, kind = 'update', legs = [] }, deps = {}) {
  const cal = deps.cal || require('../services/calendar/bookingCalendarService');
  const send = deps.sendEmailViaAPI || sendEmailViaAPI;
  const moment = require('moment-timezone');

  const loaded = await cal.loadBookingCalendar(bookingId, {}, deps);
  if (!loaded) return { success: false, message: 'Order not found' };
  const b = loaded.booking;
  const email = b.customer?.email;
  if (!email) return { success: false, message: 'Customer has no email' };

  const cancel = kind === 'cancel';
  const events = cal.bookingEvents(b, { ...loaded, audience: 'customer' });
  const orderNumber = b.orderTrackId || String(b.id);
  const { subject, html, inlineImages } = generateCalendarUpdateTemplate({
    userName: b.customer?.firstName || 'there',
    orderNumber,
    kind,
    legs: events.map((e) => {
      const s = moment(e.start).tz(loaded.tz);
      const en = moment(e.end).tz(loaded.tz);
      return {
        label: e.leg === 'pickup' ? 'Pickup' : 'Delivery',
        when: `${s.format('ddd D MMM YYYY, HH:mm')}–${en.format('HH:mm')}`,
        changed: legs.includes(e.leg),
      };
    }),
    footerOptions: {
      helpCentreLink: 'https://prodlaundry.sigisolutions.net/help',
      downloadAppLink: 'https://prodlaundry.sigisolutions.net/download',
      unsubscribeLink: 'https://prodlaundry.sigisolutions.net/unsubscribe',
    },
  });

  const method = cancel ? 'CANCEL' : 'REQUEST';
  const changes = deps.calendarChanges || require('../services/calendar/calendarChangeService');
  const sequence = await changes.nextSequence(bookingId, deps);
  const ics = cal.customerIcs(loaded, { method, sequence });
  await send({
    from: {
      address: process.env.FROM_EMAIL || 'noreply@serviprapp.com',
      name: process.env.FROM_NAME || 'Just Dry Cleaners',
    },
    to: email,
    subject,
    html,
    inlineImages,
    attachments: [cal.icsAttachment(ics, { filename: `order-${orderNumber}.ics` })],
  });
  return { success: true, message: 'Calendar update email sent' };
};
