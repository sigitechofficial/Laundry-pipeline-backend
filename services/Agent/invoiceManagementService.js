require("dotenv").config();
const momentTz = require("moment-timezone");
const { bookingWallClockNow } = require("../../utils/countryTimeZone");
const {
    booking,
    addressDb,
    bookingStatus,
    countries,
    cities,
    customerSelectedService,
    service,
    servicePreferences,
    categories,
    subCategories,
    zone,
    users,
    billingDetails,
    tip,
    customerSelectedServiceAddOn,
    customerSelectedServiceLine,
    addOnServices,
    bookingPreference,
    preferenceTypes,
    preferenceValues,
    preferencesServiceName,
} = require("../../models");
const { Op } = require("sequelize");
const {
    UnauthorizedError,
    NotFoundError,
    ValidationError,
} = require("../../middlewares/universalErrorHandler");
const { redactCustomerPhone } = require("../../utils/maskPhone");
const {
    assertBookingNotCancelledForAgent,
} = require("../../utils/assertBookingNotCancelledForAgent");
const couponService = require("../Customer/couponService");
const bookingPromotionService = require("../promotions/bookingPromotionService");
const customerCreditService = require("../promotions/customerCreditService");
const { isPromotionsCheckoutEnabled } = require("../promotions/checkoutFlag");
const {
    getLineQuantity,
    getUnitCategoryCharge,
    replaceServiceLinesForSelectedService,
    validateServiceLineItems,
    sumActiveBookingServicesSubtotal,
    computePhysicalTotalItems,
} = require("../../utils/invoiceLineTotals");
const { buildPaymentSummaryForBooking, enrichPaymentSummary, resolveBalancePaymentMethod } = require("../../utils/invoicePaymentSummary");
const { attachInvoiceBill } = require("../../utils/invoiceBill");
const { zoneCurrency } = require("../../utils/zoneCurrency");
const {
    resolveAgentCommissionBase,
    calculateAgentCommissionAmounts,
} = require("../../utils/agentCommission");
const { rampCommissionBase } = require("../../utils/revenueRamp");
const { bookingTipAmountFromTips, summarizeTips } = require("../../utils/bookingTips");
const {
    ensureRateSnapshotOnBooking,
    livePromoShopSharePercent,
    RATE_SNAPSHOT_ATTRIBUTES,
    ZONE_COMMERCIAL_ATTRIBUTES,
} = require("../../utils/bookingRateSnapshot");
const { applyPromotionFunding } = require("../../utils/promotionFunding");
const {
    ensureCustomerDeclaredSnapshot,
    getCustomerDeclaredServices,
    getBookingRepairItems,
    loadBookingRepairRows,
} = require("./customerDeclaredServicesService");
const dbModels = require("../../models");
const {
    buildRepairItemsInclude,
    hydrateRepairItemsForBooking,
} = require("../../utils/repairBookingInclude");

const INVOICE_STAGE_STATUS_ID = 8;
const INVOICE_EDITABLE_STATUS_IDS = [8, 9];

/**
 * Agent Invoice Management Service
 * Handles agent invoice draft and related business logic
 */
class AgentInvoiceManagementService {
    async assertAgentBookingAccess(agentId, bookingId) {
        const agentShop = await addressDb.findOne({
            where: { userId: agentId },
        });

        if (!agentShop) {
            throw new NotFoundError("Address not found for agent");
        }

        const bookingRow = await booking.findByPk(bookingId);

        if (!bookingRow) {
            throw new NotFoundError("Booking not found");
        }

        assertBookingNotCancelledForAgent(bookingRow);

        if (bookingRow.laundryShopId !== agentShop.id) {
            throw new UnauthorizedError("You do not have access to this booking");
        }

        return { agentShop, bookingRow };
    }

    assertInvoiceEditableBookingStatus(bookingRow) {
        if (!INVOICE_EDITABLE_STATUS_IDS.includes(bookingRow.bookingStatusId)) {
            throw new ValidationError(
                "Invoice can only be edited while booking is at the laundry shop or invoice stage"
            );
        }
    }

