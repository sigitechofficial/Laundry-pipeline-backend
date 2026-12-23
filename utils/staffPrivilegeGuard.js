'use strict';

/**
 * What an admin staff account may change about accounts and roles.
 *
 * checkPermission answers "may this account use this route"; these rules stop a
 * staff account from using an allowed route to raise itself (or anyone) above
 * what it already holds. The super admin (isPlatformAdmin) is not limited.
 */
const {
    ForbiddenError,
    ValidationError,
} = require('../middlewares/universalErrorHandler');
const { CLASSIFIED_AS, AGENT_SHOP_STAFF_ROLE_IDS } = require('../constants/systemRoles');

const FLAGS = ['create', 'read', 'update', 'delete'];

/** Columns an edit form never owns. Sent in a body, they are dropped. */
const PROTECTED_USER_FIELDS = Object.freeze([
    'id', 'classifiedAsId', 'userTypeId', 'deletedAt', 'verifiedAt', 'signedFrom',
    'createdVia', 'createdByUserId', 'stripeCustomerId', 'defaultPaymentMethodId',
    'dvToken', 'password', 'adminZoneId',
]);

function cleanStaffFields(body = {}) {
    const out = { ...body };
    for (const key of PROTECTED_USER_FIELDS) delete out[key];
    return out;
}

/** Shop staff may only hold the shop driver / manager roles. */
function assertShopStaffRole(roleId) {
    if (roleId === undefined || roleId === null || roleId === '') return;
    if (!AGENT_SHOP_STAFF_ROLE_IDS.includes(Number(roleId))) {
        throw new ValidationError('A shop employee can only be a Driver or a Shop manager');
    }
}

const defaultDeps = {
    async loadRolePermissions(roleId) {
        const { permissions } = require('../models');
        const rows = await permissions.findAll({
            where: { roleId },
            attributes: ['featureId', ...FLAGS],
        });
        return rows.map((r) => ({ ...r.dataValues }));
    },
    async loadUser(userId) {
        const { users } = require('../models');
        return users.findByPk(userId, { attributes: ['id', 'classifiedAsId', 'roleId'] });
    },
};

function createStaffPrivilegeGuard(overrides = {}) {
    const deps = { ...defaultDeps, ...overrides };
    const unlimited = (actor) => actor?.isPlatformAdmin === true;

    async function grantsOf(roleId) {
        const set = new Set();
        if (!roleId) return set;
        for (const row of await deps.loadRolePermissions(roleId)) {
            for (const flag of FLAGS) {
                if (row[flag]) set.add(`${Number(row.featureId)}:${flag}`);
            }
        }
        return set;
    }

    /** The role being handed out may not hold anything the actor lacks. */
    async function assertCanAssignRole(actor, roleId) {
        if (unlimited(actor) || roleId === undefined || roleId === null || roleId === '') return;
        const mine = await grantsOf(actor?.roleId);
        for (const grant of await grantsOf(roleId)) {
            if (!mine.has(grant)) {
                throw new ForbiddenError('That role has more access than yours. Ask the Super Admin to assign it.');
            }
        }
    }

    /**
     * Editing another staff account (details, password, role, status).
     * nextRoleId: role asked for, if the edit changes it.
     */
    async function assertCanEditAccount(actor, actorUserId, targetUserId, { nextRoleId, status } = {}) {
        const target = await deps.loadUser(targetUserId);
        if (!target) return;
        const kind = Number(target.classifiedAsId);
        if (kind !== CLASSIFIED_AS.ADMIN_EMPLOYEE && kind !== CLASSIFIED_AS.LAUNDRY_SHOP_EMPLOYEE) {
            throw new ForbiddenError('Only staff accounts can be changed here');
        }
        if (unlimited(actor)) return;

        const roleChanges = nextRoleId !== undefined && nextRoleId !== null && nextRoleId !== ''
            && Number(nextRoleId) !== Number(target.roleId);

        if (Number(target.id) === Number(actorUserId)) {
            if (roleChanges) throw new ForbiddenError('You cannot change your own role');
            if (status !== undefined) throw new ForbiddenError('You cannot change your own status');
            return;
        }
        // Shop staff roles carry no admin permissions, so only admin staff are ranked.
        if (kind === CLASSIFIED_AS.ADMIN_EMPLOYEE) {
            await assertCanAssignRole(actor, target.roleId);
            if (roleChanges) await assertCanAssignRole(actor, nextRoleId);
        }
    }

    /**
     * Creating or editing a role. permissionRole is the request's matrix
     * [{ id: featureId, permissions: { create, read, update, delete, write } }].
     * Rights the role already has may stay; new ones must be the actor's own.
     */
    async function assertCanSetRolePermissions(actor, roleId, permissionRole) {
        if (unlimited(actor)) return;
        if (roleId && Number(roleId) === Number(actor?.roleId)) {
            throw new ForbiddenError('You cannot change your own role');
        }
        if (!Array.isArray(permissionRole)) return;
        const mine = await grantsOf(actor?.roleId);
        const existing = await grantsOf(roleId);
        for (const item of permissionRole) {
            const perms = item?.permissions || {};
            const asked = {
                create: perms.create === true || perms.write === true,
                read: perms.read === true,
                update: perms.update === true || perms.write === true,
                delete: perms.delete === true || perms.write === true,
            };
            for (const flag of FLAGS) {
                const grant = `${Number(item?.id)}:${flag}`;
                if (asked[flag] && !mine.has(grant) && !existing.has(grant)) {
                    throw new ForbiddenError('You can only give permissions that your own account has');
                }
            }
        }
    }

    return { assertCanAssignRole, assertCanEditAccount, assertCanSetRolePermissions };
}

module.exports = {
    ...createStaffPrivilegeGuard(),
    create: createStaffPrivilegeGuard,
    cleanStaffFields,
    assertShopStaffRole,
    PROTECTED_USER_FIELDS,
};
