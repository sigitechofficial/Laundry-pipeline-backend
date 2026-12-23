const { addressDb, bussinessInformation, bussinessWorkingHours, agentSelectServices, countries, cities, zone, units, users, roles, booking, bookingStatus, customerSelectedService, service, categories, billingDetails, bookingRefund, bookingAgentDecline } = require('../../models');
const { Op } = require('sequelize');
const sequelize = require('sequelize');
const { 
    ValidationError, 
    NotFoundError, 
    ConflictError,
    UnprocessableEntityError 
} = require('../../middlewares/universalErrorHandler');
const { ACCOUNT_KIND, emailForUpdate } = require('../shared/accountEmail');
const { phoneForUpdate } = require('../shared/accountPhone');
const { clampListLimit, UNBOUNDED_LIST_SAFETY_MAX } = require('../../utils/listLimit');
const {
    EXPORT_MAX_ROWS,
    parseSearchTerm,
    escapeLike,
    buildPagination,
} = require('../../utils/listQuery');
// Keep the shop "pending" count in sync with the admin order sidebar / pendingOrders
// list (services/Admin/orderService.js). Canonical exclusions: Completed, On-Hold
// (customer + agent), Cancelled — see constants/bookingStatusIds.js.
const { PENDING_EXCLUDED_SQL } = require('../../constants/bookingStatusIds');
const { shopCollectedNetRevenueSql } = require('../../utils/shopCollectedRevenue');
const { sumRefundsByBooking } = require('../../utils/refundKinds');
const { presentShopOrderFinance } = require('../../utils/shopOrderFinance');
const { summarizeOrderPunctuality } = require('../../utils/bookingPunctuality');

const { shopOwnerIdsInZone } = require('./staffZoneService');

class ShopManagementService {
    /**
     * Get shop information statistics
     * @returns {Object} Shop count statistics
     */
    async getShopInformation(zoneId = null) {
            const inZone = zoneId ? { zoneId } : {};
            const fourDayAgo = new Date();
            fourDayAgo.setDate(fourDayAgo.getDate() - 4);

            const getShopsCount = await addressDb.count({
                where: {
                    ...inZone,
                    addressType: 'LaundaryShopAddress'
                }
            });

            const newRegisterShops = await addressDb.count({
                where: {
                    ...inZone,
                    status: true,
                    createdAt: {
                        [Op.gte]: fourDayAgo
                    }
                }
            });

            const activeShops = await addressDb.count({
                where: {
                    ...inZone,
                    addressType: 'LaundaryShopAddress',
                    status: true
                }
            });

            const inActiveShops = await addressDb.count({
                where: {
                    ...inZone,
                    addressType: 'LaundaryShopAddress',
                    status: false
                }
            });

            return {
                getShopsCount: getShopsCount,
                newRegisterShops: newRegisterShops,
                activeShops: activeShops,
                inActiveShops: inActiveShops
            };
    }

    _buildShopListFilters(filters = {}) {
        const shopWhere = {};
        const addressWhere = {};
        const userWhere = {};
        let addressRequired = false;
        let userRequired = false;
        let searchActive = false;

        if (filters.zoneId != null && String(filters.zoneId).trim() !== '') {
            const zoneId = parseInt(filters.zoneId, 10);
            if (!Number.isNaN(zoneId)) {
                addressWhere.zoneId = zoneId;
                addressRequired = true;
            }
        }

        if (filters.status != null && String(filters.status).trim() !== '') {
            const raw = String(filters.status).trim().toLowerCase();
            if (raw === '1' || raw === 'true' || raw === 'active') {
                addressWhere.status = true;
                addressRequired = true;
            } else if (raw === '0' || raw === 'false' || raw === 'inactive' || raw === 'block') {
                addressWhere.status = false;
                addressRequired = true;
            }
        }

        if (filters.startDate && filters.endDate) {
            shopWhere.createdAt = {
                [Op.gte]: new Date(`${filters.startDate}T00:00:00.000`),
                [Op.lte]: new Date(`${filters.endDate}T23:59:59.999`),
            };
        } else if (filters.date) {
            const day = new Date(filters.date);
            shopWhere.createdAt = {
                [Op.gte]: day,
                [Op.lt]: new Date(day.getTime() + 24 * 60 * 60 * 1000),
            };
        }

        const term = parseSearchTerm(filters.search);
        if (term) {
            searchActive = true;
            const like = `%${escapeLike(term)}%`;
            const or = [
                { shopName: { [Op.like]: like } },
                { '$businessInfo.email$': { [Op.like]: like } },
                { '$businessInfo.phoneNum$': { [Op.like]: like } },
                { '$addressDb.streetAddress$': { [Op.like]: like } },
                { '$addressDb.district$': { [Op.like]: like } },
                { '$addressDb.province$': { [Op.like]: like } },
            ];
            if (/^\d+$/.test(term)) {
                or.push({ id: parseInt(term, 10) });
            }
            shopWhere[Op.or] = or;
            addressRequired = true;
            userRequired = true;
        }

        return { shopWhere, addressWhere, userWhere, addressRequired, userRequired, searchActive };
    }

