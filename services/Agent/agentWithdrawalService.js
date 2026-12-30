"use strict";

/**
 * Agent withdrawal requests + Stripe Connect payout account.
 *
 * Enterprise flow:
 * 1. Agent requests withdrawal (≤ available balance) → wallets row pending.
 * 2. Admin reviews, approves (Stripe Transfer) or rejects (balance un-reserves).
 * 3. Payout destination = Stripe Connect Express (created by default at signup).
 *    Bank details stay in Stripe; admin can ensure Connect + open onboarding link.
 *
 * Instant transfer (legacy) only when AGENT_WITHDRAW_INSTANT=1.
 */

const { Op } = require("sequelize");
const {
    addressDb,
    bussinessInformation,
    sequelize,
    wallet,
    users,
} = require("../../models");
const {
    NotFoundError,
    ValidationError,
} = require("../../middlewares/universalErrorHandler");
const stripeService = require("../../controllers/stripe");
const agentWalletService = require("./agentWalletService");
const { AGENT_WITHDRAWAL_REQUEST_PREFIX } = require("../../utils/adminPayoutLedger");
const { zoneCurrency, zoneCurrencyCode } = require("../../utils/zoneCurrency");
const runtimeSettings = require("../Admin/runtimeSettingsService");
const { buildPayoutStatement, mergeStripeMetadata } = require("../../utils/payoutStatement");

const {
    AGENT_PAYOUT_REFERENCE,
    WITHDRAWAL_REFERENCE,
} = agentWalletService;

const SHOP_ADDRESS_TYPE = "LaundaryShopAddress";

function instantWithdrawEnabled() {
    return String(process.env.AGENT_WITHDRAW_INSTANT || "").trim() === "1";
}

function normalizeAmount(amount) {
    if (amount === null || amount === undefined || amount === "") {
        throw new ValidationError("amount is required");
    }

    const parsed = Number(amount);
    if (!Number.isFinite(parsed)) {
        throw new ValidationError("amount must be a valid number");
    }

    const amountInCents = Math.round(parsed * 100);
    if (Math.abs(parsed * 100 - amountInCents) > 0.000001) {
        throw new ValidationError("amount cannot have more than 2 decimal places");
    }
    if (amountInCents <= 0) {
        throw new ValidationError("amount must be greater than 0");
    }

    return amountInCents / 100;
}

/**
 * The smallest withdrawal, in the shop's own currency: runtime setting
 * shopMinWithdrawalMinor (minor units, e.g. 100 = 1.00), applied to whatever currency
 * the shop's zone uses — not a pound amount.
 */
async function assertMinimumWithdrawal(amount, currencySymbol) {
    const minMinor = await runtimeSettings.getInteger("shopMinWithdrawalMinor");
    if (Math.round(amount * 100) < minMinor) {
        throw new ValidationError(
            `Minimum withdrawal amount is ${currencySymbol}${(minMinor / 100).toFixed(2)}`
        );
    }
}

async function resolveShopByUserId(agentUserId, transaction = null, lock = false) {
    const shop = await addressDb.findOne({
        where: {
            userId: agentUserId,
            addressType: SHOP_ADDRESS_TYPE,
        },
        attributes: ["id", "userId", "zoneId"],
        transaction,
        ...(lock && transaction ? { lock: transaction.LOCK.UPDATE } : {}),
    });
    if (!shop) {
        throw new NotFoundError("Agent shop address not found");
    }
    return shop;
}

/**
 * Admin's public shop id is `bussinessInformation.id` (what Shop Management and
 * Cash Settlement link to). Resolve in the same order as
 * agentSettlementService.resolveShopForSettlement so every /shops/:shopId/*
 * endpoint accepts the same id: business id → owner user id → shop address id,
 * then the legacy raw address id.
 */
