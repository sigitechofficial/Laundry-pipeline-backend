/**
 * Stripe PaymentIntent description + metadata builders for reporting and support.
 *
 * Amounts are in the currency the caller passes (ISO code, e.g. the booking zone's
 * "GBP" from utils/zoneCurrency); there is no default. Amounts in descriptions are
 * written "GBP 5.50", the same as the refund presentation.
 */

const { requireCurrencyCode } = require("./requireCurrency");

const CHARGE_TYPE_LABELS = {
    pickup: "Pickup upfront charge",
    booking_auth_hold: "Booking authorization hold",
    delivery_balance: "Delivery balance",
    cancellation_fee: "Cancellation fee",
    reschedule_fee: "Reschedule fee",
    no_show_fee: "No-show fee",
    storage_fee: "Storage fee",
};

const PAYMENT_STAGE = {
    pickup: "upfront_at_pickup",
    booking_auth_hold: "auth_hold_at_booking",
    delivery_balance: "balance_at_delivery",
    cancellation_fee: "cancellation_penalty",
    reschedule_fee: "reschedule_penalty",
    no_show_fee: "no_show_penalty",
};

const STATEMENT_SUFFIX = {
    pickup: "PICKUP",
    booking_auth_hold: "HOLD",
    delivery_balance: "LAUNDRY",
    cancellation_fee: "CANCEL",
    reschedule_fee: "RESCHED",
    no_show_fee: "NOSHOW",
};

function formatPersonName(firstName, lastName) {
    return [firstName, lastName].filter(Boolean).join(" ").trim();
}

function formatPersonDisplay(person, fallbackLabel = "User") {
    const name = formatPersonName(person.firstName, person.lastName);
    const id = person.id != null ? String(person.id) : "";
    if (name && id) {
        return `${name} (ID: ${id})`;
    }
    if (name) {
        return name;
    }
    if (id) {
        return `${fallbackLabel} ID: ${id}`;
    }
    return "";
}

function roundMoneyString(value) {
    const n = parseFloat(value);
    if (!Number.isFinite(n)) return "0.00";
    return n.toFixed(2);
}

/**
 * Compact promotion / discount fields for Stripe PaymentIntent metadata + description.
 * Values are truncated to Stripe limits by sanitizeStripeMetadata at charge time.
 *
 * @param {object|null|undefined} promotions
 * @param {string} currency ISO code of the amounts (required when there is a promotion)
 * @returns {{ metadata: object, descriptionSuffix: string }}
 */
function buildPromotionTrackingFields(promotions, currency) {
    if (!promotions || typeof promotions !== "object") {
        return { metadata: {}, descriptionSuffix: "" };
    }

    const hasPromotion =
        promotions.hasPromotion === true ||
        promotions.hasPromotion === "yes" ||
        Number(promotions.discountAmount) > 0 ||
        Number(promotions.cashbackAmount) > 0 ||
        Number(promotions.creditUsed) > 0 ||
        Boolean(promotions.promotionIds) ||
        Boolean(promotions.couponCodes);

    if (!hasPromotion) {
        return {
            metadata: { hasPromotion: "no" },
            descriptionSuffix: "",
        };
    }

    const currencyLabel = requireCurrencyCode(currency, "buildPromotionTrackingFields");
    const discountStr = roundMoneyString(promotions.discountAmount || 0);
    const cashbackStr = roundMoneyString(promotions.cashbackAmount || 0);
    const creditStr = roundMoneyString(promotions.creditUsed || 0);
    const codes = String(promotions.couponCodes || "").trim();
    const names = String(promotions.promotionNames || "").trim();
    const ids = String(promotions.promotionIds || "").trim();
    const status = String(promotions.promotionStatus || "").trim();

    const metadata = {
        hasPromotion: "yes",
        promotionIds: ids,
        promotionNames: names,
        couponCodes: codes,
        discountAmount: discountStr,
        cashbackAmount: cashbackStr,
        creditUsed: creditStr,
        promotionStatus: status,
    };

    const suffixParts = [];
    if (codes) suffixParts.push(`Promo ${codes}`);
    else if (names) suffixParts.push(`Promo ${names}`);
    if (Number(discountStr) > 0) suffixParts.push(`discount ${currencyLabel} ${discountStr}`);
    if (Number(creditStr) > 0) suffixParts.push(`credit ${currencyLabel} ${creditStr}`);
    if (Number(cashbackStr) > 0) suffixParts.push(`cashback ${currencyLabel} ${cashbackStr}`);

    return {
        metadata,
        descriptionSuffix: suffixParts.join(", "),
    };
}

