'use strict';

const otpGenerator = require('otp-generator');
const { Op } = require('sequelize');
const { bookingTipAmountFromTips } = require('../../utils/bookingTips');
const db = require('../../models');
const {
  booking,
  recurringPlan,
  customerSelectedService,
  customerSelectedServiceAddOn,
  customerSelectedServiceLine,
  bookingPreference,
  billingDetails,
  tip,
  users,
  addressDb,
  zone,
  customerOriginalServiceSnapshot,
  customerOriginalPreferenceSnapshot,
  customerSelectedRepairItem,
  customerSelectedRepairItemOption,
  customerSelectedRepairItemImage,
} = db;
const {
  getOrderExpireTime,
  PREFERRED_SHOP_WINDOW_MINUTES,
} = require('../../utils/bookingTimeZone');
const { getCountryContextFromZoneId } = require('../../utils/countryTimeZone');
const { getAfterHoursOrderExpireTime } = require('../../utils/afterHoursBooking');
const {
  saveCollectionImages,
  getCollectionImages,
} = require('../../utils/bookingCollectionImages');
const {
  isAnyShopOpenInZone,
  isPlatformOpenNow,
} = require('../../utils/shopWorkingHours');
const {
  looksLikeCustomerIntentRow,
  pickCustomerIntentCloneSource,
} = require('../../utils/recurringCloneIntent');
const { isUserBlocked } = require('../../utils/accountBlocked');

const RECURRING_INTERVAL_DAYS = {
  'just once': 0,
  weekly: 7,
  'every two weeks': 14,
  'every four weeks': 28,
};

function normalizeFrequencyLabel(value) {
  const raw = String(value || '').trim().toLowerCase();
  if (raw === 'just once' || raw === 'just once.') return 'Just Once';
  if (raw === 'weekly') return 'Weekly';
  if (raw === 'every two weeks') return 'Every two weeks';
  if (raw === 'every four weeks') return 'Every four weeks';
  return 'Just Once';
}

function getRecurringIntervalDays(value) {
  const key = String(value || '').trim().toLowerCase();
  return RECURRING_INTERVAL_DAYS[key] || 0;
}

function isRecurringFrequency(value) {
  return getRecurringIntervalDays(value) > 0;
}

function shiftDateByDays(input, days) {
  const base = new Date(input);
  if (!Number.isFinite(base.getTime())) return null;
  const out = new Date(base);
  out.setUTCDate(out.getUTCDate() + Number(days || 0));
  return out;
}

/**
 * Next cycle's collection / delivery dates: the previous ones plus one interval,
 * moved on by further intervals until the pickup is at least tomorrow. A paused
 * plan, a failed run or a late scheduler would otherwise create an order for a
 * pickup in the past (or later today, after the slot has gone).
 */
function nextCycleDates(collectionDate, deliveryDate, intervalDays, now = new Date()) {
  let collection = shiftDateByDays(collectionDate, intervalDays);
  let delivery = shiftDateByDays(deliveryDate, intervalDays);
  if (!collection || !delivery || !(intervalDays > 0)) return { collection, delivery, skippedCycles: 0 };
  const earliest = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1));
  let skippedCycles = 0;
  while (collection < earliest && skippedCycles < 520) {
    collection = shiftDateByDays(collection, intervalDays);
    delivery = shiftDateByDays(delivery, intervalDays);
    skippedCycles += 1;
  }
  return { collection, delivery, skippedCycles };
}

/**
 * Map a booking frequency label → the runtime-settings key that holds its
 * test-mode interval (minutes). "Just Once" never auto-generates, so it has
 * no key. Unknown labels fall through to the shared legacy fallback.
 */
const FREQUENCY_TEST_INTERVAL_SETTING_KEY = {
  weekly: 'recurringTestIntervalMinutesWeekly',
  'every two weeks': 'recurringTestIntervalMinutesEveryTwoWeeks',
  'every four weeks': 'recurringTestIntervalMinutesEveryFourWeeks',
};

/**
 * The effective GENERATION interval (in ms) for a recurring frequency.
 *
 * Normally this is the frequency's real cadence (7 / 14 / 28 days). When the
 * admin runtime setting `recurringTestModeEnabled` is ON, each frequency uses
 * its own per-frequency test-interval (minutes). A shared legacy fallback
 * (`recurringTestIntervalMinutes`) covers older deploys / missing keys.
 *
 * NOTE: this only controls WHEN the next order is generated. The generated
 * order's own collection/delivery dates still shift by the real day interval
 * (see shiftDateByDays usage) so the cloned order always carries sane dates.
 */
async function getEffectiveIntervalMs(frequency) {
  const runtimeSettings = require('../Admin/runtimeSettingsService');
  let testMode = false;
  try {
    testMode = await runtimeSettings.getBoolean('recurringTestModeEnabled');
  } catch (_) {
    testMode = false;
  }
  if (testMode) {
    const freqKey = String(frequency || '').trim().toLowerCase();
    const perFreqKey = FREQUENCY_TEST_INTERVAL_SETTING_KEY[freqKey] || null;
    let minutes = null;
    if (perFreqKey) {
      try {
        minutes = await runtimeSettings.getInteger(perFreqKey);
      } catch (_) {
        minutes = null;
      }
    }
    if (!Number.isFinite(Number(minutes)) || Number(minutes) < 1) {
      try {
        minutes = await runtimeSettings.getInteger('recurringTestIntervalMinutes');
      } catch (_) {
        minutes = 3;
      }
    }
    return Math.max(1, Number(minutes) || 1) * 60 * 1000;
  }
  const days = getRecurringIntervalDays(frequency);
  return days * 24 * 60 * 60 * 1000;
}

/**
 * When the next cycle should be generated, measured from `fromInstant`
 * (usually now). Returns null for non-recurring / zero interval.
 */
async function computeNextRunAt(fromInstant, frequency) {
  const ms = await getEffectiveIntervalMs(frequency);
  if (!ms || ms <= 0) return null;
  const base = new Date(fromInstant);
  if (!Number.isFinite(base.getTime())) return null;
  return new Date(base.getTime() + ms);
}

function makeOrderTrackSuffix() {
  return otpGenerator.generate(6, {
    lowerCaseAlphabets: false,
    upperCaseAlphabets: false,
    specialChars: false,
  });
}

