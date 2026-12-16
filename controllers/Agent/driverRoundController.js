'use strict';

const ResponseHelper = require('../../utils/responseHelper');
const driverRound = require('../../services/shared/driverRoundService');
const { shopAgentIdFromReq } = require('../../utils/shopAgentContext');

/** Always the signed-in person's own round. */
const actorOf = (req) => ({ userId: Number(req.user.id), shopOwnerId: Number(shopAgentIdFromReq(req)) });

/** GET /agent/driver-round: my stops in order, and today's jobs not in the round yet. */
exports.getRound = async (req, res) =>
  ResponseHelper.success(res, 'Round', await driverRound.getRound(actorOf(req)));

/** PUT /agent/driver-round { bookingIds }: start the round, or change its stops or order. */
exports.saveRound = async (req, res) =>
  ResponseHelper.success(res, 'Round saved', await driverRound.saveRound(actorOf(req), req.body?.bookingIds));

/** POST /agent/driver-round/drives { drives: [{ fromBookingId, toBookingId, seconds }] } */
exports.saveDrives = async (req, res) =>
  ResponseHelper.success(res, 'Round updated', await driverRound.saveDriveTimes(actorOf(req), req.body?.drives));