    /**
     * Get all shops data with detailed information
     * @param {Object} [filters] - zoneId, search, startDate, endDate, status, page, limit,
     *   exportMode (export=1 → page/limit ignored, whole filtered set up to EXPORT_MAX_ROWS)
     * @returns {Object} Paginated shops + top performers
     */
    async getShopsData(filters = {}) {
            const exportMode = filters.exportMode === true;
            // Paginate only when client asks (shops list UI). Other callers expect full list.
            const wantsPagination =
                exportMode ||
                Object.prototype.hasOwnProperty.call(filters, 'page') ||
                Object.prototype.hasOwnProperty.call(filters, 'limit');
            const page = exportMode ? 1 : Math.max(1, parseInt(filters.page, 10) || 1);
            const limit = exportMode ? EXPORT_MAX_ROWS : clampListLimit(filters.limit, 25, 100);
            const offset = (page - 1) * limit;

            const {
                shopWhere,
                addressWhere,
                addressRequired,
                userRequired,
                searchActive,
            } = this._buildShopListFilters(filters);

            const addressInclude = {
                model: addressDb,
                required: addressRequired,
                where: Object.keys(addressWhere).length ? addressWhere : undefined,
                attributes: ['streetAddress', 'province', 'district', 'addressType', 'cityId', 'countryId', 'zoneId', 'status',
                    [
                        sequelize.literal(
                            `(SELECT COUNT(*) FROM bookings WHERE bookings.laundryShopId = addressDb.id)`
                        ),
                        'TotalBookingCount',
                    ],
                    [
                        sequelize.literal(
                            `(SELECT COUNT(*) FROM bookings WHERE bookings.laundryShopId = addressDb.id AND bookings.bookingStatusId NOT IN (${PENDING_EXCLUDED_SQL}))`
                        ),
                        'PendingBookingCount',
                    ],
                    [
                        sequelize.literal(
                            shopCollectedNetRevenueSql('addressDb.id')
                        ),
                        'TotalRevenue',
                    ]
                ],
                include: [
                    {
                        model: countries,
                        attributes: ['id', 'name', 'shortName', 'image', 'status']
                    },
                    {
                        model: cities,
                        attributes: ['id', 'name', 'status']
                    },
                    {
                        model: zone,
                        attributes: ['id', 'name', 'status', 'zoneMinimumAmount', 'serviceCharge', 'currencyUnitId'],
                        include: [
                            {
                                model: units,
                                as: 'currencyUnitZ',
                                attributes: ['id', 'name', 'symbol'],
                                required: false,
                            },
                        ],
                    }
                ]
            };

            const businessInfoInclude = {
                model: users,
                as: 'businessInfo',
                required: userRequired,
                // Pending and rejected owners stay on Onboarding Requests, not the live directory.
                where: {
                    [Op.or]: [
                        { agentApprovalStatus: 'approved' },
                        { agentApprovalStatus: { [Op.is]: null } },
                    ],
                },
                attributes: [
                    'firstName',
                    'lastName',
                    'email',
                    'phoneNum',
                    'countryCode',
                    'userTypeId',
                    [
                        sequelize.literal(`(SELECT COUNT(*) FROM users WHERE users.employeeOff = businessInfo.id)`),
                        'TotalEmployees',
                    ]
                ],
                include: [
                    {
                        model: bussinessWorkingHours,
                        required: false,
                        where: {
                            status: true
                        },
                        attributes: ['id', 'dayOfWeek', 'openTime', 'closeTime']
                    }
                ]
            };

            const listOptions = {
                where: shopWhere,
                include: [businessInfoInclude, addressInclude],
                attributes: ['id', 'shopName', 'matchProfileOptions', 'otherText', 'shopAddressId', 'agentId', 'createdAt'],
                order: [['id', 'DESC']],
                distinct: true,
                col: 'id',
                subQuery: searchActive ? false : undefined,
            };
            if (wantsPagination) {
                listOptions.limit = limit;
                listOptions.offset = offset;
            } else {
                listOptions.limit = UNBOUNDED_LIST_SAFETY_MAX;
            }

            const { rows: getShopData, count } = await bussinessInformation.findAndCountAll(listOptions);
            let total = 0;
            if (typeof count === 'number') {
                total = count;
            } else if (typeof count === 'string' && count.trim() !== '') {
                total = Number(count) || 0;
            } else if (Array.isArray(count)) {
                // distinct + includes can return grouped rows; prefer length of unique ids
                total = count.length;
            } else if (count != null && typeof count === 'object' && count.count != null) {
                total = Number(count.count) || 0;
            }
            if (!Number.isFinite(total) || total < 0) total = 0;
            // If count collapsed to 0 but we have rows, never show empty footer
            if (total === 0 && getShopData.length > 0 && !wantsPagination) {
                total = getShopData.length;
            }
            if (total === 0 && getShopData.length > 0 && wantsPagination) {
                // Paginated page with broken count: at least cover current offset + rows
                total = offset + getShopData.length;
            }

            // Top 5 performers — same zone/date/search/status scope
            const topAddressInclude = {
                model: addressDb,
                required: addressRequired,
                where: Object.keys(addressWhere).length ? addressWhere : undefined,
                attributes: [
                    'id',
                    'streetAddress',
                    'province',
                    'district',
                    [
                        sequelize.literal(
                            `(SELECT COUNT(*) FROM bookings WHERE bookings.laundryShopId = addressDb.id)`
                        ),
                        'orderCount',
                    ],
                    [
                        sequelize.literal(
                            shopCollectedNetRevenueSql('addressDb.id')
                        ),
                        'totalRevenue',
                    ]
                ],
                include: [
                    {
                        model: cities,
                        attributes: ['id', 'name']
                    }
                ]
            };

            const topPerformingShops = await bussinessInformation.findAll({
                where: shopWhere,
                include: [
                    {
                        model: users,
                        as: 'businessInfo',
                        required: userRequired,
                        attributes: ['id', 'email', 'phoneNum', 'countryCode'],
                    },
                    topAddressInclude,
                ],
                attributes: [
                    'id',
                    'shopName',
                    'agentId'
                ],
                order: [
                    [
                        sequelize.literal(
                            shopCollectedNetRevenueSql('`addressDb`.`id`')
                        ),
                        'DESC'
                    ]
                ],
                limit: 5,
                subQuery: searchActive ? false : undefined,
            });

            const formattedTopShops = topPerformingShops.map(shop => {
                const shopData = shop.toJSON();
                return {
                    id: shopData.id,
                    shopName: shopData.shopName,
                    address: shopData.addressDb ? {
                        streetAddress: shopData.addressDb.streetAddress,
                        province: shopData.addressDb.province,
                        district: shopData.addressDb.district,
                        city: shopData.addressDb.city ? shopData.addressDb.city.name : null
                    } : null,
                    orderCount: shopData.addressDb ? parseInt(shopData.addressDb.orderCount) || 0 : 0,
                    totalRevenue: shopData.addressDb ? parseFloat(shopData.addressDb.totalRevenue) || 0 : 0
                };
            });

            const effectivePage = wantsPagination ? page : 1;
            const effectiveLimit = wantsPagination
                ? limit
                : Math.min(total, UNBOUNDED_LIST_SAFETY_MAX);
            const standardPagination = buildPagination(total, {
                page: effectivePage,
                limit: Math.max(1, effectiveLimit),
                exportMode,
            });

            return {
                AllShopsData: getShopData,
                topPerformingShops: formattedTopShops,
                total,
                page: effectivePage,
                limit: effectiveLimit,
                pagination: {
                    // legacy keys (shop list UI)
                    total,
                    page: effectivePage,
                    limit: effectiveLimit,
                    // standard list contract (utils/listQuery)
                    ...standardPagination,
                    totalPages: wantsPagination ? standardPagination.totalPages : 1,
                },
            };
    }

