const { users, zone, addressDb, bussinessInformation, driverInZones, roles } = require('../../models');
const { staffZonesOf } = require('./staffZoneService');
const checkPermission = require('../../middlewares/checkPermission');
const { UniqueConstraintError, ValidationError: SequelizeValidationError, Op } = require('sequelize');
const bcrypt = require('bcryptjs');
const { ACCOUNT_KIND, assertEmailFree, emailForUpdate } = require('../shared/accountEmail');
const { phoneFormatError } = require('../shared/accountPhone');
const { ValidationError, NotFoundError, ConflictError } = require('../../middlewares/universalErrorHandler');
const {
    CLASSIFIED_AS,
    SYSTEM_ROLES,
    isAgentShopStaffRoleId,
    SYSTEM_ROLE_NAMES,
    isZoneScopedRole,
} = require('../../constants/systemRoles');

async function assertAdminPortalRole(roleId) {
    const numericRoleId = parseInt(roleId, 10);
    if (Number.isNaN(numericRoleId)) {
        throw new ValidationError('roleId must be a valid number');
    }
    if (isAgentShopStaffRoleId(numericRoleId)) {
        throw new ValidationError(
            `${SYSTEM_ROLE_NAMES[numericRoleId]} is an Agent shop employee role and cannot be assigned to Admin employees`
        );
    }
    const roleRecord = await roles.findByPk(numericRoleId, {
        attributes: ['id', 'name', 'status', 'scope'],
    });
    if (!roleRecord || !roleRecord.status) {
        throw new ValidationError('Invalid or inactive role');
    }
    // Prefer Zone Admin / custom admin roles — never shop Driver/Manager (already blocked).
    return roleRecord;
}

async function assertAgentShopStaffRole(roleId) {
    const numericRoleId = parseInt(roleId, 10);
    if (Number.isNaN(numericRoleId)) {
        throw new ValidationError('roleId must be a valid number');
    }
    if (!isAgentShopStaffRoleId(numericRoleId)) {
        throw new ValidationError(
            'A shop employee can only be a Laundry Shop Driver or a Laundry Shop Manager.'
        );
    }
    const roleRecord = await roles.findByPk(numericRoleId, {
        attributes: ['id', 'name', 'status'],
    });
    if (!roleRecord || !roleRecord.status) {
        throw new ValidationError('Invalid or inactive role');
    }
    return roleRecord;
}

/** Zone staff may only give roles that are limited to one zone, never an all-zones role. */
function assertRoleForScopedStaff(roleRecord, scopedZoneId) {
    if (scopedZoneId && !isZoneScopedRole({ roleId: roleRecord.id, scope: roleRecord.scope })) {
        throw new ValidationError('You work in one zone, so you can only give a role that is limited to one zone.');
    }
}

/** Zone Admin (role 7) is the one head of a zone; custom one-zone roles may share it. */
const headsZone = (roleId) => Number(roleId) === SYSTEM_ROLES.ZONE_ADMIN;

/** The chosen zone, checked. A zone can only have one Zone Admin. */
async function usableZone(zoneId, roleId, employeeId = null) {
    const zoneRecord = await zone.findOne({ where: { id: zoneId } });
    if (!zoneRecord) {
        throw new NotFoundError('Zone not found. Please select a valid zone.');
    }
    if (headsZone(roleId) && zoneRecord.zoneAdminId && Number(zoneRecord.zoneAdminId) !== Number(employeeId)) {
        throw new ConflictError('This zone already has a Zone Admin. Choose another zone, or give this person a role limited to one zone.');
    }
    return zoneRecord;
}

