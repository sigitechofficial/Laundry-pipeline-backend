'use strict';

/**
 * Admin Manager limited to one zone, through the real endpoints of a LOCAL stack:
 * role with scope "zone", several managers per zone, lists and records of other
 * zones closed, promotions tied to the zone, changes that apply without a new sign-in.
 *
 *   ZONE_TEST_BASE_URL=http://localhost:3010 npm run test:zone-manager
 *
 * Creates roles and staff marked "QA-ZONE" and removes them at the end.
 */

require('dotenv').config();
const crypto = require('crypto');
const { createClient } = require('redis');
const models = require('../models');
const { signAdminAccessToken } = require('../utils/adminJwt');
const { adminSessionKey } = require('../utils/sessionKeys');

const BASE = process.env.ZONE_TEST_BASE_URL || 'http://localhost:3010';
if (!/^http:\/\/(localhost|127\.0\.0\.1)(:|$)/.test(BASE)) throw new Error('Local servers only');
const ADMIN_ID = Number(process.env.ZONE_TEST_ADMIN_ID || 1);
const RUN = Date.now() % 1000000;
const PASSWORD = crypto.randomBytes(12).toString('hex');

let failed = 0;
function check(name, ok, detail = '') {
  if (!ok) failed += 1;
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail !== '' ? ` — ${detail}` : ''}`);
}
const T = {};
async function call(who, method, url, body) {
  const res = await fetch(`${BASE}/admin${url}`, {
    method,
    headers: { 'content-type': 'application/json', accesstoken: T[who] || '' },
    body: body ? JSON.stringify(body) : undefined,
  });
  const json = await res.json().catch(() => null);
  return { status: res.status, json, data: json?.data, message: json?.error || json?.message || '' };
}
const sql = async (q, r) => (await models.sequelize.query(q, { replacements: r }))[0];

async function main() {
  const redis = createClient({ url: process.env.REDIS_URL || undefined });
  await redis.connect();
  T.admin = signAdminAccessToken({ id: ADMIN_ID, email: 'qa', dvToken: `qa-zone-${RUN}`, zoneId: '' });
  await redis.hSet(adminSessionKey(ADMIN_ID), { [`qa-zone-${RUN}`]: T.admin });

  // Two zones that both have orders and shops: "mine" and "other".
  const zones = await sql(`SELECT z.id, z.name, z.zoneAdminId FROM zones z WHERE z.deletedAt IS NULL
    AND EXISTS (SELECT 1 FROM bookings b WHERE b.zoneId = z.id AND b.deletedAt IS NULL)
    AND EXISTS (SELECT 1 FROM addressDbs a JOIN bussinessInformations i ON i.agentId = a.userId WHERE a.zoneId = z.id AND a.addressType = 'LaundaryShopAddress' AND a.deletedAt IS NULL AND i.deletedAt IS NULL)
    ORDER BY z.id LIMIT 2`);
  if (zones.length < 2) throw new Error('Needs two local zones with orders and shops');
  const [mine, other] = zones;
  const roleIds = [];
  const staffIds = [];
  const promoIds = [];
  try {
    const features = (await sql('SELECT id, `key` FROM features WHERE status = 1'));
    const grants = (list) => features.filter((f) => list[f.key]).map((f) => ({ id: f.id, permissions: list[f.key] }));
    const V = { read: true, create: false, update: false, delete: false };
    const ALL = { read: true, create: true, update: true, delete: true };
    const wide = Object.fromEntries(features.map((f) => [f.key, ALL]));

    const newRole = async (name, scope, list) => {
      const r = await call('admin', 'POST', '/AddLaundryRoles', { name: `QA-ZONE ${name} ${RUN}`, scope, permissionRole: grants(list) });
      const row = (await sql('SELECT id, scope FROM roles WHERE name = :n', { n: `QA-ZONE ${name} ${RUN}` }))[0];
      if (!row) throw new Error(`role ${name}: ${r.message}`);
      roleIds.push(row.id);
      return row;
    };
    const zoneRole = await newRole('Manager', 'zone', wide);
    const viewRole = await newRole('Viewer', 'zone', { promotion: V, dashboard: V });
    const wideRole = await newRole('Everywhere', 'platform', wide);
    check('role is saved as one-zone', zoneRole.scope === 'zone' && wideRole.scope === 'platform');

    const addStaff = async (who, tag, roleId, zoneId) => {
      const email = `qa-zone-${tag}-${RUN}@example.test`;
      const r = await call(who, 'POST', '/adinEmployeeAdd', {
        firstName: 'QAZone', lastName: tag, email, password: PASSWORD, roleId, ...(zoneId ? { zoneId } : {}),
      });
      if (r.data?.id) staffIds.push(r.data.id);
      return { ...r, email, id: r.data?.id };
    };
    const signIn = async (who, email) => {
      const r = await call(null, 'POST', '/zoneAdminSignIn', { email, password: PASSWORD, dvToken: `qa-zone-${who}` });
      T[who] = r.data?.accessToken;
      return r;
    };

    const none = await addStaff('admin', 'nozone', zoneRole.id);
    check('a one-zone role needs a zone', none.status === 400 && /Choose the zone/.test(none.message), none.message);
    const a = await addStaff('admin', 'a', zoneRole.id, mine.id);
    const b = await addStaff('admin', 'b', viewRole.id, mine.id);
    check('two managers can share one zone', Boolean(a.id && b.id), a.message);
    const owner = (await sql('SELECT zoneAdminId FROM zones WHERE id = :id', { id: mine.id }))[0];
    check('the zone keeps its own Zone Admin', owner.zoneAdminId === mine.zoneAdminId);

    const inA = await signIn('a', a.email);
    check('sign-in names the zone', inA.data?.zoneId === mine.id && inA.data?.roleScope === 'zone', inA.data?.zoneName);
    await signIn('b', b.email);

    // ── lists ────────────────────────────────────────────────────────────────
    const inZone = async (label, url, pick, ok) => {
      const r = await call('a', 'GET', url);
      const rows = pick(r) || [];
      const bad = [];
      // eslint-disable-next-line no-await-in-loop
      for (const row of rows) if (!(await ok(row))) bad.push(row.id);
      check(`${label}: only this zone`, r.status === 200 && Array.isArray(pick(r)) && !bad.length, `${rows.length} rows${bad.length ? `, wrong: ${bad.slice(0, 5)}` : ''}`);
      return rows;
    };
    const ownerZone = async (uid) => (await sql("SELECT zoneId FROM addressDbs WHERE userId = :uid AND addressType = 'LaundaryShopAddress' AND deletedAt IS NULL ORDER BY id LIMIT 1", { uid }))[0]?.zoneId;
    const staffZone = async (id) => ownerZone((await sql('SELECT employeeOff FROM users WHERE id = :id', { id }))[0]?.employeeOff || 0);
    const orderZone = async (id) => (await sql('SELECT zoneId FROM bookings WHERE id = :id', { id }))[0]?.zoneId;
    await inZone('orders', '/allOrderDetails?limit=50', (r) => r.data?.orderDetails, async (o) => (await orderZone(o.id)) === mine.id);
    await inZone('drivers', '/allDriverMiniDetails?includeInactive=1', (r) => r.data, async (d) => (await staffZone(d.id)) === mine.id);
    await inZone('shop staff', '/getAllEmployeesWithShopInfo', (r) => r.data?.employees, async (d) => (await staffZone(d.id)) === mine.id);
    await inZone('admin staff', '/getAdminEmployess?includeInactive=1', (r) => r.data?.adminEmployees, async (e) => e.zoneId === mine.id);
    await inZone('zones', '/getZones', (r) => r.data?.zones, async (z) => z.id === mine.id);
    await inZone('waiting shops', '/pendingAgents', (r) => r.data?.agents, async (s) => (await ownerZone(s.id)) === mine.id);
    const cAll = await call('admin', 'GET', '/customerCount');
    const cMine = await call('a', 'GET', '/customerCount');
    const listMine = await call('a', 'GET', '/getAllCustomers?limit=1');
    const total = listMine.data?.pagination?.totalRecords;
    check('customer count matches the zone list', cMine.data?.TotalCustomer <= cAll.data?.TotalCustomer && (total == null || Number(total) === cMine.data?.TotalCustomer), `${cMine.data?.TotalCustomer} of ${cAll.data?.TotalCustomer}, list ${total}`);
    const asked = await call('a', 'GET', `/allOrderDetails?zoneId=${other.id}`);
    check("asking for another zone's orders is refused", asked.status === 403, asked.message);

    // ── one record by its id ─────────────────────────────────────────────────
    const pickIds = async (zoneId) => {
      const order = (await sql('SELECT id FROM bookings WHERE zoneId = :zoneId AND deletedAt IS NULL ORDER BY id DESC LIMIT 1', { zoneId }))[0]?.id;
      const shop = (await sql("SELECT i.id, i.agentId FROM bussinessInformations i JOIN addressDbs a ON a.userId = i.agentId AND a.addressType = 'LaundaryShopAddress' AND a.deletedAt IS NULL WHERE a.zoneId = :zoneId AND i.deletedAt IS NULL ORDER BY i.id LIMIT 1", { zoneId }))[0];
      const cust = (await sql(`SELECT u.id FROM users u WHERE u.userTypeId = 2 AND u.deletedAt IS NULL
        AND (EXISTS (SELECT 1 FROM bookings b WHERE b.customerId = u.id AND b.zoneId = :zoneId AND b.deletedAt IS NULL) OR EXISTS (SELECT 1 FROM addressDbs a WHERE a.userId = u.id AND a.zoneId = :zoneId AND a.deletedAt IS NULL))
        AND (:zoneId = :mine OR NOT (EXISTS (SELECT 1 FROM bookings b WHERE b.customerId = u.id AND b.zoneId = :mine AND b.deletedAt IS NULL) OR EXISTS (SELECT 1 FROM addressDbs a WHERE a.userId = u.id AND a.zoneId = :mine AND a.deletedAt IS NULL))) LIMIT 1`, { zoneId, mine: mine.id }))[0]?.id;
      return { order, shop: shop?.id, owner: shop?.agentId, cust };
    };
    const I = await pickIds(mine.id);
    const O = await pickIds(other.id);
    const urls = (x, z) => [
      ['order', x.order && `/getOrderForEdit/${x.order}`],
      ['order bill', x.order && `/invoiceCreation/${x.order}`],
      ['refunds', x.order && `/bookings/${x.order}/refunds`],
      ['customer', x.cust && `/specificCustomerDetails/${x.cust}`],
      ['customer credit', x.cust && `/customerCredit/${x.cust}`],
      ['shop', x.shop && `/singleShopData/${x.shop}`],
      ['shop staff', x.shop && `/getShopEmployees/${x.shop}`],
      ['shop registration', x.owner && `/agents/${x.owner}/registration`],
      ['zone', `/getZoneById/${z}`],
    ].filter(([, u]) => u);
    for (const [label, u] of urls(I, mine.id)) {
      const r = await call('a', 'GET', u);
      const asAdmin = await call('admin', 'GET', u);
      check(`own ${label} opens`, r.status === asAdmin.status && r.status !== 403, `${r.status}`);
    }
    for (const [label, u] of urls(O, other.id)) {
      const r = await call('a', 'GET', u);
      check(`other zone's ${label} stays closed`, r.status === 404 || r.status === 403, `${r.status} ${r.message}`);
    }
    if (O.order) {
      const edit = await call('a', 'PATCH', `/editOrder/${O.order}`, { note: 'x' });
      check("other zone's order cannot be edited", edit.status === 404, edit.message);
      const bill = await call('a', 'POST', '/updateInvoice', { bookingId: O.order });
      check("other zone's bill cannot be changed", bill.status === 404, bill.message);
    }

    // ── staff and roles ──────────────────────────────────────────────────────
    const lift = await addStaff('a', 'lift', wideRole.id);
    check('a zone manager cannot create an all-zones manager', lift.status === 400 && !lift.id, lift.message);
    const c = await addStaff('a', 'c', viewRole.id, mine.id);
    const cz = c.id && (await sql('SELECT adminZoneId FROM users WHERE id = :id', { id: c.id }))[0].adminZoneId;
    check('staff added by a zone manager get that zone', cz === mine.id, c.message);
    const roleEdit = await call('a', 'PUT', '/updateRoles', { id: zoneRole.id, scope: 'platform' });
    check('a zone manager cannot change roles', roleEdit.status === 403, roleEdit.message);
    check('a zone manager cannot add a zone', (await call('a', 'POST', '/addZoneByPostcodes', {})).status === 403);
    check('a zone manager cannot change a campaign', (await call('a', 'PUT', '/campaigns/1', { name: 'x' })).status === 403);
    const fees = await call('a', 'GET', '/outstandingFees?limit=200');
    const feeZones = (await sql('SELECT DISTINCT zoneId FROM customer_outstanding_fees WHERE id IN (:ids)', { ids: [0, ...(fees.data?.rows || []).map((f) => f.id)] })).map((f) => f.zoneId);
    check('unpaid fees: own zone only', fees.status === 200 && feeZones.every((z) => z === mine.id));
    const superUser = await call('a', 'PATCH', '/updateEmployeeStatus', { employeeId: ADMIN_ID, status: false });
    check('a zone manager cannot switch off other accounts', superUser.status === 404, superUser.message);

    // ── promotions ───────────────────────────────────────────────────────────
    const promoBody = {
      name: `QA-ZONE offer ${RUN}`, visibility: 'public', zoneScopeMode: 'all', benefitType: 'percentage_discount',
      discountValue: 5, currency: 'GBP',
    };
    const p = await call('a', 'POST', '/promotions', promoBody);
    const pid = p.data?.id;
    if (pid) promoIds.push(pid);
    check('an offer made by a zone manager is for that zone only', JSON.stringify((p.data?.zoneIds || []).map(Number)) === `[${mine.id}]`, p.message || JSON.stringify(p.data?.zoneIds));
    const vp = await call('b', 'POST', '/promotions', { ...promoBody, name: `${promoBody.name} b` });
    check('view only: creating an offer is refused', vp.status === 403, vp.message);
    check('view only: the list opens', (await call('b', 'GET', '/promotions')).status === 200);

    // ── changes without signing in again ─────────────────────────────────────
    const emp = (await call('admin', 'GET', '/getAdminEmployess')).data?.adminEmployees?.find((e) => e.id === a.id);
    check('the staff list shows the zone', emp?.zoneId === mine.id && emp?.zoneName === mine.name, emp?.zoneName);
    const base = { employeeId: a.id, firstName: 'QAZone', lastName: 'a', email: a.email, roleId: zoneRole.id };
    const same = await call('admin', 'PATCH', '/updateEmployee', base);
    check('an edit without a zone keeps the zone', same.status === 200 && (await sql('SELECT adminZoneId FROM users WHERE id = :id', { id: a.id }))[0].adminZoneId === mine.id, same.message);
    await call('admin', 'PATCH', '/updateEmployee', { ...base, zoneId: other.id });
    check('moved to the other zone: works at once', (await call('a', 'GET', `/getOrderForEdit/${O.order}`)).status === 200 && (await call('a', 'GET', `/getOrderForEdit/${I.order}`)).status === 404);
    await call('admin', 'PATCH', '/updateEmployee', { ...base, roleId: wideRole.id });
    check('given an all-zones role: both zones open', (await call('a', 'GET', `/getOrderForEdit/${O.order}`)).status === 200 && (await call('a', 'GET', `/getOrderForEdit/${I.order}`)).status === 200);
    check('all-zones manager can add all-zones staff', Boolean((await addStaff('a', 'd', wideRole.id)).id));
  } finally {
    for (const id of promoIds) await call('admin', 'POST', `/promotions/${id}/archive`, {});
    if (staffIds.length) await sql('DELETE FROM users WHERE id IN (:ids) AND email LIKE \'qa-zone-%\'', { ids: staffIds });
    if (roleIds.length) {
      await sql('DELETE FROM permissions WHERE roleId IN (:ids)', { ids: roleIds });
      await sql("DELETE FROM roles WHERE id IN (:ids) AND name LIKE 'QA-ZONE %'", { ids: roleIds });
    }
    for (const id of staffIds) await redis.del(adminSessionKey(id));
    await redis.hDel(adminSessionKey(ADMIN_ID), `qa-zone-${RUN}`);
    await redis.quit();
  }
}

main()
  .then(() => { console.log(failed ? `${failed} FAILED` : 'All passed'); process.exit(failed ? 1 : 0); })
  .catch((err) => { console.error(err); process.exit(1); });