    /**
     * Get single shop data by ID
     * @param {number} shopId - Shop ID
     * @returns {Object} Single shop data with detailed information
     */
    async getSingleShopData(shopId) {
            const id = parseInt(shopId, 10);
            if (!Number.isFinite(id) || id <= 0) {
                throw new NotFoundError("Shop not found");
            }

            const shopIncludes = [
                    {
                        model: users,
                        as: 'businessInfo',
                        required: false,
                        attributes: [
                            'id',
                            'firstName',
                            'lastName',
                            'email',
                            'phoneNum',
                            'countryCode',
                            'status',
                            [
                                sequelize.literal(`(SELECT COUNT(*) FROM users WHERE users.employeeOff = businessInfo.id)`),
                                'TotalEmployees',
                            ]
                        ],
                        include: [
                            {
                                model: bussinessWorkingHours,
                                required: false,
                                attributes: ['id', 'dayOfWeek', 'openTime', 'closeTime', 'status']
                            },
                            {
                                model: agentSelectServices,
                                as: 'agentServices',
                                required: false,
                                attributes: ['id', 'serviceId', 'status', 'serviceTimeRequired'],
                                include: [
                                    {
                                        model: require('../../models').service,
                                        attributes: [
                                            'id',
                                            'name',
                                            'description',
                                            'timeRequired',
                                            'status',
                                            'numberOfBags',
                                            'numberOfItems',
                                        ]
                                    }
                                ]
                            }
                        ]
                    },
                    {
                        model: addressDb,
                        required: false,
                        attributes: ['id', 'streetAddress', 'province', 'district', 'postalcode', 'addressType', 'cityId', 'countryId',
                            [
                                sequelize.literal(
                                    `(SELECT COUNT(*) FROM bookings WHERE bookings.laundryShopId = addressDb.id)`
                                ),
                                'TotalBookingCount',
                            ],
                            [
                                sequelize.literal(
                                    `(SELECT COUNT(*) FROM bookings WHERE bookings.laundryShopId = addressDb.id AND bookings.bookingStatusId NOT IN (${PENDING_EXCLUDED_SQL}))`
                                ),
                                'PendingBookingCount',
                            ],
                            [
                                sequelize.literal(
                                    shopCollectedNetRevenueSql('addressDb.id')
                                ),
                                'TotalRevenue',
                            ]
                        ],
                        include: [
                            {
                                model: countries,
                                attributes: ['id', 'name', 'shortName', 'image', 'status']
                            },
                            {
                                model: cities,
                                attributes: ['id', 'name', 'status']
                            },
                            {
                                model: zone,
                                attributes: ['id', 'name', 'status', 'zoneMinimumAmount', 'serviceCharge', 'currencyUnitId'],
                                include: [
                                    {
                                        model: units,
                                        as: 'currencyUnitZ',
                                        attributes: ['id', 'name', 'symbol'],
                                        required: false,
                                    },
                                ],
                            }
                        ]
                    }
            ];

            let shopData = await bussinessInformation.findOne({
                where: { id },
                include: shopIncludes,
            });
            if (!shopData) {
                shopData = await bussinessInformation.findOne({
                    where: { agentId: id },
                    include: shopIncludes,
                });
            }
            if (!shopData) {
                shopData = await bussinessInformation.findOne({
                    where: { shopAddressId: id },
                    include: shopIncludes,
                });
            }
            if (!shopData) {
                throw new NotFoundError("Shop not found");
            }

            // Fetch all orders for this shop
            let orders = [];
            if (shopData && shopData.addressDb) {
                const shopAddressId = shopData.addressDb.id;
                
                orders = await booking.findAll({
                    where: {
                        laundryShopId: shopAddressId
                    },
                    include: [
                        {
                            model: users,
                            as: 'customer',
                            attributes: ['id', 'firstName', 'lastName', 'email', 'phoneNum', 'countryCode']
                        },
                        {
                            model: users,
                            as: 'driver',
                            attributes: ['id', 'firstName', 'lastName', 'email', 'phoneNum', 'countryCode'],
                            required: false
                        },
                        {
                            model: users,
                            as: 'deliveryDriver',
                            attributes: ['id', 'firstName', 'lastName', 'email', 'phoneNum', 'countryCode'],
                            required: false
                        },
                        {
                            model: addressDb,
                            as: 'pickupAddress',
                            attributes: ['id', 'title', 'streetAddress', 'district', 'province', 'lat', 'lng']
                        },
                        {
                            model: addressDb,
                            as: 'dropOffAddress',
                            attributes: ['id', 'title', 'streetAddress', 'district', 'province', 'lat', 'lng']
                        },
                        {
                            model: bookingStatus,
                            attributes: ['id', 'title', 'description']
                        },
                        {
                            model: customerSelectedService,
                            // Active lines only; edited invoices deactivate replaced lines.
                            required: false,
                            where: { status: true },
                            attributes: ['id', 'date', 'time', 'items', 'serviceId', 'categoryPrice'],
                            include: [
                                {
                                    model: service,
                                    attributes: ['id', 'name', 'status']
                                },
                                {
                                    model: categories,
                                    attributes: ['id', 'name']
                                }
                            ]
                        },
                            {
                                model: billingDetails,
                                as: 'billingDetail',
                                attributes: ['id', 'upfrontAmount', 'prepaidTipAmount', 'discount', 'total', 'zoneAdminCommission', 'serviceCharge', 'categoryCharge', 'agentEarning', 'pickupDriverEarning', 'deliveryDriverEarning', 'paymentStatus'],
                                required: false
                            }
                    ],
                    order: [['id', 'DESC']],
                    attributes: {
                        exclude: ['updatedAt', 'categoryId', 'serviceId', 'subCategoryId', 'vehicleTypeId']
                    }
                });
            }

            // Convert shopData to plain object and add orders
            const result = shopData ? shopData.toJSON() : null;
            if (result) {
                const orderRows = orders || [];
                const bookingIds = orderRows
                    .map((row) => (typeof row.get === 'function' ? row.id : row.id))
                    .filter(Boolean);
                const refundRows = bookingIds.length
                    ? await bookingRefund.findAll({
                        where: {
                            bookingId: { [Op.in]: bookingIds },
                            status: { [Op.in]: ['succeeded', 'partial_failed'] },
                        },
                        attributes: ['bookingId', 'amount', 'creditReturned', 'idempotencyKey'],
                        raw: true,
                    })
                    : [];
                const refundedByBooking = sumRefundsByBooking(refundRows);
                const mappedOrders = orderRows.map((row) => {
                    const plain = typeof row.get === 'function' ? row.get({ plain: true }) : row;
                    const finance = presentShopOrderFinance(
                        plain,
                        refundedByBooking.get(Number(plain.id)) || 0
                    );
                    return {
                        ...plain,
                        ...finance,
                    };
                });
                result.orders = mappedOrders;
                result.punctuality = summarizeOrderPunctuality(mappedOrders);

                // Orders this shop declined, with the reason + order detail, so
                // admin can see a per-shop decline history (not just per order).
                try {
                    const agentUserId = result.agentId;
                    const declineRows = await bookingAgentDecline.findAll({
                        where: { agentUserId },
                        order: [['createdAt', 'DESC'], ['id', 'DESC']],
                        limit: 50,
                        include: [
                            {
                                model: booking,
                                required: false,
                                attributes: [
                                    'id',
                                    'orderTrackId',
                                    'collectionDate',
                                    'deliveryDate',
                                    'bookingStatusId',
                                ],
                                include: [
                                    {
                                        model: users,
                                        as: 'customer',
                                        attributes: ['id', 'firstName', 'lastName'],
                                        required: false,
                                    },
                                ],
                            },
                        ],
                    });
                    result.declines = declineRows.map((row) => {
                        const p = typeof row.get === 'function' ? row.get({ plain: true }) : row;
                        const b = p.booking || {};
                        const c = b.customer || {};
                        return {
                            id: p.id,
                            reason: p.reason || null,
                            createdAt: p.createdAt,
                            bookingId: p.bookingId,
                            orderTrackId: b.orderTrackId || null,
                            collectionDate: b.collectionDate || null,
                            deliveryDate: b.deliveryDate || null,
                            bookingStatusId: b.bookingStatusId || null,
                            customerName:
                                [c.firstName, c.lastName].filter(Boolean).join(' ') || null,
                        };
                    });

                    const totalDeclines = await bookingAgentDecline.count({
                        where: { agentUserId },
                    });
                    const shopAddrId = Number(
                        result.shopAddressId ||
                            result.addressDb?.id ||
                            0
                    );
                    const acceptedCount = shopAddrId
                        ? await booking.count({
                              where: { laundryShopId: shopAddrId },
                          })
                        : 0;
                    const actedOn = totalDeclines + acceptedCount;
                    const rejectionRate =
                        actedOn > 0
                            ? Math.round((totalDeclines / actedOn) * 1000) / 10
                            : 0;

                    const reasonRows = await bookingAgentDecline.findAll({
                        where: { agentUserId },
                        attributes: ['reason'],
                        raw: true,
                    });
                    const {
                        buildDeclineReasonBreakdown,
                    } = require('../../constants/agentDeclineReasons');
                    result.declineStats = {
                        totalDeclines,
                        acceptedCount,
                        rejectionRate,
                        reasonBreakdown: buildDeclineReasonBreakdown(reasonRows),
                    };
                } catch (declineErr) {
                    console.warn(
                        '[getSingleShopData] declines skipped:',
                        declineErr.message
                    );
                    result.declines = [];
                    result.declineStats = {
                        totalDeclines: 0,
                        acceptedCount: 0,
                        rejectionRate: 0,
                        reasonBreakdown: [],
                    };
                }
            }

            return result;
    }

