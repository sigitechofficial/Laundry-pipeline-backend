'use strict';

/**
 * Admin alert types — each maps to a toggle in the admin panel.
 * All enabled by default until an admin disables a specific flag.
 */
const ADMIN_ALERT_TYPES = {
    pickup_late: {
        label: 'Pickup Late',
        description:
            'Driver is more than 15 minutes late for pickup. Agent notifies office.',
        category: 'pickup',
        defaultEnabled: true,
        priority: 'high',
    },
    delivery_late: {
        label: 'Delivery Late',
        description:
            'Driver is more than 15 minutes late for delivery. Agent notifies office.',
        category: 'delivery',
        defaultEnabled: true,
        priority: 'high',
    },
    driver_arrived: {
        label: 'Driver Arrived',
        description: 'Driver has arrived at the customer location.',
        category: 'operations',
        defaultEnabled: false,
        priority: 'normal',
    },
    agent_assistance: {
        label: 'Agent Assistance',
        description: 'Agent requests admin help (general SOS).',
        category: 'operations',
        defaultEnabled: true,
        priority: 'high',
    },
    payment_failed: {
        label: 'Payment Failed',
        description:
            'Card auto-charge failed. Order blocked until admin resolves payment.',
        category: 'payment',
        defaultEnabled: true,
        priority: 'high',
    },
    pickup_failed: {
        label: 'Pickup Failed',
        description:
            'Pickup attempt failed. Customer must reschedule collection.',
        category: 'pickup',
        defaultEnabled: true,
        priority: 'high',
    },
    pickup_failed_by_us: {
        label: 'We Missed Several Collections',
        description:
            'Three collections of one order failed because of the driver or the shop. The order stays open: call the customer.',
        category: 'pickup',
        defaultEnabled: true,
        priority: 'high',
    },
    pickup_cancelled: {
        label: 'Pickup Cancelled',
        description:
            'Maximum pickup attempts reached. Order cancelled automatically.',
        category: 'pickup',
        defaultEnabled: true,
        priority: 'high',
    },
    delivery_failed: {
        label: 'Delivery Failed',
        description:
            'Delivery attempt failed. Customer must reschedule delivery.',
        category: 'delivery',
        defaultEnabled: true,
        priority: 'high',
    },
    no_eligible_agent: {
        label: 'Manual Assignment Needed',
        description:
            'No agent in zone offers all selected services. Assign manually.',
        category: 'orders',
        defaultEnabled: true,
        priority: 'high',
    },
    new_order: {
        label: 'New Order',
        description: 'A new order was placed and needs attention.',
        category: 'orders',
        defaultEnabled: false,
        priority: 'normal',
    },
    order_on_hold: {
        label: 'Order On Hold',
        description: 'Order placed on hold — customer or agent action required.',
        category: 'orders',
        defaultEnabled: true,
        priority: 'normal',
    },
    order_cancelled: {
        label: 'Order Cancelled',
        description: 'Order was cancelled by customer or admin.',
        category: 'orders',
        defaultEnabled: true,
        priority: 'normal',
    },
    refund_requested: {
        label: 'Refund / Issue',
        description: 'Order moved to refund or issue state.',
        category: 'orders',
        defaultEnabled: true,
        priority: 'high',
    },
    agent_approval_pending: {
        label: 'Agent Approval Pending',
        description: 'New agent registration awaiting admin approval.',
        category: 'operations',
        defaultEnabled: true,
        priority: 'normal',
    },
    support_ticket: {
        label: 'Support Ticket',
        description: 'A customer or shop opened a support ticket or replied to one.',
        category: 'support',
        defaultEnabled: true,
        priority: 'normal',
    },
    stripe_payment_issue: {
        label: 'Stripe Payment Issue',
        description:
            'Stripe reported a failed refund, a refund made outside the app, a failed or cancelled card payment, or a dispute.',
        category: 'payment',
        defaultEnabled: true,
        priority: 'high',
    },
    payment_review: {
        label: 'Payment Review Needed',
        description:
            'A paid order changed price and the difference could not be settled automatically (cash, or Stripe unreadable).',
        category: 'payment',
        defaultEnabled: true,
        priority: 'high',
    },
};

const ADMIN_ALERT_TYPE_KEYS = Object.keys(ADMIN_ALERT_TYPES);

/** Map legacy FCM data.type values to admin alert types. */
const LEGACY_TYPE_MAP = {
    no_eligible_agent_for_services: 'no_eligible_agent',
    PAYMENT_FAILED: 'payment_failed',
    pickup_failed: 'pickup_failed',
    pickup_failed_by_us: 'pickup_failed_by_us',
    pickup_cancelled: 'pickup_cancelled',
    delivery_failed: 'delivery_failed',
    agent_assistance: 'agent_assistance',
    driver_arrived: 'driver_arrived',
    pickup_late: 'pickup_late',
    delivery_late: 'delivery_late',
    new_order: 'new_order',
    order_on_hold: 'order_on_hold',
    order_cancelled: 'order_cancelled',
    refund_requested: 'refund_requested',
    agent_approval_pending: 'agent_approval_pending',
    support_ticket: 'support_ticket',
    stripe_payment_issue: 'stripe_payment_issue',
    payment_review: 'payment_review',
};

