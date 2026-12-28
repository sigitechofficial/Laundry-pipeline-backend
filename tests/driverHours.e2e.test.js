'use strict';

/**
 * Drivers' hours through the real endpoints of a LOCAL server: two drivers tap their way through
 * real orders, and the driver, the shop, the admin and a stranger ask for the hours.
 *   HOURS_TEST_BASE_URL=http://localhost:3010 npm run test:driver-hours-e2e
 * Makes its own people and orders and removes them.
 */
require('dotenv').config();
const jwt = require('jsonwebtoken');
const { createClient } = require('redis');
const models = require('../models');
const { signAdminAccessToken } = require('../utils/adminJwt');
const { adminSessionKey, appSessionKey } = require('../utils/sessionKeys');

const BASE = process.env.HOURS_TEST_BASE_URL || 'http://localhost:3010';
if (!/^http:\/\/(localhost|127\.0\.0\.1)(:|$)/.test(BASE)) throw new Error('Local servers only');
const { booking, users, addressDb, driverTrip, driverTripChange, bookingHistory, bookingAttempt, driverRoundStop } = models;
const { Op } = models.Sequelize;
const DV = `hours-${Date.now()}`;
const T = {};
let failed = 0;
const check = (name, ok, detail = '') => {
  if (!ok) failed += 1;
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail !== '' ? `: ${detail}` : ''}`);
};
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
async function call(who, method, url, body) {
  const res = await fetch(`${BASE}${url}`, {
    method, headers: { 'content-type': 'application/json', accesstoken: T[who] || '' }, body: body ? JSON.stringify(body) : undefined,
  });
  const json = await res.json().catch(() => null);
  return { status: res.status, data: json?.data, message: json?.error || json?.message || '' };
}

(async () => {
  const redis = createClient({ url: process.env.REDIS_URL || undefined });
  await redis.connect();
  const people = [];
  const orders = [];
  const sessions = [];
  const roleIds = [];
  const signIn = async (who, id, claims = {}) => {
    T[who] = jwt.sign({ id, dvToken: DV, userTypeId: 3, ...claims }, process.env.JWT_ACCESS_SECRET, { expiresIn: '1h' });
    await redis.hSet(appSessionKey(id), { [DV]: T[who] });
    sessions.push(appSessionKey(id));
  };
  try {
    const template = await booking.findOne({
      where: { laundryShopId: { [Op.ne]: null }, pickupAddresId: { [Op.ne]: null }, zoneId: { [Op.ne]: null } }, order: [['id', 'DESC']],
    });
    const owner = Number((await addressDb.findByPk(template.laundryShopId)).userId);
    const otherShop = await addressDb.findOne({ where: { addressType: 'LaundaryShopAddress', userId: { [Op.notIn]: [owner] }, id: { [Op.ne]: template.laundryShopId } } });
    const person = async (who, roleId, employeeOff) => {
      const u = await users.create({
        firstName: who, lastName: 'HoursE2E', email: `${who}-${DV}@example.test`, password: 'x', userTypeId: 3, classifiedAsId: 1, roleId, employeeOff, status: true,
      });
      people.push(u.id);
      await signIn(who, u.id, { roleId, classifiedAsId: 1, employeeOff }); // as the real sign-in does
      return u.id;
    };
    const ali = await person('ali', 6, owner);
    const sam = await person('sam', 6, owner);
    await person('manager', 8, owner);
    await signIn('owner', owner);
    if (otherShop) await signIn('stranger', Number(otherShop.userId));
    T.admin = signAdminAccessToken({ id: 1, email: 'qa', dvToken: DV, zoneId: '' });
    await redis.hSet(adminSessionKey(1), { [DV]: T.admin });
    sessions.push(adminSessionKey(1));

    const spot = await addressDb.findByPk(template.pickupAddresId);
    const at = { driverLat: Number(spot.lat), driverLng: Number(spot.lng), confirmOutOfGeofence: true, overrideReason: 'Local test' };
    const order = async (driverId, extra = {}) => {
      const { id: _i, orderTrackId: _t, createdAt: _c, updatedAt: _u, deletedAt: _d, ...rest } = template.get({ plain: true });
      const day = new Date().toISOString().slice(0, 10);
      const b = await booking.create({
        ...rest, driverId, deliveryDriverId: null, bookingStatusId: 3, paymentType: 'cash', pickupCompletedByUserId: null, pickupCompletedAt: null,
        deliveryCompletedByUserId: null, collectionDate: day, deliveryDate: day, collectionTimeFrom: '00:00', collectionTimeTo: '23:59', operationalTimeZone: 'Europe/London', ...extra,
      });
      orders.push(b.id);
      return b.id;
    };
    const tap = async (who, url, id) => {
      const r = await call(who, 'PATCH', `/agent/${url}/${id}`, at);
      check(`${who} taps ${url}`, r.status === 200, r.status === 200 ? '' : r.message);
    };
    const one = await order(ali);
    const two = await order(ali);
    // Two collections in one drive.
    await tap('ali', 'agentBookingStatusOnTheWay', one);
    await tap('ali', 'agentBookingStatusOnTheWay', two);
    await tap('ali', 'agentBookingStatusOnTheWay', two); // pressed twice
    await wait(3000);
    const mine = await call('ali', 'GET', '/agent/driver-hours');
    check('the driver sees the running trips', mine.status === 200 && mine.data.running && mine.data.totals.trips === 2, `${mine.status} ${mine.message}`);
    for (const id of [one, two]) await tap('ali', 'driverStatusArrived', id);
    for (const id of [one, two]) await tap('ali', 'agentInspectionStatus', id);
    await wait(2000);
    for (const id of [one, two]) await tap('ali', 'reachedAtDeliveryShopStatus', id);
    await wait(500);

    const done = (await call('ali', 'GET', '/agent/driver-hours')).data;
    const trips = done.days[0].trips;
    check('both trips are finished with all times', trips.length === 2 && trips.every((t) => t.outcome === 'completed' && t.startedAt && t.arrivedAt && t.customerDoneAt && t.endedAt));
    const each = trips.map((t) => t.seconds);
    check('time together counts once', done.totals.workedSeconds < each[0] + each[1] && done.totals.workedSeconds >= Math.max(...each), `${each} = ${done.totals.workedSeconds}s`);
    check('trips carry the order number', trips.every((t) => t.orderTrackId !== undefined && t.bookingId));

    // Who may see what.
    const spoof = await call('sam', 'GET', `/agent/driver-hours?employeeId=${ali}`);
    check('a driver cannot open another driver', spoof.data?.driver?.id === sam && spoof.data.totals.trips === 0);
    check('a driver cannot open the team list', (await call('sam', 'GET', '/agent/driver-hours/team')).status === 403);
    const shopView = await call('owner', 'GET', `/agent/driver-hours?employeeId=${ali}`);
    check('the shop sees the same time', shopView.data?.totals?.workedSeconds === done.totals.workedSeconds);
    const team = await call('owner', 'GET', '/agent/driver-hours/team');
    check('the shop list has both drivers', [ali, sam].every((id) => team.data?.drivers?.some((d) => d.driverId === id)), team.message);
    const mgr = await call('manager', 'GET', '/agent/driver-hours/team');
    check('a manager follows their rights', [200, 403].includes(mgr.status), mgr.status);
    if (otherShop) {
      const s = await call('stranger', 'GET', `/agent/driver-hours?employeeId=${ali}`);
      check('another shop sees no trips', s.status !== 200 || s.data.totals.trips === 0, s.status);
      check('another shop learns no name', s.status === 404, `${s.status} ${s.data?.driver?.name || ''}`);
    }
    check('signed out: refused', (await call('nobody', 'GET', '/agent/driver-hours')).status === 403);
    check('a shop token does not open the admin', [401, 403].includes((await call('ali', 'GET', `/admin/driverHours/${ali}`)).status));

    // Admin.
    const admin = await call('admin', 'GET', `/admin/driverHours/${ali}`);
    check('the admin sees the same time', admin.data?.totals?.workedSeconds === done.totals.workedSeconds, admin.message);
    const report = await call('admin', 'GET', `/admin/reports/driver-hours?period=today&search=HoursE2E`);
    check('the report has the driver', report.data?.data?.some((r) => r.driverId === ali && r.workedSeconds === done.totals.workedSeconds), report.message);
    const url = `/admin/driverHours/${ali}/trips/${trips[0].id}`;
    const body = { startedAt: new Date(Date.now() - 1800000).toISOString(), endedAt: new Date(Date.now() - 600000).toISOString(), reason: 'E2E' };
    // Admin staff: view only, and one zone.
    const features = await models.features.findAll({ raw: true });
    const staffAdmin = async (who, scope, zoneId, update) => {
      const name = `QA hours ${who} ${DV}`;
      await call('admin', 'POST', '/admin/AddLaundryRoles', { name, scope, permissionRole: features.map((f) => ({ id: f.id, permissions: { read: true, create: false, update, delete: false } })) });
      const role = await models.roles.findOne({ where: { name } });
      roleIds.push(role.id);
      const email = `${who}-${DV}@example.test`;
      const password = `${DV}-Pw1!`;
      const made = await call('admin', 'POST', '/admin/adinEmployeeAdd', { firstName: who, lastName: 'HoursE2E', email, password, roleId: role.id, ...(zoneId ? { zoneId } : {}) });
      if (made.data?.id) people.push(made.data.id);
      const r = await call(null, 'POST', '/admin/zoneAdminSignIn', { email, password, dvToken: DV });
      T[who] = r.data?.accessToken;
      if (made.data?.id) sessions.push(adminSessionKey(made.data.id));
      return Boolean(T[who]);
    };
    const shopZone = (await addressDb.findByPk(template.laundryShopId)).zoneId;
    const elsewhere = await models.zone.findOne({ where: { id: { [Op.ne]: shopZone }, deletedAt: null } });
    check('admin staff signed in', (await staffAdmin('viewer', 'platform', null, false)) && (await staffAdmin('inzone', 'zone', shopZone, true)) && (await staffAdmin('outzone', 'zone', elsewhere.id, true)));
    check('view only: sees the hours', (await call('viewer', 'GET', `/admin/driverHours/${ali}`)).status === 200);
    const no = await call('viewer', 'PATCH', url, body);
    check('view only: cannot fix the time', no.status === 403, no.status);
    check('own zone: sees the hours', (await call('inzone', 'GET', `/admin/driverHours/${ali}`)).status === 200);
    const far = await call('outzone', 'GET', `/admin/driverHours/${ali}`);
    check('another zone: no such driver', far.status === 404, far.status);
    check('another zone: cannot fix the time', (await call('outzone', 'PATCH', url, body)).status === 404);
    const farReport = await call('outzone', 'GET', '/admin/reports/driver-hours?period=today&search=HoursE2E');
    check('another zone: not in the report', farReport.status !== 200 || !(farReport.data?.data || []).some((r) => r.driverId === ali), farReport.status);
    check('a correction needs a reason', (await call('admin', 'PATCH', url, { ...body, reason: '' })).status === 400);
    check('not through another driver', (await call('admin', 'PATCH', url.replace(`/${ali}/`, `/${sam}/`), body)).status === 404);
    check('the driver cannot correct it', [401, 403].includes((await call('ali', 'PATCH', url, body)).status));
    check('the admin corrects it', (await call('admin', 'PATCH', url, body)).status === 200);
    const fixed = (await call('ali', 'GET', '/agent/driver-hours')).data;
    const t = fixed.days.flatMap((d) => d.trips).find((x) => x.id === trips[0].id);
    check('the driver sees the corrected time', t?.seconds === 1200 && t.corrected, t?.seconds);
    check('bad dates are refused', (await call('ali', 'GET', '/agent/driver-hours?from=31-12-2026')).status === 400);
  } finally {
    const mine = await driverTrip.findAll({ where: { bookingId: orders }, attributes: ['id'] });
    await driverTripChange.destroy({ where: { tripId: mine.map((x) => x.id) } });
    for (const m of [driverTrip, bookingAttempt, bookingHistory, driverRoundStop]) await m.destroy({ where: { bookingId: orders } });
    await models.sequelize.query('DELETE FROM agent_compliance_events WHERE bookingId IN (:orders)', { replacements: { orders: orders.length ? orders : [0] } }).catch(() => {});
    await booking.destroy({ where: { id: orders }, force: true });
    await users.destroy({ where: { id: people }, force: true });
    if (roleIds.length) {
      await models.permissions.destroy({ where: { roleId: roleIds }, force: true });
      await models.roles.destroy({ where: { id: roleIds }, force: true });
    }
    for (const s of sessions) await redis.hDel(s, DV);
    await redis.quit();
  }
  console.log(failed ? `${failed} failed` : 'driverHours (endpoints): all tests passed');
  process.exit(failed ? 1 : 0);
})().catch((err) => { console.error(err); process.exit(1); });