async function resolveShopByShopId(shopId) {
    const id = parseInt(shopId, 10);
    if (!Number.isFinite(id) || id <= 0) {
        throw new ValidationError("shopId must be a positive integer");
    }

    const bizAttrs = ["id", "agentId", "shopAddressId"];
    let biz = await bussinessInformation.findOne({ where: { id }, attributes: bizAttrs });
    if (!biz) biz = await bussinessInformation.findOne({ where: { agentId: id }, attributes: bizAttrs });
    if (!biz) biz = await bussinessInformation.findOne({ where: { shopAddressId: id }, attributes: bizAttrs });

    const shopAttrs = ["id", "userId"];
    let shop = null;
    if (biz?.shopAddressId) {
        shop = await addressDb.findOne({
            where: { id: biz.shopAddressId, addressType: SHOP_ADDRESS_TYPE },
            attributes: shopAttrs,
        });
    }
    if (!shop && biz?.agentId) {
        shop = await addressDb.findOne({
            where: { userId: biz.agentId, addressType: SHOP_ADDRESS_TYPE },
            attributes: shopAttrs,
        });
    }
    if (!shop) {
        shop = await addressDb.findOne({
            where: { id, addressType: SHOP_ADDRESS_TYPE },
            attributes: shopAttrs,
        });
    }
    if (!shop) {
        throw new NotFoundError("Shop not found");
    }
    const userId = shop.userId || biz?.agentId || null;
    if (!userId) {
        throw new NotFoundError("Shop has no owner account");
    }
    return { id: shop.id, userId };
}

const BUSINESS_INFO_ATTRS = [
    "id",
    "shopName",
    "agentId",
    "shopAddressId",
    "connectAccountId",
    "isConnectAccountConnected",
];

/**
 * Business profile for a shop address. Falls back to the owner's profile when
 * `shopAddressId` was never backfilled on the business row.
 */
async function loadBusinessInfo(shopAddressId, transaction = null) {
    const byAddress = await bussinessInformation.findOne({
        where: { shopAddressId },
        attributes: BUSINESS_INFO_ATTRS,
        transaction,
    });
    if (byAddress) return byAddress;

    const shop = await addressDb.findOne({
        where: { id: shopAddressId, addressType: SHOP_ADDRESS_TYPE },
        attributes: ["id", "userId"],
        transaction,
    });
    if (!shop?.userId) return null;
    return bussinessInformation.findOne({
        where: { agentId: shop.userId },
        attributes: BUSINESS_INFO_ATTRS,
        transaction,
    });
}

async function sumLedgerAmount(where, transaction) {
    const value = await wallet.sum("amount", {
        where,
        transaction,
    });
    return Number(value || 0);
}

async function computeAvailableBalance(agentUserId, transaction) {
    const payoutCredits = await sumLedgerAmount(
        {
            userId: agentUserId,
            referenceType: AGENT_PAYOUT_REFERENCE,
            type: "credit",
            status: "completed",
        },
        transaction
    );
    const completedWithdrawals = await sumLedgerAmount(
        {
            userId: agentUserId,
            referenceType: WITHDRAWAL_REFERENCE,
            type: "debit",
            status: "completed",
        },
        transaction
    );
    const pendingWithdrawals = await sumLedgerAmount(
        {
            userId: agentUserId,
            referenceType: WITHDRAWAL_REFERENCE,
            type: "debit",
            status: "pending",
        },
        transaction
    );
    return Math.max(payoutCredits - completedWithdrawals - pendingWithdrawals, 0);
}

async function assertConnectReadyForTransfer(connectAccountId) {
    if (!connectAccountId) {
        throw new ValidationError(
            "Shop has no Stripe Connect payout account. Create or open onboarding first."
        );
    }
    const accountStatus = await stripeService.checkConnectAccountStatus(connectAccountId);
    if (
        !accountStatus.detailsSubmitted ||
        !accountStatus.payoutsEnabled ||
        !accountStatus.transfersEnabled
    ) {
        throw new ValidationError(
            "Stripe Connect onboarding is incomplete or transfers are not enabled. Open the payout onboarding link."
        );
    }
    return accountStatus;
}

function fullName(user) {
    return [user?.firstName, user?.lastName].filter(Boolean).join(" ").trim();
}