    buildInvoiceDraftIncludes(bookingId) {
        return [
            {
                model: zone,
                    attributes: [
                        "id",
                        "name",
                        "zoneMinimumAmount",
                        "serviceCharge",
                        "zoneAdminComission",
                        "agentCommissionPercent",
                    ],
            },
            {
                model: users,
                as: "customer",
                attributes: ["firstName", "lastName", "email", "phoneNum", "image", "stripeCustomerId"],
            },
            {
                model: addressDb,
                as: "pickupAddress",
                attributes: ["title", "streetAddress", "district", "province", "postalcode", "addressType"],
                include: [
                    { model: countries, attributes: ["name", "shortName"] },
                    { model: cities, attributes: ["id", "name"] },
                ],
            },
            {
                model: addressDb,
                as: "dropOffAddress",
                attributes: ["title", "streetAddress", "district", "province", "postalcode", "addressType"],
                include: [
                    { model: countries, attributes: ["name", "shortName"] },
                    { model: cities, attributes: ["id", "name"] },
                ],
            },
            {
                model: customerSelectedService,
                required: false,
                include: [
                    {
                        model: service,
                        required: false,
                        attributes: { exclude: ["createdAt", "updatedAt", "timeRequired"] },
                        include: [
                            {
                                model: servicePreferences,
                                required: false,
                                where: { bookingId },
                                attributes: [
                                    "id",
                                    "type",
                                    "chooseTemperature",
                                    "numberOfBags",
                                    "preferencesServiceNameId",
                                    "serviceId",
                                ],
                                include: [
                                    {
                                        model: preferencesServiceName,
                                        attributes: ["id", "title"],
                                    },
                                ],
                            },
                        ],
                    },
                    {
                        model: categories,
                        required: false,
                        attributes: { exclude: ["createdAt", "updatedAt", "serviceId"] },
                    },
                    {
                        model: subCategories,
                        required: false,
                        attributes: [
                            "id",
                            "name",
                            "price",
                            "status",
                            "description",
                            "barCode",
                            "weightKg",
                            "unitCount",
                        ],
                    },
                    {
                        model: customerSelectedServiceAddOn,
                        as: "addOns",
                        required: false,
                        attributes: ["id", "addOnServiceId", "price", "items", "instructions", "pieces"],
                        include: [
                            {
                                model: addOnServices,
                                as: "addOnService",
                                attributes: ["id", "name", "price"],
                            },
                        ],
                    },
                    {
                        model: customerSelectedServiceLine,
                        as: "serviceLines",
                        required: false,
                        separate: true,
                        order: [["lineNum", "ASC"]],
                        attributes: ["id", "lineNum", "items", "instructions"],
                        include: [
                            {
                                model: customerSelectedServiceAddOn,
                                as: "addOns",
                                required: false,
                                attributes: ["id", "addOnServiceId", "price", "items", "instructions", "pieces"],
                                include: [
                                    {
                                        model: addOnServices,
                                        as: "addOnService",
                                        attributes: ["id", "name", "price"],
                                    },
                                ],
                            },
                        ],
                    },
                    {
                        model: bookingPreference,
                        as: "selectedServicePreferences",
                        required: false,
                        attributes: [
                            "id",
                            "customerSelectedServiceId",
                            "preferenceTypeId",
                            "preferenceValueId",
                            "parentPreferenceValueId",
                            "preferenceInstruction",
                        ],
                        include: [
                            { model: preferenceTypes, attributes: ["id", "name"] },
                            { model: preferenceValues, attributes: ["id", "value"] },
                        ],
                    },
                    buildRepairItemsInclude(dbModels),
                ].filter(Boolean),
                attributes: [
                    "id",
                    "date",
                    "time",
                    "categoryPrice",
                    "bookingId",
                    "categoryId",
                    "serviceId",
                    "subCategoryId",
                    "items",
                    "bags",
                    "serviceInstruction",
                    "status",
                ],
            },
            {
                model: billingDetails,
                as: "billingDetail",
                required: false,
                attributes: [
                    "upfrontAmount",
                    "discount",
                    "total",
                    "zoneAdminCommission",
                    "agentEarning",
                    "serviceCharge",
                    "categoryCharge",
                    "paymentStatus",
                    "prepaidTipAmount",
                    "creditAtBooking",
                ],
            },
            {
                model: tip,
                as: "tips",
                required: false,
                attributes: ["id", "amount", "source", "paymentType", "paidAt", "createdAt"],
            },
            {
                model: bookingStatus,
                attributes: ["id", "title", "description"],
            },
        ];
    }

    async finalizeInvoiceDraftTotals({
        bookingId,
        serviceCharge,
        zoneMinimumAmount,
        preserveInvoiceStatus = false,
        settlePaidDiscounts = false,
    }) {
        const bookingWithZone = await booking.findByPk(bookingId, {
            include: [
                {
                    model: zone,
                    attributes: [
                        "id",
                        "name",
                        "zoneAdminComission",
                        "agentCommissionPercent",
                        "zoneMinimumAmount",
                        "serviceCharge",
                    ],
                },
                {
                    model: tip,
                    as: "tips",
                    attributes: ["id", "amount", "source", "paymentType", "paidAt", "createdAt"],
                    required: false,
                },
            ],
        });

        const totals = await this.calculateInvoiceTotals(
            bookingWithZone,
            bookingId,
            serviceCharge,
            zoneMinimumAmount,
            { settlePaidDiscounts }
        );

        await billingDetails.update(
            {
                total: totals.total,
                discount: totals.existingDiscount,
                zoneAdminCommission: totals.finalZoneAdminCommissionAmount,
                agentEarning: totals.finalAgentEarningAmount,
                promotionShopShare: totals.promotionShopShare,
                serviceCharge: totals.parsedServiceCharge,
                // Laundry / services subtotal. Admin settlement + order finance
                // read this as the "laundry" line; without it every agent-built
                // invoice reported Laundry £0.00 (only admin edit-order set it).
                categoryCharge: totals.servicesSubtotal,
            },
            { where: { bookingId } }
        );

        const draftSavedAt = new Date();
        const bookingUpdate = {
            orderAmount: totals.subTotal,
            subTotal: totals.subTotal,
        };

        if (!preserveInvoiceStatus) {
            bookingUpdate.invoiceStatus = "draft";
            bookingUpdate.invoiceDraftSavedAt = draftSavedAt;
        }

        await booking.update(bookingUpdate, { where: { id: bookingId } });

        return {
            totals,
            draftSavedAt: preserveInvoiceStatus ? null : draftSavedAt,
            invoiceStatus: preserveInvoiceStatus
                ? bookingWithZone.invoiceStatus || "finalized"
                : "draft",
        };
    }

