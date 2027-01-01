require("dotenv").config();
const {
    users,
    booking,
    addressDb,
    countries,
    cities,
    bookingStatus,
    customerSelectedService,
    customerSelectedServiceAddOn,
    addOnServices,
    billingDetails,
    tip,
    categories,
    subCategories,
    service,
    proofOfDeliveries,
    OnHoldConfirmation,
    bookingHistory,
    bookingPreference,
    bookingRefund,
} = require('../../models');
const dbModels = require('../../models');
const {
    buildRepairItemsInclude,
    hydrateRepairItemsForBooking,
} = require('../../utils/repairBookingInclude');
const moment = require('moment');
const { historyOrderFigures } = require('../../utils/historyOrderFigures');
const { Op, fn, col, literal } = require('sequelize');
const {
    UnauthorizedError,
    NotFoundError,
    ConflictError,
    ValidationError
} = require('../../middlewares/universalErrorHandler');
const { confirmAndCapturePayment } = require('../../controllers/stripe');
const { sendEvent } = require('../../socket_io');
const {
    assertBookingNotCancelledForAgent,
} = require('../../utils/assertBookingNotCancelledForAgent');
const { getActiveBookingCutoff } = require('../../utils/bookingTimeZone');
const invoiceManagementService = require('./invoiceManagementService');
const {
    ensureCustomerDeclaredSnapshot,
} = require('./customerDeclaredServicesService');
const { buildCollectPaymentFlags, normalizePaymentType } = require('../../utils/invoicePaymentSummary');
const { redactCustomerPhone } = require('../../utils/maskPhone');
const {
    hideShopFinanceOnBooking,
} = require('../../utils/fieldDriverPrivacy');
const { summarizeTips } = require('../../utils/bookingTips');
const {
    STAFF_HISTORY_COLUMNS,
    CANCELLED_STATUS,
    classifyStaffHistory,
    staffHistoryMatches,
} = require('../../utils/staffHistoryLegs');
const { netAgentEarning } = require('../../utils/agentEarningNet');
const { forShopOrders } = require('../payments/stripeFeeShopShare');
const { isRepricedRefund } = require('../../utils/refundKinds');
const { paidOrderTotal } = require('../../utils/keptMinimum');
const { REFUNDED } = require('../../constants/bookingStatusIds');
const {
    getCommissionLedgerByBookingIds,
} = require('./agentWalletService');

const ORDER_HISTORY_STATUSES = ['all', 'active', 'completed', 'cancelled', 'on_hold', 'delivery_failed', 'pickup_failed'];
const COMPLETED_STATUS_IDS = [17, REFUNDED];
const CANCELLED_STATUS_IDS = [19];
const ON_HOLD_STATUS_IDS = [18, 22, 24];
const ACTIVE_EXCLUDED_STATUS_IDS = [17, 19, REFUNDED];
const DELIVERY_FAILED_STATUS_ID = 15;
const AWAITING_COLLECTION_STATUS_ID = 3;
const HISTORY_PICKUP_LIVE_STATUSES = [3, 4, 5, 6, 7];
/** Delivery-only staff see history only after facility complete. */
const HISTORY_DELIVERY_VISIBLE_STATUSES = [12, 13, 14, 15, 16, 17, REFUNDED];

/**
 * Agent Order Management Service
 * Handles all agent order related business logic
 */
class AgentOrderManagementService {

    /**
     * Field-driver history: pickup jobs while collecting / after they completed pickup;
     * delivery jobs only once the order is ready to send (or they completed delivery).
     */
    _staffOrderHistoryScope(staffUserId) {
        return {
            [Op.or]: [
                {
                    driverId: staffUserId,
                    bookingStatusId: { [Op.in]: HISTORY_PICKUP_LIVE_STATUSES },
                },
                { pickupCompletedByUserId: staffUserId },
                // Pickups done before the completion stamp existed.
                {
                    driverId: staffUserId,
                    pickupCompletedByUserId: null,
                    bookingStatusId: { [Op.gt]: 7, [Op.ne]: CANCELLED_STATUS },
                },
                // Their pickup job that was cancelled.
                { driverId: staffUserId, bookingStatusId: CANCELLED_STATUS },
                {
                    deliveryDriverId: staffUserId,
                    bookingStatusId: { [Op.in]: HISTORY_DELIVERY_VISIBLE_STATUSES },
                },
                { deliveryCompletedByUserId: staffUserId },
                // A failed attempt hands the job back to the shop, but the driver
                // still sees the order they tried (booking_attempts keeps who went).
                {
                    id: {
                        [Op.in]: literal(
                            `(SELECT ba.bookingId FROM booking_attempts ba WHERE ba.driverId = ${Number(staffUserId)} AND ba.status = 'failed')`
                        ),
                    },
                },
            ],
        };
    }

    _redactHistoryForFieldDriver(plain, staffUserId, { canAccessInvoice } = {}) {
        const sid = Number(staffUserId);
        const statusId = Number(plain.bookingStatusId || 0);
        const pickupMine =
            Number(plain.driverId) === sid ||
            Number(plain.pickupCompletedByUserId) === sid;
        const deliveryMine =
            Number(plain.deliveryDriverId) === sid ||
            Number(plain.deliveryCompletedByUserId) === sid;

        if (deliveryMine && !pickupMine) {
            plain.driver = null;
            plain.pickupCompletedBy = null;
            plain.pickupStaffName = null;
            plain.pickupCompletedByName = null;
        }

        if (canAccessInvoice) return plain;

        plain.customerSelectedServices = [];
        if (statusId < 12) {
            plain.billingDetail = null;
            plain.paymentSummary = null;
            plain.orderAmount = 0;
            plain.subTotal = 0;
            plain.invoiceStatus = null;
            plain.invoiceDraftSavedAt = null;
        }
        return plain;
    }

