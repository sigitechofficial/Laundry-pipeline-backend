'use strict';

/**
 * Help & support for shops and drivers.
 *
 * FAQs: who reads each question (customer, shop or all). Existing questions stay with the
 * customer app and the website.
 * support_ticket_categories: the staff problem types added since the last list (a customer who
 * wants another address or more items, out of bags, a parking fine, a step the app blocks).
 * Rows that are already there are left as an admin set them. Safe to run twice.
 */
const { tableExists } = require('../utils/migrationHelpers');
const { SEED_CATEGORIES } = require('../services/support/supportCatalog');

const FAQS = 'FAQs';
const CATEGORIES = 'support_ticket_categories';
const NEW_CODES = ['shop_extra_items', 'shop_change_address', 'shop_supplies', 'shop_parking_fine', 'shop_step_blocked'];
const STAFF = SEED_CATEGORIES.filter((c) => c.audience === 'shop');

module.exports = {
  async up(queryInterface, Sequelize) {
    if (await tableExists(queryInterface, FAQS)) {
      const cols = await queryInterface.describeTable(FAQS);
      if (!cols.audience) {
        await queryInterface.addColumn(FAQS, 'audience', { type: Sequelize.STRING(10), allowNull: false, defaultValue: 'customer' });
      }
    }

    if (!(await tableExists(queryInterface, CATEGORIES))) return;
    const [rows] = await queryInterface.sequelize.query("SELECT code FROM support_ticket_categories WHERE audience = 'shop'");
    const have = new Set(rows.map((r) => r.code));
    const now = new Date();
    const missing = [];
    for (const [i, c] of STAFF.entries()) {
      if (have.has(c.code) || !NEW_CODES.includes(c.code)) continue;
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
        sortOrder: 1000 + i * 10,
        active: true,
        createdAt: now,
        updatedAt: now,
      });
    }
    if (missing.length) await queryInterface.bulkInsert(CATEGORIES, missing);
    // Keep the list in the order of the catalog, new types next to their neighbours.
    for (const [i, c] of STAFF.entries()) {
      await queryInterface.sequelize.query(
        "UPDATE support_ticket_categories SET sortOrder = :sortOrder WHERE code = :code AND audience = 'shop'",
        { replacements: { sortOrder: 1000 + i * 10, code: c.code } }
      );
    }
  },

  async down(queryInterface) {
    if (await tableExists(queryInterface, CATEGORIES)) {
      const [used] = await queryInterface.sequelize.query('SELECT DISTINCT categoryCode FROM support_tickets');
      const inUse = new Set(used.map((r) => r.categoryCode));
      const codes = NEW_CODES.filter((c) => !inUse.has(c));
      if (codes.length) await queryInterface.bulkDelete(CATEGORIES, { code: codes, audience: 'shop' });
    }
    if (await tableExists(queryInterface, FAQS)) {
      const cols = await queryInterface.describeTable(FAQS);
      if (cols.audience) await queryInterface.removeColumn(FAQS, 'audience');
    }
  },
};