    /**
     * Resolve an existing invoice line for sync (by id, or serviceId + category + subCategory).
     */
    async findExistingInvoiceLineForSync(bookingId, serviceLine) {
        if (serviceLine.id) {
            return customerSelectedService.findOne({
                where: {
                    id: serviceLine.id,
                    bookingId,
                },
            });
        }

        if (!serviceLine.serviceId) {
            return null;
        }

        const where = {
            bookingId,
            serviceId: serviceLine.serviceId,
            status: true,
        };

        if (serviceLine.categoryId != null && serviceLine.categoryId !== "") {
            where.categoryId = serviceLine.categoryId;
        }

        if (serviceLine.subCategoryId != null && serviceLine.subCategoryId !== "") {
            where.subCategoryId = serviceLine.subCategoryId;
        } else {
            where.subCategoryId = { [Op.is]: null };
        }

        return customerSelectedService.findOne({
            where,
            order: [["id", "DESC"]],
        });
    }

    /**
     * Sync draft lines — update by id or natural key, create new, deactivate removed.
     */
    async syncInvoiceDraftServiceLines({
        bookingId,
        services,
        currentDate,
        currentTime,
    }) {
        // Freeze customer booking intent BEFORE agent lines replace live CSS.
        await ensureCustomerDeclaredSnapshot(bookingId);

        const keptActiveIds = [];
        const zoneCatalogService = require("../Admin/zoneCatalogService");
        const bookingRow = await booking.findByPk(bookingId, {
            attributes: ["id", "zoneId"],
        });

        for (const serviceLine of services) {
            const existingForPrice = await this.findExistingInvoiceLineForSync(
                bookingId,
                serviceLine
            );
            let unitPrice = getUnitCategoryCharge(serviceLine.categoryCharge);
            const isNewLine = !existingForPrice;
            if (isNewLine && serviceLine.subCategoryId) {
                try {
                    const resolved = await zoneCatalogService.resolvePrice(
                        bookingRow?.zoneId,
                        { subCategoryId: serviceLine.subCategoryId }
                    );
                    unitPrice = resolved.price;
                } catch (err) {
                    console.warn(
                        "[syncInvoice] resolvePrice failed, using payload charge:",
                        err.message
                    );
                }
            } else if (!isNewLine && (serviceLine.categoryCharge == null || serviceLine.categoryCharge === "")) {
                unitPrice = getUnitCategoryCharge(existingForPrice.categoryPrice);
            }
            const qty = getLineQuantity(serviceLine.items);
            const lineActive = serviceLine.status !== false;

            // Enforce: sum(serviceLines[].items) === service.items (when split given).
            const lineCheck = validateServiceLineItems(serviceLine);
            if (!lineCheck.valid) {
                throw new ValidationError(
                    `Service lines total (${lineCheck.actual}) must equal item quantity (${lineCheck.expected})`
                );
            }

            let selectedServiceRow = existingForPrice;

            if (serviceLine.id && !selectedServiceRow) {
                throw new ValidationError(
                    `Service line ${serviceLine.id} not found for this booking`
                );
            }

            if (selectedServiceRow) {
                await selectedServiceRow.update({
                    serviceId: serviceLine.serviceId,
                    categoryId: serviceLine.categoryId,
                    categoryPrice: unitPrice,
                    subCategoryId: serviceLine.subCategoryId ?? null,
                    items: qty,
                    date: currentDate,
                    time: currentTime,
                    status: lineActive,
                });
            } else {
                selectedServiceRow = await customerSelectedService.create({
                    date: currentDate,
                    time: currentTime,
                    bookingId,
                    serviceId: serviceLine.serviceId,
                    categoryId: serviceLine.categoryId,
                    categoryPrice: unitPrice,
                    subCategoryId: serviceLine.subCategoryId ?? null,
                    items: qty,
                    status: lineActive,
                });
            }

            if (lineActive) {
                keptActiveIds.push(selectedServiceRow.id);
            }

            // Always rebuild lines (split or single) so add-ons/instructions persist.
            await replaceServiceLinesForSelectedService(
                selectedServiceRow,
                serviceLine,
                addOnServices
            );
        }

        // Agent invoice lines only — customer intent lives in original snapshots.
        const deactivateWhere = {
            bookingId,
            status: true,
        };

        if (keptActiveIds.length > 0) {
            deactivateWhere.id = { [Op.notIn]: keptActiveIds };
        }

        await customerSelectedService.update(
            { status: false },
            { where: deactivateWhere }
        );

        // Keep booking.totalItems = physical pieces (not priced repair-option Σ).
        await this.updateBookingTotalItems(bookingId);

        return keptActiveIds;
    }