    _getOrderHistoryIncludes() {
        return [
            {
                model: bookingStatus,
                attributes: ['id', 'title', 'description'],
            },
            {
                model: addressDb,
                as: 'pickupAddress',
                attributes: [
                    'id',
                    'title',
                    'streetAddress',
                    'district',
                    'province',
                    'addressType',
                    'lat',
                    'lng',
                    'postalcode',
                ],
                include: [
                    {
                        model: countries,
                        attributes: ['id', 'name', 'shortName'],
                    },
                    {
                        model: cities,
                        attributes: ['id', 'name'],
                    },
                ],
            },
            {
                model: addressDb,
                as: 'dropOffAddress',
                attributes: [
                    'id',
                    'title',
                    'streetAddress',
                    'district',
                    'province',
                    'addressType',
                    'lat',
                    'lng',
                    'postalcode',
                ],
                include: [
                    {
                        model: countries,
                        attributes: ['id', 'name', 'shortName'],
                    },
                    {
                        model: cities,
                        attributes: ['id', 'name'],
                    },
                ],
            },
            {
                model: users,
                as: 'customer',
                attributes: ['id', 'firstName', 'lastName', 'email', 'phoneNum', 'image'],
            },
            {
                model: users,
                as: 'driver',
                required: false,
                attributes: ['id', 'firstName', 'lastName', 'image'],
            },
            {
                model: users,
                as: 'deliveryDriver',
                required: false,
                attributes: ['id', 'firstName', 'lastName', 'image'],
            },
            {
                model: users,
                as: 'pickupCompletedBy',
                required: false,
                attributes: ['id', 'firstName', 'lastName', 'image'],
            },
            {
                model: users,
                as: 'deliveryCompletedBy',
                required: false,
                attributes: ['id', 'firstName', 'lastName', 'image'],
            },
            {
                model: billingDetails,
                as: 'billingDetail',
                required: false,
                attributes: [
                    'upfrontAmount',
                    'serviceCharge',
                    'categoryCharge',
                    'discount',
                    'total',
                    'agentEarning',
                    'paymentStatus',
                ],
            },
            {
                model: tip,
                as: 'tips',
                required: false,
                attributes: ['id', 'amount', 'source', 'paymentType', 'paidAt', 'createdAt'],
            },
            {
                model: customerSelectedService,
                required: false,
                where: { status: true },
                attributes: [
                    'id',
                    'serviceId',
                    'categoryId',
                    'subCategoryId',
                    'categoryPrice',
                    'items',
                    'bags',
                    'serviceInstruction',
                    'status',
                ],
                include: [
                    {
                        model: service,
                        required: false,
                        attributes: ['id', 'name'],
                    },
                    {
                        model: categories,
                        required: false,
                        attributes: ['id', 'name'],
                    },
                    {
                        model: subCategories,
                        required: false,
                        attributes: ['id', 'name', 'price'],
                    },
                    {
                        model: customerSelectedServiceAddOn,
                        as: 'addOns',
                        required: false,
                        attributes: ['id', 'addOnServiceId', 'price', 'items', 'pieces'],
                        include: [
                            {
                                model: addOnServices,
                                as: 'addOnService',
                                required: false,
                                attributes: ['id', 'name', 'price'],
                            },
                        ],
                    },
                    buildRepairItemsInclude(dbModels, { separate: true }),
                ].filter(Boolean),
            },
        ];
    }

    /**
     * Overwrite billed agentEarning with wallet net and flag full refunds so
     * order history cannot keep showing a clawed-back commission as "Earn £".
     */
    async _attachNetAgentEarnings(orders) {
        const list = Array.isArray(orders) ? orders : [];
        const ids = list.map((o) => Number(o.id)).filter((id) => id > 0);
        if (!ids.length) return list;

        const [ledger, cardFees, refundRows] = await Promise.all([
            getCommissionLedgerByBookingIds(ids),
            forShopOrders(ids).catch((err) => {
                console.warn('[order history] card fees unavailable:', err.message);
                return new Map();
            }),
            bookingRefund.findAll({
                where: {
                    bookingId: { [Op.in]: ids },
                    status: { [Op.in]: ['succeeded', 'partial_failed'] },
                },
                attributes: ['bookingId', 'mode', 'idempotencyKey'],
                raw: true,
            }),
        ]);

        const refundByBooking = new Map();
        for (const row of refundRows) {
            const bookingId = Number(row.bookingId);
            const prev = refundByBooking.get(bookingId) || {
                full: false,
                any: false,
            };
            prev.any = true;
            if (row.mode === 'full') prev.full = true;
            // Overpayment given back after on-hold pieces came off the bill.
            if (isRepricedRefund(row)) prev.repriced = true;
            refundByBooking.set(bookingId, prev);
        }

        return list.map((order) => {
            const bookingId = Number(order.id);
            const flags = refundByBooking.get(bookingId) || {
                full: false,
                any: false,
            };
            const led = ledger.get(bookingId) || { credited: 0, clawed: 0 };
            const financeHidden =
                order.billingDetail &&
                order.billingDetail.agentEarning == null &&
                (order.billingDetail.total == null ||
                    order.billingDetail.total === '');
            const net = financeHidden
                ? 0
                : netAgentEarning({
                      billed: order.billingDetail?.agentEarning,
                      credited: led.credited,
                      clawed: led.clawed,
                  });
            const ledgerFullyReversed =
                led.credited > 0.009 && led.clawed + 0.009 >= led.credited;
            const isFullyRefunded =
                Number(order.bookingStatusId) === REFUNDED ||
                flags.full ||
                ledgerFullyReversed;
            const earning = financeHidden
                ? null
                : isFullyRefunded
                  ? 0
                  : net;

            // Paid orders list what the customer paid: kept minimum included, and not the
            // £0 balance stored after on-hold pieces were returned uncleaned.
            const fixedTotal =
                order.billingDetail && !financeHidden && !isFullyRefunded &&
                !(Number(order.bookingStatusId) === CANCELLED_STATUS && !(Number(order.billingDetail.total) > 0))
                    ? paidOrderTotal({
                          ...order.billingDetail,
                          paymentType: order.paymentType,
                          orderAmount: order.orderAmount,
                          repriced: Boolean(flags.repriced),
                      })
                    : null;
            const billingDetail =
                order.billingDetail && !financeHidden
                    ? {
                          ...order.billingDetail,
                          agentEarning: earning,
                          ...(fixedTotal != null ? { total: fixedTotal.toFixed(2) } : {}),
                      }
                    : order.billingDetail;

            let bookingStatus = order.bookingStatus;
            if (isFullyRefunded) {
                bookingStatus = bookingStatus
                    ? { ...bookingStatus, title: 'Fully Refunded' }
                    : { id: REFUNDED, title: 'Fully Refunded' };
            }

            return {
                ...order,
                billingDetail,
                bookingStatus,
                agentEarning: earning,
                // Stripe's fee on each card payment and what the shop was charged of it.
                cardFees: financeHidden ? null : cardFees.get(bookingId) || null,
                isFullyRefunded,
                isPartiallyRefunded: flags.any && !isFullyRefunded,
                // New-shop ramp order number: 1 = 100% admin, 2 = 50/50, 3 = 100% shop.
                revenueRampStep: [1, 2, 3].includes(Number(order.revenueRampStep))
                    ? Number(order.revenueRampStep)
                    : null,
            };
        });
    }

    _buildOrderHistoryStatusWhere(status) {
        switch (status) {
            case 'active':
                return { bookingStatusId: { [Op.notIn]: ACTIVE_EXCLUDED_STATUS_IDS } };
            case 'completed':
                return { bookingStatusId: { [Op.in]: COMPLETED_STATUS_IDS } };
            case 'cancelled':
                return { bookingStatusId: { [Op.in]: CANCELLED_STATUS_IDS } };
            case 'on_hold':
                return { bookingStatusId: { [Op.in]: ON_HOLD_STATUS_IDS } };
            case 'delivery_failed':
                return { bookingStatusId: DELIVERY_FAILED_STATUS_ID };
            case 'pickup_failed':
                return {
                    bookingStatusId: AWAITING_COLLECTION_STATUS_ID,
                    pickupRescheduleRequired: true,
                };
            case 'all':
            default:
                return { bookingStatusId: { [Op.ne]: 1 } };
        }
    }

