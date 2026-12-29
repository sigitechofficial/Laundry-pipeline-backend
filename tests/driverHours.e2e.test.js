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
const shiftService = require('../services/shared/driverShiftService');
const { driverShift, driverShiftChange, driverTrackPart, booking, users, addressDb, driverTrip, driverTripChange, bookingHistory, bookingAttempt, driverRoundStop } = models;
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

    // ── Shifts ──
    const S = '/agent/driver-shift';
    const post = (who, path, b2) => call(who, 'POST', `${S}${path}`, b2);
    check('no shift yet', (await call('sam', 'GET', S)).data?.shift === null);
    check('a break without a shift is refused', (await post('sam', '/break/start')).status === 400);
    check('ending without a shift is harmless', (await post('sam', '/end')).status === 200);
    check('signed out: no shift', (await post('nobody', '/start')).status === 403);
    const both = await Promise.all([post('sam', '/start'), post('sam', '/start'), post('sam', '/start')]);
    const shiftId = both[0].data?.shift?.id;
    check('start pressed three times: one shift', shiftId && both.every((r) => r.data?.shift?.id === shiftId) && (await driverShift.count({ where: { driverId: sam } })) === 1);
    await post('sam', '/break/start');
    const br = await post('sam', '/break/start');
    check('break pressed twice: one break', br.data?.shift?.onBreakSince && JSON.parse((await driverShift.findByPk(shiftId)).breaks).length === 1);
    // Setting off ends the break.
    const three = await order(sam);
    await tap('sam', 'agentBookingStatusOnTheWay', three);
    await wait(600);
    check('setting off ends the break', (await call('sam', 'GET', S)).data?.shift?.onBreakSince === null);
    // An hour ago: at the shop, a stop on the way, at the customer.
    const now0 = Date.now();
    const min = (n) => new Date(now0 - 60 * 60000 + n * 60000);
    await driverShift.update({ startedAt: min(0), breaks: null }, { where: { id: shiftId } });
    await driverTrip.update({ startedAt: min(10), arrivedAt: null }, { where: { bookingId: three } });
    const shopAt = await addressDb.findByPk(template.laundryShopId);
    const P = { shop: { lat: +shopAt.lat, lng: +shopAt.lng }, cust: { lat: at.driverLat, lng: at.driverLng } };
    P.layby = { lat: P.shop.lat + 0.02, lng: P.shop.lng + 0.02 };
    const pts = [];
    const stay = (p, a2, b2) => { for (let m = a2; m <= b2; m += 0.5) pts.push({ ...p, at: min(m).toISOString(), acc: 10 }); };
    stay(P.shop, 0, 9); stay(P.layby, 14, 26); stay(P.cust, 34, 45);
    const send = (points, extra = {}) => post('sam', '/track', { shiftId, sentAt: new Date().toISOString(), points, ...extra });
    check('positions are saved', (await send(pts.slice(0, 30), { expected: [{ bookingId: three, seconds: 600 }, { bookingId: one, seconds: 5 }, { bookingId: 'x', seconds: -1 }] })).data?.open === true);
    await send(pts.slice(30));
    await send(pts); // sent twice
    for (const junk of [undefined, 'x', [null, 5, {}], [{ lat: 'a', lng: 'b', at: 'c' }]]) {
      const r = await send(junk);
      check('nonsense positions do no harm', r.status === 200, r.status);
    }
    check("another driver cannot write into this shift", (await post('ali', '/track', { shiftId, points: pts })).data?.open === false);
    const audit = (await call('admin', 'GET', `/admin/driverHours/${sam}`)).data;
    const dd = audit.days[0];
    const tt = audit.days.flatMap((d) => d.trips).find((x) => x.bookingId === three);
    check('the whole shift is paid', Math.abs(audit.totals.paidSeconds - 3600) < 20, audit.totals.paidSeconds);
    check('the parts add up to it', Object.values(dd.breakdown).reduce((x, y) => x + y, 0) === dd.paidSeconds, JSON.stringify(dd.breakdown));
    check('the stop on the way is in the order', tt?.stops.length === 1 && tt.stops[0].place === 'elsewhere' && tt.stops[0].seconds === 720, JSON.stringify(tt?.stops));
    check("Google's time is kept once", tt?.expectedSeconds === 600);
    check('someone else\'s order keeps none', (await driverTrip.findOne({ where: { bookingId: one } })).expectedSeconds === null);
    const mineNow = (await call('sam', 'GET', '/agent/driver-hours')).data;
    check('the driver sees the same', mineNow.totals.paidSeconds >= audit.totals.paidSeconds && mineNow.onShift === true);
    const live = (await call('sam', 'GET', S)).data.shift;
    check('the app is told the paid seconds', Math.abs(live.paidSeconds - mineNow.totals.paidSeconds) < 5 && live.onBreakSeconds === 0, live.paidSeconds);
    // Break: nothing is recorded.
    await post('sam', '/break/start');
    const before = await driverTrackPart.count({ where: { driverId: sam } });
    await wait(1100);
    await send([{ ...P.layby, at: new Date().toISOString() }]);
    check('nothing is recorded on a break', (await driverTrackPart.count({ where: { driverId: sam } })) === before);
    const end = await post('sam', '/end');
    check('ending the shift ends the break', end.data?.shift === null && JSON.parse((await driverShift.findByPk(shiftId)).breaks)[0].endedAt);
    check('after the shift: told to stop sending', (await send([{ ...P.shop, at: new Date(Date.now() + 5000).toISOString() }])).data?.open === false);
    // The next job starts a shift by itself, because this driver uses them; ali never did.
    await tap('sam', 'driverStatusArrived', three);
    const four = await order(sam);
    await tap('sam', 'agentBookingStatusOnTheWay', four);
    await wait(600);
    const auto = (await call('sam', 'GET', S)).data?.shift;
    check('a forgotten start: the first job starts the shift', auto?.startedBy === 'job');
    check('a driver who never used shifts gets none', (await driverShift.count({ where: { driverId: ali } })) === 0);
    // Forgotten end: one reminder, then closed at the last moment seen.
    let pushes = 0;
    const sendNotification = async () => { pushes += 1; };
    await driverShift.update({ startedAt: new Date(Date.now() - 11 * 3600000) }, { where: { id: auto.id } });
    await shiftService.sweepShifts({ sendNotification });
    await shiftService.sweepShifts({ sendNotification });
    check('reminded once', pushes === 1 && (await driverShift.findByPk(auto.id)).endedAt === null, pushes);
    await driverTrip.update({ startedAt: new Date(Date.now() - 15 * 3600000) }, { where: { bookingId: four } });
    await driverTrip.destroy({ where: { bookingId: three } });
    await driverShift.update({ startedAt: new Date(Date.now() - 17 * 3600000) }, { where: { id: auto.id } });
    await shiftService.sweepShifts({ sendNotification });
    const shut = await driverShift.findByPk(auto.id);
    check('closed at the last tap', shut.endedBy === 'server' && Math.abs(shut.endedAt - (Date.now() - 15 * 3600000)) < 5000, shut.endedAt);
    // The shop and the admin control the running shift.
    const agentUrl = `/agent/driver-hours/${sam}/shift`;
    const adminUrl = `/admin/driverHours/${sam}/shift`;
    const go = async (who, url, action, more = {}) => call(who, who === 'owner' || who === 'manager' || who === 'stranger' || who === 'ali' || who === 'sam' ? 'POST' : 'PATCH', url, { action, ...more });
    const now = async () => (await call('owner', 'GET', `/agent/driver-hours?employeeId=${sam}`)).data?.live;
    check('control: nobody signed in', (await call('nobody', 'POST', agentUrl, { action: 'start' })).status === 403);
    check('control: a driver may not', (await go('ali', agentUrl, 'start')).status === 403 && (await go('sam', agentUrl, 'start')).status === 403);
    if (otherShop) check('control: another shop finds nobody', (await go('stranger', agentUrl, 'start')).status === 404);
    check('control: view only and another zone may not', (await go('viewer', adminUrl, 'start')).status === 403 && (await go('outzone', adminUrl, 'start')).status === 404);
    check('control: pause without a shift', (await go('owner', agentUrl, 'pause')).status === 400);
    check('control: nonsense', (await go('owner', agentUrl, 'constructor')).status === 400 && (await go('owner', agentUrl, 'end', { when: 'x' })).status === 200);
    check('control: the shop starts it', (await go('owner', agentUrl, 'start')).data?.changed === true && (await now())?.startedBy === 'shop');
    check('control: the driver sees it', Boolean((await call('sam', 'GET', S)).data?.shift));
    check('control: a manager pauses it', (await go('manager', agentUrl, 'pause')).data?.changed === true && Boolean((await now()).onBreakSince));
    check('control: the admin of the zone resumes it', (await go('inzone', adminUrl, 'resume')).data?.changed === true && (await now()).onBreakSince === null);
    check('driver: still working', (await post('sam', '/still-working')).data?.shift?.askStillWorking === false);
    check('driver: no finished job to end with', (await post('sam', '/end', { when: 'last_job' })).status === 400);
    check('control: the admin ends it', (await go('admin', adminUrl, 'end', { reason: 'E2E' })).data?.changed === true && (await now()) === null);
    const today = (await call('admin', 'GET', `/admin/driverHours/${sam}`)).data.days.flatMap((d) => d.shifts).find((x) => x.startedBy === 'shop');
    check('control: who did what is kept', today?.changes.map((c) => `${c.role}:${c.action}`).join() === 'shop:start,shop:pause,admin:resume,admin:end' && today.endedBy === 'admin', JSON.stringify(today?.changes.map((c) => c.action)));
    const del = `/admin/driverHours/${sam}/shifts/${today.id}`;
    const no2 = [await call('admin', 'DELETE', del, {}), await call('viewer', 'DELETE', del, { reason: 'E2E' }), await call('outzone', 'DELETE', del, { reason: 'E2E' })].map((r) => r.status);
    check('delete: needs a reason and the right', no2[0] === 400 && no2[1] === 403 && [403, 404].includes(no2[2]), no2);
    check('delete: gone, and kept in the record', (await call('admin', 'DELETE', del, { reason: 'E2E' })).status === 200 && !(await driverShift.findByPk(today.id)) && (await driverShiftChange.count({ where: { shiftId: today.id, action: 'delete' } })) === 1);
    await driverShiftChange.destroy({ where: { shiftId: today.id } });
    // The office.
    const H = (h) => new Date(Date.now() - h * 3600000).toISOString();
    const su = `/admin/driverHours/${sam}/shifts`;
    const fix = { startedAt: H(17), endedAt: H(12), breakMinutes: 30, reason: 'E2E' };
    check('shift: a reason is needed', (await call('admin', 'PATCH', `${su}/${auto.id}`, { ...fix, reason: '' })).status === 400);
    check('shift: view only is refused', (await call('viewer', 'PATCH', `${su}/${auto.id}`, fix)).status === 403 && (await call('viewer', 'POST', su, fix)).status === 403);
    check('shift: another zone is refused', (await call('outzone', 'PATCH', `${su}/${auto.id}`, fix)).status === 404);
    check('shift: not through another driver', (await call('admin', 'PATCH', `/admin/driverHours/${ali}/shifts/${auto.id}`, fix)).status === 404);
    check('shift: corrected', (await call('admin', 'PATCH', `${su}/${auto.id}`, fix)).status === 200);
    const clash = await call('admin', 'POST', su, { ...fix, startedAt: H(13), endedAt: H(11) });
    check('shift: two at the same time are refused', clash.status === 400 && /already has a shift/.test(clash.message), clash.message);
    check('shift: a forgotten one is added', (await call('admin', 'POST', su, { ...fix, startedAt: H(40), endedAt: H(35), breakMinutes: 0 })).status === 200);
    const from = new Date(Date.now() - 3 * 86400000).toISOString().slice(0, 10);
    const all = (await call('admin', 'GET', `/admin/driverHours/${sam}?from=${from}`)).data;
    const list = all.days.flatMap((d) => d.shifts);
    check('shift: paid less the break', list.find((x) => x.id === auto.id)?.paidSeconds === 4.5 * 3600, list.length);
    check('shift: old times are kept', (await driverShiftChange.count({ where: { shiftId: list.map((x) => x.id) } })) === 2);
    const rep = await call('admin', 'GET', '/admin/reports/driver-hours?period=this_week&search=HoursE2E');
    const row = rep.data?.data?.find((r) => r.driverId === sam);
    check('the report shows the same paid time', row?.paidSeconds === (await call('admin', 'GET', `/admin/driverHours/${sam}?from=${rep.data.summary.from}&to=${rep.data.summary.to}`)).data.totals.paidSeconds, row?.paidSeconds);
    const tm = (await call('owner', 'GET', `/agent/driver-hours/team?from=${rep.data.summary.from}`)).data;
    check('and so does the shop', tm.drivers.find((d) => d.driverId === sam)?.totals.paidSeconds === row?.paidSeconds);
  } finally {
    const mine = await driverTrip.findAll({ where: { bookingId: orders }, attributes: ['id'] });
    await driverTripChange.destroy({ where: { tripId: mine.map((x) => x.id) } });
    for (const m of [driverTrip, bookingAttempt, bookingHistory, driverRoundStop]) await m.destroy({ where: { bookingId: orders } });
    await models.sequelize.query('DELETE FROM agent_compliance_events WHERE bookingId IN (:orders)', { replacements: { orders: orders.length ? orders : [0] } }).catch(() => {});
    const theirs = await driverShift.findAll({ where: { driverId: people }, attributes: ['id'] });
    await driverShiftChange.destroy({ where: { shiftId: theirs.map((x) => x.id) } });
    await driverTrackPart.destroy({ where: { driverId: people } });
    await driverShift.destroy({ where: { driverId: people } });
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
