"use strict";

const { platformRuntimeSetting } = require("../../models");
const { ValidationError } = require("../../middlewares/universalErrorHandler");

const CACHE_TTL_MS = 10 * 1000;

const DEFINITIONS = {
  geofenceBypassEnabled: {
    type: "boolean",
    label: "Bypass driver geofence",
    description:
      "When on, Arrived / Fail / unattended skip the distance check. QA only — turn off on live.",
    group: "geofence",
    envKey: "GEOFENCE_BYPASS_ENABLED",
    defaultValue: false,
  },
  noShowBypassEnabled: {
    type: "boolean",
    label: "No-show outside the booked time",
    description:
      "When on, a driver who has arrived can mark \"Customer not available\" outside the booked window too (earlier, later or on another day), once they have waited the minutes below. Marked before the window starts, the customer pays no fee. Off = not before the window starts.",
    group: "no_show",
    envKey: "NO_SHOW_BYPASS_ENABLED",
    defaultValue: false,
  },
  noShowBypassMinutes: {
    type: "integer",
    label: "No-show outside the booked time: wait (minutes)",
    description:
      "Minutes after \"Arrived\" before the driver can mark the customer as not available outside the booked window. 0 = at once. Inside the window the no-show policy's own wait applies.",
    group: "no_show",
    envKey: "NO_SHOW_BYPASS_MINUTES",
    defaultValue: 15,
    min: 0,
    max: 1440,
  },
  invoiceAutoChargeEnabled: {
    type: "boolean",
    label: "Invoice auto-charge",
    description:
      "After invoice finalize, charge the card balance automatically. Off = no new schedules and the worker skips due charges.",
    group: "invoice",
    envKey: "INVOICE_AUTO_CHARGE_ENABLED",
    defaultValue: true,
  },
  invoicePaymentWindowMinutes: {
    type: "integer",
    label: "Payment window after pickup (minutes)",
    description: "When the payment window applies, the shop has this long after pickup to collect payment and finalise the invoice; the shop app counts down to it.",
    group: "invoice",
    envKey: "INVOICE_PAYMENT_WINDOW_MINUTES",
    defaultValue: 60,
    min: 5,
    max: 24 * 60,
  },
  invoiceAutoChargeDelayMs: {
    type: "integer",
    label: "Auto-charge delay (ms)",
    description: "Wait after invoice finalize before the first off-session charge.",
    group: "invoice",
    envKey: "INVOICE_AUTO_CHARGE_DELAY_MS",
    defaultValue: 2 * 60 * 60 * 1000,
    min: 0,
    max: 24 * 60 * 60 * 1000,
  },
  invoiceAutoChargeJobIntervalMs: {
    type: "integer",
    label: "Worker poll interval (ms)",
    description: "How often the auto-charge worker looks for due bookings.",
    group: "invoice",
    envKey: "INVOICE_AUTO_CHARGE_JOB_INTERVAL_MS",
    defaultValue: 60 * 1000,
    min: 10 * 1000,
    max: 30 * 60 * 1000,
  },
  invoiceAutoChargeMaxAttempts: {
    type: "integer",
    label: "Max scheduled attempts",
    description: "Soft retries for recoverable card declines before waiting on admin.",
    group: "invoice",
    envKey: "INVOICE_AUTO_CHARGE_MAX_ATTEMPTS",
    defaultValue: 3,
    min: 1,
    max: 10,
  },
  invoiceAutoChargeRetryGapMs: {
    type: "integer",
    label: "Retry gap (ms)",
    description: "Wait between recoverable auto-charge retries.",
    group: "invoice",
    envKey: "INVOICE_AUTO_CHARGE_RETRY_GAP_MS",
    defaultValue: 30 * 60 * 1000,
    min: 0,
    max: 24 * 60 * 60 * 1000,
  },
  preferredShopEnabled: {
    type: "boolean",
    label: "Preferred shop head-start",
    description:
      "When on, new bookings go first to the shop that last completed an order for that customer (once it has completed the minimum below). If the shop does not accept within the window, the booking is broadcast to all shops.",
    group: "booking_assignment",
    envKey: "PREFERRED_SHOP_ENABLED",
    defaultValue: true,
  },
  preferredShopMinCompletedOrders: {
    type: "integer",
    label: "Completed orders before a shop gets the head-start",
    description:
      "A customer counts as a shop's returning customer once that shop has completed at least this many of the customer's orders in the zone. Below that, new bookings go to all shops at once. An admin-assigned shop does not need this.",
    group: "booking_assignment",
    envKey: "PREFERRED_SHOP_MIN_COMPLETED_ORDERS",
    defaultValue: 2,
    min: 1,
    max: 50,
  },
  preferredShopWindowMinutes: {
    type: "integer",
    label: "Preferred shop window (minutes)",
    description:
      "How long (minutes) the preferred shop has exclusive access before the booking broadcasts to everyone.",
    group: "booking_assignment",
    envKey: "PREFERRED_SHOP_WINDOW_MINUTES",
    defaultValue: 10,
    min: 1,
    max: 60,
  },
  shopAcceptCapEnabled: {
    type: "boolean",
    label: "Shop slot capacity (all shops)",
    description:
      "When on, each shop can take up to \"Max orders per slot\" pickups + deliveries in one booking slot (e.g. 11:00–12:00); every slot, day and date has its own room. A shop with a full slot is skipped; if every shop is full, admins are alerted. When off, there is no limit per slot, and shops' own capacity settings are kept but not used. Admin manual assign always bypasses.",
    group: "booking_assignment",
    envKey: "SHOP_ACCEPT_CAP_ENABLED",
    defaultValue: false,
  },
  shopAcceptWindowMinutes: {
    type: "integer",
    label: "Accept capacity window (minutes) — not used",
    description:
      "No longer used: capacity is counted per booking slot, not in a rolling window. Kept so old values stay readable.",
    group: "booking_assignment",
    envKey: "SHOP_ACCEPT_WINDOW_MINUTES",
    defaultValue: 60,
    min: 1,
    max: 1440,
  },
  shopAcceptMaxOrders: {
    type: "integer",
    label: "Max orders per slot (all shops)",
    description:
      "How many pickups + deliveries each shop can have in one booking slot while slot capacity is on. Default 4: in the 11:00–12:00 slot a shop can have, say, 2 pickups and 2 deliveries. 0 = no shop may accept via marketplace (admin can still assign).",
    group: "booking_assignment",
    envKey: "SHOP_ACCEPT_MAX_ORDERS",
    defaultValue: 4,
    min: 0,
    max: 500,
  },
  recurringAutoCreateEnabled: {
    type: "boolean",
    label: "Recurring auto-create",
    description:
      "When on, recurring plans (Weekly / Every two weeks / Every four weeks) create their next booking by themselves, one interval after the previous booking was created, without customer confirmation. The new pickup is the previous one plus the interval (moved on if it would be in the past). Off: no new cycles are created.",
    group: "booking_assignment",
    envKey: "RECURRING_AUTO_CREATE_ENABLED",
    defaultValue: true,
  },
  zoneCatalogOverridesEnabled: {
    type: "boolean",
    label: "Zone catalog overlays",
    description:
      "When on, browse and charge use per-zone price overlays. Hidden services are always omitted for that zone, even when this is off.",
    group: "catalog",
    envKey: "ZONE_CATALOG_OVERRIDES",
    defaultValue: false,
  },
  shopMinWithdrawalMinor: {
    type: "integer",
    label: "Minimum shop withdrawal (minor units)",
    description:
      "Smallest amount a shop can withdraw, in minor units of the shop's own currency (100 = 1.00 in GBP, USD or EUR).",
    group: "payouts",
    envKey: "SHOP_MIN_WITHDRAWAL_MINOR",
    defaultValue: 100,
    min: 1,
    max: 10000000,
  },
  recurringMaxFailuresBeforePause: {
    type: "integer",
    label: "Recurring max generation failures",
    description:
      "Auto-pause recurring plans once generation fails this many consecutive times.",
    group: "booking_assignment",
    envKey: "RECURRING_MAX_FAILURES_BEFORE_PAUSE",
    defaultValue: 3,
    min: 1,
    max: 10,
  },
  recurringTestModeEnabled: {
    type: "boolean",
    label: "Recurring test mode",
    description:
      "TEST ONLY. When on, each recurring frequency uses its own test-interval (minutes) instead of the real Weekly / Every-two-weeks / Every-four-weeks cadence. Turn OFF in production.",
    group: "booking_assignment",
    envKey: "RECURRING_TEST_MODE_ENABLED",
    defaultValue: false,
  },
  /**
   * Legacy shared fallback. Prefer the per-frequency keys below; this is kept so
   * older deploys / env configs keep working if a per-frequency value is missing.
   */
  recurringTestIntervalMinutes: {
    type: "integer",
    label: "Recurring test interval — shared fallback (minutes)",
    description:
      "Fallback minutes used when a per-frequency test interval is unset. Prefer Weekly / Every-two-weeks / Every-four-weeks settings.",
    group: "booking_assignment",
    envKey: "RECURRING_TEST_INTERVAL_MINUTES",
    defaultValue: 3,
    min: 1,
    max: 43200,
  },
  recurringTestIntervalMinutesWeekly: {
    type: "integer",
    label: "Test interval — Weekly (minutes)",
    description:
      "When test mode is on, Weekly plans regenerate after this many minutes (real cadence = 7 days).",
    group: "booking_assignment",
    envKey: "RECURRING_TEST_INTERVAL_MINUTES_WEEKLY",
    defaultValue: 3,
    min: 1,
    max: 43200,
  },
  recurringTestIntervalMinutesEveryTwoWeeks: {
    type: "integer",
    label: "Test interval — Every two weeks (minutes)",
    description:
      "When test mode is on, Every-two-weeks plans regenerate after this many minutes (real cadence = 14 days).",
    group: "booking_assignment",
    envKey: "RECURRING_TEST_INTERVAL_MINUTES_EVERY_TWO_WEEKS",
    defaultValue: 3,
    min: 1,
    max: 43200,
  },
  recurringTestIntervalMinutesEveryFourWeeks: {
    type: "integer",
    label: "Test interval — Every four weeks (minutes)",
    description:
      "When test mode is on, Every-four-weeks plans regenerate after this many minutes (real cadence = 28 days).",
    group: "booking_assignment",
    envKey: "RECURRING_TEST_INTERVAL_MINUTES_EVERY_FOUR_WEEKS",
    defaultValue: 3,
    min: 1,
    max: 43200,
  },
  onHoldAutoReminderEnabled: {
    type: "boolean",
    label: "On-hold: automatic reminders",
    description:
      "Remind the customer (push + WhatsApp) when items on hold are still unanswered. Each shop can be switched off; then the shop and admins remind by hand.",
    group: "on_hold",
    envKey: "ON_HOLD_AUTO_REMINDER_ENABLED",
    defaultValue: true,
  },
  onHoldReminderAfterHours: {
    type: "integer",
    label: "On-hold: hours before each reminder",
    description:
      "Hours after the items were put on hold (or after the last reminder) before the next automatic reminder.",
    group: "on_hold",
    envKey: "ON_HOLD_REMINDER_AFTER_HOURS",
    defaultValue: 6,
    min: 1,
    max: 168,
  },
  onHoldReminderMaxCount: {
    type: "integer",
    label: "On-hold: most automatic reminders",
    description: "Automatic reminders stop after this many for one round of held items.",
    group: "on_hold",
    envKey: "ON_HOLD_REMINDER_MAX_COUNT",
    defaultValue: 3,
    min: 1,
    max: 10,
  },
  whatsappEnabled: {
    type: "boolean",
    label: "WhatsApp messages to customers",
    description:
      "Master switch for automatic WhatsApp messages (Twilio, approved templates). Off = none are sent. Each message also has its own switch.",
    group: "whatsapp",
    envKey: "WHATSAPP_ENABLED",
    defaultValue: false,
  },
  whatsappPickupOnTheWayEnabled: {
    type: "boolean",
    label: "WhatsApp: driver on the way to collect",
    description: "Sent when the driver taps On the way for pickup.",
    group: "whatsapp",
    envKey: "WHATSAPP_PICKUP_ON_THE_WAY_ENABLED",
    defaultValue: true,
  },
  whatsappOnHoldEnabled: {
    type: "boolean",
    label: "WhatsApp: items on hold",
    description: "Sent when the shop puts items on hold and needs the customer's answer.",
    group: "whatsapp",
    envKey: "WHATSAPP_ON_HOLD_ENABLED",
    defaultValue: true,
  },
  whatsappPaymentFailedEnabled: {
    type: "boolean",
    label: "WhatsApp: payment failed",
    description: "Sent when charging the card for an order fails (at most once a day per order).",
    group: "whatsapp",
    envKey: "WHATSAPP_PAYMENT_FAILED_ENABLED",
    defaultValue: true,
  },
  whatsappOutForDeliveryEnabled: {
    type: "boolean",
    label: "WhatsApp: out for delivery",
    description: "Sent when the order goes out for delivery.",
    group: "whatsapp",
    envKey: "WHATSAPP_OUT_FOR_DELIVERY_ENABLED",
    defaultValue: true,
  },
  whatsappDeliveredEnabled: {
    type: "boolean",
    label: "WhatsApp: delivered",
    description: "Sent when the driver marks the order delivered.",
    group: "whatsapp",
    envKey: "WHATSAPP_DELIVERED_ENABLED",
    defaultValue: true,
  },
  whatsappAutoReplyEnabled: {
    type: "boolean",
    label: "WhatsApp: auto-reply to customer messages",
    description:
      "When a customer writes to the WhatsApp number, reply once (at most every 12 hours) that the number only sends order updates, with the customer support phone from Support contact.",
    group: "whatsapp",
    envKey: "WHATSAPP_AUTO_REPLY_ENABLED",
    defaultValue: true,
  },
  outstandingFeesEnabled: {
    type: "boolean",
    label: "Unpaid fees: add to the customer's next bill",
    description:
      "A cancellation, no-show or reschedule fee that could not be taken (cash order, no card, declined card) is kept as an unpaid fee and added to the customer's next order bill. The shop of the original order gets its share (see platform share %). Also records every customer fee and storage fees.",
    group: "outstanding_fees",
    envKey: "OUTSTANDING_FEES_ENABLED",
    defaultValue: true,
  },
  outstandingFeesCashBlockOrders: {
    type: "integer",
    label: "Unpaid fees: card only after this many orders",
    description:
      "When a customer has unpaid fees from this many orders or more, they cannot book with cash and must pay by card (the unpaid fees are added to that order). 0 = never block cash.",
    group: "outstanding_fees",
    envKey: "OUTSTANDING_FEES_CASH_BLOCK_ORDERS",
    defaultValue: 2,
    min: 0,
    max: 20,
  },
  policyFeePlatformSharePercent: {
    type: "integer",
    label: "Customer fees: platform share %",
    description:
      "Share of every cancellation, no-show, reschedule and storage fee the platform keeps; the rest goes to the shop of that order (added to what admin owes it). 0 = all to the shop. A fee from an order no shop had is always the platform's.",
    group: "outstanding_fees",
    envKey: "POLICY_FEE_PLATFORM_SHARE_PERCENT",
    defaultValue: 0,
    min: 0,
    max: 100,
  },
  stripeFeeShopPays: {
    type: "boolean",
    label: "Card fees: the shop pays Stripe's fee",
    description:
      "On = Stripe's fee on each card payment is taken from the shop of the order, never more than it earned on that order; the platform pays the rest. Off = the platform pays it. A change counts for card payments taken after it.",
    group: "stripe_fees",
    envKey: "STRIPE_FEE_SHOP_PAYS",
    defaultValue: true,
  },
  promotionShopSharePercent: {
    type: "integer",
    label: "Promotions: shop pays %",
    description:
      "Who pays a promotion's discount. 0 = the platform (admin) pays all of it; 100 = the shop pays all of it (taken off its earning); e.g. 30 = shop 30%, platform 70%. Fixed on each order when the shop accepts it, so a change applies to orders accepted after it. The shop never pays more than its earning on the order. Cashback and customer credit stay the platform's.",
    group: "promotions",
    envKey: "PROMOTION_SHOP_SHARE_PERCENT",
    defaultValue: 0,
    min: 0,
    max: 100,
  },
  autoRefundRetryEnabled: {
    type: "boolean",
    label: "Automatic refunds: retry when Stripe fails",
    description:
      "When an automatic card refund (items returned uncleaned, invoice lowered after payment) fails, try it again later. Off = admins are alerted at once and refund by hand.",
    group: "auto_refunds",
    envKey: "AUTO_REFUND_RETRY_ENABLED",
    defaultValue: true,
  },
  autoRefundMaxTries: {
    type: "integer",
    label: "Automatic refunds: tries before alerting admins",
    description:
      "How many more times a failed automatic refund is tried before admins are alerted to refund by hand.",
    group: "auto_refunds",
    envKey: "AUTO_REFUND_MAX_TRIES",
    defaultValue: 6,
    min: 1,
    max: 20,
  },
  autoRefundFirstWaitMinutes: {
    type: "integer",
    label: "Automatic refunds: first wait (minutes)",
    description:
      "Wait after the failure before the first retry. Each later wait is 4 times longer, up to the longest wait.",
    group: "auto_refunds",
    envKey: "AUTO_REFUND_FIRST_WAIT_MINUTES",
    defaultValue: 1,
    min: 1,
    max: 1440,
  },
  autoRefundMaxWaitMinutes: {
    type: "integer",
    label: "Automatic refunds: longest wait (minutes)",
    description: "No wait between two retries is longer than this.",
    group: "auto_refunds",
    envKey: "AUTO_REFUND_MAX_WAIT_MINUTES",
    defaultValue: 360,
    min: 1,
    max: 2880,
  },
  driverRoundEnabled: {
    type: "boolean",
    label: "Live tracking: show stops before the customer",
    description:
      "When a driver has several stops, the customer they are heading to sees the van and an exact ETA; the next ones see the van too (see \"customers who see the van\"). The others see how many stops are before them and a time window. Off = every customer of a started trip sees the van.",
    group: "live_tracking",
    envKey: "DRIVER_ROUND_ENABLED",
    defaultValue: true,
  },
  driverRoundVanStops: {
    type: "integer",
    label: "Live tracking: customers who see the van",
    description:
      "How many customers of a driver's round can watch the van on the map, counting the one the driver is heading to. 1 = only that customer. 2 = also the next one (they see the van and how many stops come first, never the road to the other address). Customers after them see how many stops are before them and a time window.",
    group: "live_tracking",
    envKey: "DRIVER_ROUND_VAN_STOPS",
    defaultValue: 2,
    min: 1,
    max: 10,
  },
  driverRoundMinutesPerStop: {
    type: "integer",
    label: "Live tracking: minutes at each stop",
    description:
      "How long a driver usually spends at one address. Used for the time window shown to customers with stops before them.",
    group: "live_tracking",
    envKey: "DRIVER_ROUND_MINUTES_PER_STOP",
    defaultValue: 5,
    min: 1,
    max: 30,
  },
  supportTicketsEnabled: {
    type: "boolean",
    label: "Support: customers and shops can open tickets",
    description:
      "When off, the customer app, website and shop app cannot open new support tickets (existing tickets can still be answered). Admins can always create tickets.",
    group: "support",
    envKey: "SUPPORT_TICKETS_ENABLED",
    defaultValue: true,
  },
  supportWebsiteGuestEnabled: {
    type: "boolean",
    label: "Support: website without signing in",
    description:
      "Customers who are not signed in can report a problem on the website with their order number and postcode or email, then a one-time code sent to the order's email.",
    group: "support",
    envKey: "SUPPORT_WEBSITE_GUEST_ENABLED",
    defaultValue: true,
  },
  supportWindowMissingHours: {
    type: "integer",
    label: "Support: report window, missing item (hours after delivery)",
    description:
      "Missing items reported later than this still create a ticket, but it is marked Manual review for a supervisor. Statutory rights are never refused.",
    group: "support",
    envKey: "SUPPORT_WINDOW_MISSING_HOURS",
    defaultValue: 72,
    min: 1,
    max: 1440,
  },
  supportWindowDamageHours: {
    type: "integer",
    label: "Support: report window, damage, stain or quality (hours after delivery)",
    description:
      "Damage, stain and quality problems reported later than this are marked Manual review. 168 hours = 7 days.",
    group: "support",
    envKey: "SUPPORT_WINDOW_DAMAGE_HOURS",
    defaultValue: 168,
    min: 1,
    max: 2160,
  },
  supportWindowBillingDays: {
    type: "integer",
    label: "Support: report window, billing (days after the order)",
    description:
      "Payment and bill problems reported later than this are marked Manual review.",
    group: "support",
    envKey: "SUPPORT_WINDOW_BILLING_DAYS",
    defaultValue: 60,
    min: 1,
    max: 365,
  },
  supportReopenDays: {
    type: "integer",
    label: "Support: reopen window (days)",
    description:
      "A customer reply within this many days after a ticket is resolved reopens it. After that the customer is asked to open a new ticket.",
    group: "support",
    envKey: "SUPPORT_REOPEN_DAYS",
    defaultValue: 7,
    min: 1,
    max: 60,
  },
  supportShopReplyHours: {
    type: "integer",
    label: "Support: shop reply time (hours)",
    description:
      "How long a shop has to answer when an admin asks about a ticket. Shown to the shop in the app.",
    group: "support",
    envKey: "SUPPORT_SHOP_REPLY_HOURS",
    defaultValue: 24,
    min: 1,
    max: 168,
  },
  supportMaxPhotos: {
    type: "integer",
    label: "Support: photos per message",
    description:
      "Most photos a customer or shop can add to one ticket message (10 MB each).",
    group: "support",
    envKey: "SUPPORT_MAX_PHOTOS",
    defaultValue: 5,
    min: 1,
    max: 10,
  },
  supportPromiseUrgentHours: {
    type: "integer",
    label: "Support: reply promise, urgent (support hours)",
    description:
      "Shown to the customer when an urgent ticket is opened, e.g. 'We'll reply within 2 working hours'. Multiples of 24 show as working days.",
    group: "support",
    envKey: "SUPPORT_PROMISE_URGENT_HOURS",
    defaultValue: 2,
    min: 1,
    max: 240,
  },
  supportPromiseHighHours: {
    type: "integer",
    label: "Support: reply promise, high (support hours)",
    description:
      "Reply time promised to the customer for high-priority tickets.",
    group: "support",
    envKey: "SUPPORT_PROMISE_HIGH_HOURS",
    defaultValue: 8,
    min: 1,
    max: 240,
  },
  supportPromiseNormalHours: {
    type: "integer",
    label: "Support: reply promise, normal (support hours)",
    description:
      "Reply time promised for normal tickets. 24 = 1 working day.",
    group: "support",
    envKey: "SUPPORT_PROMISE_NORMAL_HOURS",
    defaultValue: 24,
    min: 1,
    max: 240,
  },
  supportPromiseLowHours: {
    type: "integer",
    label: "Support: reply promise, low (support hours)",
    description:
      "Reply time promised for low-priority tickets such as bugs and feedback. 72 = 3 working days.",
    group: "support",
    envKey: "SUPPORT_PROMISE_LOW_HOURS",
    defaultValue: 72,
    min: 1,
    max: 480,
  },
};