async function ensurePlanForBooking(bookingId, transaction) {
  const row = await booking.findByPk(bookingId, { transaction });
  if (!row) return null;
  if (!isRecurringFrequency(row.frequency)) return null;
  const runtimeSettings = require('../Admin/runtimeSettingsService');
  const maxFailures = await runtimeSettings.getInteger('recurringMaxFailuresBeforePause');

  if (row.recurringPlanId) {
    return recurringPlan.findByPk(row.recurringPlanId, { transaction });
  }

  const rootSourceBookingId = row.recurringSourceBookingId || row.id;
  let plan = await recurringPlan.findOne({
    where: { sourceBookingId: rootSourceBookingId },
    transaction,
  });

  if (!plan) {
    // Arm the first cycle one interval AFTER the order is placed (now), so the
    // next order is generated on schedule — NOT immediately on completion.
    const firstRunAt = await computeNextRunAt(new Date(), row.frequency);
    plan = await recurringPlan.create(
      {
        customerId: row.customerId,
        sourceBookingId: rootSourceBookingId,
        frequency: normalizeFrequencyLabel(row.frequency),
        status: 'active',
        nextRunAt: firstRunAt,
        lastGeneratedFromBookingId: null,
        lastGeneratedAt: null,
        failureCount: 0,
        maxFailures,
      },
      { transaction }
    );
  }

  await row.update({ recurringPlanId: plan.id }, { transaction });
  return plan;
}

async function loadIntentRowsForClone(sourceBookingId, transaction) {
  try {
    const {
      ensureCustomerDeclaredSnapshot,
    } = require('../Agent/customerDeclaredServicesService');
    // Joins the caller's transaction: it holds the source booking's row lock.
    await ensureCustomerDeclaredSnapshot(sourceBookingId, { transaction });
  } catch (err) {
    console.warn(
      `[recurring] snapshot ensure failed for ${sourceBookingId}:`,
      err?.message || err
    );
  }

  const snapshotRows = await customerOriginalServiceSnapshot.findAll({
    where: { bookingId: sourceBookingId },
    include: [
      {
        model: customerOriginalPreferenceSnapshot,
        as: 'preferences',
        required: false,
      },
    ],
    order: [['id', 'ASC']],
    transaction,
  });

  const cssRows = await customerSelectedService.findAll({
    where: { bookingId: sourceBookingId },
    include: [
      {
        model: bookingPreference,
        as: 'selectedServicePreferences',
        required: false,
      },
    ],
    order: [['id', 'ASC']],
    transaction,
  });

  return pickCustomerIntentCloneSource({
    snapshotRows: snapshotRows.map((row) => row.get({ plain: true })),
    cssRows: cssRows.map((row) => row.get({ plain: true })),
  });
}

async function cloneCustomerDeclaredRepairs({
  sourceBookingId,
  newBookingId,
  newCssByServiceId,
  zoneId,
  transaction,
}) {
  const sourceCss = await customerSelectedService.findAll({
    where: { bookingId: sourceBookingId },
    attributes: ['id', 'serviceId', 'subCategoryId'],
    transaction,
  });
  const intentCssIds = new Set(
    sourceCss.filter(looksLikeCustomerIntentRow).map((row) => row.id)
  );
  const declaredServiceIds = new Set(
    [...newCssByServiceId.keys()].map((id) => Number(id)).filter(Number.isFinite)
  );

  const repairs = await customerSelectedRepairItem.findAll({
    where: { bookingId: sourceBookingId },
    include: [
      { model: customerSelectedRepairItemOption, as: 'options', required: false },
      { model: customerSelectedRepairItemImage, as: 'images', required: false },
    ],
    order: [['id', 'ASC']],
    transaction,
  });

  for (const repair of repairs) {
    const plain = repair.get({ plain: true });
    const parentId = plain.customerSelectedServiceId;
    if (parentId && intentCssIds.size && !intentCssIds.has(parentId)) {
      continue;
    }
    const serviceId = Number(plain.serviceId);
    if (Number.isFinite(serviceId) && declaredServiceIds.size && !declaredServiceIds.has(serviceId)) {
      continue;
    }
    const created = await customerSelectedRepairItem.create(
      {
        bookingId: newBookingId,
        customerSelectedServiceId: Number.isFinite(serviceId)
          ? newCssByServiceId.get(serviceId) || null
          : null,
        serviceId,
        repairGarmentId: plain.repairGarmentId,
        garmentName: plain.garmentName,
        quantity: plain.quantity || 1,
        instruction: plain.instruction || null,
      },
      { transaction }
    );

    for (const option of plain.options || []) {
      let optionPrice = option.price || 0;
      if (option.repairOptionId && zoneId) {
        try {
          const zoneCatalogService = require("../Admin/zoneCatalogService");
          const resolved = await zoneCatalogService.resolvePrice(zoneId, {
            repairOptionId: option.repairOptionId,
          });
          optionPrice = resolved.price;
        } catch (_) {
          /* keep snapshot if catalog gone */
        }
      }
      await customerSelectedRepairItemOption.create(
        {
          customerSelectedRepairItemId: created.id,
          repairOptionId: option.repairOptionId,
          optionName: option.optionName,
          price: optionPrice,
        },
        { transaction }
      );
    }
    for (const image of plain.images || []) {
      await customerSelectedRepairItemImage.create(
        {
          customerSelectedRepairItemId: created.id,
          imageUrl: image.imageUrl,
          sortOrder: image.sortOrder || 1,
        },
        { transaction }
      );
    }
  }
}