function isValidAlertType(type) {
    return ADMIN_ALERT_TYPE_KEYS.includes(type);
}

/**
 * Infer alert type from legacy agent/admin push payloads.
 */
function inferAlertType({ title = '', body = '', data = {}, bookingStatusId = null } = {}) {
    const explicit = data.alertType || data.type;
    if (explicit && LEGACY_TYPE_MAP[explicit]) {
        return LEGACY_TYPE_MAP[explicit];
    }
    if (explicit && isValidAlertType(explicit)) {
        return explicit;
    }

    const combined = `${title} ${body}`.toLowerCase();

    if (/\blate\b/.test(combined)) {
        // Until the laundry is at the shop (8) the driver is late for the pickup, after that for the delivery.
        if (Number(bookingStatusId) > 0) return Number(bookingStatusId) <= 7 ? 'pickup_late' : 'delivery_late';
        return 'agent_assistance';
    }

    if (combined.includes('arrived')) {
        return 'driver_arrived';
    }

    if (combined.includes('manual assignment') || combined.includes('no agent')) {
        return 'no_eligible_agent';
    }

    if (combined.includes('payment failed') || combined.includes('waiting for admin')) {
        return 'payment_failed';
    }

    return 'agent_assistance';
}

/** Sample copy for demo pushes — does not create real bookings. */
const DEMO_ALERT_SAMPLES = {
    pickup_late: {
        title: '[DEMO] Pickup Late',
        body: 'Order #DEMO-1001: driver is more than 15 minutes late for pickup.',
    },
    delivery_late: {
        title: '[DEMO] Delivery Late',
        body: 'Order #DEMO-1001: driver is more than 15 minutes late for delivery.',
    },
    driver_arrived: {
        title: '[DEMO] Driver Arrived',
        body: 'Order #DEMO-1001: driver has arrived at the customer location.',
    },
    agent_assistance: {
        title: '[DEMO] Agent Assistance Needed',
        body: 'Order #DEMO-1001: agent requested office help.',
    },
    payment_failed: {
        title: '[DEMO] Payment Failed',
        body: 'Order #DEMO-1001: card charge failed. Resolve in Payment Failures.',
    },
    pickup_failed: {
        title: '[DEMO] Pickup Failed',
        body: 'Order #DEMO-1001: pickup attempt failed. Customer must reschedule.',
    },
    pickup_failed_by_us: {
        title: '[DEMO] We missed 3 collections',
        body: 'Order #DEMO-1001: 3 collections failed because of the driver or the shop. Please call the customer.',
    },
    pickup_cancelled: {
        title: '[DEMO] Pickup Cancelled',
        body: 'Order #DEMO-1001 cancelled after max failed pickup attempts.',
    },
    delivery_failed: {
        title: '[DEMO] Delivery Failed',
        body: 'Order #DEMO-1001: delivery attempt failed. Customer must reschedule.',
    },
    no_eligible_agent: {
        title: '[DEMO] Manual Assignment Needed',
        body: 'Order #DEMO-1001 has no agent offering all selected services.',
    },
    new_order: {
        title: '[DEMO] New Order',
        body: 'Order #DEMO-1001 was just placed and may need attention.',
    },
    order_on_hold: {
        title: '[DEMO] Order On Hold',
        body: 'Order #DEMO-1001 is on hold — customer or agent action required.',
    },
    order_cancelled: {
        title: '[DEMO] Order Cancelled',
        body: 'Order #DEMO-1001 was cancelled.',
    },
    refund_requested: {
        title: '[DEMO] Refund / Issue',
        body: 'Order #DEMO-1001 moved to a refund or issue state.',
    },
    agent_approval_pending: {
        title: '[DEMO] Agent Approval Pending',
        body: 'A new agent registration is waiting for admin approval.',
    },
    support_ticket: {
        title: '[DEMO] Support Ticket',
        body: 'Ticket JDC-T-10001 · Item missing · Order #DEMO-1001.',
    },
    stripe_payment_issue: {
        title: '[DEMO] Refund failed',
        body: '£12.00 refund on order DEMO-1001 did not go through (expired_or_canceled_card).',
    },
    payment_review: {
        title: '[DEMO] Paid order changed (cash)',
        body: 'Order DEMO-1001 was paid and its bill changed to £48.00. Settle the difference by hand.',
    },
};

module.exports = {
    ADMIN_ALERT_TYPES,
    ADMIN_ALERT_TYPE_KEYS,
    LEGACY_TYPE_MAP,
    DEMO_ALERT_SAMPLES,
    isValidAlertType,
    inferAlertType,
};