let cache = { at: 0, byKey: null };

function isTruthy(value) {
  return ["true", "1", "yes", "on"].includes(String(value ?? "").trim().toLowerCase());
}

function parseEnvFallback(def) {
  const raw = process.env[def.envKey];
  if (raw == null || String(raw).trim() === "") return def.defaultValue;
  if (def.type === "boolean") return isTruthy(raw);
  const n = Number(raw);
  return Number.isFinite(n) ? n : def.defaultValue;
}

function coerceStored(def, raw) {
  if (def.type === "boolean") return isTruthy(raw);
  const n = Number(raw);
  return Number.isFinite(n) ? n : def.defaultValue;
}

function serializeValue(def, value) {
  if (def.type === "boolean") return value ? "true" : "false";
  return String(value);
}

// Column sizes of platformRuntimeSettings (label VARCHAR(160), description VARCHAR(500)):
// a longer text made every save of that setting fail on a strict database.
const LABEL_MAX = 160;
const DESCRIPTION_MAX = 500;
const fitColumn = (text, max) => (text == null ? null : String(text).slice(0, max));

function invalidateCache() {
  cache = { at: 0, byKey: null };
}

async function loadRows() {
  if (cache.byKey && Date.now() - cache.at < CACHE_TTL_MS) {
    return cache.byKey;
  }
  try {
    const rows = await platformRuntimeSetting.findAll();
    const byKey = {};
    for (const row of rows) {
      byKey[row.settingKey] = row;
    }
    cache = { at: Date.now(), byKey };
    return byKey;
  } catch (err) {
    console.warn(
      "[runtimeSettings] table unavailable — using env fallbacks:",
      err.message
    );
    cache = { at: Date.now(), byKey: {} };
    return {};
  }
}

