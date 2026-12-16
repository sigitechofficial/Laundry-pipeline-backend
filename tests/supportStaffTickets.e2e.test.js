'use strict';

/**
 * Staff support tickets over HTTP against the local database: an owner, a manager and two
 * drivers of one shop. Run: npm run test:support-staff (needs the migration and one order with a
 * driver). Makes its own people and tickets and removes them. Pushes are recorded, not sent.
 */
const assert = require('assert');
const http = require('http');
const express = require('express');
const multer = require('multer');

const pushes = [];
require.cache[require.resolve('../utils/notification')] = {
  id: 'stub', filename: 'stub', loaded: true,
  exports: { sendNotification: async (userId, title, body, data) => { pushes.push({ userId, title, body, data }); } },
};
const alerts = [];
const alertPath = require.resolve('../services/Admin/adminAlertService');
require.cache[alertPath] = { id: 'stub', filename: 'stub', loaded: true, exports: { sendAdminAlert: async (a) => { alerts.push(a); } } };

const models = require('../models');
const c = require('../controllers/supportTicketController');
const service = require('../services/support/supportTicketService');
const supportFiles = require('../services/support/supportFiles');
const { requireShopStaff } = require('../middlewares/requireShopOwner');

const LONG = 'A long enough description of what happened here.';
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');