async function cloneServiceRows(sourceBookingId, newBookingId, zoneId, transaction) {
  const picked = await loadIntentRowsForClone(sourceBookingId, transaction);
  const rows = picked.rows || [];
  const now = new Date();
  const newCssByServiceId = new Map();

  if (!rows.length) {
    console.warn(
      `[recurring] no customer-intent services to clone from booking=${sourceBookingId}`
    );
    return { serviceIds: [] };
  }

  const zoneCatalogService = require("../Admin/zoneCatalogService");
  for (const plain of rows) {
    const serviceId = Number(plain.serviceId);
    let categoryPrice = plain.categoryPrice ?? null;
    const subCategoryId = plain.subCategoryId || null;
    if (subCategoryId && zoneId) {
      try {
        const resolved = await zoneCatalogService.resolvePrice(zoneId, {
          subCategoryId,
        });
        categoryPrice = resolved.price;
      } catch (_) {
        /* keep prior snapshot if item disappeared */
      }
    }
    const created = await customerSelectedService.create(
      {
        bookingId: newBookingId,
        serviceId: Number.isFinite(serviceId) ? serviceId : plain.serviceId,
        categoryId: plain.categoryId || null,
        subCategoryId,
        date: plain.date || now,
        time: plain.time || '00:00:00',
        servicePrice: null,
        categoryPrice,
        items: plain.items ?? null,
        bags: plain.bags ?? null,
        status: true,
        serviceInstruction: plain.serviceInstruction || null,
      },
      { transaction }
    );
    if (Number.isFinite(serviceId)) {
      newCssByServiceId.set(serviceId, created.id);
    }

    const prefs = plain.preferences || plain.selectedServicePreferences || [];
    if (prefs.length) {
      await bookingPreference.bulkCreate(
        prefs.map((p) => ({
          bookingId: newBookingId,
          customerSelectedServiceId: created.id,
          preferenceTypeId: p.preferenceTypeId,
          preferenceValueId: p.preferenceValueId,
          parentPreferenceValueId: p.parentPreferenceValueId || null,
          preferenceInstruction: p.preferenceInstruction || null,
          createdAt: now,
          updatedAt: now,
        })),
        { transaction }
      );
    }
  }

  const bookingLevelPrefs = await customerOriginalPreferenceSnapshot.findAll({
    where: { bookingId: sourceBookingId, snapshotServiceId: null },
    order: [['id', 'ASC']],
    transaction,
  });
  if (bookingLevelPrefs.length) {
    await bookingPreference.bulkCreate(
      bookingLevelPrefs.map((p) => {
        const plain = p.get({ plain: true });
        return {
          bookingId: newBookingId,
          customerSelectedServiceId: null,
          preferenceTypeId: plain.preferenceTypeId,
          preferenceValueId: plain.preferenceValueId,
          parentPreferenceValueId: plain.parentPreferenceValueId || null,
          preferenceInstruction: plain.preferenceInstruction || null,
          createdAt: now,
          updatedAt: now,
        };
      }),
      { transaction }
    );
  }

  await cloneCustomerDeclaredRepairs({
    sourceBookingId,
    newBookingId,
    newCssByServiceId,
    zoneId,
    transaction,
  });

  return {
    serviceIds: [...newCssByServiceId.keys()],
    cloneSource: picked.source,
  };
}

async function applyAssignmentVisibility({
  bookingId,
  customerId,
  zoneId,
  servicesPayload,
  collectionDate,
  collectionTimeFrom,
  collectionTimeTo,
  deliveryDate,
  deliveryTimeFrom,
  deliveryTimeTo,
}) {
  const runtimeSettings = require('../Admin/runtimeSettingsService');
  const customerOrderService = require('./customerOrderService');
  // The zone's country zone: the same operational zone the booking was created with.
  const resolvedCountry = await getCountryContextFromZoneId(zoneId);
  const resolvedTz = resolvedCountry.ianaTimeZone;

  const platformOpen = await isPlatformOpenNow(resolvedCountry.countryId);
  const zoneOpen = platformOpen && (await isAnyShopOpenInZone(zoneId));

  if (!platformOpen) {
    const afterHoursExpiry = await getAfterHoursOrderExpireTime(
      resolvedCountry.countryId,
      new Date()
    );
    await booking.update(
      {
        agentBroadcastHeld: true,
        agentVisibleAt: null,
        orderExpireTime: afterHoursExpiry.orderExpireTime,
        placedOutsidePlatformHours: true,
        preferredShopAgentId: null,
        preferredShopExpiresAt: null,
        preferredShopBroadcastDone: false,
      },
      { where: { id: bookingId } }
    );
    return { agentBroadcastHeld: true, notifiedCount: 0, mode: 'held_after_hours' };
  }

  if (!zoneOpen) {
    await booking.update(
      {
        agentBroadcastHeld: true,
        agentVisibleAt: null,
        orderExpireTime: null,
        placedOutsidePlatformHours: false,
        preferredShopAgentId: null,
        preferredShopExpiresAt: null,
        preferredShopBroadcastDone: false,
      },
      { where: { id: bookingId } }
    );
    return { agentBroadcastHeld: true, notifiedCount: 0, mode: 'held_zone_closed' };
  }

  const preferredEnabled = await runtimeSettings.getBoolean('preferredShopEnabled');
  const preferredWindowMins = preferredEnabled
    ? await runtimeSettings.getInteger('preferredShopWindowMinutes')
    : PREFERRED_SHOP_WINDOW_MINUTES;
  const { resolvePreferredShop, SKIP_REASONS } = require('../preferredShopResolver');
  const preferredResult = preferredEnabled
    ? await resolvePreferredShop({
        customerId,
        zoneId,
        services: servicesPayload,
        collectionDate,
        collectionTimeFrom,
        collectionTimeTo,
        deliveryDate,
        deliveryTimeFrom,
        deliveryTimeTo,
        excludeBookingId: bookingId,
      })
    : { shop: null, skipReason: SKIP_REASONS.DISABLED };
  const preferredShop = preferredResult.shop;
  const visibleAt = new Date();
  const expireTime = getOrderExpireTime(resolvedTz);

  if (preferredShop) {
    const preferredShopExpiresAt = new Date(Date.now() + preferredWindowMins * 60 * 1000);
    await booking.update(
      {
        agentBroadcastHeld: false,
        agentVisibleAt: visibleAt,
        orderExpireTime: expireTime,
        placedOutsidePlatformHours: false,
        preferredShopAgentId: preferredShop.user.id,
        preferredShopExpiresAt,
        preferredShopBroadcastDone: false,
        preferredShopSkipReason: null,
      },
      { where: { id: bookingId } }
    );

    const bookingDetailsForNotify = await booking.findOne({
      where: { id: bookingId },
      include: [
        {
          model: users,
          as: 'customer',
          attributes: ['id', 'firstName', 'lastName', 'email', 'phoneNum', 'userTypeId', 'image'],
        },
        {
          model: addressDb,
          as: 'pickupAddress',
          attributes: ['id', 'streetAddress', 'district', 'province', 'postalcode', 'lat', 'lng', 'addressType'],
        },
        {
          model: billingDetails,
          as: 'billingDetail',
          attributes: ['total', 'serviceCharge', 'categoryCharge'],
        },
        {
          model: zone,
          attributes: ['id', 'zoneMinimumAmount', 'serviceCharge', 'currencyUnitId'],
        },
      ],
    });

    const sent = bookingDetailsForNotify
      ? await customerOrderService.notifyPreferredShopOnly(
          bookingId,
          preferredShop,
          bookingDetailsForNotify,
          collectionDate,
          collectionTimeTo,
          collectionTimeFrom,
          deliveryDate,
          deliveryTimeTo,
          deliveryTimeFrom,
          resolvedTz,
          preferredWindowMins
        )
      : false;

    if (sent) {
      return { agentBroadcastHeld: false, notifiedCount: 1, mode: 'preferred_shop_only' };
    }
  }

  await booking.update(
    {
      agentBroadcastHeld: false,
      agentVisibleAt: visibleAt,
      orderExpireTime: expireTime,
      placedOutsidePlatformHours: false,
      preferredShopAgentId: null,
      preferredShopExpiresAt: null,
      preferredShopBroadcastDone: true,
      preferredShopSkipReason: preferredResult.skipReason || null,
    },
    { where: { id: bookingId } }
  );

  const result = await customerOrderService.bookingEventSentCheckTheShops(
    bookingId,
    zoneId,
    collectionDate,
    collectionTimeTo,
    collectionTimeFrom,
    deliveryDate,
    deliveryTimeTo,
    deliveryTimeFrom,
    servicesPayload
  );

  if (!result?.notifiedCount) {
    await booking.update(
      {
        agentBroadcastHeld: true,
        agentVisibleAt: null,
        orderExpireTime: null,
      },
      { where: { id: bookingId } }
    );
    return { agentBroadcastHeld: true, notifiedCount: 0, mode: 'held_no_agents' };
  }

  return {
    agentBroadcastHeld: false,
    notifiedCount: Number(result.notifiedCount || 0),
    mode: 'broadcast',
  };
}

