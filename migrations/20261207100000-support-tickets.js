'use strict';

/**
 * Support tickets (phase 1: tickets and conversations).
 *
 * support_ticket_categories  problem types (seeded; admins edit)
 * support_tickets            one row per ticket (customer, shop or admin raised)
 * support_ticket_messages    conversation; channel customer | shop | internal
 * support_ticket_attachments photos, stored outside Public/ and served by short-lived signed links
 * support_ticket_events      audit log; rows are only ever inserted
 * support_guest_challenges   website OTP for customers who are not signed in
 *
 * Also adds the "Support Tickets" feature so roles can be given access on Role permission.
 */
const { tableExists } = require('../utils/migrationHelpers');
const { SEED_CATEGORIES } = require('../services/support/supportCatalog');

const ts = (Sequelize) => ({
  createdAt: { type: Sequelize.DATE, allowNull: false },
  updatedAt: { type: Sequelize.DATE, allowNull: false },
});

module.exports = {
  async up(queryInterface, Sequelize) {
    if (!(await tableExists(queryInterface, 'support_ticket_categories'))) {
      await queryInterface.createTable('support_ticket_categories', {
        id: { type: Sequelize.INTEGER, autoIncrement: true, primaryKey: true, allowNull: false },
        code: { type: Sequelize.STRING(40), allowNull: false, unique: true },
        groupCode: { type: Sequelize.STRING(20), allowNull: false },
        audience: { type: Sequelize.STRING(10), allowNull: false, defaultValue: 'customer' },
        label: { type: Sequelize.STRING(120), allowNull: false },
        hint: { type: Sequelize.STRING(255), allowNull: true },
        priority: { type: Sequelize.STRING(10), allowNull: false, defaultValue: 'normal' },
        team: { type: Sequelize.STRING(20), allowNull: false, defaultValue: 'support' },
        needsOrder: { type: Sequelize.BOOLEAN, allowNull: false, defaultValue: true },
        needsItems: { type: Sequelize.BOOLEAN, allowNull: false, defaultValue: false },
        minPhotos: { type: Sequelize.INTEGER, allowNull: false, defaultValue: 0 },
        windowKind: { type: Sequelize.STRING(10), allowNull: true },
        sortOrder: { type: Sequelize.INTEGER, allowNull: false, defaultValue: 0 },
        active: { type: Sequelize.BOOLEAN, allowNull: false, defaultValue: true },
        ...ts(Sequelize),
      });
      const now = new Date();
      await queryInterface.bulkInsert(
        'support_ticket_categories',
        SEED_CATEGORIES.map((c, i) => ({
          code: c.code,
          groupCode: c.groupCode,
          audience: c.audience || 'customer',
          label: c.label,
          hint: c.hint || null,
          priority: c.priority,
          team: c.team,
          needsOrder: c.needsOrder,
          needsItems: c.needsItems,
          minPhotos: c.minPhotos,
          windowKind: c.windowKind,
          sortOrder: (i + 1) * 10,
          active: true,
          createdAt: now,
          updatedAt: now,
        }))
      );
    }

    if (!(await tableExists(queryInterface, 'support_tickets'))) {
      await queryInterface.createTable('support_tickets', {
        id: { type: Sequelize.INTEGER, autoIncrement: true, primaryKey: true, allowNull: false },
        ticketNumber: { type: Sequelize.STRING(20), allowNull: true, unique: true },
        raisedBy: { type: Sequelize.STRING(10), allowNull: false }, // customer | shop | admin
        source: { type: Sequelize.STRING(12), allowNull: false }, // app | website | shop_app | phone | email | admin
        customerId: { type: Sequelize.INTEGER, allowNull: true },
        bookingId: { type: Sequelize.INTEGER, allowNull: true },
        orderTrackId: { type: Sequelize.STRING(64), allowNull: true },
        laundryShopId: { type: Sequelize.INTEGER, allowNull: true },
        shopUserId: { type: Sequelize.INTEGER, allowNull: true },
        zoneId: { type: Sequelize.INTEGER, allowNull: true },
        categoryId: { type: Sequelize.INTEGER, allowNull: false },
        categoryCode: { type: Sequelize.STRING(40), allowNull: false },
        subject: { type: Sequelize.STRING(160), allowNull: false },
        description: { type: Sequelize.TEXT, allowNull: false },
        items: { type: Sequelize.JSON, allowNull: true },
        priority: { type: Sequelize.STRING(10), allowNull: false, defaultValue: 'normal' },
        status: { type: Sequelize.STRING(20), allowNull: false, defaultValue: 'new' },
        manualReview: { type: Sequelize.BOOLEAN, allowNull: false, defaultValue: false },
        manualReviewReason: { type: Sequelize.STRING(255), allowNull: true },
        assignedAdminId: { type: Sequelize.INTEGER, allowNull: true },
        contactPreference: { type: Sequelize.STRING(10), allowNull: false, defaultValue: 'app' },
        contactTime: { type: Sequelize.STRING(80), allowNull: true },
        guestEmail: { type: Sequelize.STRING(160), allowNull: true },
        appVersion: { type: Sequelize.STRING(40), allowNull: true },
        deviceInfo: { type: Sequelize.STRING(160), allowNull: true },
        shopAskedAt: { type: Sequelize.DATE, allowNull: true },
        shopAnsweredAt: { type: Sequelize.DATE, allowNull: true },
        firstRespondedAt: { type: Sequelize.DATE, allowNull: true },
        lastMessageAt: { type: Sequelize.DATE, allowNull: true },
        customerUnread: { type: Sequelize.INTEGER, allowNull: false, defaultValue: 0 },
        shopUnread: { type: Sequelize.INTEGER, allowNull: false, defaultValue: 0 },
        adminUnread: { type: Sequelize.INTEGER, allowNull: false, defaultValue: 0 },
        resolvedAt: { type: Sequelize.DATE, allowNull: true },
        resolutionNote: { type: Sequelize.STRING(1000), allowNull: true },
        closedAt: { type: Sequelize.DATE, allowNull: true },
        ...ts(Sequelize),
      });
      await queryInterface.addIndex('support_tickets', ['status', 'priority'], { name: 'support_tickets_status_priority' });
      await queryInterface.addIndex('support_tickets', ['customerId', 'status'], { name: 'support_tickets_customer' });
      await queryInterface.addIndex('support_tickets', ['shopUserId', 'status'], { name: 'support_tickets_shop' });
      await queryInterface.addIndex('support_tickets', ['bookingId', 'categoryCode'], { name: 'support_tickets_booking_category' });
      await queryInterface.addIndex('support_tickets', ['assignedAdminId', 'status'], { name: 'support_tickets_assignee' });
    }

    if (!(await tableExists(queryInterface, 'support_ticket_messages'))) {
      await queryInterface.createTable('support_ticket_messages', {
        id: { type: Sequelize.INTEGER, autoIncrement: true, primaryKey: true, allowNull: false },
        ticketId: { type: Sequelize.INTEGER, allowNull: false },
        channel: { type: Sequelize.STRING(10), allowNull: false }, // customer | shop | internal
        senderType: { type: Sequelize.STRING(10), allowNull: false }, // customer | shop | admin | system
        senderId: { type: Sequelize.INTEGER, allowNull: true },
        senderName: { type: Sequelize.STRING(120), allowNull: true },
        body: { type: Sequelize.TEXT, allowNull: false },
        isAuto: { type: Sequelize.BOOLEAN, allowNull: false, defaultValue: false },
        ...ts(Sequelize),
      });
      await queryInterface.addIndex('support_ticket_messages', ['ticketId', 'channel', 'id'], { name: 'support_ticket_messages_ticket' });
    }

    if (!(await tableExists(queryInterface, 'support_ticket_attachments'))) {
      await queryInterface.createTable('support_ticket_attachments', {
        id: { type: Sequelize.INTEGER, autoIncrement: true, primaryKey: true, allowNull: false },
        ticketId: { type: Sequelize.INTEGER, allowNull: false },
        messageId: { type: Sequelize.INTEGER, allowNull: true },
        channel: { type: Sequelize.STRING(10), allowNull: false },
        uploadedByType: { type: Sequelize.STRING(10), allowNull: false },
        uploadedById: { type: Sequelize.INTEGER, allowNull: true },
        storedName: { type: Sequelize.STRING(80), allowNull: false },
        originalName: { type: Sequelize.STRING(160), allowNull: true },
        mimeType: { type: Sequelize.STRING(60), allowNull: true },
        sizeBytes: { type: Sequelize.INTEGER, allowNull: true },
        ...ts(Sequelize),
      });
      await queryInterface.addIndex('support_ticket_attachments', ['ticketId'], { name: 'support_ticket_attachments_ticket' });
    }

    if (!(await tableExists(queryInterface, 'support_ticket_events'))) {
      await queryInterface.createTable('support_ticket_events', {
        id: { type: Sequelize.INTEGER, autoIncrement: true, primaryKey: true, allowNull: false },
        ticketId: { type: Sequelize.INTEGER, allowNull: false },
        action: { type: Sequelize.STRING(32), allowNull: false },
        actorType: { type: Sequelize.STRING(10), allowNull: true },
        actorId: { type: Sequelize.INTEGER, allowNull: true },
        actorName: { type: Sequelize.STRING(120), allowNull: true },
        fromValue: { type: Sequelize.STRING(120), allowNull: true },
        toValue: { type: Sequelize.STRING(120), allowNull: true },
        note: { type: Sequelize.STRING(1000), allowNull: true },
        ...ts(Sequelize),
      });
      await queryInterface.addIndex('support_ticket_events', ['ticketId', 'id'], { name: 'support_ticket_events_ticket' });
    }

    if (!(await tableExists(queryInterface, 'support_guest_challenges'))) {
      await queryInterface.createTable('support_guest_challenges', {
        id: { type: Sequelize.INTEGER, autoIncrement: true, primaryKey: true, allowNull: false },
        publicId: { type: Sequelize.STRING(40), allowNull: false, unique: true },
        bookingId: { type: Sequelize.INTEGER, allowNull: false },
        customerId: { type: Sequelize.INTEGER, allowNull: false },
        email: { type: Sequelize.STRING(160), allowNull: false },
        codeHash: { type: Sequelize.STRING(128), allowNull: false },
        attempts: { type: Sequelize.INTEGER, allowNull: false, defaultValue: 0 },
        expiresAt: { type: Sequelize.DATE, allowNull: false },
        verifiedAt: { type: Sequelize.DATE, allowNull: true },
        ip: { type: Sequelize.STRING(64), allowNull: true },
        ...ts(Sequelize),
      });
      await queryInterface.addIndex('support_guest_challenges', ['ip', 'createdAt'], { name: 'support_guest_challenges_ip' });
    }

    // Role permission feature (title → key supportTickets, matching the admin sidebar label).
    const [rows] = await queryInterface.sequelize.query(
      "SELECT id FROM features WHERE `key` = 'supportTickets' LIMIT 1"
    );
    if (!rows.length) {
      const now = new Date();
      await queryInterface.bulkInsert('features', [
        { title: 'Support Tickets', key: 'supportTickets', status: true, featureOf: 'Admin', createdAt: now, updatedAt: now },
      ]);
    }
  },

  async down(queryInterface) {
    for (const t of [
      'support_guest_challenges',
      'support_ticket_events',
      'support_ticket_attachments',
      'support_ticket_messages',
      'support_tickets',
      'support_ticket_categories',
    ]) {
      if (await tableExists(queryInterface, t)) await queryInterface.dropTable(t);
    }
    await queryInterface.bulkDelete('features', { key: 'supportTickets' });
  },
};