    /**
     * Recompute booking.totalItems as physical garments/pieces.
     * Repair option lines share the same garments — count them once.
     * @param {number|string} bookingId
     */
    async updateBookingTotalItems(bookingId) {
        const rows = await customerSelectedService.findAll({
            where: { bookingId, status: true },
            attributes: ["id", "items", "serviceId", "status"],
            include: [
                {
                    model: subCategories,
                    required: false,
                    attributes: ["id", "unitCount"],
                },
                {
                    model: service,
                    required: false,
                    attributes: ["id", "name"],
                },
            ],
        });
        let repairItems = [];
        let declared = [];
        try {
            repairItems = await getBookingRepairItems(bookingId);
        } catch (err) {
            console.warn(
                `[updateBookingTotalItems] repair items skipped:`,
                err?.message || err
            );
        }
        try {
            declared = await getCustomerDeclaredServices(bookingId);
        } catch (err) {
            console.warn(
                `[updateBookingTotalItems] declared services skipped:`,
                err?.message || err
            );
        }

        const totalItems = computePhysicalTotalItems({
            customerSelectedServices: rows.map((row) =>
                typeof row.get === "function" ? row.get({ plain: true }) : row
            ),
            customerDeclaredServices: declared,
            repairItems,
        });

        await booking.update({ totalItems }, { where: { id: bookingId } });
        return totalItems;
    }

    /**
     * Laundry discount on the invoice = legacy coupon (or an admin's manual discount) + promotions.
     * Promotions are priced on the real lines and capped at what is still payable
     * (docs/PROMOTIONS_CHECKOUT_PLAN.md, Phase 3). billingDetails.discount stores the total;
     * the promotions part lives in order_adjustments, so it is never counted twice.
     */
    async resolveInvoiceDiscount({ bookingId, zoneId, paymentType, servicesSubtotal, storedDiscount, summaryInput, settlePaid = false }) {
        // Customer credit is part of the stored discount too (docs/CASHBACK_CREDIT_PLAN.md).
        const [previousPromotion, creditSpent] = await Promise.all([
            bookingPromotionService.storedPromotionDiscount(bookingId),
            customerCreditService.spentOnBooking(bookingId),
        ]);
        const previousCredit = creditSpent.amount;
        const nonPromotion = Math.max(0, parseFloat(((parseFloat(storedDiscount) || 0) - previousPromotion - previousCredit).toFixed(2)));
        // The bill's currency (the booking zone's) was resolved by the caller: the pricing
        // helpers use it instead of looking the booking's zone up again.
        const known = { currency: summaryInput.currency, currencySymbol: summaryInput.currencySymbol };
        const legacyDiscount = await couponService.resolveBookingDiscount(
            bookingId,
            servicesSubtotal,
            nonPromotion,
            null,
            zoneId,
            known
        );
        if (!previousPromotion && !previousCredit && !isPromotionsCheckoutEnabled(zoneId)) {
            // Nothing re-priced the credit: `creditSpent` is still what the booking has spent.
            return { discount: legacyDiscount, legacyDiscount, promotionDiscount: 0, creditUsed: 0, promotions: [], creditSpent };
        }
        const dueBeforeDiscount = buildPaymentSummaryForBooking(paymentType, { ...summaryInput, discount: 0 }).amountDueNow;
        // settlePaid: items came off a paid bill. Its offer is priced again on what is left
        // (only down) and credit it no longer needs goes back to the customer's credit.
        const promo = await bookingPromotionService.priceAtInvoice({
            bookingId,
            allowance: Math.max(0, dueBeforeDiscount - legacyDiscount),
            currency: known.currency,
            shrinkPaid: settlePaid,
        });
        const creditPriced = await bookingPromotionService.priceCreditAtInvoice({
            bookingId,
            allowance: Math.max(0, parseFloat((dueBeforeDiscount - legacyDiscount - promo.amount).toFixed(2))),
            currency: known.currency,
            shrinkPaid: settlePaid,
        });
        return {
            discount: parseFloat((legacyDiscount + promo.amount + creditPriced.amount).toFixed(2)),
            legacyDiscount,
            promotionDiscount: promo.amount,
            // The referral offer's part (always the platform's, utils/promotionFunding.js).
            referralDiscount: promo.amount > 0
                ? Math.min(promo.amount, await require("../referrals/referralService").referralDiscountOnBooking(bookingId))
                : 0,
            creditUsed: creditPriced.amount,
            promotions: promo.applied,
        };
    }

