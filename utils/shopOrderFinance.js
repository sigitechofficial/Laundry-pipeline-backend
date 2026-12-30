'use strict';

const { money } = require('../services/Admin/shopRevenuePeriod');
const { classifySlotTiming } = require('./bookingPunctuality');
const { bookingTipAmountFromTips } = require('./bookingTips');
const { keptMinimumTopUp } = require('./keptMinimum');

/**
 * Shop/admin money split for one booking.
 * Service fee is platform (admin) revenue — never shop net.
 */
function presentShopOrderFinance(plain, refundedAmount = 0) {
  const bill = plain.billingDetail || {};
  const drivers =
    money(bill.pickupDriverEarning) + money(bill.deliveryDriverEarning);
  // refundedAmount: a number (every refund taken off the bill), or
  // { refunded, repricedRefunded } from utils/refundKinds.sumRefundsByBooking.
  // A repriced refund (on-hold pieces returned uncleaned) is already off the bill, and the
  // invoice writer then left the £0 balance in bill.total: use the order value instead.
  const split =
    refundedAmount && typeof refundedAmount === 'object'
      ? refundedAmount
      : { refunded: refundedAmount, repricedRefunded: 0 };
  const repriced = money(split.repricedRefunded) > 0;
  const billedGross = repriced
    ? money(Math.max(money(bill.total), money(plain.orderAmount)))
    : money(bill.total != null ? bill.total : plain.orderAmount);
  const refunded = money(split.refunded);
  // A refund also gives back a part of the service fee, then of the kept minimum.
  const platformRefunded = money(split.platformRefunded);
  const billedServiceCharge = money(bill.serviceCharge);
  const serviceCharge = money(Math.max(0, billedServiceCharge - platformRefunded));

  // Agent-built invoices historically never stored categoryCharge; derive the
  // laundry line from the invoice value (laundry + fee + booking tip) instead
  // of reporting £0.00.
  const storedLaundry = money(bill.categoryCharge);
  const invoiceValue = money(plain.orderAmount != null ? plain.orderAmount : bill.total);
  const bookingTip =
    plain.bookingTipAmount != null
      ? money(plain.bookingTipAmount)
      : Array.isArray(plain.tips)
        ? money(bookingTipAmountFromTips(plain.tips))
        : 0;
  const laundry =
    storedLaundry > 0
      ? storedLaundry
      : money(Math.max(0, invoiceValue - billedServiceCharge - bookingTip));

  // Card minimum kept when the laundry came to less: the customer paid it, the platform keeps it.
  const billedTopUp = keptMinimumTopUp({
    paymentType: plain.paymentType,
    upfrontAmount: bill.upfrontAmount,
    laundry,
  });
  const minimumTopUp = money(
    Math.max(0, billedTopUp - Math.max(0, platformRefunded - billedServiceCharge))
  );
  const gross = money(Math.max(0, billedGross + billedTopUp - refunded));
  const fullyRefunded = gross <= 0.02;
  const platformCommission = fullyRefunded ? 0 : money(bill.zoneAdminCommission);
  const billedShopNet =
    bill.agentEarning != null && bill.agentEarning !== ''
      ? money(bill.agentEarning)
      : null;
  const derivedShopNet = money(
    Math.max(
      0,
      gross -
        platformCommission -
        serviceCharge -
        minimumTopUp -
        drivers
    )
  );
  const hasRefund = refunded > 0.02;

  // Billed agentEarning is the source of truth until a customer refund lands.
  // After that, remaining gross drives the split so shop net cannot stay at
  // the pre-refund invoice share.
  const shopNet = fullyRefunded
    ? 0
    : billedShopNet != null && !hasRefund
      ? billedShopNet
      : derivedShopNet;
  const rampStep = Number(plain.revenueRampStep);

  return {
    gross,
    laundry,
    serviceCharge,
    discount: money(bill.discount),
    platformCommission,
    minimumTopUp: fullyRefunded ? 0 : minimumTopUp,
    platformTake: fullyRefunded ? 0 : money(platformCommission + serviceCharge + minimumTopUp),
    // New-shop ramp order number (1 = 100% admin, 2 = 50/50, 3 = 100% shop), else null.
    revenueRampStep: [1, 2, 3].includes(rampStep) ? rampStep : null,
    shopNet,
    driverEarnings: fullyRefunded ? 0 : drivers,
    isFullyRefunded: fullyRefunded,
    pickupTiming: classifySlotTiming(
      plain.pickupCompletedAt,
      plain.collectionDate,
      plain.collectionTimeFrom,
      plain.collectionTimeTo
    ),
    deliveryTiming: classifySlotTiming(
      plain.deliveryCompletedAt,
      plain.deliveryDate,
      plain.deliveryTimeFrom,
      plain.deliveryTimeTo
    ),
  };
}

module.exports = {
  presentShopOrderFinance,
};