/**
 * Human-readable context for a Stripe transfer, so the Stripe dashboard shows
 * WHO was paid, for WHICH shop, and BY WHOM without cross-referencing the DB:
 * - description   → the Transfers list row
 * - metadata      → the transfer detail page (shop, owner, wallet row, admin, note)
 * - transferGroup → "shop-<id>", lets the dashboard filter one shop's transfers
 *
 * Never throws: money movement must not be blocked by a lookup failure, so on
 * any error it falls back to ids only.
 */
async function buildTransferPresentation({ shop, businessInfo, walletId, adminUserId, note, kind, amount = null, currency = null, statement = null }) {
    const kindLabel = kind === "agent_withdrawal" ? "Agent withdrawal" : "Admin payout";
    const shopId = businessInfo?.id || null;
    const fallback = {
        description: `${kindLabel} · shop #${shopId || shop.id} · owner user #${shop.userId}${walletId ? ` · wallet #${walletId}` : ""}`,
        transferGroup: `shop-${shopId || shop.id}`,
        metadata: { kind, shopId, shopAddressId: shop.id, ownerUserId: shop.userId, walletId, adminUserId },
    };
    try {
        const [owner, admin] = await Promise.all([
            users.findByPk(shop.userId, {
                attributes: ["id", "firstName", "lastName", "email", "phoneNum", "countryCode"],
            }),
            adminUserId
                ? users.findByPk(adminUserId, { attributes: ["id", "firstName", "lastName", "email"] })
                : null,
        ]);
        const shopName = businessInfo?.shopName || `Shop #${shopId || shop.id}`;
        const ownerName = fullName(owner) || owner?.email || `user #${shop.userId}`;
        const adminLabel = admin
            ? `${fullName(admin) || admin.email || "admin"} (#${admin.id})`
            : adminUserId
                ? `admin #${adminUserId}`
                : null;
        const cleanNote = note ? String(note).trim() : "";

        const description = [
            kindLabel,
            `${shopName} (shop #${shopId || shop.id})`,
            owner?.email ? `${ownerName} <${owner.email}>` : ownerName,
            walletId ? `wallet #${walletId}` : null,
            adminLabel ? `${kind === "agent_withdrawal" ? "approved by" : "by"} ${adminLabel}` : null,
            cleanNote ? `note: ${cleanNote.slice(0, 120)}` : null,
        ]
            .filter(Boolean)
            .join(" · ");

        const machine = {
                kind,
                shopName,
                shopId,
                shopAddressId: shop.id,
                ownerUserId: shop.userId,
                ownerName,
                ownerEmail: owner?.email || null,
                ownerPhone: owner?.phoneNum ? `${owner.countryCode || ""}${owner.phoneNum}` : null,
                walletId: walletId || null,
                adminUserId: adminUserId || null,
                adminName: admin ? fullName(admin) || null : null,
                adminEmail: admin?.email || null,
                note: cleanNote || null,
                source: kind === "agent_withdrawal" ? "agent_app_withdrawal" : "admin_panel_payout",
                env: process.env.NODE_ENV || "development",
        };
        if (amount == null || !currency) {
            return { description, transferGroup: fallback.transferGroup, metadata: machine };
        }
        // Readable statement for both Stripe records (transfer + the shop's payment).
        const readable = buildPayoutStatement({
            kind,
            shopName,
            shopId: shopId || shop.id,
            ownerName,
            ownerEmail: owner?.email || null,
            amount,
            currency,
            walletId,
            adminName: admin ? fullName(admin) || admin.email || null : null,
            note: cleanNote || null,
            statement,
        });
        return {
            description: readable.description,
            transferGroup: fallback.transferGroup,
            metadata: mergeStripeMetadata(readable.metadata, machine),
        };
    } catch (error) {
        console.warn("[stripe transfer] presentation lookup failed, using ids only:", error?.message || error);
        return fallback;
    }
}

/**
 * The shop's position just before a payout, for the readable Stripe details:
 * what it was owed, its earnings, and the period since the last payout.
 * Never throws: a missing number only leaves that line out on Stripe.
 */