    /**
     * @param {object} [known] facts the caller already read in this request (read here when
     *   absent): `servicesSubtotal` (sumActiveBookingServicesSubtotal of the booking) and
     *   `bookingStatusId`.
     */
    async calculateInvoiceTotals(bookingRow, bookingId, _serviceCharge, _zoneMinimumAmount, known = {}) {
        const terms = await ensureRateSnapshotOnBooking(bookingRow);
        if (!bookingRow?.zone && !terms.locked) {
            throw new NotFoundError("Zone information not found for this booking");
        }

        const servicesSubtotal = known.servicesSubtotal != null
            ? known.servicesSubtotal
            : await sumActiveBookingServicesSubtotal(bookingId);
        const parsedServiceCharge = terms.serviceCharge;
        const parsedZoneMinimum = terms.zoneMinimumAmount;
        const agentCommissionPercent = terms.agentCommissionPercent;

        const tipAmount = bookingTipAmountFromTips(bookingRow.tips);

        const bookingZoneId = bookingRow?.zoneId ?? bookingRow?.zone?.id ?? null;
        // The bill is in the booking zone's currency.
        const [existingBilling, { currencyCode, currencySymbol }] = await Promise.all([
            billingDetails.findOne({ where: { bookingId } }),
            zoneCurrency(bookingZoneId),
        ]);
        const resolved = await this.resolveInvoiceDiscount({
            bookingId,
            zoneId: bookingZoneId,
            paymentType: bookingRow.paymentType,
            servicesSubtotal,
            storedDiscount: existingBilling?.discount,
            settlePaid: known.settlePaidDiscounts === true,
            summaryInput: {
                laundrySubtotal: servicesSubtotal,
                serviceFee: parsedServiceCharge,
                minimumOrderPayment: parsedZoneMinimum,
                driverTip: tipAmount,
                prepaidDriverTip: existingBilling?.prepaidTipAmount,
                creditAtBooking: existingBilling?.creditAtBooking,
                currency: currencyCode,
                currencySymbol,
            },
        });
        const existingDiscount = resolved.discount;

        // Persist authoritative laundry discount onto billing when it changed.
        if (
            existingBilling &&
            parseFloat(existingBilling.discount || 0) !== existingDiscount
        ) {
            await billingDetails.update(
                { discount: existingDiscount },
                { where: { bookingId } }
            );
        }

        const paymentSummary = enrichPaymentSummary(
            buildPaymentSummaryForBooking(bookingRow.paymentType, {
                laundrySubtotal: servicesSubtotal,
                serviceFee: parsedServiceCharge,
                minimumOrderPayment: parsedZoneMinimum,
                driverTip: tipAmount,
                prepaidDriverTip: existingBilling?.prepaidTipAmount,
                creditAtBooking: existingBilling?.creditAtBooking,
                discount: existingDiscount,
                currency: currencyCode,
                currencySymbol,
                paidAfterBooking: existingBilling?.paidAfterBooking,
            }),
            {
                paymentType: bookingRow.paymentType,
                balancePaymentMethod: bookingRow.balancePaymentMethod,
                balanceCollectedVia: bookingRow.balanceCollectedVia,
                billingPaymentStatus: existingBilling?.paymentStatus,
                paymentConfirmed: Boolean(bookingRow.paymentConfirmed),
            }
        );

        // The customer's unpaid fees from earlier orders go on this bill: added to what is
        // left to pay only (never to the order total, discount or commission base), so every
        // charge path (card auto-charge, agent card charge, cash) collects them.
        await require("../outstandingFeeService").applyToPaymentSummary(paymentSummary, bookingId, {
            attach: true,
        });

        await attachInvoiceBill(paymentSummary, bookingId, {
            bookingStatusId: known.bookingStatusId,
            creditSpent: resolved.creditSpent,
        });

        const totalOrderAmount = paymentSummary.orderSummary.totalOrderAmount;
        const amountDueNow = paymentSummary.amountDueNow;

        const commissionBase = rampCommissionBase(
            resolveAgentCommissionBase(
                servicesSubtotal,
                parsedZoneMinimum,
                bookingRow.paymentType
            ),
            existingDiscount,
            terms.revenueRampStep
        );
        // Who pays the promotion discount: the shop's % (frozen when it accepted, else the
        // live setting) moves from its earning to the platform (utils/promotionFunding.js).
        const promoShopSharePercent = terms.promoShopSharePercent != null
            ? terms.promoShopSharePercent
            : await livePromoShopSharePercent();
        const commissionAmounts = applyPromotionFunding(
            calculateAgentCommissionAmounts(commissionBase, agentCommissionPercent, tipAmount),
            {
                promotionDiscount: resolved.promotionDiscount,
                shopSharePercent: promoShopSharePercent,
                revenueRampStep: terms.revenueRampStep,
                // A referral offer is always paid by the platform.
                platformOnlyDiscount: resolved.referralDiscount || 0,
            }
        );

        if (Number.isNaN(amountDueNow)) {
            throw new ValidationError("Calculated total is invalid. Please check your input values.");
        }

        return {
            servicesSubtotal,
            subTotal: totalOrderAmount,
            total: amountDueNow,
            paymentSummary,
            existingDiscount,
            promotionDiscount: resolved.promotionDiscount,
            creditUsed: resolved.creditUsed,
            promotions: resolved.promotions,
            agentCommissionPercent,
            finalAgentEarningAmount: commissionAmounts.agentEarning,
            finalZoneAdminCommissionAmount: commissionAmounts.platformCommissionAmount,
            promotionShopShare: commissionAmounts.promotionShopShare,
            promotionPlatformShare: commissionAmounts.promotionPlatformShare,
            promotionShopSharePercent: commissionAmounts.promotionShopSharePercent,
            parsedServiceCharge,
            parsedZoneMinimum,
        };
    }

