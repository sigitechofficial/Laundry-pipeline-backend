const assert = require('node:assert/strict');
const guard = require('../utils/staffPrivilegeGuard');

const rows = {
    // actor role: view + edit on feature 1 only
    20: [{ featureId: 1, read: 1, update: 1, create: 0, delete: 0 }],
    21: [{ featureId: 1, read: 1, update: 0, create: 0, delete: 0 }],
    7: [{ featureId: 1, read: 1, update: 1, create: 1, delete: 1 }, { featureId: 2, read: 1 }],
};
const people = {
    1: { id: 1, classifiedAsId: null, roleId: null },
    2: { id: 2, classifiedAsId: 2, roleId: 20 },
    3: { id: 3, classifiedAsId: 2, roleId: 21 },
    4: { id: 4, classifiedAsId: 2, roleId: 7 },
    5: { id: 5, classifiedAsId: 1, roleId: 6 },
    9: { id: 9, classifiedAsId: null, roleId: null },
};
const g = guard.create({
    loadRolePermissions: async (id) => rows[id] || [],
    loadUser: async (id) => people[id] || null,
});
const staff = { isPlatformAdmin: false, roleId: 20 };
const root = { isPlatformAdmin: true, roleId: null };
const denied = (p) => assert.rejects(p, /cannot|more access|only|Only/);

(async () => {
    // fields a body must never set
    const cleaned = guard.cleanStaffFields({ firstName: 'A', classifiedAsId: null, userTypeId: 1, id: 1, password: 'x', roleId: 21 });
    assert.deepEqual(cleaned, { firstName: 'A', roleId: 21 });
    assert.doesNotThrow(() => guard.assertShopStaffRole(8));
    assert.throws(() => guard.assertShopStaffRole(7), /Driver or a Shop manager/);

    // allowed
    await g.assertCanEditAccount(staff, 2, 3, {});
    await g.assertCanEditAccount(staff, 2, 3, { nextRoleId: 20 });
    await g.assertCanEditAccount(staff, 2, 3, { status: false });
    await g.assertCanEditAccount(staff, 2, 2, { nextRoleId: 20 });
    await g.assertCanEditAccount(staff, 2, 5, { status: false });
    await g.assertCanEditAccount(root, 1, 4, { nextRoleId: 7, status: true });
    await g.assertCanSetRolePermissions(staff, 21, [{ id: 1, permissions: { read: true, update: true } }]);
    await g.assertCanSetRolePermissions(staff, 7, [{ id: 2, permissions: { read: true } }]);
    await g.assertCanSetRolePermissions(root, 20, [{ id: 9, permissions: { write: true } }]);

    // refused
    await denied(g.assertCanEditAccount(staff, 2, 2, { nextRoleId: 7 }));
    await denied(g.assertCanEditAccount(staff, 2, 2, { status: true }));
    await denied(g.assertCanEditAccount(staff, 2, 3, { nextRoleId: 7 }));
    await denied(g.assertCanEditAccount(staff, 2, 4, {}));
    await denied(g.assertCanEditAccount(staff, 2, 9, { status: false }));
    await denied(g.assertCanEditAccount(root, 1, 9, {}));
    await denied(g.assertCanAssignRole(staff, 7));
    await denied(g.assertCanSetRolePermissions(staff, 20, []));
    await denied(g.assertCanSetRolePermissions(staff, 21, [{ id: 1, permissions: { delete: true } }]));
    await denied(g.assertCanSetRolePermissions(staff, null, [{ id: 2, permissions: { read: true } }]));

    console.log('staffPrivilegeGuard: all passed');
})().catch((e) => { console.error(e); process.exit(1); });
