'use strict';

/**
 * Support tickets: the customer catch-all problem type "Other — something not listed"
 * (code `other`, group `other`). Offered with or without an order, in every order stage;
 * free text plus optional photos. Inserted only when missing (safe to run twice), placed
 * after the other customer types. The shop's own catch-all (`shop_other`) already exists.
 */
const { tableExists } = require('../utils/migrationHelpers');
const { SEED_CATEGORIES } = require('../services/support/supportCatalog');

const CODE = 'other';

module.exports = {
  async up(queryInterface) {
    if (!(await tableExists(queryInterface, 'support_ticket_categories'))) return;
    const [found] = await queryInterface.sequelize.query(
      'SELECT id FROM support_ticket_categories WHERE code = :code LIMIT 1',
      { replacements: { code: CODE } }
    );
    if (found.length) return;
    const seed = SEED_CATEGORIES.find((c) => c.code === CODE);
    const [[{ maxSort }]] = await queryInterface.sequelize.query(
      "SELECT COALESCE(MAX(sortOrder), 0) AS maxSort FROM support_ticket_categories WHERE audience = 'customer'"
    );
    const now = new Date();
    await queryInterface.bulkInsert('support_ticket_categories', [
      {
        code: seed.code,
        groupCode: seed.groupCode,
        audience: 'customer',
        label: seed.label,
        hint: seed.hint || null,
        priority: seed.priority,
        team: seed.team,
        needsOrder: seed.needsOrder,
        needsItems: seed.needsItems,
        minPhotos: seed.minPhotos,
        windowKind: seed.windowKind,
        sortOrder: Number(maxSort) + 10,
        active: true,
        createdAt: now,
        updatedAt: now,
      },
    ]);
  },

  async down(queryInterface) {
    if (!(await tableExists(queryInterface, 'support_ticket_categories'))) return;
    // Keep it when tickets use it (their categoryId would point nowhere).
    const [used] = await queryInterface.sequelize.query(
      'SELECT COUNT(*) AS n FROM support_tickets WHERE categoryCode = :code',
      { replacements: { code: CODE } }
    );
    if (Number(used[0]?.n) > 0) return;
    await queryInterface.bulkDelete('support_ticket_categories', { code: CODE, audience: 'customer' });
  },
};
