'use strict';

/**
 * One-time data fix. Before the server refused it, a driver could press "On the way"
 * on an order whose pickup had failed and was waiting for the customer's new time.
 * Such orders show "Driver Out for PickUp" (4) or "Arrived" (5) while the
 * reschedule flag is still set: the driver can't go on and the customer's
 * reschedule does not clear the flag (it expects Awaiting Collection).
 *
 * Put them back to Awaiting Collection (3), close the attempt the bad trip opened
 * (no fee was taken on it: fees are only set when an attempt is marked failed),
 * and add the status to the order's history.
 */
const STUCK = `bookingStatusId IN (4, 5) AND pickupRescheduleRequired = 1`;

module.exports = {
  async up(queryInterface) {
    const q = queryInterface.sequelize;
    const [rows] = await q.query(`SELECT id FROM bookings WHERE ${STUCK}`);
    const ids = rows.map((r) => Number(r.id)).filter(Boolean);
    if (!ids.length) return;
    const list = ids.join(',');

    await q.query(
      `UPDATE booking_attempts SET status = 'superseded', updatedAt = NOW()
       WHERE bookingId IN (${list}) AND attemptType = 'pickup' AND status = 'arrived'`
    );
    await q.query(`UPDATE bookings SET bookingStatusId = 3, updatedAt = NOW() WHERE id IN (${list}) AND ${STUCK}`);
    await q.query(
      `INSERT INTO bookingHistories (bookingId, bookingStatusId, date, time, createdAt, updatedAt)
       SELECT id, 3, CURDATE(), CURTIME(), NOW(), NOW() FROM bookings WHERE id IN (${list})`
    );
    console.log(`[migration] unstick-failed-pickups: back to Awaiting Collection: ${list}`);
  },

  async down() {
    // Data fix only: the old wrong status is not restored.
  },
};