    /**
     * Get shop employees by business ID
     * @param {number} businessId - Business ID
     * @returns {Object} Shop employees data
     */
    async getShopEmployees(businessId) {
            const findShopData = await bussinessInformation.findOne({
                where: {
                    id: businessId
                },
                attributes: ['id','agentId']
            });
            const findEmployees = await users.findAll({
                where: {
                    employeeOff: findShopData.agentId,
                    classifiedAsId: 1
                }
            });
            return findEmployees;
    }
    

    /**
     * Get all employees with their shop information
     * @returns {Array} List of all employees with shop details
     */
    async getAllEmployeesWithShopInfo(zoneId = null) {
        const owners = await shopOwnerIdsInZone(zoneId);
        const allEmployees = await users.findAll({
            where: {
                ...(owners ? { employeeOff: { [Op.in]: owners } } : {}),
                classifiedAsId: 1,
                deletedAt: { [Op.is]: null }
            },
            limit: UNBOUNDED_LIST_SAFETY_MAX,
            attributes: [
                'id',
                'firstName',
                'lastName',
                'email',
                'phoneNum',
                'status',
                'image',
                'countryCode',
                'employeeOff',
                'roleId',
                'createdAt',
                'updatedAt'
            ],
            include: [
                {
                    model: roles,
                    attributes: ['id', 'name']
                }
            ],
            order: [['createdAt', 'DESC']]
        });

        // Get all unique agent IDs from employees
        const agentIds = [...new Set(allEmployees.map(emp => emp.employeeOff).filter(Boolean))];
        
        // Fetch all shops for these agents
        const shops = await bussinessInformation.findAll({
            where: {
                agentId: { [Op.in]: agentIds }
            },
            attributes: [
                'id',
                'shopName',
                'matchProfileOptions',
                'otherText',
                'shopAddressId',
                'agentId'
            ],
            include: [
                {
                    model: addressDb,
                    attributes: [
                        'id',
                        'streetAddress',
                        'province',
                        'district',
                        'postalCode',
                        'addressType',
                        'cityId',
                        'countryId',
                        'lat',
                        'lng'
                    ],
                    include: [
                        {
                            model: countries,
                            attributes: ['id', 'name', 'shortName', 'image']
                        },
                        {
                            model: cities,
                            attributes: ['id', 'name']
                        },
                        {
                            model: zone,
                            attributes: ['id', 'name', 'status', 'zoneMinimumAmount', 'serviceCharge', 'currencyUnitId'],
                            include: [
                                {
                                    model: units,
                                    as: 'currencyUnitZ',
                                    attributes: ['id', 'name', 'symbol'],
                                    required: false,
                                },
                            ],
                        }
                    ]
                }
            ]
        });

        // Create a map of agentId -> shop info
        const shopMap = {};
        shops.forEach(shop => {
            shopMap[shop.agentId] = shop;
        });

        // Attach shop info to each employee
        const employeesWithShops = allEmployees.map(employee => {
            const employeeData = employee.toJSON();
            const shopInfo = employeeData.employeeOff ? shopMap[employeeData.employeeOff] : null;
            return {
                ...employeeData,
                shopInfo: shopInfo || null
            };
        });

        return {
            employees: employeesWithShops
        };
    }

