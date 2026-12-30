const { sendEvent } = require('../socket_io');
const { sendNotification } = require('./notification');

/**
 * Notify staff when a pickup/delivery leg is assigned or taken away.
 * Fire-and-forget — failures must not roll back assign/unassign.
 */
async function notifyStaffAssignmentChange({
    bookingId,
    orderTrackId,
    assignmentType,
    action,
    toUserId,
    fromUserId,
    shopOwnerUserId,
    returnedByName,
    reasonText,
    urgent = false,
}) {
    const numericBookingId = Number(bookingId);
    const orderLabel = orderTrackId || String(bookingId);
    const leg = assignmentType === 'delivery' ? 'delivery' : 'pickup';
    const ownerId =
        shopOwnerUserId != null ? Number(shopOwnerUserId) : null;

    const notifyUser = async (userId, type, title, body, { pushOwner = false } = {}) => {
        if (userId == null) return;
        const id = Number(userId);
        if (!id || Number.isNaN(id)) return;
        // Do not push shop-owner "held" noise as a staff job notification
        if (ownerId != null && id === ownerId && type === 'staffJobAssigned') {
            return;
        }
        // A shop-held job is the owner's by default, not a job they were doing:
        // handing it to staff is the owner's own act, so they only get a quiet
        // screen refresh (no "reassigned" toast or push).
        const quietOwner = ownerId != null && id === ownerId && !pushOwner;
        try {
            await sendEvent(id, {
                type,
                data: {
                    bookingId: numericBookingId,
                    assignmentType: leg,
                    action,
                    ...(quietOwner ? {} : { message: body }),
                },
            });
        } catch (err) {
            console.warn('[staffAssignNotify] sendEvent failed:', err?.message || err);
        }
        if (quietOwner) return;
        try {
            await sendNotification(id, title, body, {
                bookingId: numericBookingId,
                type,
                assignmentType: leg,
            });
        } catch (err) {
            console.warn(
                '[staffAssignNotify] sendNotification failed:',
                err?.message || err
            );
        }
    };

    if (action === 'attempt_failed') {
        // The driver just marked it failed themselves: only refresh their screen.
        if (fromUserId != null) {
            try {
                await sendEvent(Number(fromUserId), {
                    type: 'staffJobUnassigned',
                    data: { bookingId: numericBookingId, assignmentType: leg, action },
                });
            } catch (err) {
                console.warn('[staffAssignNotify] sendEvent failed:', err?.message || err);
            }
        }
        // The owner must find someone for the customer's new time.
        if (ownerId != null && Number(fromUserId) !== ownerId) {
            const who = returnedByName || 'Your driver';
            await notifyUser(
                ownerId,
                'staffJobReturned',
                `${leg[0].toUpperCase()}${leg.slice(1)} failed — back with you`,
                `${who} could not complete the ${leg} for order #${orderLabel}. The customer has been asked to pick a new time. Assign a driver who is free then.`,
                { pushOwner: true }
            );
        }
        return;
    }

    if (action === 'unassign' || action === 'self_return') {
        await notifyUser(
            fromUserId,
            'staffJobUnassigned',
            'Job returned to shop',
            `Your ${leg} for order #${orderLabel} was returned to the shop owner.`
        );
        if (action === 'self_return' && ownerId != null) {
            // The owner has the job again and must find someone: tell them who and why.
            const who = returnedByName || 'A team member';
            const why = reasonText ? ` Reason: ${reasonText}.` : '';
            await notifyUser(
                ownerId,
                'staffJobReturned',
                urgent ? `Urgent: ${leg} needs a driver` : `${leg[0].toUpperCase()}${leg.slice(1)} returned to you`,
                `${who} gave back the ${leg} for order #${orderLabel}.${why}${urgent ? ' The customer is waiting.' : ''} Assign someone or do it yourself.`,
                { pushOwner: true }
            );
        }
        return;
    }

    // assign / reassign / auto
    if (fromUserId != null && Number(fromUserId) !== Number(toUserId)) {
        await notifyUser(
            fromUserId,
            'staffJobUnassigned',
            'Job reassigned',
            `Your ${leg} for order #${orderLabel} was reassigned.`
        );
    }
    await notifyUser(
        toUserId,
        'staffJobAssigned',
        'New job assigned',
        `You were assigned ${leg} for order #${orderLabel}.`
    );
}

module.exports = {
    notifyStaffAssignmentChange,
};