    /**
     * The same test as _buildOrderHistoryStatusWhere(status), on one booking's
     * status id and pickupRescheduleRequired (SQL: NULL matches nothing).
     */
    _orderHistoryStatusMatches(status, bookingStatusId, pickupRescheduleRequired) {
        if (bookingStatusId == null) return false;
        const id = Number(bookingStatusId);
        switch (status) {
            case 'active':
                return !ACTIVE_EXCLUDED_STATUS_IDS.includes(id);
            case 'completed':
                return COMPLETED_STATUS_IDS.includes(id);
            case 'cancelled':
                return CANCELLED_STATUS_IDS.includes(id);
            case 'on_hold':
                return ON_HOLD_STATUS_IDS.includes(id);
            case 'delivery_failed':
                return id === DELIVERY_FAILED_STATUS_ID;
            case 'pickup_failed':
                return (
                    id === AWAITING_COLLECTION_STATUS_ID &&
                    pickupRescheduleRequired != null &&
                    Number(pickupRescheduleRequired) === 1
                );
            case 'all':
            default:
                return id !== 1;
        }
    }

    /**
     * Bookings per history filter for one shop scope, from ONE grouped query (it was a
     * count query per filter).
     */
    async _countOrderHistoryByStatus(shopBaseWhere, statuses) {
        const groups = await booking.findAll({
            where: shopBaseWhere,
            attributes: [
                'bookingStatusId',
                'pickupRescheduleRequired',
                [fn('COUNT', col('id')), 'bookingCount'],
            ],
            group: ['bookingStatusId', 'pickupRescheduleRequired'],
            raw: true,
        });
        const counts = {};
        for (const status of statuses) {
            counts[status] = groups.reduce(
                (n, g) =>
                    this._orderHistoryStatusMatches(
                        status,
                        g.bookingStatusId,
                        g.pickupRescheduleRequired
                    )
                        ? n + Number(g.bookingCount)
                        : n,
                0
            );
        }
        return counts;
    }

    /** Bags the driver counted at collection, per booking (Map). MAX: older proofs repeat the count on every photo. */
    async _countedBags(bookingIds) {
        if (!bookingIds.length) return new Map();
        try {
            const rows = await proofOfDeliveries.findAll({
                where: { bookingId: { [Op.in]: bookingIds }, deliveryType: 'pickUp' },
                attributes: ['bookingId', [fn('MAX', col('noOfBags')), 'bags']],
                group: ['bookingId'],
                raw: true,
            });
            return new Map(rows.map((r) => [Number(r.bookingId), Number(r.bags) || 0]));
        } catch (err) {
            console.warn('[getOrderHistory] counted bags skipped:', err.message);
            return new Map();
        }
    }

    /** Cancelled orders say what happened to the money: fee kept, paid, refunded. */
    async _attachCancelledBills(orders) {
        const cancelled = orders.filter((o) => Number(o.bookingStatusId) === CANCELLED_STATUS);
        for (let i = 0; i < cancelled.length; i += 5) {
            await Promise.all(cancelled.slice(i, i + 5).map(async (order) => {
                try {
                    const summary = await invoiceManagementService.getPaymentSummaryForBooking(order.id);
                    if (summary?.bill?.cancelled) {
                        order.paymentSummary = { paymentType: order.paymentType, bill: summary.bill };
                    }
                } catch (err) {
                    console.warn(`[getOrderHistory] bill of cancelled booking ${order.id} skipped:`, err.message);
                }
            }));
        }
    }

    async _enrichOrderHistoryItem(orderPlain) {
        const paymentSummary =
            await invoiceManagementService.getPaymentSummaryForBooking(orderPlain.id);
        const servicesSubtotal =
            paymentSummary.laundrySubtotal ??
            paymentSummary.orderSummary?.laundrySubtotal ??
            0;

        // Compute a display-level status override for cases where bookingStatusId alone
        // is not descriptive enough (e.g. status 3 = Awaiting Collection, but after a
        // failed pickup attempt it should surface as "Pickup Failed").
        const isPickupFailed =
            orderPlain.bookingStatusId === AWAITING_COLLECTION_STATUS_ID &&
            Boolean(orderPlain.pickupRescheduleRequired);

        const displayStatus = isPickupFailed
            ? { id: 3, title: 'Pickup Failed', description: 'A pickup attempt was unsuccessful' }
            : orderPlain.bookingStatus || null;

        const enriched = {
            ...orderPlain,
            servicesSubtotal,
            paymentSummary,
            displayStatus,
            agentEarning:
                orderPlain.billingDetail?.agentEarning != null
                    ? parseFloat(orderPlain.billingDetail.agentEarning)
                    : null,
            isFullyRefunded:
                Number(orderPlain.bookingStatusId) === REFUNDED ||
                Boolean(orderPlain.isFullyRefunded),
        };

        if (enriched.customer) {
            enriched.customer = redactCustomerPhone(enriched.customer);
        }

        enriched.customerSelectedServices = await hydrateRepairItemsForBooking(
            dbModels,
            orderPlain.id,
            Array.isArray(orderPlain.customerSelectedServices)
                ? orderPlain.customerSelectedServices
                : []
        );

        const paymentFlags = buildCollectPaymentFlags({
            paymentType: orderPlain.paymentType,
            paymentConfirmed: Boolean(orderPlain.paymentConfirmed),
            amountDueNow: paymentSummary?.amountDueNow,
            balancePaymentMethod: orderPlain.balancePaymentMethod,
            balanceCollectedVia: orderPlain.balanceCollectedVia,
            billingPaymentStatus:
                orderPlain.billingDetail?.paymentStatus ||
                paymentSummary?.billingPaymentStatus ||
                "Pending",
            bookingStatusId: orderPlain.bookingStatusId,
        });
        Object.assign(enriched, paymentFlags);

        const hasInvoiceTotals =
            orderPlain.invoiceStatus === 'finalized' ||
            orderPlain.invoiceStatus === 'draft' ||
            servicesSubtotal > 0;

        if (hasInvoiceTotals) {
            const fullOrderTotal = paymentSummary.orderSummary.totalOrderAmount;
            enriched.subTotal = fullOrderTotal;
            enriched.orderAmount = fullOrderTotal;
            if (enriched.billingDetail) {
                enriched.billingDetail = {
                    ...enriched.billingDetail,
                    total: fullOrderTotal,
                    balanceDue: paymentSummary.amountDueNow,
                };
            }
        }

        return enriched;
    }