/** Push to the customer: their next recurring order was booked. */
async function notifyCustomerRecurringCreated(created) {
  const { sendNotification } = require('../../utils/notification');
  const day = new Date(created.collectionDate);
  const dayText = Number.isFinite(day.getTime())
    ? new Intl.DateTimeFormat('en-GB', { weekday: 'short', day: 'numeric', month: 'short', timeZone: 'UTC' }).format(day)
    : '';
  const time = String(created.collectionTimeFrom || '').slice(0, 5);
  await sendNotification(
    created.customerId,
    'Next order booked',
    `Your ${created.frequency} order is booked for pickup ${dayText}${time ? ` at ${time}` : ''}. You can change or skip it in your orders.`,
    { bookingId: String(created.id), type: 'recurring_order_created' }
  );
}

async function generateNextBookingFromCompleted({
  bookingId,
  actorUserId = null,
} = {}) {
  const sourceBookingId = Number(bookingId);
  if (!Number.isFinite(sourceBookingId) || sourceBookingId <= 0) {
    return { generated: false, reason: 'invalid_booking_id' };
  }

  const runtimeSettings = require('../Admin/runtimeSettingsService');
  const enabled = await runtimeSettings.getBoolean('recurringAutoCreateEnabled');
  if (!enabled) return { generated: false, reason: 'recurring_disabled' };

  const tx = await db.sequelize.transaction();
  // After commit the transaction is finished: a later error must not roll back.
  let committed = false;
  let created = null;
  try {
    const source = await booking.findByPk(sourceBookingId, {
      include: [
        {
          model: customerSelectedService,
          required: false,
          include: [
            { model: customerSelectedServiceLine, as: 'serviceLines', required: false },
            { model: customerSelectedServiceAddOn, as: 'addOns', required: false },
          ],
        },
        { model: billingDetails, as: 'billingDetail', required: false },
        { model: tip, as: 'tips', required: false },
      ],
      lock: tx.LOCK.UPDATE,
      transaction: tx,
    });

    if (!source) {
      await tx.rollback();
      return { generated: false, reason: 'source_not_found' };
    }
    if (!isRecurringFrequency(source.frequency)) {
      await tx.rollback();
      return { generated: false, reason: 'just_once' };
    }

    const customerUser = await users.findByPk(source.customerId, {
      attributes: ['id', 'status', 'defaultPaymentMethodId', 'stripeCustomerId'],
      transaction: tx,
    });
    if (!customerUser || isUserBlocked(customerUser.status)) {
      await tx.rollback();
      return { generated: false, reason: 'customer_blocked' };
    }

    // paranoid:false — a soft-deleted child still counts as generated (else a
    // second child of this booking would be created and the chain split).
    const existingChild = source.recurringNextBookingId
      ? await booking.findByPk(source.recurringNextBookingId, { transaction: tx, paranoid: false })
      : await booking.findOne({
          where: { recurringSourceBookingId: source.id },
          order: [['id', 'DESC']],
          transaction: tx,
        });
    if (existingChild) {
      if (!source.recurringNextBookingId) {
        await source.update({ recurringNextBookingId: existingChild.id }, { transaction: tx });
      }
      await tx.commit();
      committed = true;
      return {
        generated: false,
        reason: 'already_generated',
        bookingId: existingChild.id,
      };
    }

    const plan = await ensurePlanForBooking(source.id, tx);
    if (plan && plan.status !== 'active') {
      await tx.rollback();
      return { generated: false, reason: 'plan_not_active' };
    }

    // The plan's frequency is the source of truth (an admin may have changed
    // it on an earlier order of the series).
    const cycleFrequency = plan?.frequency || source.frequency;
    const intervalDays = getRecurringIntervalDays(cycleFrequency);
    const { collection: nextCollectionDate, delivery: nextDeliveryDate, skippedCycles } =
      nextCycleDates(source.collectionDate, source.deliveryDate, intervalDays);
    if (!nextCollectionDate || !nextDeliveryDate) {
      await tx.rollback();
      return { generated: false, reason: 'invalid_source_dates' };
    }
    if (skippedCycles) {
      console.log(`[recurring] source=${source.id} skipped ${skippedCycles} past cycle(s); next pickup ${nextCollectionDate.toISOString().slice(0, 10)}`);
    }

    const paymentType = source.paymentType || 'card';
    const paymentMethodId =
      paymentType === 'card'
        ? source.paymentMethodId || customerUser?.defaultPaymentMethodId || null
        : null;

    created = await booking.create(
      {
        collectionDate: nextCollectionDate,
        collectionTimeFrom: source.collectionTimeFrom,
        collectionTimeTo: source.collectionTimeTo,
        driverInstruction: source.driverInstruction || null,
        frequency: normalizeFrequencyLabel(cycleFrequency),
        deliveryDate: nextDeliveryDate,
        deliveryTimeFrom: source.deliveryTimeFrom,
        deliveryTimeTo: source.deliveryTimeTo,
        customerId: source.customerId,
        bookingStatusId: 1,
        pickupAddresId: source.pickupAddresId,
        dropOffAddressId: source.dropOffAddressId,
        totalItems: source.totalItems || 0,
        totalBags: source.totalBags != null ? source.totalBags : null,
        noOfBags: source.noOfBags != null ? source.noOfBags : null,
        sameBagForAllServices: source.sameBagForAllServices !== false,
        paymentConfirmed: false,
        partialPayment: paymentType !== 'cash',
        zoneId: source.zoneId,
        driverInstructionOptions: source.driverInstructionOptions,
        driverInstructionOptions1: source.driverInstructionOptions1,
        subTotal: source.subTotal || 0,
        paymentType,
        paymentMethodId,
        setupIntentId: null,
        paymentIntentId: null,
        // The new order's slots are wall clock in its zone's country zone.
        operationalTimeZone: (await getCountryContextFromZoneId(source.zoneId)).ianaTimeZone,
        customerLocalTimeZone: source.customerLocalTimeZone || null,
        recurringPlanId: plan?.id || null,
        recurringSourceBookingId: source.id,
        recurringCycleDate: nextCollectionDate.toISOString().slice(0, 10),
        isRecurringAutoCreated: true,
        preferredShopAgentId: null,
        preferredShopExpiresAt: null,
        preferredShopBroadcastDone: false,
      },
      { transaction: tx }
    );

    await created.update(
      { orderTrackId: `${created.id}-${makeOrderTrackSuffix()}` },
      { transaction: tx }
    );

    // Same pickup spot each cycle: carry over the photos for the driver (any handover).
    try {
      const sourceImages = await getCollectionImages(source.id);
      await saveCollectionImages(
        created.id,
        sourceImages.map((img) => img.imageUrl),
        { transaction: tx }
      );
    } catch (collectionImagesErr) {
      console.warn(
        `[recurring] collection images copy failed source=${source.id}:`,
        collectionImagesErr?.message || collectionImagesErr
      );
    }

    await source.update(
      {
        recurringNextBookingId: created.id,
        recurringPlanId: plan?.id || source.recurringPlanId || null,
      },
      { transaction: tx }
    );

    if (plan) {
      // Schedule the FOLLOWING cycle one interval from now (generation time),
      // so the chain keeps rolling on a time-based cadence rather than firing
      // instantly. The scheduler reads this nextRunAt.
      const followingRunAt = await computeNextRunAt(new Date(), cycleFrequency);
      await plan.update(
        {
          frequency: normalizeFrequencyLabel(cycleFrequency),
          status: 'active',
          nextRunAt: followingRunAt,
          lastGeneratedFromBookingId: source.id,
          lastGeneratedAt: new Date(),
          failureCount: 0,
          notes: null,
        },
        { transaction: tx }
      );
    }

    const cloned = await cloneServiceRows(source.id, created.id, created.zoneId || source.zoneId, tx);
    if (!(cloned.serviceIds || []).length) {
      // No shop could take an order without services: count as a failure.
      throw new Error('No services to copy from the previous order');
    }

    const sourceBilling = source.billingDetail
      ? source.billingDetail.get({ plain: true })
      : null;
    const zoneRow = source.zoneId
      ? await zone.findByPk(source.zoneId, {
          attributes: ['id', 'zoneMinimumAmount', 'serviceCharge'],
          transaction: tx,
        })
      : null;
    const upfrontAmount =
      Number(zoneRow?.zoneMinimumAmount ?? sourceBilling?.upfrontAmount ?? 0) || 0;
    const serviceCharge =
      Number(zoneRow?.serviceCharge ?? sourceBilling?.serviceCharge ?? 0) || 0;
    // The series tip set by the customer / admin; otherwise the booking-time
    // tip of the order this one comes from (a post-delivery extra tip is a
    // one-off thank-you and is never repeated).
    const tipAmount =
      plan && plan.tipAmount !== null && plan.tipAmount !== undefined
        ? Number(plan.tipAmount) || 0
        : bookingTipAmountFromTips(source.tips || []);
    const prepaidTotal = Number(
      (upfrontAmount + serviceCharge + tipAmount).toFixed(2)
    );

    await billingDetails.create(
      {
        bookingId: created.id,
        upfrontAmount,
        discount: 0,
        total: prepaidTotal,
        serviceCharge,
        categoryCharge: 0,
        paymentStatus: 'Pending',
        prepaidTipAmount:
          String(source.paymentType || '').toLowerCase() === 'cash' ? 0 : tipAmount,
      },
      { transaction: tx }
    );

    await created.update({ subTotal: prepaidTotal }, { transaction: tx });

    if (tipAmount > 0) {
      await tip.create(
        {
          bookingId: created.id,
          amount: tipAmount,
          createdAt: new Date(),
          updatedAt: new Date(),
        },
        { transaction: tx }
      );
    }

    await tx.commit();
    committed = true;

    // Automatic promotions only: a code entered on the first booking is not carried over.
    try {
      const bookingPromotionService = require('../promotions/bookingPromotionService');
      await bookingPromotionService.attachAtBooking({
        bookingId: created.id,
        customerId: created.customerId,
        zoneId: created.zoneId,
        couponCode: null,
        paymentType,
        collectionDate: created.collectionDate,
        deliveryDate: created.deliveryDate,
      });
    } catch (err) {
      console.warn(`[recurring] promotions for generated booking ${created.id} failed:`, err?.message || err);
    }

    try {
      const {
        ensureCustomerDeclaredSnapshot,
      } = require('../Agent/customerDeclaredServicesService');
      await ensureCustomerDeclaredSnapshot(created.id);
    } catch (err) {
      console.warn(
        `[recurring] snapshot for generated booking ${created.id} failed:`,
        err?.message || err
      );
    }

    const servicesPayload = (cloned.serviceIds || [])
      .map((serviceId) => ({ serviceId: Number(serviceId) }))
      .filter((svc) => Number.isFinite(svc.serviceId) && svc.serviceId > 0);

    const assignmentResult = await applyAssignmentVisibility({
      bookingId: created.id,
      customerId: created.customerId,
      zoneId: created.zoneId,
      servicesPayload,
      collectionDate: created.collectionDate,
      collectionTimeFrom: created.collectionTimeFrom,
      collectionTimeTo: created.collectionTimeTo,
      deliveryDate: created.deliveryDate,
      deliveryTimeFrom: created.deliveryTimeFrom,
      deliveryTimeTo: created.deliveryTimeTo,
    });

    console.log(
      `[recurring] source=${source.id} generated booking=${created.id} mode=${assignmentResult.mode} clone=${cloned.cloneSource || 'unknown'} paymentMethod=${paymentMethodId ? 'attached' : 'missing'}`
    );

    // Customer: their next order exists. Admins: nobody could be offered it.
    notifyCustomerRecurringCreated(created).catch(() => {});
    // Customers who keep the series in their calendar get this order there too.
    require('../calendar/calendarChangeService')
      .announceRecurringOrder(created.id, source.id)
      .catch((err) => console.warn('[calendar] recurring invite failed:', err?.message || err));
    if (assignmentResult.mode === 'held_no_agents') {
      try {
        const { alertAdminNoShopOnce } = require('./customerOrderService');
        await alertAdminNoShopOnce(created.id, created.zoneId, assignmentResult);
      } catch (_) {
        /* best effort */
      }
    }

    return {
      generated: true,
      sourceBookingId: source.id,
      bookingId: created.id,
      recurringPlanId: plan?.id || null,
      nextCollectionDate: created.collectionDate,
      nextDeliveryDate: created.deliveryDate,
      agentBroadcastHeld: Boolean(assignmentResult.agentBroadcastHeld),
      notifiedCount: Number(assignmentResult.notifiedCount || 0),
      mode: assignmentResult.mode,
      generatedBy: actorUserId,
    };
  } catch (err) {
    if (!committed) await tx.rollback().catch(() => {});
    console.error('[recurring] generateNextBookingFromCompleted failed:', err?.message || err);
    if (committed && created) {
      // The order exists but routing/notify failed: make sure an admin sees it.
      try {
        const { alertAdminNoShopOnce } = require('./customerOrderService');
        await alertAdminNoShopOnce(created.id, created.zoneId, {});
      } catch (_) {
        /* best effort */
      }
    }

    const source = await booking.findByPk(sourceBookingId).catch(() => null);
    if (source?.recurringPlanId) {
      const plan = await recurringPlan.findByPk(source.recurringPlanId).catch(() => null);
      if (plan) {
        const nextFailureCount = Number(plan.failureCount || 0) + 1;
        const shouldPause = nextFailureCount >= Number(plan.maxFailures || 3);
        await plan
          .update({
            failureCount: nextFailureCount,
            status: shouldPause ? 'paused' : plan.status,
            notes: String(err?.message || err || 'recurring generation failed').slice(0, 500),
          })
          .catch(() => {});
      }
    }
    throw err;
  }
}