    /**
     * Soft delete shop (shop details, user, and address)
     * @param {number} shopId - Shop ID
     * @returns {Object} Deletion result
     */
    async deleteShop(shopId) {
        // Check if shop exists
        const shopExists = await bussinessInformation.findOne({
            where: {
                id: shopId
            },
            include: [
                {
                    model: addressDb,
                    attributes: ['id']
                }
            ]
        });

        if (!shopExists) {
            throw new NotFoundError('Shop not found');
        }

        // Check if shop is already deleted
        if (shopExists.deletedAt) {
            throw new ConflictError('Shop is already deleted');
        }

        // Get shop details
        const agentId = shopExists.agentId;
        const shopAddressId = shopExists.shopAddressId;

        // Check if shop has any active bookings
        const activeBookings = await booking.count({
            where: {
                laundryShopId: shopAddressId,
                bookingStatusId: {
                    [Op.notIn]: [17, 19, 23] // Exclude completed, cancelled, and failed bookings
                }
            }
        });

        if (activeBookings > 0) {
            throw new UnprocessableEntityError(`Shop has ${activeBookings} active booking(s). Please complete or cancel all bookings first.`);
        }

        // Soft delete the shop (bussinessInformation)
        const deletedShop = await bussinessInformation.destroy({
            where: {
                id: shopId
            }
        });

        if (!deletedShop) {
            throw new ValidationError('Failed to delete shop');
        }

        // Soft delete the associated user (agent)
        if (agentId) {
            await users.destroy({
                where: {
                    id: agentId
                }
            });
        }

        // Soft delete the associated address
        if (shopAddressId) {
            await addressDb.destroy({
                where: {
                    id: shopAddressId
                }
            });
        }

        return {
            shopId,
            message: 'Shop, user, and address deleted successfully'
        };
    }