class EmployeeManagementService {
    /**
     * Get all admin employees
     * @returns {Object} List of admin employees
     */
    /**
     * @param {{ includeInactive?: boolean }} [opts] includeInactive=true also returns
     *   deactivated staff (status=false) so the directory can filter Active/Inactive
     *   and admins can re-activate someone. Default keeps legacy active-only output
     *   for dropdown consumers. zoneId: only that zone's staff.
     */
    async getAdminEmployees(opts = {}) {
        const where = { classifiedAsId: 2 };
        if (!opts.includeInactive) where.status = true;

        const adminEmployees = await users.findAll({
            where,
            attributes: [
                'id', 'firstName', 'lastName', 'email', 'classifiedAsId', 'roleId',
                'phoneNum', 'countryCode', 'status', 'createdAt', 'updatedAt', 'adminZoneId',
            ],
            include: [{ model: roles, attributes: ['id', 'name', 'scope'], required: false }],
            order: [['createdAt', 'DESC'], ['id', 'DESC']],
        });

        const zones = await staffZonesOf(adminEmployees);
        const list = adminEmployees.map((row) => {
            const { adminZoneId, ...plain } = row.toJSON();
            const oneZone = isZoneScopedRole({ roleId: plain.roleId, scope: plain.role?.scope });
            const own = oneZone ? zones.get(Number(plain.id)) : null;
            return {
                ...plain,
                roleName: plain.role?.name ?? null,
                roleScope: oneZone ? 'zone' : 'platform',
                zoneId: own?.id ?? null,
                zoneName: own?.name ?? null,
            };
        });
        // Zone staff only see the staff of their own zone.
        return {
            adminEmployees: opts.zoneId ? list.filter((e) => e.zoneId === Number(opts.zoneId)) : list,
        };
    }

    /**
     * Add new admin employee (zone admin or other staff)
     * Created employee can log in via the zoneAdminLogin API.
     * @param {Object} employeeData - Employee data
     * @param {number} adminId - Admin ID who is creating the employee
     * @returns {Object} Created employee data
     */
    async addEmployee(employeeData, adminId, scopedZoneId = null) {
        const { firstName, lastName, email, password, phoneNum, roleId } = employeeData;
        const zoneId = scopedZoneId || employeeData.zoneId;

        // Validate required fields
        if (!firstName || !lastName || !email || !password || !roleId) {
            throw new ValidationError('firstName, lastName, email, password and roleId are all required');
        }

        const roleRecord = await assertAdminPortalRole(roleId);
        const zoneScoped = isZoneScopedRole({
            roleId: roleRecord.id,
            scope: roleRecord.scope,
        });

        assertRoleForScopedStaff(roleRecord, scopedZoneId);
        if (zoneScoped && !zoneId) {
            throw new ValidationError('Choose the zone this person works in. This role is limited to one zone.');
        }

        // Check email is not already taken anywhere in the system (deleted accounts included:
        // the unique index still holds their address)
        await assertEmailFree(users, email, ACCOUNT_KIND.STAFF);

        // Zone is only assigned to zone-scoped staff.
        const assignZoneId = zoneScoped ? Number(zoneId) : null;
        if (assignZoneId) await usableZone(assignZoneId, roleId);

        // Hash password
        const hashedPassword = await bcrypt.hash(password, 10);

        // Create the employee — only pass valid users-table fields
        let user;
        try {
            user = await users.create({
                firstName,
                lastName,
                email,
                password: hashedPassword,
                phoneNum: phoneNum || null,
                roleId,
                classifiedAsId: CLASSIFIED_AS.ADMIN_EMPLOYEE,
                status: true,
                verifiedAt: new Date(),
                employeeOff: adminId,
                adminZoneId: headsZone(roleId) ? null : assignZoneId
            });
        } catch (dbError) {
            if (dbError instanceof UniqueConstraintError) {
                throw new ConflictError('An account with this email already exists. Please use a different email.');
            }
            if (dbError instanceof SequelizeValidationError) {
                const messages = dbError.errors.map(e => e.message).join(', ');
                throw new ValidationError(`Invalid data: ${messages}`);
            }
            throw dbError;
        }

        // Only the Zone Admin role heads the zone itself
        if (assignZoneId && headsZone(roleId)) {
            await zone.update(
                { zoneAdminId: user.id },
                { where: { id: assignZoneId } }
            );
        }

        return {
            id: user.id,
            firstName: user.firstName,
            lastName: user.lastName,
            email: user.email,
            phoneNum: user.phoneNum,
            roleId: user.roleId,
            classifiedAsId: user.classifiedAsId,
            zoneId: assignZoneId || null
        };
    }