async function ensureDefaults() {
  const byKey = await loadRows();
  const missing = Object.keys(DEFINITIONS).filter((key) => !byKey[key]);
  if (!missing.length) return byKey;

  const now = new Date();
  try {
    await platformRuntimeSetting.bulkCreate(
      missing.map((settingKey) => {
        const def = DEFINITIONS[settingKey];
        const value = parseEnvFallback(def);
        return {
          settingKey,
          settingValue: serializeValue(def, value),
          valueType: def.type,
          label: fitColumn(def.label, LABEL_MAX),
          description: fitColumn(def.description, DESCRIPTION_MAX),
          settingGroup: def.group,
          envKey: def.envKey,
          createdAt: now,
          updatedAt: now,
        };
      })
    );
  } catch (err) {
    console.warn("[runtimeSettings] ensureDefaults failed:", err.message);
  }
  invalidateCache();
  return loadRows();
}

async function getValue(settingKey) {
  const def = DEFINITIONS[settingKey];
  if (!def) return null;
  const byKey = await loadRows();
  const row = byKey[settingKey];
  if (!row) return parseEnvFallback(def);
  return coerceStored(def, row.settingValue);
}

async function getBoolean(settingKey) {
  return Boolean(await getValue(settingKey));
}

async function getInteger(settingKey) {
  const n = Number(await getValue(settingKey));
  const def = DEFINITIONS[settingKey];
  return Number.isFinite(n) ? n : def?.defaultValue ?? 0;
}