    /**
     * Build paymentSummary for a booking (customer/agent invoice screens).
     * @param {number} bookingId
     * @param {{ servicesSubtotal?: number, bookingStatusId?: number }} [known] facts the
     *   caller already read in this request (see calculateInvoiceTotals)
     * @returns {Promise<object>} paymentSummary
     */
    async getPaymentSummaryForBooking(bookingId, known = {}) {
        const bookingRow = await booking.findByPk(bookingId, {
            attributes: [
                "id",
                "paymentType",
                "paymentConfirmed",
                "balancePaymentMethod",
                "balanceCollectedVia",
                ...RATE_SNAPSHOT_ATTRIBUTES,
            ],
            include: [
                {
                    model: zone,
                    attributes: ZONE_COMMERCIAL_ATTRIBUTES,
                },
                {
                    model: tip,
                    as: "tips",
                    attributes: ["id", "amount", "source", "paymentType", "paidAt", "createdAt"],
                    required: false,
                },
                {
                    model: billingDetails,
                    as: "billingDetail",
                    required: false,
                    attributes: [
                        "upfrontAmount",
                        "serviceCharge",
                        "discount",
                        "total",
                        "paymentStatus",
                        "prepaidTipAmount",
                    "creditAtBooking",
                    ],
                },
            ],
        });

        if (!bookingRow) {
            throw new NotFoundError("Booking not found");
        }

        const totals = await this.calculateInvoiceTotals(
            bookingRow,
            bookingId,
            undefined,
            undefined,
            known
        );

        return totals.paymentSummary;
    }

    /**
     * Save invoice as draft — no notifications, no status change, no email.
     */
    async saveInvoiceDraft(data) {
        const {
            agentId,
            bookingId,
            services = [],
            serviceCharge,
            zoneMinimumAmount,
        } = data;

        if (!bookingId) {
            throw new ValidationError("bookingId is required");
        }

        if (!Array.isArray(services)) {
            throw new ValidationError("services must be an array");
        }

        const { bookingRow } = await this.assertAgentBookingAccess(agentId, bookingId);

        this.assertInvoiceEditableBookingStatus(bookingRow);

        const isFinalized = bookingRow.invoiceStatus === "finalized";

        if (bookingRow.invoiceStatus === "draft") {
            throw new ValidationError(
                "Draft already exists for this booking. Use PATCH /agent/invoice/update-draft to update it."
            );
        }

        const { date: currentDate, time: currentTime } = await bookingWallClockNow(bookingId);

        const keptActiveIds = await this.syncInvoiceDraftServiceLines({
            bookingId,
            services,
            currentDate,
            currentTime,
        });

        const { totals, draftSavedAt, invoiceStatus } = await this.finalizeInvoiceDraftTotals({
            bookingId,
            serviceCharge,
            zoneMinimumAmount,
            preserveInvoiceStatus: isFinalized,
        });

        // If invoice is being re-edited after a failed OFD charge attempt, reset
        // the retry flag and payment gate so the new amount can be charged fresh.
        // This also prevents Stripe idempotency key conflicts (same key, new amount).
        if (
            bookingRow.ofdAutoRetryDone ||
            bookingRow.paymentDeliveryGate === 'waiting_admin'
        ) {
            await bookingRow.update({
                ofdAutoRetryDone: false,
                paymentDeliveryGate: null,
            });
        }

        return {
            bookingId,
            invoiceStatus,
            draftSavedAt,
            activeLineIds: keptActiveIds,
            servicesCount: keptActiveIds.length,
            servicesSubtotal: totals.servicesSubtotal,
            subTotal: totals.subTotal,
            total: totals.total,
            agentEarning: totals.finalAgentEarningAmount,
            agentCommissionPercent: totals.agentCommissionPercent,
            paymentSummary: totals.paymentSummary,
            promotionSummary: await bookingPromotionService.customerPromotionSummary(bookingId).catch(() => null),
        };
    }