    /**
     * Update employee details
     * @param {Object} updateData - Employee update data
     * @returns {Object} Update result
     */
    async updateEmployee(updateData, scopedZoneId = null) {
        try {
            const { updatePassword, employeeId, ...updateFields } = updateData;

            if (!employeeId) {
                throw new ValidationError('Employee ID is required');
            }

            const existing = await users.findOne({
                where: {
                    id: employeeId,
                    classifiedAsId: CLASSIFIED_AS.ADMIN_EMPLOYEE,
                },
            });
            if (!existing) {
                throw new NotFoundError('Admin employee not found');
            }

            updateFields.email = await emailForUpdate(users, existing, updateFields.email, ACCOUNT_KIND.STAFF);

            if (updateFields.roleId !== undefined && updateFields.roleId !== null) {
                assertRoleForScopedStaff(await assertAdminPortalRole(updateFields.roleId), scopedZoneId);
            }

            const nextRoleId = updateFields.roleId ?? existing.roleId;
            const nextRole = await roles.findByPk(nextRoleId, {
                attributes: ['id', 'name', 'status', 'scope'],
            });
            const zoneScoped = isZoneScopedRole({
                roleId: nextRole?.id,
                scope: nextRole?.scope,
            });
            const current = (await staffZonesOf([existing])).get(Number(existing.id)) || null;
            const nextZoneId = zoneScoped
                ? Number(scopedZoneId || updateFields.zoneId || current?.id) || null
                : null;
            delete updateFields.zoneId;
            if (zoneScoped && !nextZoneId) {
                throw new ValidationError('Choose the zone this person works in. This role is limited to one zone.');
            }
            if (nextZoneId) await usableZone(nextZoneId, nextRoleId, employeeId);

            const headOf = nextZoneId && headsZone(nextRoleId) ? nextZoneId : null;
            updateFields.adminZoneId = headOf ? null : nextZoneId;
            // Free any zone this person no longer heads, so another Zone Admin can take it.
            await zone.update(
                { zoneAdminId: null },
                { where: { zoneAdminId: employeeId, ...(headOf ? { id: { [Op.ne]: headOf } } : {}) } }
            );
            if (headOf) await zone.update({ zoneAdminId: employeeId }, { where: { id: headOf } });

            // Update password if provided
            if (updatePassword) {
                updateFields.password = await bcrypt.hash(updatePassword, 10);
            }

            // Never allow flipping employee kind via update
            delete updateFields.classifiedAsId;

            const result = await users.update(updateFields, {
                where: {
                    id: employeeId,
                    classifiedAsId: CLASSIFIED_AS.ADMIN_EMPLOYEE,
                }
            });
            // The new role or zone applies from the next click, not after a minute.
            checkPermission.clearCaches();

            return result;
        } catch (error) {
            if (error instanceof ValidationError || error instanceof NotFoundError || error instanceof ConflictError) {
                throw error;
            }
            throw new Error(`Update employee error: ${error.message}`);
        }
    }

    /**
     * Change employee status
     * @param {number} employeeId - Employee ID
     * @param {boolean} status - New status
     * @returns {Object} Update result
     */
    async changeEmployeeStatus(employeeId, status) {
        const result = await users.update(
            { status },
            {
                where: { id: employeeId }
            }
        );

        return result;
    }