/**
 * @param {object} params
 * @param {string} params.currency - ISO code of the charge (required)
 * @param {object} [params.promotions] - from bookingPromotionService.stripePromoSnapshot
 * @returns {{ description: string, metadata: object, statementDescriptorSuffix: string }}
 */
function buildStripeChargePresentation({
    chargeType,
    bookingId,
    orderTrackId,
    amount,
    currency,
    paymentType = "card",
    customer = {},
    agent = {},
    billing = {},
    zoneId = null,
    laundryShopId = null,
    promotions = null,
    extra = {},
}) {
    const currencyLabel = requireCurrencyCode(currency, "buildStripeChargePresentation");
    const orderLabel = orderTrackId || (bookingId != null ? String(bookingId) : "");
    const customerName = formatPersonName(customer.firstName, customer.lastName);
    const agentName = formatPersonName(agent.firstName, agent.lastName);
    const chargeLabel = CHARGE_TYPE_LABELS[chargeType] || chargeType;
    const amountStr = roundMoneyString(amount);

    const descriptionParts = [chargeLabel, `Order ${orderLabel}`];
    if (chargeType === "no_show_fee" && extra?.attemptType) {
        const attemptLabel =
            extra.attemptType === "delivery"
                ? "Delivery attempt failed"
                : "Pickup attempt failed";
        descriptionParts.push(attemptLabel);
    }
    if (customerName) {
        descriptionParts.push(customerName);
    }

    const promoTracking = buildPromotionTrackingFields(promotions, currencyLabel);
    if (promoTracking.descriptionSuffix) {
        descriptionParts.push(promoTracking.descriptionSuffix);
    }
    const description = descriptionParts.join(" - ");

    const metadata = {
        platform: "just_dry_cleaners",
        chargeType,
        paymentStage: PAYMENT_STAGE[chargeType] || chargeType,
        isUpfrontPayment: chargeType === "pickup" ? "yes" : "no",
        amount: amountStr,
        currency: currencyLabel,
        bookingId: bookingId != null ? String(bookingId) : "",
        orderTrackId: orderTrackId || "",
        paymentType: paymentType || "card",
        customerId: customer.id != null ? String(customer.id) : "",
        customerName,
        customerDisplay: formatPersonDisplay(customer, "Customer"),
        customerEmail: customer.email || "",
        agentId: agent.id != null ? String(agent.id) : "",
        agentName,
        agentDisplay: formatPersonDisplay(agent, "Agent"),
        agentEmail: agent.email || "",
        ...promoTracking.metadata,
    };

    if (zoneId != null && zoneId !== "") {
        metadata.zoneId = String(zoneId);
    }
    if (laundryShopId != null && laundryShopId !== "") {
        metadata.laundryShopId = String(laundryShopId);
    }

    if (chargeType === "pickup" || chargeType === "booking_auth_hold") {
        const upfront = roundMoneyString(billing.upfrontAmount);
        const serviceFee = roundMoneyString(billing.serviceFee);
        const driverTip = roundMoneyString(billing.driverTip);
        metadata.upfrontAmount = upfront;
        metadata.serviceFee = serviceFee;
        metadata.driverTip = driverTip;
        metadata.chargeBreakdown = `min_${upfront}_fee_${serviceFee}_tip_${driverTip}`;
        metadata.chargeIncludes =
            chargeType === "booking_auth_hold"
                ? "auth_hold_minimum_order_payment_service_fee_driver_tip"
                : "minimum_order_payment_service_fee_driver_tip";
        metadata.upfrontPaymentLabel =
            chargeType === "booking_auth_hold"
                ? "Authorization hold at booking — capture at On the Way"
                : "Yes — minimum deposit + service fee + driver tip at pickup";
        metadata.isUpfrontPayment =
            chargeType === "pickup" ? "yes" : "hold";
    }

    if (chargeType === "delivery_balance") {
        metadata.balanceDue = amountStr;
        metadata.chargeIncludes = "remaining_order_balance_after_pickup";
        if (billing.totalOrderAmount != null) {
            metadata.totalOrderAmount = roundMoneyString(
                billing.totalOrderAmount
            );
        }
    }

    if (chargeType === "cancellation_fee") {
        metadata.cancellationFee = amountStr;
    }

    if (chargeType === "reschedule_fee") {
        metadata.rescheduleFee = amountStr;
        if (extra.rescheduledCount != null) {
            metadata.rescheduledCount = String(extra.rescheduledCount);
        }
    }

    if (chargeType === "no_show_fee") {
        metadata.noShowFee = amountStr;
        if (extra.attemptType) {
            metadata.attemptType = String(extra.attemptType);
        }
        if (extra.attemptId != null) {
            metadata.attemptId = String(extra.attemptId);
        }
    }

    if (extra && typeof extra === "object") {
        for (const [key, value] of Object.entries(extra)) {
            if (value != null && value !== "" && metadata[key] === undefined) {
                metadata[key] = String(value);
            }
        }
    }

    return {
        description,
        metadata,
        statementDescriptorSuffix: STATEMENT_SUFFIX[chargeType] || "LAUNDRY",
        // The charge's currency: chargeOffSession / createAuthorizationHold charge in it.
        currency: currencyLabel,
    };
}

