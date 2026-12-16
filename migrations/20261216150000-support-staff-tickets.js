'use strict';

/**
 * Support tickets for the whole shop team (drivers included).
 *
 * support_tickets: who in the shop wrote it (raisedByUserId / raisedByName / raisedByRole), so a
 * driver sees only their own tickets and the answer goes to that person's phone.
 * support_ticket_categories: the full list of staff problem types. Existing rows keep the label
 * and settings an admin may have changed; they only move to their new group, and get a hint
 * when they have none. Safe to run twice.
 */
const { tableExists } = require('../utils/migrationHelpers');
const { SEED_CATEGORIES } = require('../services/support/supportCatalog');

const TICKETS = 'support_tickets';
const CATEGORIES = 'support_ticket_categories';
const INDEX = 'support_tickets_raised_by_user';
const OLD_CODES = ['shop_customer_not_home', 'shop_bag_mismatch', 'shop_abusive_customer', 'shop_payout', 'shop_app_bug', 'shop_other'];
const STAFF = SEED_CATEGORIES.filter((c) => c.audience === 'shop');

module.exports = {
  async up(queryInterface, Sequelize) {
    if (await tableExists(queryInterface, TICKETS)) {
      const cols = await queryInterface.describeTable(TICKETS);
      if (!cols.raisedByUserId) await queryInterface.addColumn(TICKETS, 'raisedByUserId', { type: Sequelize.INTEGER, allowNull: true });
      if (!cols.raisedByName) await queryInterface.addColumn(TICKETS, 'raisedByName', { type: Sequelize.STRING(120), allowNull: true });
      if (!cols.raisedByRole) await queryInterface.addColumn(TICKETS, 'raisedByRole', { type: Sequelize.STRING(10), allowNull: true });
      const indexes = await queryInterface.showIndex(TICKETS);
      if (!indexes.some((i) => i.name === INDEX)) await queryInterface.addIndex(TICKETS, ['raisedByUserId', 'status'], { name: INDEX });
      // Earlier shop tickets: the sender of the first message wrote them (owner or manager).
      await queryInterface.sequelize.query(
        `UPDATE support_tickets t
           JOIN (SELECT ticketId, MIN(id) AS firstId FROM support_ticket_messages WHERE channel = 'shop' AND senderType = 'shop' GROUP BY ticketId) f ON f.ticketId = t.id
           JOIN support_ticket_messages m ON m.id = f.firstId
           JOIN users u ON u.id = m.senderId
            SET t.raisedByUserId = u.id,
                t.raisedByName = LEFT(TRIM(CONCAT(COALESCE(u.firstName, ''), ' ', COALESCE(u.lastName, ''))), 120),
                t.raisedByRole = CASE WHEN u.id = t.shopUserId THEN 'owner' ELSE 'manager' END
          WHERE t.raisedBy = 'shop' AND t.raisedByUserId IS NULL`
      );
    }

    if (!(await tableExists(queryInterface, CATEGORIES))) return;
    const [rows] = await queryInterface.sequelize.query("SELECT code FROM support_ticket_categories WHERE audience = 'shop'");
    const have = new Set(rows.map((r) => r.code));
    const now = new Date();
    const missing = [];
    for (const [i, c] of STAFF.entries()) {
      const sortOrder = 1000 + i * 10;
      if (have.has(c.code)) {
        await queryInterface.sequelize.query(
          "UPDATE support_ticket_categories SET groupCode = :groupCode, sortOrder = :sortOrder, hint = COALESCE(NULLIF(hint, ''), :hint) WHERE code = :code AND audience = 'shop'",
          { replacements: { groupCode: c.groupCode, sortOrder, hint: c.hint || null, code: c.code } }
        );
        continue;
      }
      missing.push({
        code: c.code,
        groupCode: c.groupCode,
        audience: 'shop',
        label: c.label,
        hint: c.hint || null,
        priority: c.priority,
        team: c.team,
        needsOrder: c.needsOrder,
        needsItems: c.needsItems,
        minPhotos: c.minPhotos,
        windowKind: c.windowKind,
        sortOrder,
        active: true,
        createdAt: now,
        updatedAt: now,
      });
    }
    if (missing.length) await queryInterface.bulkInsert(CATEGORIES, missing);
  },

  async down(queryInterface) {
    if (await tableExists(queryInterface, CATEGORIES)) {
      // Types already used by a ticket stay (their categoryId would point nowhere).
      const [used] = await queryInterface.sequelize.query('SELECT DISTINCT categoryCode FROM support_tickets');
      const inUse = new Set(used.map((r) => r.categoryCode));
      const codes = STAFF.map((c) => c.code).filter((c) => !OLD_CODES.includes(c) && !inUse.has(c));
      if (codes.length) await queryInterface.bulkDelete(CATEGORIES, { code: codes, audience: 'shop' });
      await queryInterface.bulkUpdate(CATEGORIES, { groupCode: 'shop' }, { audience: 'shop' });
    }
    if (await tableExists(queryInterface, TICKETS)) {
      const cols = await queryInterface.describeTable(TICKETS);
      const indexes = await queryInterface.showIndex(TICKETS);
      if (indexes.some((i) => i.name === INDEX)) await queryInterface.removeIndex(TICKETS, INDEX);
      for (const c of ['raisedByRole', 'raisedByName', 'raisedByUserId']) {
        if (cols[c]) await queryInterface.removeColumn(TICKETS, c);
      }
    }
  },
};