async function buildShopPayoutStatement(agentUserId, { excludeWalletId = null, summary = null } = {}) {
    try {
        const sum = summary || (await agentWalletService.getWalletSummary(agentUserId));
        const lastPayout = await wallet.findOne({
            where: {
                userId: agentUserId,
                referenceType: { [Op.in]: [AGENT_PAYOUT_REFERENCE, WITHDRAWAL_REFERENCE] },
                status: "completed",
                ...(excludeWalletId ? { id: { [Op.ne]: excludeWalletId } } : {}),
            },
            order: [["createdAt", "DESC"]],
            attributes: ["createdAt"],
        });
        const firstEntry = lastPayout
            ? null
            : await wallet.findOne({
                  where: { userId: agentUserId },
                  order: [["createdAt", "ASC"]],
                  attributes: ["createdAt"],
              });
        return {
            periodFrom: lastPayout?.createdAt || firstEntry?.createdAt || null,
            periodTo: new Date(),
            owedBefore: Number(sum?.platformOwesAgent),
            cardEarnings: sum?.totalEarningCard,
            cashEarnings: sum?.totalEarningCash,
            tips: sum?.totalExtraTips,
            customerFees: sum?.customerFeesOwedToShop,
            cardFees: sum?.cardFeesCharged,
            cashDueToPlatform: sum?.cashDueToPlatform,
            paidBefore: sum?.totalAgentPayouts ?? sum?.totalPayouts,
        };
    } catch (error) {
        console.warn("[stripe transfer] payout statement lookup failed:", error?.message || error);
        return null;
    }
}

/**
 * Transfer platform funds to the shop owner's Stripe Connect account.
 * Used by admin payout (pay now) and by approve-withdrawal.
 */
async function transferToAgentConnectAccount(agentUserId, amount, idempotencyKey, metadataIn = {}) {
    // `statement` feeds the readable Stripe details; it is not sent as metadata.
    const { statement = null, ...metadata } = metadataIn || {};
    const shop = await resolveShopByUserId(agentUserId);
    let businessInfo = await loadBusinessInfo(shop.id);
    if (!businessInfo?.connectAccountId) {
        await ensureShopConnectAccount(shop.id);
        businessInfo = await loadBusinessInfo(shop.id);
    }
    await assertConnectReadyForTransfer(businessInfo?.connectAccountId);
    const transferCurrency = await zoneCurrencyCode(shop.zoneId);
    const presentation = await buildTransferPresentation({
        shop,
        businessInfo,
        walletId: metadata.walletId || null,
        adminUserId: metadata.adminUserId || null,
        note: metadata.note || null,
        kind: metadata.transferKind || "admin_payout",
        amount,
        currency: transferCurrency,
        statement,
    });
    const transfer = await stripeService.transferToConnectAccount(
        amount,
        businessInfo.connectAccountId,
        idempotencyKey,
        mergeStripeMetadata(presentation.metadata, {
            agentUserId,
            shopId: shop.id,
            ...metadata,
        }),
        {
            // The shop's money is in its zone's currency (as its wallet rows are).
            currency: transferCurrency,
            description: presentation.description,
            transferGroup: presentation.transferGroup,
        }
    );
    return { transfer, shop, businessInfo };
}

/**
 * Ensure Express Connect account exists for the shop (created by default at signup;
 * heals missing accounts). Bank details remain in Stripe — add via onboarding link.
 */
