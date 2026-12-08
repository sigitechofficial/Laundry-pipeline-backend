/**
 * Email Templates Module
 * Central export for all email templates
 */

const generateOtpTemplate = require('./templates/otpVerification');
const generateSignupWelcomeTemplate = require('./templates/signupWelcome');
const generateForgotPasswordTemplate = require('./templates/forgotPassword');
const generateBookingConfirmationTemplate = require('./templates/bookingConfirmation');
const generateDriverArrivedTemplate = require('./templates/driverArrived');
const generateInvoiceReadyTemplate = require('./templates/invoiceReady');
const generateAgentOrderInvoiceTemplate = require('./templates/agentOrderInvoice');
const generateOnHoldTemplate = require('./templates/onHold');
const generateAgentRejectedTemplate = require('./templates/agentRejected');
const generateCalendarUpdateTemplate = require('./templates/calendarUpdate');
const generateSupportTicketTemplate = require('./templates/supportTicket');
const generateRefundIssuedTemplate = require('./templates/refundIssued');
const generateFooter = require('./partials/footer');

module.exports = {
  generateOtpTemplate,
  generateSignupWelcomeTemplate,
  generateForgotPasswordTemplate,
  generateBookingConfirmationTemplate,
  generateDriverArrivedTemplate,
  generateInvoiceReadyTemplate,
  generateAgentOrderInvoiceTemplate,
  generateOnHoldTemplate,
  generateAgentRejectedTemplate,
  generateCalendarUpdateTemplate,
  generateSupportTicketTemplate,
  generateRefundIssuedTemplate,
  generateFooter,
};