// ─── Time-based recurring generation scheduler ───────────────────────────────
// Decoupled from order completion: a plan is "armed" (nextRunAt set) at order
// placement and each cycle. This job creates + broadcasts the next order only
// when its scheduled time arrives.

const RECURRING_JOB_INTERVAL_MS =
  Number(process.env.RECURRING_JOB_INTERVAL_MS) > 0
    ? Number(process.env.RECURRING_JOB_INTERVAL_MS)
    : 30 * 1000;
let recurringTimer = null;

/**
 * Process every active recurring plan whose nextRunAt is due. Generates one
 * child per due plan (from the current tail of the chain) and advances the
 * schedule. Safe to run repeatedly — it never double-generates a cycle.
 */
async function runDueRecurringPlans({ limit = 100 } = {}) {
  const runtimeSettings = require('../Admin/runtimeSettingsService');
  let enabled = true;
  try {
    enabled = await runtimeSettings.getBoolean('recurringAutoCreateEnabled');
  } catch (_) {
    enabled = true;
  }
  if (!enabled) return { generated: 0, skipped: 'disabled' };

  const now = new Date();
  const duePlans = await recurringPlan.findAll({
    where: {
      status: 'active',
      nextRunAt: { [Op.ne]: null, [Op.lte]: now },
    },
    order: [['nextRunAt', 'ASC']],
    limit,
  });
  if (!duePlans.length) return { generated: 0, due: 0 };

  let generated = 0;
  for (const plan of duePlans) {
    try {
      // Generate from the current tail of the chain (latest booking with no
      // child yet). Falls back to the root source booking.
      const tail = await booking.findOne({
        where: { recurringPlanId: plan.id, recurringNextBookingId: null },
        order: [['id', 'DESC']],
        attributes: ['id'],
      });
      const sourceId = tail?.id || plan.sourceBookingId;
      if (!sourceId) {
        await plan.update({ nextRunAt: null, notes: 'no source booking to generate from' });
        continue;
      }

      const result = await generateNextBookingFromCompleted({ bookingId: sourceId });

      if (result.generated) {
        generated += 1;
        // nextRunAt already advanced inside generateNextBookingFromCompleted.
      } else if (result.reason === 'already_generated') {
        // Tail already had a child — advance so we pick the new tail next tick.
        await plan.update({ nextRunAt: await computeNextRunAt(new Date(), plan.frequency) });
      } else if (
        ['just_once', 'source_not_found', 'customer_blocked', 'plan_not_active', 'invalid_source_dates']
          .includes(result.reason)
      ) {
        // Terminal for this plan — stop scheduling (paused, with the reason, so
        // the customer / admin see it is not running and can resume it).
        await plan.update({
          ...(plan.status === 'active' ? { status: 'paused' } : {}),
          nextRunAt: null,
          notes: `stopped: ${result.reason}`,
        });
      }
    } catch (err) {
      console.error(`[recurring] scheduler error for plan ${plan.id}:`, err?.message || err);
      // generateNextBookingFromCompleted already bumps failureCount / may pause.
      // Push nextRunAt forward so a transient error doesn't hot-loop every tick.
      try {
        await plan.reload();
        if (plan.status === 'active') {
          await plan.update({ nextRunAt: await computeNextRunAt(new Date(), plan.frequency) });
        }
      } catch (_) {
        /* ignore */
      }
    }
  }

  return { generated, due: duePlans.length };
}