    /**
     * Update a shop's profile + settings from the admin shop-detail Settings
     * tab. `shopId` is the bussinessInformation id (falls back to owner user id
     * / shop address id, same resolution as getSingleShopData).
     *
     * Persists only fields with real columns: shopName / website / description /
     * adminNotes / collectionMethod / deliveryMethod / leadTimeHours /
     * maxActiveOrders (bussinessInformation), email / phoneNum (owner user), and
     * streetAddress (shop address). Empty/undefined fields are left unchanged.
     */
    async updateLaundryShop(shopId, body = {}) {
        const id = parseInt(shopId, 10);
        if (!Number.isFinite(id) || id <= 0) {
            throw new NotFoundError('Shop not found');
        }

        // Resolve the business row (same 3-key order as getSingleShopData).
        const bizAttrs = ['id', 'agentId', 'shopAddressId'];
        let biz = await bussinessInformation.findOne({ where: { id }, attributes: bizAttrs });
        if (!biz) biz = await bussinessInformation.findOne({ where: { agentId: id }, attributes: bizAttrs });
        if (!biz) biz = await bussinessInformation.findOne({ where: { shopAddressId: id }, attributes: bizAttrs });
        if (!biz) throw new NotFoundError('Shop not found');

        const ownerUserId = biz.agentId;

        // Owner email / phone: checked before anything is saved, so a refused value leaves the
        // shop as it was.
        const ownerUpdate = {};
        const owner = ownerUserId
            ? await users.findOne({ where: { id: ownerUserId }, attributes: ['id', 'email', 'phoneNum', 'countryCode'] })
            : null;
        if (owner) {
            if (body.email != null && String(body.email).trim()) {
                ownerUpdate.email = await emailForUpdate(users, owner, body.email, ACCOUNT_KIND.SHOP);
            }
            if (body.countryCode != null && String(body.countryCode).trim()) {
                ownerUpdate.countryCode = String(body.countryCode).trim();
            }
            if (body.phone != null && String(body.phone).trim()) {
                const phone = String(body.phone).trim();
                await phoneForUpdate(users, owner, {
                    phoneNum: phone, countryCode: ownerUpdate.countryCode, forKind: ACCOUNT_KIND.SHOP,
                });
                ownerUpdate.phoneNum = phone.replace(/[^\d]/g, '') || phone;
            }
        }

        // ---- bussinessInformation columns ----
        const bizUpdate = {};
        const setIf = (key, value) => {
            if (value !== undefined) bizUpdate[key] = value;
        };
        if (body.shopName != null && String(body.shopName).trim()) {
            bizUpdate.shopName = String(body.shopName).trim();
        }
        setIf('website', body.website != null ? String(body.website).trim() || null : undefined);
        setIf('description', body.description != null ? String(body.description).trim() || null : undefined);
        setIf('adminNotes', body.adminNotes != null ? String(body.adminNotes).trim() || null : undefined);
        setIf('collectionMethod', body.collectionMethod != null ? String(body.collectionMethod).trim() || null : undefined);
        setIf('deliveryMethod', body.deliveryMethod != null ? String(body.deliveryMethod).trim() || null : undefined);
        if (body.leadTimeHours !== undefined && body.leadTimeHours !== '' && body.leadTimeHours !== null) {
            const n = Number(body.leadTimeHours);
            if (Number.isFinite(n) && n >= 0) bizUpdate.leadTimeHours = Math.round(n);
        }
        if (body.maxActiveOrders !== undefined && body.maxActiveOrders !== '' && body.maxActiveOrders !== null) {
            const n = Number(body.maxActiveOrders);
            if (Number.isFinite(n) && n >= 0) bizUpdate.maxActiveOrders = Math.round(n);
        }
        if (Object.keys(bizUpdate).length > 0) {
            await bussinessInformation.update(bizUpdate, { where: { id: biz.id } });
        }

        // ---- owner user (email / phone) ----
        if (Object.keys(ownerUpdate).length > 0) {
            await users.update(ownerUpdate, { where: { id: ownerUserId } });
        }

        // ---- shop address (street address only; structured parts stay put) ----
        if (body.address != null && String(body.address).trim()) {
            const addr = await addressDb.findOne({
                where: { userId: ownerUserId, addressType: 'LaundaryShopAddress' },
                attributes: ['id'],
            });
            if (addr) {
                await addressDb.update(
                    { streetAddress: String(body.address).trim() },
                    { where: { id: addr.id } }
                );
            }
        }

        return this.getSingleShopData(biz.id);
    }