    /**
     * Get specific admin employee details
     * @param {number} employeeId - Employee ID
     * @returns {Object} Admin employee detail
     */
    async getAdminEmployeeDetail(employeeId) {
        if (!employeeId) {
            throw new ValidationError('Employee ID is required');
        }

        const employee = await users.findOne({
            where: {
                id: employeeId,
                classifiedAsId: 2
            },
            attributes: ['id', 'firstName', 'lastName', 'email', 'classifiedAsId', 'roleId', 'phoneNum', 'countryCode', 'status'],
            include: [
                {
                    model: roles,
                    attributes: ['id', 'name']
                }
            ]
        });

        if (!employee) {
            throw new NotFoundError('Admin employee not found');
        }

        return { employee };
    }

    /**
     * Update admin employee details
     * @param {Object} updateData - Employee update data
     * @returns {Object} Updated admin employee
     */
    async updateAdminEmployee(updateData) {
        const { updatePassword, employeeId, ...updateFields } = updateData;
        // Role, zone and account kind change only through updateEmployee, which checks them.
        for (const key of ['roleId', 'classifiedAsId', 'adminZoneId']) delete updateFields[key];

        if (!employeeId) {
            throw new ValidationError('Employee ID is required');
        }

        const employee = await users.findOne({
            where: {
                id: employeeId,
                classifiedAsId: 2
            }
        });

        if (!employee) {
            throw new NotFoundError('Admin employee not found');
        }

        updateFields.email = await emailForUpdate(users, employee, updateFields.email, ACCOUNT_KIND.STAFF);

        if (updatePassword && updatePassword.trim() !== '') {
            updateFields.password = await bcrypt.hash(updatePassword, 10);
        }

        await users.update(updateFields, {
            where: {
                id: employeeId,
                classifiedAsId: 2
            }
        });

        const updatedEmployee = await users.findOne({
            where: {
                id: employeeId,
                classifiedAsId: 2
            },
            attributes: ['id', 'firstName', 'lastName', 'email', 'classifiedAsId', 'roleId', 'phoneNum', 'countryCode', 'status']
        });

        return { employee: updatedEmployee };
    }

    /**
     * Soft delete admin employee
     * @param {number} employeeId - Employee ID
     * @returns {Object} Deletion result
     */
    async deleteAdminEmployee(employeeId) {
        if (!employeeId) {
            throw new ValidationError('Employee ID is required');
        }

        const employee = await users.findOne({
            where: {
                id: employeeId,
                classifiedAsId: 2
            }
        });

        if (!employee) {
            throw new NotFoundError('Admin employee not found');
        }

        const result = await users.destroy({
            where: {
                id: employeeId,
                classifiedAsId: 2
            }
        });

        if (result === 0) {
            throw new NotFoundError('Admin employee not found or already deleted');
        }

        return {
            message: 'Admin employee deleted successfully',
            employeeId
        };
    }