async function ensureShopConnectAccount(shopId) {
    const shop = await resolveShopByShopId(shopId);
    let businessInfo = await loadBusinessInfo(shop.id);
    if (!businessInfo) {
        throw new NotFoundError("Shop business profile not found");
    }

    if (businessInfo.connectAccountId) {
        const status = await stripeService.checkConnectAccountStatus(
            businessInfo.connectAccountId
        );
        const connected = Boolean(
            status.detailsSubmitted && status.payoutsEnabled && status.transfersEnabled
        );
        if (connected !== Boolean(businessInfo.isConnectAccountConnected)) {
            await businessInfo.update({ isConnectAccountConnected: connected });
            businessInfo.isConnectAccountConnected = connected;
        }
        return {
            shopId: shop.id,
            agentUserId: shop.userId,
            shopName: businessInfo.shopName || null,
            connectAccountId: businessInfo.connectAccountId,
            isConnectAccountConnected: Boolean(businessInfo.isConnectAccountConnected),
            payoutsEnabled: Boolean(status.payoutsEnabled),
            transfersEnabled: Boolean(status.transfersEnabled),
            detailsSubmitted: Boolean(status.detailsSubmitted),
            created: false,
            bankAccountNote:
                "Bank details are managed in Stripe Connect. Use the onboarding link to add or update a bank account.",
        };
    }

    const owner = await users.findByPk(shop.userId, {
        attributes: ["id", "email"],
    });
    if (!owner?.email) {
        throw new ValidationError("Shop owner email is required to create a Stripe Connect account");
    }

    const created = await stripeService.createConnectAccount(owner.email, "GB");
    await businessInfo.update({
        connectAccountId: created.accountId,
        isConnectAccountConnected: false,
    });

    return {
        shopId: shop.id,
        agentUserId: shop.userId,
        shopName: businessInfo.shopName || null,
        connectAccountId: created.accountId,
        isConnectAccountConnected: false,
        payoutsEnabled: false,
        transfersEnabled: false,
        detailsSubmitted: false,
        created: true,
        onboardingUrl: created.accountLink || null,
        bankAccountNote:
            "Stripe Connect account created. Complete onboarding to add bank details for withdrawals.",
    };
}

async function getShopPayoutAccount(shopId) {
    const shop = await resolveShopByShopId(shopId);
    const businessInfo = await loadBusinessInfo(shop.id);
    if (!businessInfo) {
        throw new NotFoundError("Shop business profile not found");
    }

    let status = null;
    if (businessInfo.connectAccountId) {
        try {
            status = await stripeService.checkConnectAccountStatus(
                businessInfo.connectAccountId
            );
            const connected = Boolean(
                status.detailsSubmitted && status.payoutsEnabled && status.transfersEnabled
            );
            if (connected !== Boolean(businessInfo.isConnectAccountConnected)) {
                await businessInfo.update({ isConnectAccountConnected: connected });
                businessInfo.isConnectAccountConnected = connected;
            }
        } catch (err) {
            console.warn(
                `[payout-account] Stripe status failed for shop ${shop.id}:`,
                err.message
            );
        }
    }

    return {
        shopId: shop.id,
        agentUserId: shop.userId,
        shopName: businessInfo.shopName || null,
        connectAccountId: businessInfo.connectAccountId || null,
        isConnectAccountConnected: Boolean(businessInfo.isConnectAccountConnected),
        payoutsEnabled: Boolean(status?.payoutsEnabled),
        transfersEnabled: Boolean(status?.transfersEnabled),
        detailsSubmitted: Boolean(status?.detailsSubmitted),
        canReceiveTransfers: Boolean(
            businessInfo.connectAccountId &&
                status?.detailsSubmitted &&
                status?.payoutsEnabled &&
                status?.transfersEnabled
        ),
        bankAccountSupported: true,
        bankAccountManagedBy: "stripe_connect",
        bankAccountNote:
            "Primary payout method is Stripe Connect (created by default). Bank account is added in Stripe onboarding — not stored in Laundry admin.",
    };
}

async function createShopPayoutOnboardingLink(shopId) {
    const ensured = await ensureShopConnectAccount(shopId);
    if (!ensured.connectAccountId) {
        throw new ValidationError("Could not resolve Stripe Connect account");
    }
    if (ensured.onboardingUrl) {
        return {
            ...ensured,
            onboardingUrl: ensured.onboardingUrl,
        };
    }
    const url = await stripeService.createStripeAccountLink(ensured.connectAccountId);
    return {
        ...ensured,
        onboardingUrl: url,
    };
}

/**
 * Agent requests a withdrawal. Amount is reserved as a pending debit.
 * Does not call Stripe — admin approve executes the transfer.
 */