    /**
     * Agent order history with tab filters and pagination
     * @param {number} agentId
     * @param {{
     *   status?: string,
     *   page?: number,
     *   limit?: number,
     *   startDate?: string,
     *   endDate?: string,
     *   staffUserId?: number,
     *   canAccessInvoice?: boolean,
     * }} options
     */
    async getOrderHistory(agentId, options = {}) {
        const status = (options.status || 'all').toLowerCase();
        const page = Math.max(parseInt(options.page, 10) || 1, 1);
        const limit = Math.min(Math.max(parseInt(options.limit, 10) || 20, 1), 100);
        const offset = (page - 1) * limit;
        const staffUserId =
            options.staffUserId != null && options.staffUserId !== ''
                ? Number(options.staffUserId)
                : null;

        if (!ORDER_HISTORY_STATUSES.includes(status)) {
            throw new ValidationError(
                'Invalid status. Allowed: all, active, completed, cancelled, on_hold, delivery_failed, pickup_failed'
            );
        }

        const addressFound = await addressDb.findOne({
            where: {
                userId: agentId,
                addressType: 'LaundaryShopAddress',
            },
        });

        if (!addressFound) {
            throw new NotFoundError('Address not found for agent');
        }

        const shopBaseWhere = { laundryShopId: addressFound.id };

        if (options.startDate || options.endDate) {
            const range = {};
            if (options.startDate) {
                const start = new Date(options.startDate);
                if (!Number.isNaN(start.getTime())) range[Op.gte] = start;
            }
            if (options.endDate) {
                const end = new Date(options.endDate);
                if (!Number.isNaN(end.getTime())) {
                    end.setHours(23, 59, 59, 999);
                    range[Op.lte] = end;
                }
            }
            // Op.gte / Op.lte are Symbol keys: Object.keys() never sees them.
            if (Object.getOwnPropertySymbols(range).length) {
                shopBaseWhere.createdAt = range;
            }
        }

        if (staffUserId && !Number.isNaN(staffUserId)) {
            Object.assign(shopBaseWhere, this._staffOrderHistoryScope(staffUserId));
        }

        const statusWhere = this._buildOrderHistoryStatusWhere(status);
        const listWhere = { ...shopBaseWhere, ...statusWhere };

        const historyAttributes = [
            'id',
            'orderTrackId',
            'bookingStatusId',
            'invoiceStatus',
            'invoiceDraftSavedAt',
            'orderAmount',
            'subTotal',
            'totalItems',
            'totalBags',
            'sameBagForAllServices',
            'noOfBags',
            'paymentType',
            'paymentConfirmed',
            'balancePaymentMethod',
            'balanceCollectedVia',
            'collectionDate',
            'collectionTimeFrom',
            'collectionTimeTo',
            'deliveryDate',
            'deliveryTimeFrom',
            'deliveryTimeTo',
            'driverInstructionOptions',
            'driverInstructionOptions1',
            'driverInstruction',
            'pickupAttemptCount',
            'pickupRescheduleRequired',
            'deliveryAttemptCount',
            'driverId',
            'deliveryDriverId',
            'pickupCompletedByUserId',
            'pickupCompletedAt',
            'deliveryCompletedByUserId',
            'deliveryCompletedAt',
            'createdAt',
            'updatedAt',
            'revenueRampStep',
        ];

        const isStaff = Boolean(staffUserId) && !Number.isNaN(staffUserId);
        let statusCounts;
        let orders;
        /** bookingId → the driver's own view of the order (staff only). */
        const staffViews = new Map();
        if (isStaff) {
            // A driver's tabs and status follow their OWN pickup / delivery,
            // not the whole order: judge light rows first, then load one page.
            const lightRows = await booking.findAll({
                where: shopBaseWhere,
                attributes: STAFF_HISTORY_COLUMNS,
                order: [['id', 'DESC']],
                raw: true,
            });
            const failedByBooking = new Map();
            if (lightRows.length) {
                const failed = await dbModels.bookingAttempt.findAll({
                    where: { driverId: staffUserId, status: 'failed', bookingId: { [Op.in]: lightRows.map((r) => r.id) } },
                    attributes: ['bookingId', 'attemptType', 'failedAt'],
                    raw: true,
                });
                for (const a of failed) {
                    const id = Number(a.bookingId);
                    failedByBooking.set(id, [...(failedByBooking.get(id) || []), a]);
                }
            }
            statusCounts = Object.fromEntries(ORDER_HISTORY_STATUSES.map((s) => [s, 0]));
            const matching = [];
            for (const row of lightRows) {
                const view = classifyStaffHistory(row, staffUserId, failedByBooking.get(Number(row.id)));
                if (!view) continue;
                staffViews.set(Number(row.id), view);
                for (const s of ORDER_HISTORY_STATUSES) {
                    if (staffHistoryMatches(view, s)) statusCounts[s] += 1;
                }
                if (staffHistoryMatches(view, status)) matching.push(Number(row.id));
            }
            const pageIds = matching.slice(offset, offset + limit);
            orders = pageIds.length
                ? await booking.findAll({
                    where: { id: { [Op.in]: pageIds } },
                    order: [['id', 'DESC']],
                    attributes: historyAttributes,
                    include: this._getOrderHistoryIncludes(),
                })
                : [];
        } else {
            [statusCounts, orders] = await Promise.all([
                this._countOrderHistoryByStatus(shopBaseWhere, ORDER_HISTORY_STATUSES),
                booking.findAll({
                    where: listWhere,
                    order: [['id', 'DESC']],
                    limit,
                    offset,
                    attributes: historyAttributes,
                    include: this._getOrderHistoryIncludes(),
                }),
            ]);
        }
        // listWhere is shopBaseWhere + this status's filter.
        const total = statusCounts[status];
        const allCount = statusCounts.all;
        const activeCount = statusCounts.active;
        const completedCount = statusCounts.completed;
        const cancelledCount = statusCounts.cancelled;
        const onHoldCount = statusCounts.on_hold;
        const deliveryFailedCount = statusCounts.delivery_failed;
        const pickupFailedCount = statusCounts.pickup_failed;

        const totalPages = total > 0 ? Math.ceil(total / limit) : 0;

        const actor = [...staffViews.values()].some((v) => v.legs.some((l) => l.state === 'failed'))
            ? await users.findByPk(staffUserId, { attributes: ['id', 'firstName', 'lastName', 'image'], raw: true })
            : null;
        const countedBags = await this._countedBags(orders.map((o) => o.id));
        const mappedOrders = orders.map((row) => {
            const plain = row.get ? row.get({ plain: true }) : row;
            Object.assign(plain, historyOrderFigures(plain, countedBags.get(Number(plain.id))));
            // The job they tried went back to the shop. In their own history the leg still names
            // them (installed apps only list orders that do).
            for (const { leg, state } of staffViews.get(Number(plain.id))?.legs || []) {
                if (state !== 'failed') continue;
                if (leg === 'pickup') Object.assign(plain, { driverId: staffUserId, driver: actor });
                else Object.assign(plain, { deliveryDriverId: staffUserId, deliveryDriver: actor });
            }
            const staffName = (u) => {
                if (!u) return null;
                const n = [u.firstName, u.lastName].filter(Boolean).join(' ').trim();
                return n || null;
            };
            plain.pickupStaffName =
                staffName(plain.pickupCompletedBy) || staffName(plain.driver);
            plain.deliveryStaffName =
                staffName(plain.deliveryCompletedBy) ||
                staffName(plain.deliveryDriver);
            plain.pickupCompletedByName = staffName(plain.pickupCompletedBy);
            plain.deliveryCompletedByName = staffName(plain.deliveryCompletedBy);
            if (isStaff) {
                this._redactHistoryForFieldDriver(plain, staffUserId, {
                    canAccessInvoice: options.canAccessInvoice === true,
                });
                plain.staffHistory = staffViews.get(Number(plain.id)) || null;
            }
            if (options.canAccessInvoice === true) {
                if (plain.customer) {
                    plain.customer = redactCustomerPhone(plain.customer);
                }
            } else {
                hideShopFinanceOnBooking(plain, {});
            }
            return plain;
        });

        // Attach customer shop reviews (when given) for agent history / detail.
        let reviewByBookingId = {};
        try {
            const shopReviewService = require('../Customer/shopReviewService');
            reviewByBookingId = await shopReviewService.getReviewsByBookingIds(
                mappedOrders.map((o) => o.id)
            );
        } catch (err) {
            console.warn('[getOrderHistory] shopReview attach failed:', err.message);
        }

        const ordersWithReviews = mappedOrders.map((plain) => ({
            ...plain,
            shopReview: reviewByBookingId[plain.id] || null,
            extraTip: summarizeTips(plain.tips || []),
        }));

        const ordersWithNet = await this._attachNetAgentEarnings(ordersWithReviews);
        if (options.canAccessInvoice === true) await this._attachCancelledBills(ordersWithNet);

        return {
            filter: status,
            staffScoped: Boolean(staffUserId),
            pagination: {
                page,
                limit,
                total,
                totalPages,
                hasNextPage: page < totalPages,
                hasPrevPage: page > 1,
            },
            counts: {
                all: allCount,
                active: activeCount,
                completed: completedCount,
                cancelled: cancelledCount,
                on_hold: onHoldCount,
                delivery_failed: deliveryFailedCount,
                pickup_failed: pickupFailedCount,
            },
            orders: ordersWithNet,
        };
    }