    /**
     * Update existing invoice draft — sync lines by id, deactivate removed lines.
     */
    async updateInvoiceDraft(data) {
        const {
            agentId,
            bookingId,
            services = [],
            serviceCharge,
            zoneMinimumAmount,
        } = data;

        if (!bookingId) {
            throw new ValidationError("bookingId is required");
        }

        if (!Array.isArray(services)) {
            throw new ValidationError("services must be an array");
        }

        const { bookingRow } = await this.assertAgentBookingAccess(agentId, bookingId);

        this.assertInvoiceEditableBookingStatus(bookingRow);

        if (
            bookingRow.invoiceStatus !== "draft" &&
            bookingRow.invoiceStatus !== "finalized"
        ) {
            throw new ValidationError(
                "No draft found for this booking. Use POST /agent/invoice/save-draft first."
            );
        }

        const isFinalized = bookingRow.invoiceStatus === "finalized";

        const { date: currentDate, time: currentTime } = await bookingWallClockNow(bookingId);

        const keptActiveIds = await this.syncInvoiceDraftServiceLines({
            bookingId,
            services,
            currentDate,
            currentTime,
        });

        const finalized = await this.finalizeInvoiceDraftTotals({
            bookingId,
            serviceCharge,
            zoneMinimumAmount,
            preserveInvoiceStatus: isFinalized,
        });
        const { totals } = finalized;
        let { draftSavedAt, invoiceStatus } = finalized;

        // Every line removed from a draft: there is no draft any more. Back to
        // "none" so the customer app stops showing "On your invoice" and the
        // shop app no longer reopens the removed items. A finalized invoice
        // keeps its status.
        if (!isFinalized && keptActiveIds.length === 0) {
            await booking.update(
                { invoiceStatus: "none", invoiceDraftSavedAt: null },
                { where: { id: bookingId } }
            );
            invoiceStatus = "none";
            draftSavedAt = null;
        }

        // Reset OFD retry flag + payment gate if invoice edited after a failed charge.
        if (
            bookingRow.ofdAutoRetryDone ||
            bookingRow.paymentDeliveryGate === 'waiting_admin'
        ) {
            await bookingRow.update({
                ofdAutoRetryDone: false,
                paymentDeliveryGate: null,
            });
        }

        return {
            bookingId,
            invoiceStatus,
            draftSavedAt,
            activeLineIds: keptActiveIds,
            servicesCount: keptActiveIds.length,
            servicesSubtotal: totals.servicesSubtotal,
            subTotal: totals.subTotal,
            total: totals.total,
            paymentSummary: totals.paymentSummary,
            promotionSummary: await bookingPromotionService.customerPromotionSummary(bookingId).catch(() => null),
        };
    }