function envSnapshot(def) {
  const raw = process.env[def.envKey];
  if (raw == null || String(raw).trim() === "") return null;
  return def.type === "boolean" ? isTruthy(raw) : Number(raw);
}

async function getAll() {
  const byKey = await ensureDefaults();
  const settings = {};
  for (const [key, def] of Object.entries(DEFINITIONS)) {
    const row = byKey[key];
    const value = row ? coerceStored(def, row.settingValue) : parseEnvFallback(def);
    settings[key] = {
      key,
      value,
      type: def.type,
      label: def.label,
      description: def.description,
      group: def.group,
      envKey: def.envKey,
      envValue: envSnapshot(def),
      source: row ? "database" : "env",
      updatedAt: row?.updatedAt || null,
      updatedBy: row?.updatedBy || null,
      ...(def.min != null ? { min: def.min } : {}),
      ...(def.max != null ? { max: def.max } : {}),
    };
  }
  return { settings };
}

function parseIncoming(def, raw) {
  if (def.type === "boolean") {
    if (typeof raw === "boolean") return raw;
    if (raw === 1 || raw === 0) return raw === 1;
    if (typeof raw === "string") return isTruthy(raw);
    throw new ValidationError(`${def.label} must be true or false`);
  }
  const n = Number(raw);
  if (!Number.isFinite(n) || !Number.isInteger(n)) {
    throw new ValidationError(`${def.label} must be a whole number`);
  }
  if (def.min != null && n < def.min) {
    throw new ValidationError(`${def.label} must be at least ${def.min}`);
  }
  if (def.max != null && n > def.max) {
    throw new ValidationError(`${def.label} must be at most ${def.max}`);
  }
  return n;
}

