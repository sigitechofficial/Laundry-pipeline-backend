'use strict';

/**
 * Support tickets: who is waiting, and what the person who raised it thought of the answer.
 *
 * awaitingReplySince  the customer or shop wrote and support has not answered them yet
 * confirmedAt         the person who raised it said it is sorted
 * rating, ratingComment, ratedAt  their 1-5 rating
 *
 * Open tickets get awaitingReplySince from their messages: the oldest one written to support
 * after support's last answer to the person who raised it; the day it was logged when support
 * never answered at all. Safe to run twice.
 */
const { tableExists } = require('../utils/migrationHelpers');

const TICKETS = 'support_tickets';
const INDEX = 'support_tickets_awaiting_reply';

module.exports = {
  async up(queryInterface, Sequelize) {
    if (!(await tableExists(queryInterface, TICKETS))) return;
    const cols = await queryInterface.describeTable(TICKETS);
    const add = {
      awaitingReplySince: { type: Sequelize.DATE, allowNull: true },
      confirmedAt: { type: Sequelize.DATE, allowNull: true },
      rating: { type: Sequelize.TINYINT, allowNull: true },
      ratingComment: { type: Sequelize.STRING(500), allowNull: true },
      ratedAt: { type: Sequelize.DATE, allowNull: true },
    };
    const backfill = !cols.awaitingReplySince;
    for (const [name, def] of Object.entries(add)) {
      if (!cols[name]) await queryInterface.addColumn(TICKETS, name, def);
    }
    const indexes = await queryInterface.showIndex(TICKETS);
    if (!indexes.some((i) => i.name === INDEX)) await queryInterface.addIndex(TICKETS, ['awaitingReplySince', 'status'], { name: INDEX });
    if (!backfill) return;
    await queryInterface.sequelize.query(
      `UPDATE support_tickets t
         JOIN (
           SELECT m.ticketId, MIN(m.createdAt) AS since
             FROM support_ticket_messages m
             JOIN support_tickets k ON k.id = m.ticketId
             LEFT JOIN (
               SELECT a.ticketId, MAX(a.id) AS lastId
                 FROM support_ticket_messages a
                 JOIN support_tickets x ON x.id = a.ticketId
                WHERE a.senderType = 'admin' AND a.channel = CASE WHEN x.raisedBy = 'shop' THEN 'shop' ELSE 'customer' END
                GROUP BY a.ticketId
             ) s ON s.ticketId = m.ticketId
            WHERE m.senderType IN ('customer', 'shop') AND m.id > COALESCE(s.lastId, 0)
            GROUP BY m.ticketId
         ) w ON w.ticketId = t.id
          SET t.awaitingReplySince = w.since
        WHERE t.status IN ('new', 'assigned', 'in_progress', 'waiting_shop')`
    );
    // Logged from a call or email: no customer message, but they are waiting all the same.
    await queryInterface.sequelize.query(
      `UPDATE support_tickets SET awaitingReplySince = createdAt
        WHERE awaitingReplySince IS NULL AND firstRespondedAt IS NULL AND status IN ('new', 'assigned', 'in_progress', 'waiting_shop')`
    );
  },

  async down(queryInterface) {
    if (!(await tableExists(queryInterface, TICKETS))) return;
    const indexes = await queryInterface.showIndex(TICKETS);
    if (indexes.some((i) => i.name === INDEX)) await queryInterface.removeIndex(TICKETS, INDEX);
    const cols = await queryInterface.describeTable(TICKETS);
    for (const c of ['ratedAt', 'ratingComment', 'rating', 'confirmedAt', 'awaitingReplySince']) {
      if (cols[c]) await queryInterface.removeColumn(TICKETS, c);
    }
  },
};