function startRecurringGenerationJob() {
  if (recurringTimer) return;
  const tick = async () => {
    try {
      await runDueRecurringPlans();
    } catch (err) {
      console.error('[recurring] generation job error:', err?.message || err);
    } finally {
      recurringTimer = setTimeout(tick, RECURRING_JOB_INTERVAL_MS);
    }
  };
  recurringTimer = setTimeout(tick, 0);
  console.log(
    `[recurring] generation job scheduled every ${RECURRING_JOB_INTERVAL_MS / 1000}s`
  );
}

function stopRecurringGenerationJob() {
  if (recurringTimer) {
    clearTimeout(recurringTimer);
    recurringTimer = null;
  }
}

function buildRecurringDeliveryHint(bookingRow) {
  const frequency = normalizeFrequencyLabel(bookingRow?.frequency);
  if (!isRecurringFrequency(frequency)) {
    return {
      recurringEnabled: false,
      requiresReturnPickup: false,
      frequency,
      nextCollectionDate: null,
    };
  }
  const intervalDays = getRecurringIntervalDays(frequency);
  const nextCollectionDate = shiftDateByDays(bookingRow?.collectionDate, intervalDays);
  return {
    recurringEnabled: true,
    requiresReturnPickup: true,
    frequency,
    nextCollectionDate:
      nextCollectionDate && Number.isFinite(nextCollectionDate.getTime())
        ? nextCollectionDate.toISOString().slice(0, 10)
        : null,
  };
}