async function updateSettings(patch = {}, updatedBy = null) {
  if (!patch || typeof patch !== "object") {
    throw new ValidationError("settings payload is required");
  }

  const updates = {};
  for (const [key, raw] of Object.entries(patch)) {
    if (raw === undefined) continue;
    const def = DEFINITIONS[key];
    if (!def) {
      throw new ValidationError(`Unknown setting: ${key}`);
    }
    updates[key] = parseIncoming(def, raw);
  }
  if (!Object.keys(updates).length) {
    throw new ValidationError("No recognized settings to update");
  }

  await ensureDefaults();

  for (const [settingKey, value] of Object.entries(updates)) {
    const def = DEFINITIONS[settingKey];
    const [row] = await platformRuntimeSetting.findOrCreate({
      where: { settingKey },
      defaults: {
        settingKey,
        settingValue: serializeValue(def, value),
        valueType: def.type,
        label: fitColumn(def.label, LABEL_MAX),
        description: fitColumn(def.description, DESCRIPTION_MAX),
        settingGroup: def.group,
        envKey: def.envKey,
        updatedBy,
      },
    });
    await row.update({
      settingValue: serializeValue(def, value),
      valueType: def.type,
      label: fitColumn(def.label, LABEL_MAX),
      description: fitColumn(def.description, DESCRIPTION_MAX),
      settingGroup: def.group,
      envKey: def.envKey,
      updatedBy,
    });
  }

  invalidateCache();

  if (
    updates.invoiceAutoChargeEnabled !== undefined ||
    updates.invoiceAutoChargeJobIntervalMs !== undefined
  ) {
    try {
      const invoiceAutoChargeService = require("../Agent/invoiceAutoChargeService");
      if (typeof invoiceAutoChargeService.restartInvoiceAutoChargeJob === "function") {
        await invoiceAutoChargeService.restartInvoiceAutoChargeJob();
      }
    } catch (err) {
      console.warn("[runtimeSettings] could not restart auto-charge job:", err.message);
    }
  }

  return getAll();
}

module.exports = {
  DEFINITIONS,
  LABEL_MAX,
  DESCRIPTION_MAX,
  getAll,
  getValue,
  getBoolean,
  getInteger,
  updateSettings,
  ensureDefaults,
  invalidateCache,
};