    /**
     * Add new agent employee
     * @param {Object} employeeData - Employee data
     * @param {string} profileImg - Profile image path
     * @param {number} agentId - Agent ID who is creating the employee
     * @returns {Object} Created employee data
     */
    async addAgentEmployee(employeeData, profileImg, agentId) {
        // The admin form picks a shop from the shop list, whose ids are
        // bussinessInformation ids; employees hang off the shop OWNER's user id
        // (users.employeeOff). Resolve the owner from the shop when it is given.
        let shopUserId = Number(agentId);
        const shopBusinessId = Number(employeeData.shopBusinessId);
        if (Number.isFinite(shopBusinessId) && shopBusinessId > 0) {
            const shopRow = await bussinessInformation.findByPk(shopBusinessId, {
                attributes: ['id', 'agentId'],
            });
            if (!shopRow || !shopRow.agentId) {
                throw new NotFoundError('This shop was not found. Please refresh and choose the shop again.');
            }
            shopUserId = Number(shopRow.agentId);
        }
        if (!Number.isFinite(shopUserId) || shopUserId <= 0) {
            throw new ValidationError('Please choose the shop this employee works for.');
        }

        const firstName = String(employeeData.firstName ?? '').trim();
        const lastName = String(employeeData.lastName ?? '').trim();
        const email = String(employeeData.email ?? '').trim();
        const password = String(employeeData.password ?? '');
        const phoneNum = String(employeeData.phoneNum ?? '').trim();
        if (!firstName || !lastName) {
            throw new ValidationError('First name and last name are required.');
        }
        if (!email) throw new ValidationError('Email is required.');
        if (password.length < 6) {
            throw new ValidationError('Password must be at least 6 characters.');
        }
        if (phoneNum) {
            const problem = phoneFormatError(phoneNum, employeeData.countryCode);
            if (problem) throw new ValidationError(problem);
        }

        const roleRecord = await assertAgentShopStaffRole(employeeData.roleId);
        const roleId = Number(roleRecord?.id ?? employeeData.roleId);
        const isDriver = roleId === SYSTEM_ROLES.LAUNDRY_SHOP_DRIVER;

        // The shop must be a real shop owner account with a shop address. A
        // driver also needs the shop's zone, or they would never see a job.
        const shopOwner = await users.findOne({
            where: { id: shopUserId },
            attributes: ['id', 'classifiedAsId', 'status'],
        });
        if (!shopOwner || Number(shopOwner.classifiedAsId) === CLASSIFIED_AS.LAUNDRY_SHOP_EMPLOYEE) {
            throw new NotFoundError('This shop was not found. Please refresh and choose the shop again.');
        }
        const shopAddress = await addressDb.findOne({
            where: { userId: shopUserId, addressType: 'LaundaryShopAddress' },
        });
        if (!shopAddress) {
            throw new ValidationError('This shop has no shop address yet. Add the shop address before adding employees.');
        }
        if (isDriver && shopAddress.zoneId == null) {
            throw new ValidationError('This shop is not in a zone yet. Set the shop\'s zone before adding a driver.');
        }

        // Any other holder of the address (any account type, deleted included)
        // is a clear 409, never a 500 (services/shared/accountEmail.js).
        await assertEmailFree(users, email, ACCOUNT_KIND.SHOP_STAFF);

        const t = await users.sequelize.transaction();
        try {
            const user = await users.create(
                {
                    firstName,
                    lastName,
                    email,
                    password: await bcrypt.hash(password, 10),
                    phoneNum: phoneNum || null,
                    countryCode: employeeData.countryCode || null,
                    roleId,
                    status: true,
                    classifiedAsId: CLASSIFIED_AS.LAUNDRY_SHOP_EMPLOYEE,
                    image: profileImg,
                    verifiedAt: Date.now(),
                    employeeOff: shopUserId,
                    createdVia: 'admin',
                    createdByUserId: Number(employeeData.createdByUserId) || null,
                    ...(isDriver ? { driverType: 'laundary Shop Driver' } : {}),
                },
                { transaction: t }
            );

            if (isDriver) {
                const businessInfo = await bussinessInformation.findOne({
                    where: { agentId: shopUserId },
                    transaction: t,
                });
                await driverInZones.create(
                    {
                        driverId: user.id,
                        zoneId: shopAddress.zoneId,
                        laundaryShopId: businessInfo ? businessInfo.id : null,
                        countryId: shopAddress.countryId,
                        cityId: shopAddress.cityId,
                    },
                    { transaction: t }
                );
            }

            await t.commit();
            const plain = user.toJSON ? user.toJSON() : { ...user };
            delete plain.password;
            return plain;
        } catch (error) {
            await t.rollback();
            if (error instanceof UniqueConstraintError) {
                throw new ConflictError('An account with this email already exists. Please use a different email.');
            }
            throw error;
        }
    }