async function requestWithdrawal(agentUserId, rawAmount, options = {}) {
    const amount = normalizeAmount(rawAmount);
    const note = options.note ? String(options.note).trim().slice(0, 400) : "";

    // Heal missing Connect account so payout destination exists by default.
    const shop = await resolveShopByUserId(agentUserId);
    // A withdrawal is shop money: the shop zone's currency.
    const { currencyCode, currencySymbol } = await zoneCurrency(shop.zoneId);
    await assertMinimumWithdrawal(amount, currencySymbol);
    const businessInfo = await loadBusinessInfo(shop.id);
    if (!businessInfo?.connectAccountId) {
        await ensureShopConnectAccount(shop.id);
    }

    let withdrawalEntry;
    await sequelize.transaction(async (transaction) => {
        await resolveShopByUserId(agentUserId, transaction, true);

        const available = await computeAvailableBalance(agentUserId, transaction);
        if (amount > available + 0.001) {
            throw new ValidationError(
                `Withdrawal exceeds available balance (${currencySymbol}${available.toFixed(2)})`
            );
        }

        withdrawalEntry = await wallet.create(
            {
                userId: agentUserId,
                bookingId: null,
                referenceType: WITHDRAWAL_REFERENCE,
                amount,
                currency: currencyCode,
                type: "debit",
                status: "pending",
                description: note
                    ? `Withdrawal request (pending admin approval): ${note}`
                    : "Withdrawal request (pending admin approval)",
            },
            { transaction }
        );
    });

    if (instantWithdrawEnabled()) {
        return approveWithdrawal(withdrawalEntry.id, {
            adminUserId: null,
            note: "Auto-approved (AGENT_WITHDRAW_INSTANT=1)",
        });
    }

    const summary = await agentWalletService.getWalletSummary(agentUserId);
    return {
        withdrawalId: withdrawalEntry.id,
        amount,
        currency: withdrawalEntry.currency,
        status: "pending",
        message: "Withdrawal requested. Waiting for admin approval.",
        wallet: summary,
    };
}

/** @deprecated Prefer requestWithdrawal — kept for callers during rollout. */
async function withdrawAgentEarnings(agentUserId, rawAmount) {
    return requestWithdrawal(agentUserId, rawAmount);
}

async function listPendingWithdrawals(options = {}) {
    const page = Math.max(parseInt(options.page, 10) || 1, 1);
    const limit = Math.min(Math.max(parseInt(options.limit, 10) || 20, 1), 100);
    const offset = (page - 1) * limit;

    const where = {
        referenceType: WITHDRAWAL_REFERENCE,
        type: "debit",
        status: "pending",
        description: { [Op.like]: `${AGENT_WITHDRAWAL_REQUEST_PREFIX}%` },
    };
    if (options.agentUserId) {
        where.userId = parseInt(options.agentUserId, 10);
    }
    if (options.shopId) {
        const shop = await resolveShopByShopId(options.shopId);
        where.userId = shop.userId;
    }
    // Zone managers: only shops in their zone.
    if (options.zoneId != null) {
        const zoneShops = await addressDb.findAll({
            where: { addressType: "LaundaryShopAddress", zoneId: Number(options.zoneId), userId: { [Op.ne]: null } },
            attributes: ["userId"],
        });
        const owners = zoneShops.map((r) => Number(r.userId));
        where.userId = where.userId != null
            ? (owners.includes(Number(where.userId)) ? where.userId : -1)
            : { [Op.in]: owners.length ? owners : [-1] };
    }

    const { count, rows } = await wallet.findAndCountAll({
        where,
        order: [["createdAt", "ASC"]],
        limit,
        offset,
        include: [
            {
                model: users,
                as: "user",
                attributes: ["id", "firstName", "lastName", "email", "phoneNum"],
                required: false,
            },
        ],
    });

    const ownerIds = [...new Set(rows.map((r) => r.userId).filter(Boolean))];
    const shops = ownerIds.length
        ? await addressDb.findAll({
              where: {
                  userId: { [Op.in]: ownerIds },
                  addressType: SHOP_ADDRESS_TYPE,
              },
              attributes: ["id", "userId", "zoneId"],
              include: [
                  {
                      model: bussinessInformation,
                      attributes: [
                          "shopName",
                          "connectAccountId",
                          "isConnectAccountConnected",
                      ],
                      required: false,
                  },
              ],
          })
        : [];
    const shopByOwner = new Map();
    for (const shop of shops) {
        const businessRows = shop.bussinessInformations || shop.bussinessInformation;
        const biz = Array.isArray(businessRows) ? businessRows[0] : businessRows;
        shopByOwner.set(Number(shop.userId), {
            shopId: shop.id,
            zoneId: shop.zoneId ?? null,
            shopName: biz?.shopName || null,
            connectAccountId: biz?.connectAccountId || null,
            isConnectAccountConnected: Boolean(biz?.isConnectAccountConnected),
        });
    }

    // Rows carry their own currency; one without falls back to its shop's zone currency.
    const currencyByZone = new Map();
    const fallbackCurrencyByRow = new Map();
    for (const row of rows) {
        if (row.currency) continue;
        const zoneId = shopByOwner.get(Number(row.userId))?.zoneId ?? null;
        if (!currencyByZone.has(zoneId)) {
            currencyByZone.set(zoneId, await zoneCurrencyCode(zoneId));
        }
        fallbackCurrencyByRow.set(row.id, currencyByZone.get(zoneId));
    }

    const totalPages = count > 0 ? Math.ceil(count / limit) : 0;
    return {
        withdrawals: rows.map((row) => {
            const plain = row.get({ plain: true });
            const shopMeta = shopByOwner.get(Number(plain.userId)) || {};
            return {
                id: plain.id,
                shopId: shopMeta.shopId || null,
                shopName: shopMeta.shopName || null,
                agentUserId: plain.userId,
                agentName: plain.user
                    ? `${plain.user.firstName || ""} ${plain.user.lastName || ""}`.trim()
                    : null,
                agentEmail: plain.user?.email || null,
                agentPhone: plain.user?.phoneNum || null,
                amount: parseFloat(plain.amount || 0),
                currency: plain.currency || fallbackCurrencyByRow.get(plain.id),
                description: plain.description || "",
                status: plain.status,
                createdAt: plain.createdAt,
                connectAccountId: shopMeta.connectAccountId || null,
                isConnectAccountConnected: Boolean(shopMeta.isConnectAccountConnected),
            };
        }),
        pagination: {
            page,
            limit,
            total: count,
            totalPages,
            hasNextPage: page < totalPages,
            hasPrevPage: page > 1,
        },
    };
}

