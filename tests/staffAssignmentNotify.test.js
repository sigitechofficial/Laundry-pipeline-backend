'use strict';

/**
 * Who gets a push when a job is handed out: the new assignee always, the staff member who lost it,
 * never the shop owner for a job that was only shop-held (it was theirs by default).
 */
const assert = require('assert');
const path = require('path');

const events = [];
const pushes = [];
const stub = (rel, exports) => {
  const file = require.resolve(path.join(__dirname, '..', rel));
  require.cache[file] = { id: file, filename: file, loaded: true, exports };
};
stub('socket_io', { sendEvent: async (id, e) => events.push([id, e.type]) });
stub('utils/notification', { sendNotification: async (id, title) => pushes.push([id, title]) });
const { notifyStaffAssignmentChange } = require('../utils/staffAssignmentNotify');

const OWNER = 10;
const ALI = 20;
const SARA = 30;
const run = async (args) => {
  events.length = 0;
  pushes.length = 0;
  await notifyStaffAssignmentChange({ bookingId: 1, orderTrackId: '1-1', assignmentType: 'pickup', shopOwnerUserId: OWNER, ...args });
};

(async () => {
  // Shop-held → Ali: Ali is told, the owner gets no push (socket refresh only).
  await run({ action: 'reassign', fromUserId: OWNER, toUserId: ALI });
  assert.deepStrictEqual(pushes, [[ALI, 'New job assigned']]);
  assert.ok(events.some(([id, t]) => id === OWNER && t === 'staffJobUnassigned'), 'owner screen still refreshes');

  // Ali → Sara: both told.
  await run({ action: 'reassign', fromUserId: ALI, toUserId: SARA });
  assert.deepStrictEqual(pushes, [[ALI, 'Job reassigned'], [SARA, 'New job assigned']]);

  // Ali → owner ("I'll do it myself"): Ali told, owner not pushed.
  await run({ action: 'reassign', fromUserId: ALI, toUserId: OWNER });
  assert.deepStrictEqual(pushes, [[ALI, 'Job reassigned']]);

  // Ali returns it: Ali told it went back.
  await run({ action: 'self_return', fromUserId: ALI, toUserId: OWNER });
  assert.deepStrictEqual(pushes, [[ALI, 'Job returned to shop']]);

  console.log('staffAssignmentNotify: all passed');
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