    /**
     * Update agent employee details
     * @param {Object} updateData - Employee update data
     * @param {string} profileImg - Profile image path
     * @returns {Object} Update result
     */
    async updateAgentEmployee(updateData, profileImg) {
        try {
            const { updatePassword, employeeId, ...updateFields } = updateData;

            // Validate employeeId
            if (!employeeId) {
                throw new ValidationError('Employee ID is required');
            }

            // Check if employee exists and is an agent employee
            const employee = await users.findOne({
                where: {
                    id: employeeId,
                    classifiedAsId: 1
                }
            });

            if (!employee) {
                throw new NotFoundError('Agent employee not found');
            }

            updateFields.email = await emailForUpdate(users, employee, updateFields.email, ACCOUNT_KIND.SHOP_STAFF);

            // Update password if provided
            if (updatePassword && updatePassword.trim() !== '') {
                updateFields.password = await bcrypt.hash(updatePassword, 10);
            }

            // Update profile image if provided
            if (profileImg) {
                updateFields.image = profileImg;
            }

            const result = await users.update(updateFields, {
                where: { id: employeeId },
            });

            return result;
        } catch (error) {
            if (error instanceof ValidationError || error instanceof NotFoundError || error instanceof ConflictError) {
                throw error;
            }
            throw new Error(`Update agent employee error: ${error.message}`);
        }
    }

    /**
     * Change agent employee status
     * @param {number} employeeId - Employee ID
     * @param {boolean} status - New status
     * @returns {Object} Update result
     */
    async changeAgentEmployeeStatus(employeeId, status) {
        try {
            // Validate employeeId
            if (!employeeId) {
                throw new ValidationError('Employee ID is required');
            }

            // Check if employee exists and is an agent employee
            const employee = await users.findOne({
                where: {
                    id: employeeId,
                    classifiedAsId: 1
                }
            });

            if (!employee) {
                throw new NotFoundError('Agent employee not found');
            }

            const result = await users.update(
                { status },
                {
                    where: { id: employeeId }
                }
            );

            return result;
        } catch (error) {
            if (error instanceof ValidationError || error instanceof NotFoundError) {
                throw error;
            }
            throw new Error(`Change agent employee status error: ${error.message}`);
        }
    }

    /**
     * Get all agent employees
     * @param {number} agentId - Agent ID
     * @returns {Object} List of agent employees
     */
    async getAllAgentEmployees(agentId) {
        try {
            // Validate agentId
            if (!agentId) {
                throw new ValidationError('Agent ID is required');
            }

            const agentEmployee = await users.findAll({
                where: {
                    classifiedAsId: 1,
                    employeeOff: agentId
                },
                attributes: ["id", "firstName", "lastName", "email", "status", "phoneNum", 'image', 'roleId', 'employeeOff'],
                include: [
                    {
                        model: roles,
                        attributes: ["id", "name"],
                    },
                ],
            });

            return { agentEmployee };
        } catch (error) {
            if (error instanceof ValidationError || error instanceof NotFoundError) {
                throw error;
            }
            throw new Error(`Get all agent employees error: ${error.message}`);
        }
    }

    /**
     * Soft delete agent employee
     * @param {number} employeeId - Employee ID
     * @returns {Object} Deletion result
     */
    async deleteAgentEmployee(employeeId) {
        try {
            // Validate employeeId
            if (!employeeId) {
                throw new ValidationError('Employee ID is required');
            }

            // Check if employee exists and is an agent employee
            const employee = await users.findOne({
                where: {
                    id: employeeId,
                    classifiedAsId: 1
                }
            });

            if (!employee) {
                throw new NotFoundError('Agent employee not found');
            }

            // Soft delete the employee (sets deletedAt timestamp if paranoid is enabled)
            const result = await users.destroy({
                where: { id: employeeId }
            });

            if (result === 0) {
                throw new NotFoundError('Agent employee not found or already deleted');
            }

            return {
                message: 'Agent employee deleted successfully',
                employeeId
            };
        } catch (error) {
            if (error instanceof ValidationError || error instanceof NotFoundError) {
                throw error;
            }
            throw new Error(`Delete agent employee error: ${error.message}`);
        }
    }
}

module.exports = new EmployeeManagementService();