async function main() {
  const [order] = await models.sequelize.query(
    `SELECT b.id, b.orderTrackId, b.driverId, b.customerId, b.laundryShopId, a.userId AS ownerId
       FROM bookings b JOIN addressDbs a ON a.id = b.laundryShopId
      WHERE a.userId IS NOT NULL AND b.deletedAt IS NULL ORDER BY b.id DESC LIMIT 1`,
    { type: models.sequelize.QueryTypes.SELECT }
  );
  assert.ok(order, 'needs one order with a shop in the local database');
  const before = await models.booking.findByPk(order.id, { attributes: ['id', 'driverId'] });
  const tag = Date.now();
  const person = (firstName, roleId) =>
    models.users.create({ firstName, lastName: 'Test', email: `staff-${firstName}-${tag}@example.test`.toLowerCase(), classifiedAsId: 1, roleId, employeeOff: order.ownerId, status: true });
  const people = [await person('Omar', 6), await person('Bilal', 6), await person('Maria', 8)];
  const [omar, bilal, maria] = people;
  await models.sequelize.query('UPDATE bookings SET driverId = ? WHERE id = ?', { replacements: [omar.id, order.id] });

  const users = {
    owner: { id: order.ownerId },
    omar: { id: omar.id, classifiedAsId: 1, roleId: 6, employeeOff: order.ownerId },
    bilal: { id: bilal.id, classifiedAsId: 1, roleId: 6, employeeOff: order.ownerId },
    maria: { id: maria.id, classifiedAsId: 1, roleId: 8, employeeOff: order.ownerId },
    admin: { id: 1, classifiedAsId: 2, roleId: 7 },
  };
  const wrap = (f) => (req, res, next) => Promise.resolve(f(req, res, next)).catch(next);
  const photos = supportFiles.multerUpload(multer, 10).array('photos', 10);
  const app = express();
  app.use((req, _res, next) => { req.user = users[req.headers['x-as']]; next(); }, requireShopStaff);
  app.get('/categories', wrap(c.shopCategories));
  app.get('/tickets', wrap(c.shopList));
  app.post('/tickets', photos, wrap(c.shopCreate));
  app.get('/tickets/:ticketId', wrap(c.shopGet));
  app.post('/tickets/:ticketId/messages', photos, wrap(c.shopReply));
  app.use((err, _req, res, _next) => res.status(err.statusCode || 500).json({ message: err.message }));
  const server = http.createServer(app);
  await new Promise((r) => server.listen(0, r));
  const base = `http://127.0.0.1:${server.address().port}`;

  const call = async (as, method, path, fields = null, photoCount = 0) => {
    let body;
    if (fields) {
      body = new FormData();
      for (const [k, v] of Object.entries(fields)) body.append(k, String(v));
      for (let i = 0; i < photoCount; i += 1) body.append('photos', new Blob([PNG], { type: 'image/png' }), `p${i}.png`);
    }
    const res = await fetch(base + path, { method, headers: { 'x-as': as }, body });
    const json = await res.json();
    return { status: res.status, data: json.data, message: json.message };
  };
  const ids = (r) => r.data.tickets.map((t) => t.id);
  const admin = { id: 1, name: 'Support' };
  const authz = { isPlatformAdmin: true };
  const made = [];
  const create = async (as, fields, n = 0) => {
    const r = await call(as, 'POST', '/tickets', fields, n);
    if (r.status === 201 && !made.includes(r.data.id)) made.push(r.data.id);
    return r;
  };

  try {
    // The door, and each role's list
    assert.strictEqual((await call('admin', 'GET', '/categories')).status, 403);
    const list = async (as) => (await call(as, 'GET', '/categories')).data.categories;
    const [drv, mgr, own] = [await list('omar'), await list('maria'), await list('owner')];
    assert.strictEqual(new Set(drv.map((x) => x.code)).size, drv.length);
    assert.ok(drv.some((x) => x.code === 'shop_staff_problem') && !drv.some((x) => x.code === 'shop_payout'));
    assert.ok(mgr.some((x) => x.code === 'shop_payout') && !own.some((x) => x.code === 'shop_staff_problem'));
    assert.strictEqual(drv[0].group, 'shop_safety');
    const at = drv.map((x) => x.group);
    assert.deepStrictEqual([...new Set(at)].length, at.filter((g, i) => g !== at[i - 1]).length, 'each group comes in one piece');

    // A driver: own order yes, another driver no, a type that is not theirs no
    const good = { categoryCode: 'shop_abusive_customer', bookingId: order.id, description: LONG };
    const t1 = await create('omar', good);
    assert.strictEqual(t1.status, 201, t1.message);
    assert.strictEqual(t1.data.raisedByName, 'Omar Test');
    assert.strictEqual(t1.data.mine, true);
    assert.strictEqual(t1.data.messages[0].mine, true);
    assert.ok(t1.data.messages[0].senderName.startsWith('Omar Test (driver'));
    assert.strictEqual((await create('bilal', good)).status, 404);
    assert.strictEqual((await create('omar', { categoryCode: 'shop_payout', description: LONG })).status, 400);
    assert.strictEqual((await create('omar', { categoryCode: 'shop_wrong_address', description: LONG })).status, 400);
    assert.strictEqual((await create('omar', { ...good, description: 'short' })).status, 400);
    // Sent twice: one ticket
    assert.strictEqual((await create('omar', good)).data.id, t1.data.id);
    // Urgent: the owner hears about it, and support
    assert.ok(pushes.some((p) => p.userId === order.ownerId && p.title.startsWith('Omar Test: Abusive')));
    assert.ok(alerts.some((a) => a.title.startsWith('Urgent: Driver ticket')));

    // Damage needs a photo; an accident needs nothing but words
    assert.strictEqual((await create('omar', { categoryCode: 'shop_item_damaged', bookingId: order.id, description: LONG })).status, 400);
    const t2 = await create('omar', { categoryCode: 'shop_item_damaged', bookingId: order.id, description: LONG }, 2);
    assert.strictEqual(t2.data.messages[0].attachments.length, 2);
    const t3 = await create('bilal', { categoryCode: 'shop_accident', description: LONG });
    assert.strictEqual(t3.status, 201);

    // Private: support only
    const t4 = await create('omar', { categoryCode: 'shop_staff_problem', description: LONG });
    assert.strictEqual(t4.data.isPrivate, true);
    assert.ok(!pushes.some((p) => p.data.ticketId === String(t4.data.id)));

    // Who sees what
    assert.deepStrictEqual(ids(await call('omar', 'GET', '/tickets')).sort(), [t1, t2, t4].map((t) => t.data.id).sort());
    assert.deepStrictEqual(ids(await call('bilal', 'GET', '/tickets')), [t3.data.id]);
    for (const as of ['owner', 'maria']) {
      const seen = ids(await call(as, 'GET', '/tickets?limit=50'));
      assert.ok([t1, t2, t3].every((t) => seen.includes(t.data.id)) && !seen.includes(t4.data.id), as);
      assert.strictEqual((await call(as, 'GET', `/tickets/${t4.data.id}`)).status, 404);
    }
    assert.strictEqual((await call('bilal', 'GET', `/tickets/${t1.data.id}`)).status, 404);
    assert.strictEqual((await call('bilal', 'POST', `/tickets/${t1.data.id}/messages`, { body: 'hi' })).status, 404);
    assert.deepStrictEqual(ids(await call('omar', 'GET', `/tickets?bookingId=${order.id}`)).sort(), [t1, t2].map((t) => t.data.id).sort());
    assert.deepStrictEqual(ids(await call('omar', 'GET', '/tickets?bookingId=abc')), []);

    // Support answers: the driver's phone and dot, not the owner's
    const ownerUnread = (await call('owner', 'GET', '/tickets')).data.unread;
    pushes.length = 0;
    await service.adminMessage(authz, admin, t1.data.id, { channel: 'shop', body: 'Are you safe?' });
    assert.deepStrictEqual(pushes.map((p) => p.userId), [omar.id]);
    assert.strictEqual((await call('omar', 'GET', '/tickets')).data.unread, 1);
    assert.strictEqual((await call('owner', 'GET', '/tickets')).data.unread, ownerUnread);
    await call('owner', 'GET', `/tickets/${t1.data.id}`); // the owner reading it does not clear the driver's dot
    assert.strictEqual((await call('omar', 'GET', '/tickets')).data.unread, 1);
    await call('omar', 'GET', `/tickets/${t1.data.id}`);
    assert.strictEqual((await call('omar', 'GET', '/tickets')).data.unread, 0);

    // The manager answers on it: told apart from the driver's own words, and the driver is told
    pushes.length = 0;
    await call('maria', 'POST', `/tickets/${t1.data.id}/messages`, { body: 'I am calling them now' });
    assert.deepStrictEqual(pushes.map((p) => p.userId), [omar.id]);
    const thread = (await call('omar', 'GET', `/tickets/${t1.data.id}`)).data.messages;
    assert.deepStrictEqual(thread.map((m) => m.mine), [true, false, false]);
    assert.ok(thread[2].senderName.startsWith('Maria Test (manager'));

    // Resolved: to the driver; a reply reopens it
    pushes.length = 0;
    await service.adminSetStatus(authz, admin, t1.data.id, { status: 'resolved', note: 'Customer was called.' });
    assert.deepStrictEqual(pushes.map((p) => p.userId), [omar.id]);
    assert.strictEqual((await call('omar', 'POST', `/tickets/${t1.data.id}/messages`, { body: 'It happened again' })).data.status, 'in_progress');

    // Admin: who wrote it, how to call them, found by name
    const seen = await service.adminGet(authz, admin, t1.data.id);
    assert.strictEqual(seen.raisedByStaff.name, 'Omar Test');
    assert.strictEqual(seen.raisedByStaff.roleLabel, 'Driver');
    assert.ok((await service.adminList({ authz, adminId: 1, q: 'Omar', queue: 'any' })).tickets.some((t) => t.id === t1.data.id));
    // Zone staff never see the private one
    await assert.rejects(service.adminGet({ isPlatformAdmin: false, roleScope: 'zone' }, admin, t4.data.id));
    console.log('supportStaffTickets e2e: all checks passed');
  } finally {
    const { Op } = require('sequelize');
    const where = { ticketId: { [Op.in]: made } };
    const atts = await models.supportTicketAttachment.findAll({ where });
    supportFiles.discard(atts.map((a) => ({ path: supportFiles.storedPath(a.storedName) })));
    for (const m of ['supportTicketAttachment', 'supportTicketMessage', 'supportTicketEvent']) await models[m].destroy({ where, force: true });
    await models.supportTicket.destroy({ where: { id: { [Op.in]: made } }, force: true });
    await models.sequelize.query('UPDATE bookings SET driverId = ? WHERE id = ?', { replacements: [before.driverId, order.id] });
    await models.users.destroy({ where: { id: { [Op.in]: people.map((p) => p.id) } }, force: true });
    server.close();
  }
}

main().then(() => process.exit(0), (e) => { console.error(e); process.exit(1); });
