'use strict';

/**
 * Shop ↔ platform money is ONE net position (local DB).
 * Card-order commission used to be counted twice: it lowered cash due AND was
 * paid out again. Uses shop owner 44 (shop address 16) and two of its bookings
 * that have no wallet rows; every wallet row it writes is deleted at the end.
 *
 *   NODE_ENV=development node tests/commissionNet.test.js
 */

const models = require('../models');
const walletService = require('../services/Agent/agentWalletService');
const settlement = require('../services/Agent/agentSettlementService');

const { sequelize, wallet } = models;
const OWNER = 44;
const SHOP_ADDRESS = 16;

const results = [];
function check(name, ok, detail = '') {
  results.push(Boolean(ok));
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ` — ${detail}` : ''}`);
}
const settle = (p) => p.then((v) => ({ ok: true, v }), (e) => ({ ok: false, e }));
const row = (bookingId, referenceType, amount, type, extra = {}) =>
  wallet.create({
    userId: OWNER, bookingId, referenceType, amount, type, status: 'completed',
    currency: 'GBP', description: `test ${referenceType}`, ...extra,
  });
const clear = () => wallet.destroy({ where: { userId: OWNER }, force: true });
const pos = async () => {
  const s = await walletService.getWalletSummary(OWNER);
  return { due: s.cashDueToPlatform, owes: s.platformOwesAgent, s };
};

async function main() {
  const existing = await wallet.count({ where: { userId: OWNER } });
  if (existing) throw new Error(`owner ${OWNER} already has ${existing} wallet rows — run on a clean local DB`);
  const [free] = await sequelize.query(
    `SELECT b.id FROM bookings b LEFT JOIN wallets w ON w.bookingId = b.id
     WHERE w.id IS NULL AND b.laundryShopId = :shop ORDER BY b.id DESC LIMIT 2`,
    { replacements: { shop: SHOP_ADDRESS } }
  );
  if (free.length < 2) throw new Error('need two bookings of shop 16 without wallet rows');
  const [CASH, CARD] = free.map((r) => r.id);

  // pure helper
  check('net helper: card commission offsets cash due once',
    walletService.netShopPosition({ balance: -30 }) === -30 &&
    walletService.netShopPosition({ balance: 30, agentPayoutCredits: 30 }) === 0 &&
    walletService.netShopPosition({ balance: 0, policyFeeCredits: 10, netExtraTips: 5 }) === 15);

  // ── A: the report's example (Ali Laundry) ──
  await row(CASH, 'cash_collected', 100, 'debit');
  await row(CASH, 'booking_commission', 40, 'credit');
  await row(CARD, 'booking_commission', 30, 'credit');
  let p = await pos();
  check('A: cash £100 (£40 comm) + card £30 comm → shop owes £30, platform owes £0',
    p.due === 30 && p.owes === 0, `due=${p.due} owes=${p.owes}`);
  const payout = await settle(settlement.recordAgentPayout(OWNER, { amount: 30, note: 'test', adminUserId: 1 }));
  check('A: a payout is refused while nothing is owed', !payout.ok, payout.ok ? 'payout went through' : payout.e.message);
  const cash = await settle(settlement.adminRecordCashSettlement(OWNER, { amount: 30, note: 'till', adminUserId: 1 }));
  check('A: admin records the £30 cash', cash.ok, cash.ok ? '' : cash.e.message);
  p = await pos();
  check('A: after £30 handed over both sides are zero', p.due === 0 && p.owes === 0, `due=${p.due} owes=${p.owes}`);
  await clear();

  // ── B: card only → payout, never twice ──
  await row(CARD, 'booking_commission', 30, 'credit');
  p = await pos();
  check('B: card-only £30 commission → platform owes £30', p.due === 0 && p.owes === 30, `due=${p.due} owes=${p.owes}`);
  // A real payout transfers through Stripe; write the ledger rows it writes
  // (utils/adminPayoutLedger: agent_payout credit + withdrawal debit) instead.
  await row(null, 'agent_payout', 30, 'credit');
  await row(null, 'agent_withdrawal', 30, 'debit');
  p = await pos();
  check('B: after the £30 payout both sides are zero', p.due === 0 && p.owes === 0, `due=${p.due} owes=${p.owes}`);
  const again = await settle(settlement.recordAgentPayout(OWNER, { amount: 30, note: 'again', adminUserId: 1 }));
  check('B: second payout refused (nothing owed)', !again.ok, again.ok ? '' : again.e.message);
  await clear();

  // ── C: history already paid twice (old bug) → the extra shows as cash due ──
  await row(CASH, 'cash_collected', 100, 'debit');
  await row(CASH, 'booking_commission', 40, 'credit');
  await row(CARD, 'booking_commission', 30, 'credit');
  await row(null, 'cash_remitted', 30, 'credit');
  await row(null, 'agent_payout', 30, 'credit');
  await row(null, 'agent_withdrawal', 30, 'debit');
  p = await pos();
  check('C: £30 paid out by mistake comes back as cash due', p.due === 30 && p.owes === 0, `due=${p.due} owes=${p.owes}`);
  await clear();

  // ── D: card commission bigger than the platform's cash share ──
  await row(CASH, 'cash_collected', 100, 'debit');
  await row(CASH, 'booking_commission', 90, 'credit');
  await row(CARD, 'booking_commission', 50, 'credit');
  p = await pos();
  check('D: cash share £10 owed, card £50 owed → platform owes net £40', p.due === 0 && p.owes === 40, `due=${p.due} owes=${p.owes}`);
  await clear();

  // ── E: card-held extras (extra tip, customer fees) still reach the shop ──
  await row(CARD, 'booking_commission', 30, 'credit');
  await row(CARD, 'extra_tip', 5, 'credit');
  await row(CARD, 'policy_fee_credit', 10, 'credit');
  p = await pos();
  check('E: commission £30 + tip £5 + fee £10 → platform owes £45', p.due === 0 && p.owes === 45, `due=${p.due} owes=${p.owes}`);
  check('E: commission earned still excludes the tip', p.s.totalEarning >= 0 && p.s.rails.cashFromAgent.commissionCredited === 30);
  await clear();

  // ── F: pending payout counts against the net ──
  await row(CARD, 'booking_commission', 30, 'credit');
  await row(null, 'agent_payout', 20, 'credit', { status: 'pending' });
  p = await pos();
  check('F: £20 payout pending → platform still owes £10', p.owes === 10 && p.due === 0, `due=${p.due} owes=${p.owes}`);
}

main()
  .catch((e) => { console.error(e); results.push(false); })
  .finally(async () => {
    await clear().catch((e) => console.error('cleanup', e.message));
    const passed = results.filter(Boolean).length;
    console.log(`\n${passed}/${results.length} passed`);
    await sequelize.close().catch(() => {});
    process.exit(passed === results.length ? 0 : 1);
  });
