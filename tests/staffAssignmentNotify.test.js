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
stub('socket_io', { sendEvent: async (id, e) => events.push([id, e.type, e.data.message]) });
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
  const ownerEvent = events.find(([id]) => id === OWNER);
  assert.ok(ownerEvent && ownerEvent[1] === 'staffJobUnassigned', 'owner screen still refreshes');
  assert.strictEqual(ownerEvent[2], undefined, 'no "reassigned" toast for the owner');

  // Ali → Sara: both told.
  await run({ action: 'reassign', fromUserId: ALI, toUserId: SARA });
  assert.deepStrictEqual(pushes, [[ALI, 'Job reassigned'], [SARA, 'New job assigned']]);

  // Ali → owner ("I'll do it myself"): Ali told, owner not pushed.
  await run({ action: 'reassign', fromUserId: ALI, toUserId: OWNER });
  assert.deepStrictEqual(pushes, [[ALI, 'Job reassigned']]);

  // Ali returns it before setting off: Ali told, owner told who and why.
  await run({ action: 'self_return', fromUserId: ALI, toUserId: OWNER, returnedByName: 'Ali Driver', reasonText: 'Vehicle or transport issue' });
  assert.deepStrictEqual(pushes, [[ALI, 'Job returned to shop'], [OWNER, 'Pickup returned to you']]);
  const back = events.find(([id, t]) => id === OWNER && t === 'staffJobReturned');
  assert.strictEqual(back[2], 'Ali Driver gave back the pickup for order #1-1. Reason: Vehicle or transport issue. Assign someone or do it yourself.');

  // Returned while on the way: urgent.
  await run({ action: 'self_return', fromUserId: ALI, toUserId: OWNER, returnedByName: 'Ali Driver', urgent: true });
  assert.deepStrictEqual(pushes[1], [OWNER, 'Urgent: pickup needs a driver']);
  assert.ok(events.find(([id, t]) => id === OWNER && t === 'staffJobReturned')[2].includes('The customer is waiting.'));

  // The owner taking a job back from Ali (unassign) does not push the owner.
  await run({ action: 'unassign', fromUserId: ALI, toUserId: OWNER });
  assert.deepStrictEqual(pushes, [[ALI, 'Job returned to shop']]);

  // Ali's pickup failed: the job is back with the owner. Ali (who marked it) only gets a screen
  // refresh; the owner is pushed to find someone for the customer's new time.
  await run({ action: 'attempt_failed', fromUserId: ALI, toUserId: OWNER, returnedByName: 'Ali Driver' });
  assert.deepStrictEqual(pushes, [[OWNER, 'Pickup failed — back with you']]);
  assert.ok(events.find(([id, t]) => id === ALI && t === 'staffJobUnassigned'), 'Ali screen refreshes');
  assert.strictEqual(events.find(([id]) => id === ALI)[2], undefined, 'no toast for Ali');
  assert.strictEqual(
    events.find(([id, t]) => id === OWNER && t === 'staffJobReturned')[2],
    'Ali Driver could not complete the pickup for order #1-1. The customer has been asked to pick a new time. Assign a driver who is free then.'
  );
  // The owner failed it themselves: nobody is pushed.
  await run({ action: 'attempt_failed', fromUserId: OWNER, toUserId: OWNER });
  assert.deepStrictEqual(pushes, []);
  // Delivery wording.
  await run({ action: 'attempt_failed', assignmentType: 'delivery', fromUserId: ALI, toUserId: OWNER });
  assert.deepStrictEqual(pushes, [[OWNER, 'Delivery failed — back with you']]);

  console.log('staffAssignmentNotify: all passed');
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
