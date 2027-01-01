'use strict';

/**
 * Two reasons a driver can pick after calling the customer without an answer: the bag was not
 * outside, or they could not get in. Both are the customer's miss (the no-show fee applies).
 * Adds only what is missing; an admin's own wording of an existing row is kept.
 */
const { tableExists } = require('../utils/migrationHelpers');
const { DEFAULT_ATTEMPT_FAIL_REASONS, CONTACT_FIRST_CODES } = require('../services/Agent/attemptFailReasonCatalog');

const TABLE = 'attempt_fail_reasons';

module.exports = {
  async up(queryInterface) {
    if (!(await tableExists(queryInterface, TABLE))) return;
    const [rows] = await queryInterface.sequelize.query(`SELECT code FROM ${TABLE}`);
    if (!rows.length) return; // an empty table is filled with the whole list on first use
    const have = new Set(rows.map((r) => String(r.code).toLowerCase()));
    const now = new Date();
    const missing = DEFAULT_ATTEMPT_FAIL_REASONS
      .filter((r) => CONTACT_FIRST_CODES.has(r.code) && !have.has(r.code))
      .map((r) => ({ ...r, status: true, createdAt: now, updatedAt: now }));
    if (missing.length) await queryInterface.bulkInsert(TABLE, missing);
  },
  async down(queryInterface) {
    if (!(await tableExists(queryInterface, TABLE))) return;
    await queryInterface.bulkDelete(TABLE, { code: [...CONTACT_FIRST_CODES] });
  },
};