    /**
     * Get Booking Home - Get available bookings for agent
     * @param {number} agentId - Agent ID
     * @returns {Object} Available bookings data
     */
    async getBookingHome(agentId) {
        const userData = await users.findOne({
            where: {
                id: agentId,
            },
            include: [
                {
                    model: addressDb,
                    attributes: [
                        "id",
                        "streetAddress",
                        "zoneId",
                        "lat",
                        "lng",
                        "addressType",
                    ],
                },
            ],
        });

        if (!userData || !userData.addressDb) {
            throw new NotFoundError("Agent address not found");
        }

        let agentZone = userData.addressDb.zoneId;
        const expireCutoff = getActiveBookingCutoff();
        const twentyFourHoursAgo = new Date(Date.now() - 24 * 60 * 60 * 1000);
        const createdAtCutoff =
            expireCutoff > twentyFourHoursAgo ? expireCutoff : twentyFourHoursAgo;

        console.log(
            "[getBookingHome] zone:",
            agentZone,
            "createdAt >=",
            createdAtCutoff.toISOString()
        );

        const bookingData = await booking.findAll({
            where: {
                laundryShopId: null,
                bookingStatusId: 1,
                zoneId: agentZone,
                createdAt: {
                    [Op.gte]: createdAtCutoff,
                },
            },
            include: [
                {
                    model: addressDb,
                    as: "pickupAddress",
                    attributes: ["id", "streetAddress", "district", "province", "postalcode", "lat", "lng", "addressType"],
                    include: [
                        {
                            model: countries,
                            attributes: ['id', 'name', 'shortName']
                        },
                        {
                            model: cities,
                            attributes: ['id', 'name']
                        }
                    ]
                },
                {
                    model: users,
                    as: "customer",
                    attributes: ["id", "firstName", "lastName", "email", "phoneNum", "image"],
                    include: [
                        {
                            model: countries,
                            attributes: ["id", "name", "shortName"],
                        },
                        {
                            model: cities,
                            attributes: ["id", "name"],
                        },
                    ],
                },
                {
                    model: bookingStatus,
                    attributes: ["id", "name"],
                }
            ],
            order: [['createdAt', 'DESC']]
        });

        const bookingDataPlain = bookingData.map((row) => {
            const plain = row.toJSON ? row.toJSON() : row;
            if (plain.customer) {
                plain.customer = redactCustomerPhone(plain.customer);
            }
            return plain;
        });

        return {
            bookingData: bookingDataPlain,
        };
    }

    /**
     * Get Agent Orders - Get accepted orders for agent
     * @param {number} agentId - Agent ID
     * @returns {Object} Agent orders data
     */
    async getAgentOrder(agentId) {
        const getShopAddress = await addressDb.findOne({
            where: {
                userId: agentId,
                addressType: "LaundaryShopAddress",
            },
        });

        if (!getShopAddress) {
            throw new NotFoundError("Shop address not found");
        }

        const getBooking = await booking.findAll({
            where: {
                bookingStatusId: 2,
                laundryShopId: getShopAddress.id,
            },
            include: [
                {
                    model: users,
                    as: "customer",
                    attributes: [
                        "id",
                        "firstName",
                        "lastName",
                        "email",
                        "phoneNum",
                        "image",
                    ],
                    include: [
                        {
                            model: countries,
                            attributes: ["id", "name", "shortName"],
                        },
                        {
                            model: cities,
                            attributes: ["id", "name"],
                        },
                    ],
                },
                {
                    model: addressDb,
                    as: "pickupAddress",
                    attributes: [
                        "id",
                        "title",
                        "streetAddress",
                        "province",
                        "district",
                        "postalcode",
                        "lat",
                        "lng",
                        "addressType",
                    ],
                    include: [
                        {
                            model: countries,
                            attributes: ["id", "name", "shortName"],
                        },
                        {
                            model: cities,
                            attributes: ["id", "name"],
                        },
                    ],
                },
                {
                    model: bookingStatus,
                    attributes: ["id", "name"],
                }
            ],
            order: [['createdAt', 'DESC']]
        });

        const getBookingPlain = getBooking.map((row) => {
            const plain = row.toJSON ? row.toJSON() : row;
            if (plain.customer) {
                plain.customer = redactCustomerPhone(plain.customer);
            }
            return plain;
        });

        return {
            getBooking: getBookingPlain,
        };
    }