const { ValidationError, NotFoundError } = require('../../middlewares/universalErrorHandler');

function serializeRecurringPlan(plan) {
  if (!plan) return null;
  const plain = plan.toJSON ? plan.toJSON() : plan;
  const status = String(plain.status || 'active');
  return {
    id: plain.id,
    status,
    frequency: plain.frequency,
    nextRunAt: plain.nextRunAt || null,
    failureCount: Number(plain.failureCount || 0),
    maxFailures: Number(plain.maxFailures || 3),
    notes: plain.notes || null,
    sourceBookingId: plain.sourceBookingId,
    lastGeneratedAt: plain.lastGeneratedAt || null,
    // Series tip: null = each order copies the previous order's tip.
    tipAmount:
      plain.tipAmount !== null && plain.tipAmount !== undefined
        ? Number(plain.tipAmount)
        : null,
    tipSetBy: plain.tipUpdatedBy || null,
    canPause: status === 'active',
    canResume: status === 'paused',
    canCancel: status === 'active' || status === 'paused',
  };
}

/**
 * Resolve the recurring plan linked to a booking (by plan id or source chain).
 */
async function findPlanForBooking(bookingId, { customerId = null } = {}) {
  const row = await booking.findByPk(bookingId, {
    attributes: [
      'id',
      'customerId',
      'frequency',
      'recurringPlanId',
      'recurringSourceBookingId',
    ],
  });
  if (!row) {
    throw new NotFoundError('Booking not found');
  }
  if (customerId != null && Number(row.customerId) !== Number(customerId)) {
    throw new NotFoundError('Booking not found');
  }

  let plan = null;
  if (row.recurringPlanId) {
    plan = await recurringPlan.findByPk(row.recurringPlanId);
  }
  if (!plan) {
    const rootSourceId = row.recurringSourceBookingId || row.id;
    plan = await recurringPlan.findOne({
      where: {
        sourceBookingId: rootSourceId,
        ...(customerId != null ? { customerId: Number(customerId) } : {}),
      },
    });
  }
  if (!plan && row.recurringPlanId == null) {
    plan = await recurringPlan.findOne({
      where: {
        sourceBookingId: row.id,
        ...(customerId != null ? { customerId: Number(customerId) } : {}),
      },
    });
  }

  return { booking: row, plan };
}

async function getRecurringPlanSummaryForBooking(bookingId, { customerId = null } = {}) {
  const { booking: row, plan } = await findPlanForBooking(bookingId, { customerId });
  const frequency = normalizeFrequencyLabel(row.frequency);
  const summary = serializeRecurringPlan(plan);
  if (summary) {
    // The tip new orders of the series will carry (series tip, else the latest order's).
    try {
      const { effectiveSeriesTip } = require('./recurringTipService');
      summary.currentTipAmount = await effectiveSeriesTip(plan);
      summary.canChangeTip = summary.status !== 'cancelled';
    } catch (_) {
      summary.currentTipAmount = null;
      summary.canChangeTip = false;
    }
  }
  return {
    frequency,
    isRecurring: isRecurringFrequency(frequency) || Boolean(plan),
    recurringPlan: summary,
  };
}

/**
 * List all recurring plans for a customer (profile / settings).
 * Enriched with a display booking (latest in chain or source).
 */
async function listCustomerRecurringPlans(customerId) {
  const plans = await recurringPlan.findAll({
    where: { customerId: Number(customerId) },
    order: [
      ['updatedAt', 'DESC'],
      ['id', 'DESC'],
    ],
  });

  const statusRank = { active: 0, paused: 1, cancelled: 2 };
  plans.sort((a, b) => {
    const ra = statusRank[a.status] ?? 9;
    const rb = statusRank[b.status] ?? 9;
    if (ra !== rb) return ra - rb;
    return Number(b.id) - Number(a.id);
  });

  const result = [];
  for (const plan of plans) {
    const plain = serializeRecurringPlan(plan);
    let displayBookingId = plan.sourceBookingId;
    let orderTrackId = null;

    const latest = await booking.findOne({
      where: { recurringPlanId: plan.id },
      order: [['id', 'DESC']],
      attributes: ['id', 'orderTrackId', 'frequency'],
    });
    if (latest) {
      displayBookingId = latest.id;
      orderTrackId = latest.orderTrackId || null;
    } else {
      const source = await booking.findByPk(plan.sourceBookingId, {
        attributes: ['id', 'orderTrackId', 'frequency'],
      });
      if (source) {
        displayBookingId = source.id;
        orderTrackId = source.orderTrackId || null;
      }
    }

    const { effectiveSeriesTip } = require('./recurringTipService');
    const start = await booking.findByPk(plan.sourceBookingId, {
      attributes: ['id', 'orderTrackId', 'createdAt', 'collectionDate', 'collectionTimeFrom', 'collectionTimeTo'],
    });

    result.push({
      ...plain,
      bookingId: displayBookingId,
      orderTrackId,
      // What new orders of this series will carry (the series tip, else the latest order's).
      currentTipAmount: await effectiveSeriesTip(plan),
      // Services the series picks up each time (the latest order's).
      services: await (async () => {
        try {
          const { servicesForBookings } = require('./recurringTipService');
          return (await servicesForBookings([displayBookingId])).get(Number(displayBookingId)) || [];
        } catch (_) {
          return [];
        }
      })(),
      // The series' currency (its zone's), for showing the tip: { code, symbol }.
      currency: await (async () => {
        try {
          const { bookingCurrency } = require('../../utils/zoneCurrency');
          const c = await bookingCurrency(plan.sourceBookingId);
          return { code: c.currencyCode || null, symbol: c.currencySymbol || null };
        } catch (_) {
          return null;
        }
      })(),
      canChangeTip: plain.status !== 'cancelled',
      // The order that started the series.
      startedFrom: start
        ? {
            id: start.id,
            orderTrackId: start.orderTrackId || null,
            placedAt: start.createdAt || null,
            collectionDate: start.collectionDate || null,
            collectionTimeFrom: start.collectionTimeFrom || null,
            collectionTimeTo: start.collectionTimeTo || null,
          }
        : null,
    });
  }

  return result;
}