async function approveWithdrawal(withdrawalId, options = {}) {
    const id = parseInt(withdrawalId, 10);
    if (!Number.isFinite(id) || id <= 0) {
        throw new ValidationError("withdrawalId is required");
    }

    const entry = await wallet.findOne({
        where: {
            id,
            referenceType: WITHDRAWAL_REFERENCE,
            type: "debit",
            status: "pending",
        },
    });
    if (!entry) {
        throw new NotFoundError("Pending withdrawal request not found");
    }

    const shop = await resolveShopByUserId(entry.userId);
    let businessInfo = await loadBusinessInfo(shop.id);
    if (!businessInfo?.connectAccountId) {
        await ensureShopConnectAccount(shop.id);
        businessInfo = await loadBusinessInfo(shop.id);
    }

    await assertConnectReadyForTransfer(businessInfo.connectAccountId);

    const amount = parseFloat(entry.amount || 0);
    const presentation = await buildTransferPresentation({
        shop,
        businessInfo,
        walletId: entry.id,
        adminUserId: options.adminUserId || null,
        note: options.note || null,
        kind: "agent_withdrawal",
        amount,
        currency: entry.currency || (await zoneCurrencyCode(shop.zoneId)),
        statement: await buildShopPayoutStatement(entry.userId, { excludeWalletId: entry.id }),
    });
    let transfer = null;
    try {
        transfer = await stripeService.transferToConnectAccount(
            amount,
            businessInfo.connectAccountId,
            `agent-withdrawal-wallet-${entry.id}`,
            mergeStripeMetadata(presentation.metadata, {
                agentUserId: entry.userId,
                walletId: entry.id,
                withdrawalType: "agent_wallet",
                transferKind: "agent_withdrawal",
                approvedByAdminId: options.adminUserId || null,
            }),
            {
                currency: entry.currency, // the withdrawal's own currency
                description: presentation.description,
                transferGroup: presentation.transferGroup,
            }
        );

        const adminNote = options.note ? String(options.note).trim().slice(0, 500) : null;
        await entry.update({
            status: "completed",
            stripeTransferId: transfer.id,
            failureReason: null,
            reviewedByAdminId: options.adminUserId || null,
            reviewedAt: new Date(),
            adminNote,
            description: adminNote
                ? `${entry.description} — approved: ${adminNote}`
                : `${entry.description} — approved`,
        });
    } catch (error) {
        if (!transfer) {
            // Leave as pending so admin can retry after fixing Connect / Stripe.
            // Do not mark failed unless reject — keeps balance reserved intentionally.
            throw error;
        }
        // Real money already moved on Stripe — the ONLY thing that failed is
        // recording it. Leaving the row "pending" here is dangerous: the
        // wallet ledger has no trace of a completed transfer, which risks a
        // double-payout on retry and hides the money from every balance the
        // admin/agent see. Fall back to a minimal raw write so status and
        // stripeTransferId — the two facts needed to reconcile — always land,
        // even if the ORM write failed on an unrelated column.
        console.error(
            `[withdrawal approve] CRITICAL: Stripe transfer ${transfer.id} succeeded but wallet ${entry.id} ` +
                `could not be marked completed. Attempting raw-SQL fallback. ${error?.message || error}`
        );
        try {
            await sequelize.query(
                "UPDATE wallets SET status = :status, stripeTransferId = :stripeTransferId WHERE id = :id",
                {
                    replacements: {
                        status: "completed",
                        stripeTransferId: transfer.id,
                        id: entry.id,
                    },
                }
            );
        } catch (fallbackError) {
            console.error(
                `[withdrawal approve] CRITICAL: raw-SQL fallback also failed for wallet ${entry.id} ` +
                    `(Stripe transfer ${transfer.id} already succeeded — money moved, ledger does not reflect it). ` +
                    `Manual reconciliation required. ${fallbackError?.message || fallbackError}`
            );
            throw error;
        }
    }

    const summary = await agentWalletService.getWalletSummary(entry.userId);
    return {
        withdrawalId: entry.id,
        stripeTransferId: transfer.id,
        amount,
        currency: entry.currency || (await zoneCurrencyCode(shop.zoneId)),
        status: "completed",
        shopId: shop.id,
        agentUserId: entry.userId,
        wallet: summary,
    };
}