    /**
     * Get Order Details by ID
     * @param {Object} data - Order details data
     * @param {number} data.bookingId - Booking ID
     * @param {string} data.orderTrackId - Order track ID
     * @returns {Object} Order details
     */
    async orderDetailsById(data) {
        const { bookingId, orderTrackId } = data;

        let whereCondition = {};

        if (bookingId) {
            whereCondition.id = bookingId;
        } else {
            whereCondition.orderTrackId = orderTrackId;
        }
        console.log("🚀 ~ orderDetailsById ~ whereCondition:", whereCondition);

        const bookingfind = await booking.findOne({
            where: whereCondition,
            include: [
                {
                    model: users,
                    as: "customer",
                    attributes: ["id", "firstName", "lastName", "email", "userTypeId"],
                },
                {
                    model: bookingHistory,
                    attributes: ["date", "time", "bookingStatusId"],
                    include: [
                        {
                            model: bookingStatus,
                            attributes: ["title", "description"],
                        },
                    ],
                },
                {
                    model: addressDb,
                    as: "pickupAddress",
                    attributes: ["title", "streetAddress", "district", "province"],
                },
                {
                    model: bookingStatus,
                    attributes: ["title", "description"],
                },
            ],
        });

        if (bookingfind.bookingStatusId === 5) {
            const paymentType = normalizePaymentType(bookingfind.paymentType);
            const plain = bookingfind.toJSON ? bookingfind.toJSON() : bookingfind;
            if (plain.customer) {
                plain.customer = redactCustomerPhone(plain.customer);
            }
            const result = { bookingfind: plain };
            // 1-hour payment window hint applies to card only (cash COD skips)
            if (paymentType === 'card') {
                result.oneHourLater = moment().add(1, 'hours').format('HH:mm A');
                result.invoicePaymentWindowApplies = true;
            } else {
                result.invoicePaymentWindowApplies = false;
            }
            return result;
        }

        let paymentSummary = null;
        try {
            paymentSummary =
                await invoiceManagementService.getPaymentSummaryForBooking(
                    bookingfind.id
                );
        } catch (_) {
            paymentSummary = null;
        }

        const paymentFlags = buildCollectPaymentFlags({
            paymentType: bookingfind.paymentType,
            paymentConfirmed: Boolean(bookingfind.paymentConfirmed),
            amountDueNow: paymentSummary?.amountDueNow,
            balancePaymentMethod: bookingfind.balancePaymentMethod,
            billingPaymentStatus: paymentSummary?.billingPaymentStatus,
        });

        const plain = bookingfind.toJSON ? bookingfind.toJSON() : bookingfind;
        if (plain.customer) {
            plain.customer = redactCustomerPhone(plain.customer);
        }

        return {
            bookingfind: plain,
            paymentSummary,
            ...paymentFlags,
        };
    }

    /**
     * Agent Booking Filters
     * @param {Object} data - Filter data
     * @param {string} data.filterType - Filter type
     * @param {number} agentId - Agent ID
     * @returns {Object} Filtered bookings
     */
    async agentBookingFilters(data, agentId) {
        const { filterType } = data;

        const addressFound = await addressDb.findOne({
            where: { userId: agentId },
        });

        if (!addressFound) {
            throw new NotFoundError("Address not found for agent");
        }

        const results = {};

        // Slot bookings
        if (filterType === 'slots') {
            results.slots = await this.getSlotBookings(addressFound.id, data.filterDate);
            return {
                results,
            };
        }

        // All bookings (any booking with this laundryShopId)
        results.All = await booking.findAll({
            where: {
                laundryShopId: addressFound.id,
                bookingStatusId: {
                    [Op.notIn]: [1, 13, 17]
                }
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
                "createdAt",
            ],
            include: [
                {
                    model: bookingStatus,
                    attributes: ['id', 'title', 'description']
                },
                {
                    model: addressDb,
                    as: "laundryShop",
                    attributes: ["streetAddress", "district", "province", "addressType", "lat", "lng", 'postalcode'],
                    include: [
                        {
                            model: countries,
                            attributes: ['id', 'name', 'shortName']
                        },
                        {
                            model: cities,
                            attributes: ['id', 'name']
                        }
                    ]
                },
                {
                    model: addressDb,
                    as: "pickupAddress",
                    attributes: ["streetAddress", "district", "province", "addressType", "lat", "lng", 'postalcode'],
                    include: [
                        {
                            model: countries,
                            attributes: ['id', 'name', 'shortName']
                        },
                        {
                            model: cities,
                            attributes: ['id', 'name']
                        }
                    ]
                },
                {
                    model: addressDb,
                    as: "dropOffAddress",
                    attributes: ["streetAddress", "district", "province", "addressType", "lat", "lng", 'postalcode'],
                    include: [
                        {
                            model: countries,
                            attributes: ['id', 'name', 'shortName']
                        },
                        {
                            model: cities,
                            attributes: ['id', 'name']
                        }
                    ]
                },
                {
                    model: users,
                    as: "customer",
                    attributes: ["firstName", "lastName", "email", "phoneNum"],
                },
            ],
        });

        return {
            results
        };
    }

    /**
     * Get Slot Bookings
     * @param {number} laundryShopId - Laundry shop ID
     * @returns {Array} Slot bookings
     */
    /**
     * Slot bookings — aligned with controllers/Agent/agents.js getSlotBookings.
     * Pickup phase (3..7) → collection time/date; facility+ (8..16) → delivery time/date when filterDate set.
     * Without filterDate, only pickup-phase rows (avoids resurfacing facility-done on wrong day).
     */
    async getSlotBookings(laundryShopId, filterDate) {
        const PICKUP_STATUSES = [3, 4, 5, 6, 7];
        const POST_PICKUP_STATUSES = [8, 9, 10, 11, 12, 13, 14, 15, 16];
        const ALL_ACTIVE = [...PICKUP_STATUSES, ...POST_PICKUP_STATUSES];

        const slots = [
            "07:00",
            "08:00",
            "09:00",
            "10:00",
            "11:00",
            "12:00",
            "13:00",
            "14:00",
            "15:00",
            "16:00",
            "17:00",
            "18:00",
        ];

        let dayStart = null;
        let dayEnd = null;
        if (filterDate && moment(filterDate, "YYYY-MM-DD", true).isValid()) {
            dayStart = moment(filterDate, "YYYY-MM-DD").format("YYYY-MM-DD");
            dayEnd = moment(filterDate, "YYYY-MM-DD").add(1, "day").format("YYYY-MM-DD");
        }

        const slotBookings = await Promise.all(
            slots.map(async (slot) => {
                const slotFrom = slot;
                const slotTo = this.getNextHourTime(slot);

                const pickupBranch = {
                    bookingStatusId: { [Op.in]: PICKUP_STATUSES },
                    collectionTimeFrom: { [Op.gte]: slotFrom },
                    collectionTimeTo: { [Op.lte]: slotTo },
                };
                let where;
                if (dayStart && dayEnd) {
                    pickupBranch.collectionDate = { [Op.gte]: dayStart, [Op.lt]: dayEnd };
                    where = {
                        laundryShopId,
                        bookingStatusId: { [Op.in]: ALL_ACTIVE },
                        [Op.or]: [
                            pickupBranch,
                            {
                                bookingStatusId: { [Op.in]: POST_PICKUP_STATUSES },
                                deliveryDate: { [Op.gte]: dayStart, [Op.lt]: dayEnd },
                                deliveryTimeFrom: { [Op.gte]: slotFrom },
                                deliveryTimeTo: { [Op.lte]: slotTo },
                            },
                        ],
                    };
                } else {
                    where = { laundryShopId, ...pickupBranch };
                }

                const bookings = await booking.findAll({
                    where,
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
                        "createdAt",
                    ],
                    include: [
                        {
                            model: bookingStatus,
                            attributes: ['id', 'title', 'description']
                        },
                        {
                            model: addressDb,
                            as: "laundryShop",
                            attributes: ["streetAddress", "district", "province", "addressType", "lat", "lng", 'postalcode'],
                            include: [
                                {
                                    model: countries,
                                    attributes: ['id', 'name', 'shortName']
                                },
                                {
                                    model: cities,
                                    attributes: ['id', 'name']
                                }
                            ]
                        },
                        {
                            model: addressDb,
                            as: "pickupAddress",
                            attributes: ["streetAddress", "district", "province", "addressType", "lat", "lng", 'postalcode'],
                            include: [
                                {
                                    model: countries,
                                    attributes: ['id', 'name', 'shortName']
                                },
                                {
                                    model: cities,
                                    attributes: ['id', 'name']
                                }
                            ]
                        },
                        {
                            model: addressDb,
                            as: "dropOffAddress",
                            attributes: ["streetAddress", "district", "province", "addressType", "lat", "lng", 'postalcode'],
                            include: [
                                {
                                    model: countries,
                                    attributes: ['id', 'name', 'shortName']
                                },
                                {
                                    model: cities,
                                    attributes: ['id', 'name']
                                }
                            ]
                        },
                        {
                            model: users,
                            as: "customer",
                            attributes: ["firstName", "lastName", "email", "phoneNum"],
                        },
                    ],
                });

                return {
                    slot: `${slotFrom} - ${slotTo}`,
                    bookingCount: bookings.length,
                    bookings,
                };
            })
        );

