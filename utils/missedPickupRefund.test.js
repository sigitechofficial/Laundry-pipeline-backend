'use strict';

const assert = require('assert/strict');
const { describeSettlement, findSeparateNoShowCharge } = require('./missedPickupRefund');

// Captured £25, fee £10 not known to be taken on its own: refund 15 (or 25 if Stripe shows it).
assert.deepEqual(
    describeSettlement({ paymentConfirmed: true, prepaid: 25, fee: 10, feeCurrency: 'GBP', bookingCurrency: 'GBP' }),
    { holdOnly: false, paidAmount: 25, holdAmount: 0, feeAmount: 10, feeStatus: 'unknown', feeKept: 10, refundAmount: 15, refundIfFeeChargedSeparately: 25 }
);
// Fee bigger than the payment: never a negative refund.
assert.equal(describeSettlement({ paymentConfirmed: true, prepaid: 5, fee: 10, feeCurrency: 'GBP', bookingCurrency: 'GBP' }).refundAmount, 0);
// Fee already charged / owed on its own (ledger row +attemptId): refund everything paid.
{
    const d = describeSettlement({ paymentConfirmed: true, prepaid: 25, fee: 10, feeCurrency: 'GBP', bookingCurrency: 'GBP', separateRecorded: true });
    assert.equal(d.feeStatus, 'separate');
    assert.equal(d.refundAmount, 25);
}
// Already kept from the payment (rerun): the same amount stays kept.
{
    const d = describeSettlement({ paymentConfirmed: true, prepaid: 25, fee: 10, feeCurrency: 'GBP', bookingCurrency: 'GBP', keptAmount: 10, separateRecorded: true });
    assert.equal(d.feeStatus, 'kept');
    assert.equal(d.refundAmount, 15);
}
// Fee in another currency is never kept from the payment.
assert.equal(describeSettlement({ paymentConfirmed: true, prepaid: 25, fee: 10, feeCurrency: 'EUR', bookingCurrency: 'GBP' }).refundAmount, 25);
// Waived fee.
assert.equal(describeSettlement({ paymentConfirmed: true, prepaid: 25, fee: 0, feeCurrency: 'GBP', bookingCurrency: 'GBP' }).feeStatus, 'none');
// Hold only: nothing to refund, the hold is released.
{
    const d = describeSettlement({ paymentConfirmed: false, prepaid: 25, fee: 10, feeCurrency: 'GBP', bookingCurrency: 'GBP' });
    assert.equal(d.holdOnly, true);
    assert.equal(d.holdAmount, 25);
    assert.equal(d.refundAmount, 0);
}

// Stripe: only a succeeded pickup no-show charge of this booking (and attempt) counts.
const intents = [
    { id: 'pi_pickup', status: 'succeeded', metadata: { chargeType: 'pickup', bookingId: '7' } },
    { id: 'pi_fail', status: 'requires_payment_method', metadata: { chargeType: 'no_show_fee', bookingId: '7', attemptId: '3' } },
    { id: 'pi_other', status: 'succeeded', metadata: { chargeType: 'no_show_fee', bookingId: '8', attemptId: '3' } },
    { id: 'pi_delivery', status: 'succeeded', metadata: { chargeType: 'no_show_fee', bookingId: '7', attemptType: 'delivery', attemptId: '4' } },
];
assert.equal(findSeparateNoShowCharge(intents, { bookingId: 7, attemptId: 3 }), null);
const hit = { id: 'pi_fee', status: 'succeeded', metadata: { chargeType: 'no_show_fee', bookingId: '7', attemptType: 'pickup', attemptId: '3' } };
assert.equal(findSeparateNoShowCharge([...intents, hit], { bookingId: 7, attemptId: 3 }).id, 'pi_fee');
assert.equal(findSeparateNoShowCharge([...intents, hit], { bookingId: 7, attemptId: 2 }), null);
// Old charge without attemptId still counts.
assert.equal(findSeparateNoShowCharge([{ id: 'pi_old', status: 'succeeded', metadata: { chargeType: 'no_show_fee', bookingId: '7' } }], { bookingId: 7, attemptId: 3 }).id, 'pi_old');

console.log('missedPickupRefund.test.js: all assertions passed');