    /**
     * Resolve bussinessInformation → laundryShopId (addressDb id) for customer
     * analytics. Accepts business id, owner user id, or shop address id.
     */
    async resolveShopAddressId(shopId) {
        const id = parseInt(shopId, 10);
        if (!Number.isFinite(id) || id <= 0) {
            throw new NotFoundError('Shop not found');
        }
        const bizAttrs = ['id', 'shopName', 'shopAddressId', 'agentId'];
        let biz = await bussinessInformation.findOne({ where: { id }, attributes: bizAttrs });
        if (!biz) {
            biz = await bussinessInformation.findOne({
                where: { agentId: id },
                attributes: bizAttrs,
            });
        }
        if (!biz) {
            biz = await bussinessInformation.findOne({
                where: { shopAddressId: id },
                attributes: bizAttrs,
            });
        }
        if (!biz || !biz.shopAddressId) {
            throw new NotFoundError('Shop not found');
        }
        return {
            businessInfoId: biz.id,
            shopAddressId: biz.shopAddressId,
            shopName: biz.shopName || `Shop #${biz.shopAddressId}`,
        };
    }

    /**
     * Customers for a shop: full list + returning subset + top-N by spend.
     * Query: top=5|10 (default 10), returningOnly=1 filters the main list.
     */
    async getShopCustomers(shopId, query = {}) {
        const adminBookingAssignService = require('./adminBookingAssignService');
        const { getReturningCustomerMinCompleted } = require('../../utils/returningCustomerThreshold');
        const RETURNING_CUSTOMER_MIN_COMPLETED = await getReturningCustomerMinCompleted();

        const resolved = await this.resolveShopAddressId(shopId);
        const topRaw = Number(query.top);
        const topN = topRaw === 5 || topRaw === 10 ? topRaw : 10;
        const returningOnly =
            query.returningOnly === true ||
            query.returningOnly === 1 ||
            query.returningOnly === '1' ||
            query.returningOnly === 'true';

        const customers = await adminBookingAssignService.getShopCustomerHistory(
            resolved.shopAddressId,
            { limit: 500 }
        );

        const customerShopExclusionService = require('./customerShopExclusionService');
        let exclusionByCustomer = new Map();
        try {
            const exclusions = await customerShopExclusionService.listForShop(
                resolved.shopAddressId
            );
            exclusionByCustomer = new Map(
                exclusions.map((e) => [Number(e.customerId), e])
            );
        } catch (err) {
            console.warn(
                '[getShopCustomers] exclusions skipped:',
                err?.message || err
            );
        }

        const customerShopAssignmentService = require('./customerShopAssignmentService');
        let assignmentByCustomer = new Map();
        try {
            assignmentByCustomer =
                await customerShopAssignmentService.getActiveAssignmentsForCustomers(
                    customers.map((c) => c.customerId)
                );
        } catch (err) {
            console.warn(
                '[getShopCustomers] assignments skipped:',
                err?.message || err
            );
        }

        const withMeta = customers.map((c) => {
            const ex = exclusionByCustomer.get(Number(c.customerId));
            const assignment = assignmentByCustomer.get(Number(c.customerId));
            const assignedHere =
                assignment != null &&
                Number(assignment.shopAddressId) ===
                    Number(resolved.shopAddressId);
            return {
                ...c,
                isExcluded: Boolean(ex),
                exclusionId: ex?.id || null,
                exclusionReason: ex?.reason || null,
                excludedAt: ex?.createdAt || null,
                hasActiveAssignment: Boolean(assignment),
                isAssignedHere: assignedHere,
                activeAssignment: assignment || null,
                assignedShopName: assignment?.shopName || null,
                assignedShopAddressId: assignment?.shopAddressId || null,
            };
        });

        const returning = withMeta.filter((c) => c.isReturning);
        const topReturning = [...returning]
            .sort(
                (a, b) =>
                    (b.totalSpend || 0) - (a.totalSpend || 0) ||
                    (b.completedOrders || 0) - (a.completedOrders || 0)
            )
            .slice(0, topN);

        const sumSpend = (list) =>
            list.reduce((acc, row) => acc + (Number(row.totalSpend) || 0), 0);

        const list = returningOnly ? returning : withMeta;
        const excludedCount = withMeta.filter((c) => c.isExcluded).length;
        const assignedCount = withMeta.filter((c) => c.hasActiveAssignment).length;

        let recentRoutingEvents = [];
        try {
            recentRoutingEvents =
                await customerShopAssignmentService.listRoutingEventsForShop(
                    resolved.shopAddressId,
                    { limit: 15 }
                );
        } catch (err) {
            console.warn(
                '[getShopCustomers] routing events skipped:',
                err?.message || err
            );
        }

        return {
            shopId: resolved.shopAddressId,
            businessInfoId: resolved.businessInfoId,
            shopName: resolved.shopName,
            returningThreshold: RETURNING_CUSTOMER_MIN_COMPLETED,
            summary: {
                totalCustomers: withMeta.length,
                returningCustomers: returning.length,
                excludedCustomers: excludedCount,
                assignedCustomers: assignedCount,
                totalSpend: sumSpend(withMeta),
                returningSpend: sumSpend(returning),
            },
            topReturning,
            topN,
            recentRoutingEvents,
            customers: list,
        };
    }
}

module.exports = new ShopManagementService();