        return slotBookings;
    }

    /**
     * Get Next Hour Time
     * @param {string} time - Time string
     * @returns {string} Next hour time
     */
    getNextHourTime(time) {
        const [hour, minute] = time.split(":").map(Number);
        const nextHour = hour === 12 ? 1 : hour + 1;
        return `${nextHour.toString().padStart(2, "0")}:${minute
            .toString()
            .padStart(2, "0")}`;
    }

    /**
     * Agent Booking Status On The Way
     * @param {Object} data - Booking data
     * @param {number} data.bookingId - Booking ID
     * @returns {Object} Status update result
     */
    async agentBookingStatusOnTheWay(data) {
        const { bookingId } = data;

        const bookingfind = await booking.findOne({
            where: { id: bookingId },
            include: [
                {
                    model: users,
                    as: 'customer',
                    attributes: ['id', 'stripeCustomerId'],
                }
            ]
        });

        if (!bookingfind) {
            throw new NotFoundError(`Booking with ID ${bookingId} not found`);
        }

        assertBookingNotCancelledForAgent(bookingfind);

        if (bookingfind.bookingStatusId !== 3) {
            throw new ValidationError("No driver is assigned to this booking yet");
        }

        if (!bookingfind.customer.stripeCustomerId) {
            throw new NotFoundError("PaymentIntent or PaymentMethod not found for this booking");
        }

        const stripeResult = await confirmAndCapturePayment(
            bookingfind.paymentIntentId,
            bookingfind.paymentMethodId,
            bookingfind.customer.stripeCustomerId
        );

        if (stripeResult.status !== 'succeeded') {
            throw new ValidationError(`Payment failed or incomplete. Current status: ${stripeResult.status}`);
        }

        await booking.update(
            { bookingStatusId: 4 },
            { where: { id: bookingId } }
        );

        const currentTime = new Date().toLocaleTimeString("en-US", {
            hour: "2-digit",
            minute: "2-digit",
            hour12: false,
        });

        // Send socket event
        sendEvent('bookingStatusUpdated', {
            bookingId: bookingId,
            status: 4,
            message: "Driver is on the way",
            time: currentTime
        });

        return {
            bookingId: bookingId,
            status: 4
        };
    }

    /**
     * Driver Status Arrived
     * @param {Object} data - Booking data
     * @param {number} data.bookingId - Booking ID
     * @returns {Object} Status update result
     */
    async driverStatusArrived(data) {
        const { bookingId } = data;

        const bookingfind = await booking.findOne({
            where: { id: bookingId }
        });

        if (!bookingfind) {
            throw new NotFoundError(`Booking with ID ${bookingId} not found`);
        }

        assertBookingNotCancelledForAgent(bookingfind);

        if (bookingfind.bookingStatusId !== 4) {
            throw new ValidationError("Driver is not on the way yet");
        }

        await booking.update(
            { bookingStatusId: 5 },
            { where: { id: bookingId } }
        );

        const currentTime = new Date().toLocaleTimeString("en-US", {
            hour: "2-digit",
            minute: "2-digit",
            hour12: false,
        });

        // Send socket event
        sendEvent('bookingStatusUpdated', {
            bookingId: bookingId,
            status: 5,
            message: "Driver has arrived",
            time: currentTime
        });

        return {
            bookingId: bookingId,
            status: 5
        };
    }

    /**
     * Add Pickup Delivery Proof
     * @param {Object} data - Proof data
     * @param {number} data.bookingId - Booking ID
     * @param {Array} data.images - Proof images
     * @returns {Object} Proof addition result
     */
    async AddPickupDeliveryProof(data, images) {
        const { bookingId } = data;

        const bookingfind = await booking.findOne({
            where: { id: bookingId }
        });

        if (!bookingfind) {
            throw new NotFoundError(`Booking with ID ${bookingId} not found`);
        }

        assertBookingNotCancelledForAgent(bookingfind);

        // Create proof records for each image
        const proofRecords = [];
        for (const image of images) {
            const proof = await proofOfDeliveries.create({
                bookingId: bookingId,
                imagePath: image,
                proofType: 'pickup_delivery',
                createdAt: new Date()
            });
            proofRecords.push(proof);
        }

        return {
            proofRecords,
        };
    }

    /**
     * Agent Inspection Status
     * @param {Object} data - Inspection data
     * @param {number} data.bookingId - Booking ID
     * @returns {Object} Inspection status result
     */
    async agentInspectionStatus(data) {
        const { bookingId } = data;

        const bookingfind = await booking.findOne({
            where: { id: bookingId }
        });

        if (!bookingfind) {
            throw new NotFoundError(`Booking with ID ${bookingId} not found`);
        }

        assertBookingNotCancelledForAgent(bookingfind);

        if (bookingfind.bookingStatusId !== 5) {
            throw new ValidationError("Driver has not arrived yet");
        }

        await booking.update(
            { bookingStatusId: 6 },
            { where: { id: bookingId } }
        );

        const currentTime = new Date().toLocaleTimeString("en-US", {
            hour: "2-digit",
            minute: "2-digit",
            hour12: false,
        });

        // Send socket event
        sendEvent('bookingStatusUpdated', {
            bookingId: bookingId,
            status: 6,
            time: currentTime
        });

        return {
            bookingId: bookingId,
            status: 6
        };
    }

    /**
     * Reached At Delivery Shop Status
     * @param {Object} data - Delivery data
     * @param {number} data.bookingId - Booking ID
     * @returns {Object} Delivery status result
     */
    async reachedAtDeliveryShopStatus(data) {
        const { bookingId } = data;

        const bookingfind = await booking.findOne({
            where: { id: bookingId }
        });

        if (!bookingfind) {
            throw new NotFoundError(`Booking with ID ${bookingId} not found`);
        }

        assertBookingNotCancelledForAgent(bookingfind);

        if (bookingfind.bookingStatusId !== 6) {
            throw new ValidationError("Inspection not completed yet");
        }

        await booking.update(
            { bookingStatusId: 7 },
            { where: { id: bookingId } }
        );

        const currentTime = new Date().toLocaleTimeString("en-US", {
            hour: "2-digit",
            minute: "2-digit",
            hour12: false,
        });

        // Send socket event
        sendEvent('bookingStatusUpdated', {
            bookingId: bookingId,
            status: 7,
            time: currentTime
        });

        return {
            bookingId: bookingId,
            status: 7
        };
    }

    /**
     * Take a one-time frozen snapshot of customer's original service selections
     * (called once when booking transitions 7 → 8). Idempotent — skips if already taken.
     */
    async _snapshotCustomerSelections(bookingId) {
        await ensureCustomerDeclaredSnapshot(bookingId);
    }

    /**
     * Laundry Wash Completed
     * @param {Object} data - Wash completion data
     * @param {number} data.bookingId - Booking ID
     * @returns {Object} Wash completion result
     */
    async laundryWashCompleted(data) {
        const { bookingId } = data;

        const bookingfind = await booking.findOne({
            where: { id: bookingId }
        });

        if (!bookingfind) {
            throw new NotFoundError(`Booking with ID ${bookingId} not found`);
        }

        assertBookingNotCancelledForAgent(bookingfind);

        if (bookingfind.bookingStatusId !== 7) {
            throw new ValidationError("Laundry not at delivery shop yet");
        }

        await this._snapshotCustomerSelections(bookingId);

        await booking.update(
            { bookingStatusId: 8 },
            { where: { id: bookingId } }
        );

        const currentTime = new Date().toLocaleTimeString("en-US", {
            hour: "2-digit",
            minute: "2-digit",
            hour12: false,
        });

        // Send socket event
        sendEvent('bookingStatusUpdated', {
            bookingId: bookingId,
            status: 8,
            time: currentTime
        });

        return {
            bookingId: bookingId,
            status: 8
        };
    }

    /**
     * Laundry Deliver To Customer
     * @param {Object} data - Delivery data
     * @param {number} data.bookingId - Booking ID
     * @returns {Object} Delivery result
     */
    async laundryDeliverToCustomer(data) {
        const { bookingId } = data;

        const bookingfind = await booking.findOne({
            where: { id: bookingId }
        });

        if (!bookingfind) {
            throw new NotFoundError(`Booking with ID ${bookingId} not found`);
        }

        assertBookingNotCancelledForAgent(bookingfind);

        if (bookingfind.bookingStatusId !== 8) {
            throw new ValidationError("Laundry wash not completed yet");
        }

        await booking.update(
            { bookingStatusId: 9 },
            { where: { id: bookingId } }
        );

        const currentTime = new Date().toLocaleTimeString("en-US", {
            hour: "2-digit",
            minute: "2-digit",
            hour12: false,
        });

        // Send socket event
        sendEvent('bookingStatusUpdated', {
            bookingId: bookingId,
            status: 9,
            time: currentTime
        });

        return {
            bookingId: bookingId,
            status: 9
        };
    }

    /**
     * Driver Reached For Delivery
     * @param {Object} data - Delivery data
     * @param {number} data.bookingId - Booking ID
     * @returns {Object} Delivery status result
     */
    async driverReachedForDelivery(data) {
        const { bookingId } = data;

        const bookingfind = await booking.findOne({
            where: { id: bookingId }
        });

        if (!bookingfind) {
            throw new NotFoundError(`Booking with ID ${bookingId} not found`);
        }

        assertBookingNotCancelledForAgent(bookingfind);

        if (bookingfind.bookingStatusId !== 9) {
            throw new ValidationError("Not out for delivery yet");
        }

        await booking.update(
            { bookingStatusId: 10 },
            { where: { id: bookingId } }
        );

        const currentTime = new Date().toLocaleTimeString("en-US", {
            hour: "2-digit",
            minute: "2-digit",
            hour12: false,
        });

        // Send socket event
        sendEvent('bookingStatusUpdated', {
            bookingId: bookingId,
            status: 10,
            time: currentTime
        });

        return {
            bookingId: bookingId,
            status: 10
        };
    }

    /**
     * Booking Deliver To Customer
     * @param {Object} data - Delivery data
     * @param {number} data.bookingId - Booking ID
     * @returns {Object} Delivery completion result
     */
    async bookingDeliverToCustomer(data) {
        const { bookingId } = data;

        const bookingfind = await booking.findOne({
            where: { id: bookingId }
        });

        if (!bookingfind) {
            throw new NotFoundError(`Booking with ID ${bookingId} not found`);
        }

        assertBookingNotCancelledForAgent(bookingfind);

        if (bookingfind.bookingStatusId !== 10) {
            throw new ValidationError("Driver has not reached for delivery yet");
        }

        await booking.update(
            { bookingStatusId: 11 },
            { where: { id: bookingId } }
        );

        const currentTime = new Date().toLocaleTimeString("en-US", {
            hour: "2-digit",
            minute: "2-digit",
            hour12: false,
        });

        // Send socket event
        sendEvent('bookingStatusUpdated', {
            bookingId: bookingId,
            status: 11,
            time: currentTime
        });

        return {
            bookingId: bookingId,
            status: 11
        };
    }

    /**
     * Agent Cancel Booking
     * @param {Object} data - Cancel booking data
     * @param {number} data.bookingId - Booking ID
     * @param {string} data.reason - Cancellation reason
     * @param {number} agentId - Agent ID
     * @returns {Object} Cancellation result
     */
    async agentCancelBooking(data, agentId) {
        const { bookingId, reason } = data;

        const bookingfind = await booking.findOne({
            where: { id: bookingId }
        });

        if (!bookingfind) {
            throw new NotFoundError(`Booking with ID ${bookingId} not found`);
        }

        if (bookingfind.bookingStatusId >= 11) {
            throw new ValidationError("Cannot cancel completed booking");
        }

        await booking.update(
            {
                bookingStatusId: 12, // Cancelled status
                cancellationReason: reason,
                cancelledBy: agentId,
                cancelledAt: new Date()
            },
            { where: { id: bookingId } }
        );

        return {
            bookingId: bookingId,
            status: 12
        };
    }
}

module.exports = new AgentOrderManagementService();