/**
 * Pause (temporary off), cancel (permanent stop), or resume a recurring plan.
 * Actor: 'customer' | 'admin' — used in notes only.
 * Resolve by bookingId and/or planId.
 */
async function updateRecurringPlanStatus({
  bookingId = null,
  planId = null,
  customerId = null,
  action,
  actor = 'customer',
  notes = null,
}) {
  const normalizedAction = String(action || '').trim().toLowerCase();
  if (!['pause', 'resume', 'cancel'].includes(normalizedAction)) {
    throw new ValidationError('action must be pause, resume, or cancel');
  }
  if (!bookingId && !planId) {
    throw new ValidationError('bookingId or planId is required');
  }

  let row = null;
  let plan = null;

  if (planId) {
    plan = await recurringPlan.findByPk(Number(planId));
    if (!plan) {
      throw new NotFoundError('Recurring plan not found');
    }
    if (actor === 'customer' && Number(plan.customerId) !== Number(customerId)) {
      throw new NotFoundError('Recurring plan not found');
    }
    row = await booking.findByPk(plan.sourceBookingId, {
      attributes: ['id', 'customerId', 'frequency', 'recurringPlanId', 'recurringSourceBookingId'],
    });
  } else {
    const found = await findPlanForBooking(bookingId, {
      customerId: actor === 'customer' ? customerId : customerId || null,
    });
    row = found.booking;
    plan = found.plan;
  }

  if (!plan) {
    if (row && !isRecurringFrequency(row.frequency)) {
      throw new ValidationError('This order is not on a recurring frequency');
    }
    throw new NotFoundError('Recurring plan not found for this order');
  }

  if (actor === 'customer' && Number(plan.customerId) !== Number(customerId)) {
    throw new NotFoundError('Recurring plan not found');
  }

  const actorLabel = actor === 'admin' ? 'admin' : 'customer';
  const noteText =
    notes && String(notes).trim()
      ? String(notes).trim().slice(0, 400)
      : null;

  if (normalizedAction === 'pause') {
    if (plan.status === 'cancelled') {
      throw new ValidationError('Recurring service is cancelled and cannot be paused');
    }
    if (plan.status === 'paused') {
      return serializeRecurringPlan(plan);
    }
    await plan.update({
      status: 'paused',
      nextRunAt: null,
      notes:
        noteText ||
        `Paused by ${actorLabel} (temporary off — no further auto orders).`,
    });
    await plan.reload();
    return serializeRecurringPlan(plan);
  }

  if (normalizedAction === 'cancel') {
    if (plan.status === 'cancelled') {
      return serializeRecurringPlan(plan);
    }
    await plan.update({
      status: 'cancelled',
      nextRunAt: null,
      notes:
        noteText ||
        `Cancelled by ${actorLabel} (recurring service turned off permanently).`,
    });
    await plan.reload();
    return serializeRecurringPlan(plan);
  }

  // resume
  if (plan.status === 'cancelled') {
    throw new ValidationError(
      'Recurring service was cancelled. Place a new recurring order to start again.'
    );
  }
  if (plan.status === 'active') {
    return serializeRecurringPlan(plan);
  }

  const nextRunAt = await computeNextRunAt(
    new Date(),
    plan.frequency || row?.frequency
  );
  await plan.update({
    status: 'active',
    nextRunAt,
    failureCount: 0,
    notes:
      noteText ||
      `Resumed by ${actorLabel} — next auto order scheduled.`,
  });
  await plan.reload();
  return serializeRecurringPlan(plan);
}

/**
 * Keep recurringPlans in sync when admin changes booking.frequency.
 * Just Once → cancel plan. Recurring → ensure/reactivate plan.
 */
async function syncPlanAfterFrequencyChange(bookingId, nextFrequency) {
  const row = await booking.findByPk(bookingId);
  if (!row) return null;
  const frequency = normalizeFrequencyLabel(nextFrequency);

  if (!isRecurringFrequency(frequency)) {
    const { plan } = await findPlanForBooking(bookingId).catch(() => ({ plan: null }));
    if (plan && plan.status !== 'cancelled') {
      await plan.update({
        status: 'cancelled',
        nextRunAt: null,
        notes: 'Cancelled because frequency was set to Just Once.',
      });
      return serializeRecurringPlan(await plan.reload());
    }
    return plan ? serializeRecurringPlan(plan) : null;
  }

  // Ensure plan exists and is active with this frequency
  await row.update({ frequency });
  const plan = await ensurePlanForBooking(bookingId);
  if (!plan) return null;

  const nextRunAt =
    plan.status === 'active' && plan.nextRunAt
      ? plan.nextRunAt
      : await computeNextRunAt(new Date(), frequency);

  await plan.update({
    frequency,
    status: 'active',
    nextRunAt,
    failureCount: 0,
    notes: 'Synced from frequency update.',
  });
  return serializeRecurringPlan(await plan.reload());
}

module.exports = {
  nextCycleDates,
  isRecurringFrequency,
  normalizeFrequencyLabel,
  buildRecurringDeliveryHint,
  ensurePlanForBooking,
  generateNextBookingFromCompleted,
  computeNextRunAt,
  getEffectiveIntervalMs,
  runDueRecurringPlans,
  startRecurringGenerationJob,
  stopRecurringGenerationJob,
  serializeRecurringPlan,
  findPlanForBooking,
  getRecurringPlanSummaryForBooking,
  listCustomerRecurringPlans,
  updateRecurringPlanStatus,
  syncPlanAfterFrequencyChange,
};