/**
 * Build Stripe presentation after a prepaid capture is refunded (full or partial).
 * `currency`: ISO code of the refunded charge (required).
 */
function buildStripeRefundPresentation({
    bookingId,
    orderTrackId,
    amountRefunded = 0,
    feeRetained = 0,
    currency,
    customer = {},
}) {
    const orderLabel = orderTrackId || (bookingId != null ? String(bookingId) : "");
    const customerName = formatPersonName(customer.firstName, customer.lastName);
    const refundedStr = roundMoneyString(amountRefunded);
    const feeStr = roundMoneyString(feeRetained);
    const currencyLabel = requireCurrencyCode(currency, "buildStripeRefundPresentation");

    let chargeLabel = "Prepaid retained as cancellation fee";
    if (Number(amountRefunded) > 0 && Number(feeRetained) > 0) {
        chargeLabel = "Prepaid partial refund after cancel";
    } else if (Number(amountRefunded) > 0 && Number(feeRetained) <= 0) {
        chargeLabel = "Prepaid full refund after cancel";
    }

    const descriptionParts = [chargeLabel, `Order ${orderLabel}`];
    if (customerName) {
        descriptionParts.push(customerName);
    }
    if (Number(amountRefunded) > 0) {
        descriptionParts.push(`refunded ${currencyLabel} ${refundedStr}`);
    }
    if (Number(feeRetained) > 0) {
        descriptionParts.push(`fee ${currencyLabel} ${feeStr}`);
    }

    return {
        description: descriptionParts.join(" - "),
        metadata: {
            platform: "just_dry_cleaners",
            chargeType: "cancellation_refund",
            paymentStage: "post_cancel_refund",
            bookingId: bookingId != null ? String(bookingId) : "",
            orderTrackId: orderTrackId || "",
            customerId: customer.id != null ? String(customer.id) : "",
            customerName,
            amountRefunded: refundedStr,
            feeRetained: feeStr,
            currency: currencyLabel,
        },
        statementDescriptorSuffix: "REFUND",
    };
}

module.exports = {
    buildStripeChargePresentation,
    buildStripeRefundPresentation,
    buildPromotionTrackingFields,
    formatPersonName,
};