async function rejectWithdrawal(withdrawalId, options = {}) {
    const id = parseInt(withdrawalId, 10);
    if (!Number.isFinite(id) || id <= 0) {
        throw new ValidationError("withdrawalId is required");
    }
    const note = options.note ? String(options.note).trim().slice(0, 500) : "";
    if (!note) {
        throw new ValidationError("Rejection note is required");
    }

    const entry = await wallet.findOne({
        where: {
            id,
            referenceType: WITHDRAWAL_REFERENCE,
            type: "debit",
            status: "pending",
        },
    });
    if (!entry) {
        throw new NotFoundError("Pending withdrawal request not found");
    }

    await entry.update({
        status: "failed",
        failureReason: note,
        reviewedByAdminId: options.adminUserId || null,
        reviewedAt: new Date(),
        adminNote: note,
        description: `${entry.description} — rejected: ${note}`,
    });

    const summary = await agentWalletService.getWalletSummary(entry.userId);
    const shop = await resolveShopByUserId(entry.userId);
    return {
        withdrawalId: entry.id,
        amount: parseFloat(entry.amount || 0),
        currency: entry.currency || (await zoneCurrencyCode(shop.zoneId)),
        status: "failed",
        shopId: shop.id,
        agentUserId: entry.userId,
        wallet: summary,
    };
}

module.exports = {
    requestWithdrawal,
    withdrawAgentEarnings,
    listPendingWithdrawals,
    approveWithdrawal,
    rejectWithdrawal,
    getShopPayoutAccount,
    ensureShopConnectAccount,
    createShopPayoutOnboardingLink,
    transferToAgentConnectAccount,
    buildShopPayoutStatement,
    assertConnectReadyForTransfer,
    buildTransferPresentation,
};