    /**
     * Get saved invoice draft for agent's booking.
     */
    async getInvoiceDraft(data) {
        const { agentId, bookingId } = data;

        if (!bookingId) {
            throw new ValidationError("bookingId is required");
        }

        const { bookingRow } = await this.assertAgentBookingAccess(agentId, bookingId);

        if (bookingRow.invoiceStatus !== "draft") {
            throw new NotFoundError("No draft found for this booking");
        }

        const draftBooking = await booking.findOne({
            where: { id: bookingId },
            include: this.buildInvoiceDraftIncludes(bookingId),
            attributes: { exclude: ["categoryId", "serviceId", "subCategoryId"] },
        });

        if (!draftBooking) {
            throw new NotFoundError("No draft found for this booking");
        }

        const bookingData = draftBooking.toJSON();
        const seenServiceIds = new Set();

        bookingData.customerSelectedServices = (bookingData.customerSelectedServices || [])
            .filter((item) => item.status !== false)
            .map((item) => {
                if (!item.service) return item;

                const serviceId = item.service.id;
                if (seenServiceIds.has(serviceId)) {
                    return {
                        ...item,
                        service: {
                            ...item.service,
                            servicePreferences: [],
                        },
                    };
                }

                seenServiceIds.add(serviceId);
                return item;
            });

        // The booking's repair rows, read once for the lines, the declared services and the
        // flat list (each helper reads them itself if this read fails, as before).
        const repairRows = await loadBookingRepairRows(bookingId).catch(() => undefined);
        bookingData.customerSelectedServices = await hydrateRepairItemsForBooking(
            dbModels,
            bookingId,
            bookingData.customerSelectedServices,
            { rows: repairRows }
        );
        bookingData.customerDeclaredServices =
            await getCustomerDeclaredServices(bookingId, { repairRows });
        bookingData.repairItems = await getBookingRepairItems(bookingId, { repairRows });

        const servicesSubtotal = await sumActiveBookingServicesSubtotal(bookingId);
        const billing = bookingData.billingDetail || {};
        const tipAmount = bookingTipAmountFromTips(bookingData.tips);

        // Authoritative laundry discount: reserved coupon + promotions (same as finalize).
        const draftZoneId = bookingData.zoneId ?? bookingData.zone?.id ?? null;
        // The bill is in the booking zone's currency.
        const { currencyCode: draftCurrency, currencySymbol: draftCurrencySymbol } =
            await zoneCurrency(draftZoneId);
        const draftSummaryInput = {
            laundrySubtotal: servicesSubtotal,
            serviceFee: parseFloat(billing.serviceCharge || 0),
            minimumOrderPayment: parseFloat(billing.upfrontAmount || 0),
            driverTip: tipAmount,
            prepaidDriverTip: billing.prepaidTipAmount,
            creditAtBooking: billing.creditAtBooking,
            currency: draftCurrency,
            currencySymbol: draftCurrencySymbol,
        };
        const resolvedDraft = await this.resolveInvoiceDiscount({
            bookingId,
            zoneId: draftZoneId,
            paymentType: bookingData.paymentType,
            servicesSubtotal,
            storedDiscount: billing.discount,
            summaryInput: draftSummaryInput,
        });
        const resolvedDiscount = resolvedDraft.discount;
        if (parseFloat(billing.discount || 0) !== resolvedDiscount) {
            await billingDetails.update(
                { discount: resolvedDiscount },
                { where: { bookingId } }
            );
            if (bookingData.billingDetail) {
                bookingData.billingDetail.discount = resolvedDiscount;
            }
        }

        let couponInfo = null;
        try {
            const { couponRedemption, coupon: couponModel } = require("../../models");
            const redemption = await couponRedemption.findOne({
                where: { bookingId },
                include: [
                    {
                        model: couponModel,
                        as: "coupon",
                        attributes: ["id", "code", "discountType", "discountValue"],
                        required: false,
                    },
                ],
            });
            if (redemption?.coupon) {
                couponInfo = {
                    code: redemption.coupon.code,
                    discountType: redemption.coupon.discountType,
                    discountValue: redemption.coupon.discountValue,
                    discountAmt: resolvedDraft.legacyDiscount,
                };
            }
        } catch (_) {
            /* non-fatal */
        }

        const paymentSummary = await attachInvoiceBill(
            buildPaymentSummaryForBooking(bookingData.paymentType, {
                ...draftSummaryInput,
                discount: resolvedDiscount,
            }),
            bookingId,
            { bookingStatusId: bookingData.bookingStatusId, creditSpent: resolvedDraft.creditSpent }
        );

        return {
            bookingId,
            invoiceStatus: bookingData.invoiceStatus,
            draftSavedAt: bookingData.invoiceDraftSavedAt,
            invoiceDetails: bookingData,
            servicesSubtotal,
            subTotal: bookingData.subTotal,
            total: bookingData.orderAmount,
            paymentSummary,
            coupon: couponInfo,
            promotions: resolvedDraft.promotions,
            creditUsed: resolvedDraft.creditUsed,
            promotionSummary: await bookingPromotionService.customerPromotionSummary(bookingId).catch(() => null),
            extraTip: summarizeTips(bookingData.tips || []),
        };
    }

    /**
     * Get Invoice Detail Tab
     * @param {number} agentId - Agent ID
     * @returns {Object} Invoice details data
     */
    async invoiceDetailTab(agentId) {
        const addressFound = await addressDb.findOne({
            where: { userId: agentId },
        });

        if (!addressFound) {
            throw new NotFoundError("Address not found for agent");
        }

        const results = {};

        results.All = await booking.findAll({
            where: {
                laundryShopId: addressFound.id,
                bookingStatusId: INVOICE_STAGE_STATUS_ID,
            },
            attributes: [
                "id",
                "ordertrackId",
                "collectionTimeFrom",
                "collectiontimeTo",
                "collectionDate",
                "deliveryTimeFrom",
                "deliveryTimeTo",
                "deliveryDate",
                "driverInstructionOptions",
                "driverInstructionOptions1",
                "bookingStatusId",
                "invoiceStatus",
                "invoiceDraftSavedAt",
                "createdAt",
            ],
            include: [
                {
                    model: bookingStatus,
                    attributes: ["id", "title", "description"],
                },
                {
                    model: addressDb,
                    as: "laundryShop",
                    attributes: [
                        "streetAddress",
                        "district",
                        "province",
                        "addressType",
                        "lat",
                        "lng",
                        "postalcode",
                    ],
                    include: [
                        { model: countries, attributes: ["id", "name", "shortName"] },
                        { model: cities, attributes: ["id", "name"] },
                    ],
                },
                {
                    model: users,
                    as: "customer",
                    attributes: ["firstName", "lastName", "email", "phoneNum", "image"],
                },
            ],
        });

        if (Array.isArray(results.All)) {
            results.All = results.All.map((row) => {
                const plain = row.toJSON ? row.toJSON() : row;
                if (plain.customer) {
                    plain.customer = redactCustomerPhone(plain.customer);
                }
                return plain;
            });
        }

        return { results };
    }
}

module.exports = new AgentInvoiceManagementService();
