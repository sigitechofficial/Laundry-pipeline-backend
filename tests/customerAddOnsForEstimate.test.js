'use strict';

/**
 * GET /customer/addOnServices gives the Services screen of the customer app the add-ons
 * the shop app offers: the same getAllAddOnServices({ activeOnly: true, zoneId }) call, so
 * an add-on switched off or removed in the admin panel, a zone override or a zone price
 * shows the same in both apps. It is a public reader, like /serviceDetail (the screen
 * is open to guests and only shows an estimate).
 *
 * Loads customerOrderService with everything except the two catalogue services stubbed
 * (no models, Redis or config.json), then the real routes/customer.js the same way.
 *   node tests/customerAddOnsForEstimate.test.js
 */

const assert = require('assert');
const path = require('path');
const Module = require('module');

const deepStub = new Proxy(function stub() {}, {
    get: (target, key) => (key === 'then' ? undefined : deepStub),
    apply: () => deepStub,
    construct: () => deepStub,
});

const calls = { resolve: [], addOns: [] };
const zoneCatalogStub = {
    async resolveCatalogZoneId(args) {
        calls.resolve.push(args);
        return args.zoneId ? Number(args.zoneId) : (args.lat ? 7 : null);
    },
};
const addOnServicesStub = {
    async getAllAddOnServices(args) {
        calls.addOns.push(args);
        return [
            {
                id: 11,
                name: 'Stain Removal',
                price: 2,
                addOnCategoryId: 3,
                category: { id: 3, name: 'Stain care', status: true, extra: 'x' },
                subCategoryIds: [5, 6],
                originalPrice: 2.5,
                saving: 0.5,
                hasDiscount: true,
                appliedDiscount: { type: 'percentage', value: 20 },
                createdAt: 'not sent',
            },
            { id: 12, name: 'Crease', price: '1.50', addOnCategoryId: null, subCategoryIds: null },
        ];
    },
};

const serviceFile = path.join(__dirname, '..', 'services', 'Customer', 'customerOrderService.js');
const REAL = new Set(['sequelize', 'moment-timezone', 'dotenv', 'assert']);
const originalLoad = Module._load;
Module._load = function load(request, parent, isMain) {
    if (parent && parent.filename === serviceFile) {
        if (request === '../Admin/zoneCatalogService') return zoneCatalogStub;
        if (request === '../Admin/addOnServicesService') return addOnServicesStub;
        if (!REAL.has(request)) return deepStub;
    }
    return originalLoad.call(this, request, parent, isMain);
};
const customerOrderService = require(serviceFile);
Module._load = originalLoad;

(async () => {
    const byCoords = await customerOrderService.addOnServicesForEstimate({ lat: '51.5', lng: '-0.1' });
    assert.deepStrictEqual(calls.resolve[0], { lat: '51.5', lng: '-0.1', zoneId: undefined });
    assert.deepStrictEqual(calls.addOns[0], { activeOnly: true, zoneId: 7 },
        'only active add-ons, priced for the zone of the coordinates');
    assert.strictEqual(byCoords.data.catalogZoneId, 7);
    assert.strictEqual(byCoords.data.pricesFinal, true);

    const [stain, crease] = byCoords.data.addOns;
    assert.deepStrictEqual(stain, {
        id: 11,
        name: 'Stain Removal',
        price: 2,
        addOnCategoryId: 3,
        category: { id: 3, name: 'Stain care', status: true },
        subCategoryIds: [5, 6],
        originalPrice: 2.5,
        saving: 0.5,
        hasDiscount: true,
        appliedDiscount: { type: 'percentage', value: 20 },
    });
    assert.strictEqual(crease.price, 1.5, 'price is a number');
    assert.strictEqual(crease.category, null);
    assert.deepStrictEqual(crease.subCategoryIds, []);
    assert.strictEqual(crease.hasDiscount, false);

    await customerOrderService.addOnServicesForEstimate({ zoneId: '4' });
    assert.deepStrictEqual(calls.addOns[1], { activeOnly: true, zoneId: 4 }, 'an explicit zone wins');

    const noZone = await customerOrderService.addOnServicesForEstimate({});
    assert.deepStrictEqual(calls.addOns[2], { activeOnly: true, zoneId: null });
    assert.strictEqual(noZone.data.pricesFinal, false, 'master prices are only a guide');

    // Public route, next to /serviceDetail.
    const passThrough = (req, res, next) => next();
    const validateAccessToken = (req, res, next) => next();
    const validateAccessTokenOrGuest = (req, res, next) => next();
    const controllerStub = new Proxy({}, { get: () => async () => {} });
    const ROUTE_STUBS = {
        '../middlewares/accessToken': validateAccessToken,
        '../middlewares/accessTokenOrGuest': validateAccessTokenOrGuest,
        '../middlewares/guestAccessToken': passThrough,
        '../middlewares/asyncHandler': (fn) => fn,
        '../middlewares/otpRateLimit': {
            otpIssueIpLimit: passThrough,
            otpVerifyIpLimit: passThrough,
            passwordResetIpLimit: passThrough,
        },
        '../middlewares/promotionRateLimit': {
            promoCodeRateLimit: passThrough,
            promoEvaluateRateLimit: passThrough,
            referralRateLimit: passThrough,
        },
        '../middlewares/postcodeRateLimit': {
            postcodeAutocompleteRateLimit: passThrough,
            postcodeValidateRateLimit: passThrough,
        },
        './driver': {},
    };
    Module._load = function load(request, parent, isMain) {
        if (Object.prototype.hasOwnProperty.call(ROUTE_STUBS, request)) return ROUTE_STUBS[request];
        if (request.startsWith('../controllers/')) return controllerStub;
        return originalLoad.call(this, request, parent, isMain);
    };
    const router = require('../routes/customer');
    Module._load = originalLoad;
    const stack = (router._router || router.router || router).stack;
    const route = stack.find((l) => l.route && l.route.path === '/addOnServices' && l.route.methods.get);
    assert.ok(route, 'GET /addOnServices exists');
    const handlers = route.route.stack.map((l) => l.handle);
    assert.ok(!handlers.includes(validateAccessToken), 'guests are not refused');
    assert.ok(!handlers.includes(validateAccessTokenOrGuest), 'public, like /serviceDetail');

    console.log('customerAddOnsForEstimate.test.js: ok');
    process.exit(0);
})().catch((err) => {
    console.error(err);
    process.exit(1);
});
