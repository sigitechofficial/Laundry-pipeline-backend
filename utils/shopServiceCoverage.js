'use strict';

/**
 * Does a shop offer every service on an order?
 *
 * The same rule the order broadcast uses (customerOrderService
 * bookingEventSentCheckTheShops): a shop only sees an order when its owner
 * actively offers EVERY service the customer picked (agentSelectServices,
 * status = true). Admin assignment follows it too, so an order with Eco Dry
 * Clean can't be handed to a shop that doesn't do Eco Dry Clean.
 */

const { Op } = require('sequelize');

function models() {
    // Lazy: keeps this module loadable in unit tests without a database.
    return require('../models');
}

/** Distinct service ids the customer picked on this booking. */
async function bookingServiceIds(bookingId, deps = {}) {
    const { customerSelectedService } = deps.models || models();
    const rows = await customerSelectedService.findAll({
        where: { bookingId },
        attributes: ['serviceId'],
    });
    return [
        ...new Set(
            rows
                .map((r) => Number(r.serviceId))
                .filter((id) => Number.isFinite(id) && id > 0)
        ),
    ];
}

/** id → name for the given services (deleted ones too, so old orders still read). */
async function serviceNames(serviceIds, deps = {}) {
    if (!serviceIds.length) return new Map();
    const { service } = deps.models || models();
    const rows = await service.findAll({
        where: { id: { [Op.in]: serviceIds } },
        attributes: ['id', 'name'],
        paranoid: false,
    });
    return new Map(rows.map((r) => [Number(r.id), r.name]));
}

/** owner user id → Set of service ids that owner actively offers (among serviceIds). */
async function offeredServicesByOwner(ownerUserIds, serviceIds, deps = {}) {
    const result = new Map();
    const owners = [...new Set(ownerUserIds.map(Number).filter(Boolean))];
    owners.forEach((id) => result.set(id, new Set()));
    if (!owners.length || !serviceIds.length) return result;
    const { agentSelectServices } = deps.models || models();
    const rows = await agentSelectServices.findAll({
        // agentServiceId is the owner's user id (users.hasMany agentServices).
        where: {
            agentServiceId: { [Op.in]: owners },
            serviceId: { [Op.in]: serviceIds },
            status: true,
        },
        attributes: ['agentServiceId', 'serviceId'],
    });
    rows.forEach((r) => {
        const set = result.get(Number(r.agentServiceId));
        if (set) set.add(Number(r.serviceId));
    });
    return result;
}

/**
 * For each shop owner: which of the order's services it does not offer.
 * An order with no services on record blocks nobody (nothing to check).
 *
 * @returns {Promise<{ required: {id:number,name:string}[], missingByOwner: Map<number, {id:number,name:string}[]> }>}
 */
async function coverageForBooking(bookingId, ownerUserIds, deps = {}) {
    const required = await bookingServiceIds(bookingId, deps);
    const [names, offered] = await Promise.all([
        serviceNames(required, deps),
        offeredServicesByOwner(ownerUserIds, required, deps),
    ]);
    const label = (id) => ({ id, name: names.get(id) || `Service #${id}` });
    const missingByOwner = new Map();
    for (const [ownerId, set] of offered) {
        missingByOwner.set(
            ownerId,
            required.filter((id) => !set.has(id)).map(label)
        );
    }
    return { required: required.map(label), missingByOwner };
}

/** "Eco Dry Clean" / "Eco Dry Clean and Laundry" / "A, B and C". */
function joinNames(list) {
    const names = list.map((s) => s.name);
    if (names.length <= 1) return names.join('');
    return `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`;
}

module.exports = {
    bookingServiceIds,
    offeredServicesByOwner,
    coverageForBooking,
    joinNames,
};
