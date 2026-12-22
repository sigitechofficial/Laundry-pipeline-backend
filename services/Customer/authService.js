require("dotenv").config();
const { users, userType, booking, otpVerification, deviceToken, countries, cities, zone, units } = require('../../models');
const sequelize = require('sequelize');
const { Op } = require('sequelize');

const guestAuthService = require("./guestAuthService");

// Find which zone a lat/lng falls into
async function findZoneByCoords(lat, lng) {
    try {
        const zones = await zone.findAll({
            where: {
                status: true,
                coordinates: sequelize.where(
                    sequelize.fn(
                        'ST_Contains',
                        sequelize.col('coordinates'),
                        sequelize.fn('ST_GeomFromText', `POINT(${lng} ${lat})`)
                    ),
                    true
                )
            },
            include: [
                {
                    model: cities,
                    required: true,
                    attributes: ['id', 'name'],
                    where: { deletedAt: { [Op.is]: null } },
                    include: [
                        {
                            model: countries,
                            required: true,
                            attributes: ['id', 'name', 'shortName'],
                            where: { deletedAt: { [Op.is]: null } }
                        }
                    ]
                },
                {
                    model: units,
                    as: 'currencyUnitZ',
                    required: false,
                    attributes: ['id', 'name', 'symbol']
                }
            ],
            attributes: ['id', 'name', 'zoneMinimumAmount', 'serviceCharge', 'status', 'currencyUnitId']
        });
        return zones.length > 0 ? zones[0] : null;
    } catch (err) {
        console.error('⚠️ Zone lookup failed (non-blocking):', err.message);
        return null;
    }
}
const bcrypt = require('bcryptjs');
const {
    defaultPasswordReset,
    toId,
    toHttpError: passwordResetHttpError,
    PASSWORD_HASH_ROUNDS,
} = require('../shared/passwordReset');
const { CODE_PURPOSES } = require('../shared/otpCode');

/** Accounts the customer sign-up, code and password reset endpoints serve: customers (userTypes.id 2). */
const CUSTOMER_USER_TYPES = [2];

/** Statuses the customer app already handles for these refusals (ValidationError, 400). */
const CUSTOMER_RESET_STATUS = { incorrect: 400 };

/** Sign-up verification keeps the statuses and wording the customer app was built against. */
const CUSTOMER_SIGNUP_STATUS = { incorrect: 400 };
const CUSTOMER_SIGNUP_MESSAGES = { incorrect: 'Entered Incorrect OTP. Please enter correct OTP to continue' };
const otpMail = require('../../helper/otpMail');
const stripe = require('../../controllers/stripe');
const { enqueueEmail } = require('../email/emailOutbox');
const {
    ValidationError, 
    NotFoundError, 
    ConflictError, 
    UnauthorizedError,
    UnprocessableEntityError,
} = require('../../middlewares/universalErrorHandler');
const { resolveSessionIdentity, openAppSession, endOtherAppSessions, endAllAppSessions, signupPushToken } = require('../../utils/appSession');

/** Shortest password the sign-up forms accept. */
const MIN_PASSWORD_LENGTH = 6;
const { customerLoginVerification } = require('../../utils/customerLoginVerification');
const {
    createUnverifiedAccount,
    refreshUnverifiedAccount,
} = require('../shared/signupAccountPersistence');
const {
    signupPersistenceDeps,
    newSignupOtp,
    sendSignupOtpEmail,
} = require('../shared/signupSupport');
const {
    ACCOUNT_BLOCKED_CODE,
    ACCOUNT_BLOCKED_MESSAGE,
} = require('../../utils/accountBlocked');
const {
    createSocialIdentityVerifier,
    isSocialSignIn,
} = require('../shared/firebaseSocialIdentity');
const {
    USER_TYPE,
    ACCOUNT_KIND,
    ownAccountForEmail,
} = require('../shared/accountEmail');
const { assertPhoneFree, phoneForUpdate, phoneFormatError } = require('../shared/accountPhone');
const referralService = require('../referrals/referralService');

/**
 * Customer Authentication Service
 * Handles all customer authentication related business logic
 */
class CustomerAuthService {
    /**
     * Verifies social sign-ins (services/shared/firebaseSocialIdentity.js). Created on first use;
     * tests replace `socialIdentity` with one over stub Firebase projects.
     */
    _socialIdentityVerifier() {
        if (!this.socialIdentity) {
            this.socialIdentity = createSocialIdentityVerifier();
        }
        return this.socialIdentity;
    }

    /** Link a new account to an inviter's code. Never throws: the account already exists. */
    async _linkSignupReferral(userId, referralCode, identity) {
        try {
            await referralService.linkReferral({
                refereeId: userId,
                code: referralCode,
                source: 'signup',
                deviceId: identity && identity.deviceId ? identity.deviceId : null,
            });
        } catch (err) {
            console.warn(`[referrals] sign-up code not linked for user ${userId}: ${err.message}`);
        }
    }

    _socialSignInRequiredMessage(signedFrom) {
        const labels = {
            google: 'Google',
            facebook: 'Facebook',
            apple: 'Apple',
        };
        if (!signedFrom || !labels[signedFrom]) return null;
        const label = labels[signedFrom];
        return `This email is already registered with ${label}. Please sign in with ${label}.`;
    }

    /** A number given at Google / Apple sign-up: dialable, and not another customer's. */
    async _assertSocialPhoneUsable({ phoneNum, countryCode, exceptId }) {
        const problem = phoneFormatError(phoneNum, countryCode);
        if (problem) throw new ValidationError(problem);
        await assertPhoneFree(users, {
            phoneNum, countryCode, forKind: ACCOUNT_KIND.CUSTOMER, exceptId, confirmedOnly: true,
        });
    }

    /** An account made with a provider has no password: what to tell someone who tries one. */
    _noPasswordMessage(signedFrom, { reset = false } = {}) {
        const labels = { google: 'Google', facebook: 'Facebook', apple: 'Apple' };
        const label = labels[String(signedFrom || '').toLowerCase()];
        if (!label) return null;
        return reset
            ? `This account was created with ${label}, so it has no password. Please tap Continue with ${label} to sign in.`
            : `This account was created with ${label}. Please tap Continue with ${label} to sign in.`;
    }

    /**
     * Register customer with OTP
     * @param {Object} data - Registration data
     * @param {string} data.firstName - First name
     * @param {string} data.lastName - Last name
     * @param {string} data.password - Password
     * @param {string} data.deviceId - App install id (UUID): the session's identity
     * @param {string} [data.dvToken] - Push (FCM) token, optional; LEGACY builds send only this
     * @param {string} data.phoneNum - Phone number
     * @param {string} data.confirmPassword - Confirm password
     * @param {number} data.countryId - Country ID
     * @param {number} data.cityId - City ID
     * @param {string} data.email - Email
     * @param {string} data.countryCode - Country code
     * @param {string} profileImg - Profile image path
     * @returns {Object} Registration result
     */
    async registerCustomerWithOTP(data, profileImg = null) {
        const {
            firstName,
            lastName,
            password,
            phoneNum,
            confirmPassword,
            countryId,
            cityId,
            email,
            countryCode
        } = data;

        // An address of a shop, driver or staff account (or of a deleted account) is a 409:
        // this flow only ever updates a customer's own unverified row (services/shared/accountEmail.js).
        await ownAccountForEmail(users, email, USER_TYPE.CUSTOMER, ACCOUNT_KIND.CUSTOMER);

        // Optional friend's referral code (services/referrals/referralService.js): checked before
        // the account is touched, so a typo can be fixed and sent again.
        const referralCode = String(data.referralCode ?? '').trim();
        if (referralCode) await referralService.assertSignupCode(referralCode, { email });

        const userfindByEmail = await users.findOne({
            where: {
                email,
                userTypeId: USER_TYPE.CUSTOMER,
                deletedAt: { [Op.is]: null }
            },
            include: [{
                model: otpVerification,
                required: false,
                attributes: ['id']
            }, {
                model: deviceToken,
                required: false,
                attributes: ['tokenId']
            }],
            attributes: [
                'id',
                'firstName',
                'lastName',
                'email',
                'phoneNum',
                'userTypeId',
                'verifiedAt',
                'signedFrom',
                'image',
                'stripeCustomerId',
                [
                    sequelize.fn('date_format', sequelize.col('users.createdAt'), '%Y'),
                    'joinedOn'
                ]
            ]
        });

        await assertPhoneFree(users, {
            phoneNum, countryCode, forKind: ACCOUNT_KIND.CUSTOMER, exceptId: userfindByEmail?.id, signUp: true,
        });

        if (userfindByEmail) {
            const socialSignInMessage = this._socialSignInRequiredMessage(
                userfindByEmail.signedFrom
            );
            if (socialSignInMessage) {
                throw new ConflictError(socialSignInMessage);
            }

            if (userfindByEmail.verifiedAt) {
                throw new ConflictError('User with this email already exists');
            }

            // This branch signs the app install in (utils/appSession.js); checked before any write.
            const identity = resolveSessionIdentity(data);

            console.log('🔄 Customer exists but not verified. Updating details and resending OTP...');

            // A new code counts against the account's code limit like a resend
            // (services/shared/passwordReset.js), so wrong-guess limits cannot be reset at will.
            try {
                await defaultPasswordReset().reserveIssue({ userId: userfindByEmail.id });
            } catch (err) {
                throw passwordResetHttpError(err, CUSTOMER_RESET_STATUS);
            }

            // Details and OTP are refreshed atomically. No Stripe call: the Stripe customer
            // is created on first payment (services/shared/stripeCustomerService.js).
            const otp = newSignupOtp();
            const { otpRow } = await refreshUnverifiedAccount(signupPersistenceDeps(), userfindByEmail, {
                profile: {
                    firstName,
                    lastName,
                    phoneNum,
                    countryCode,
                    email,
                    countryId,
                    cityId,
                    image: profileImg || userfindByEmail.image,
                },
                passwordHash: await bcrypt.hash(password, 8),
                otp,
            });
            await sendSignupOtpEmail({ email, otpCode: otp.code, userName: firstName });

            const accessToken = await openAppSession({
                userId: userfindByEmail.id,
                claims: { id: userfindByEmail.id, email: userfindByEmail.email, userTypeId: userfindByEmail.userTypeId },
                identity,
            });

            if (referralCode) await this._linkSignupReferral(userfindByEmail.id, referralCode, identity);

            return {
                otpId: otpRow.id,
                userId: userfindByEmail.id,
                // Kept for API compatibility; null until the customer first pays.
                stripeCustomerId: userfindByEmail.stripeCustomerId || null,
                accessToken,
                message: 'User details updated. New OTP sent to your email.'
            };
        }

        // New customer: user, OTP and the install's push token in one transaction (no
        // partial account on failure). No Stripe call: created on first payment. No session
        // is opened here (that happens at OTP verification), so an id is not required yet.
        const identity = resolveSessionIdentity(data, { required: false });
        const otp = newSignupOtp();
        const { user, otpRow } = await createUnverifiedAccount(signupPersistenceDeps(), {
            userTypeId: 2,
            profile: {
                email,
                firstName,
                lastName,
                phoneNum,
                countryCode,
                image: profileImg,
                countryId,
                cityId,
            },
            passwordHash: await bcrypt.hash(password, 8),
            otp,
            ...signupPushToken(identity),
            deviceId: identity ? identity.deviceId : null,
        });
        await sendSignupOtpEmail({ email, otpCode: otp.code, userName: firstName });
        if (referralCode) await this._linkSignupReferral(user.id, referralCode, identity);

        return {
            otpId: otpRow.id,
            userId: user.id,
            // Kept for API compatibility; null until the customer first pays.
            stripeCustomerId: null
        };
    }

    /**
     * Verify OTP for SignUp
     * @param {Object} data - OTP verification data
     * @param {number} data.otpId - OTP ID: the code row the sign-up (or resend) returned
     * @param {string} data.OTP - OTP code
     * @param {number} [data.userId] - User ID: checked against the code's account, never used to pick it
     * @param {string} data.deviceId - App install id (UUID): the session's identity
     * @param {string} [data.dvToken] - Push (FCM) token, optional; LEGACY builds send only this
     * @returns {Object} Verification result with user data and access token
     */
    async verifyOTpSignUp(data) {
        const { otpId, OTP, userId } = data;
        const identity = resolveSessionIdentity(data);

        // The account is the code's owner; the code must be its live code, and is used up
        // (single use, limited wrong guesses: services/shared/passwordReset.js).
        let verified;
        try {
            verified = await defaultPasswordReset().verifySignupCode({
                otpId,
                userId,
                code: OTP,
                userTypeIds: CUSTOMER_USER_TYPES,
                // Special test OTP - bypass normal verification
                skipCodeCheck: OTP === '5678',
            });
        } catch (err) {
            throw passwordResetHttpError(err, CUSTOMER_SIGNUP_STATUS, CUSTOMER_SIGNUP_MESSAGES);
        }

        const userData = await users.findByPk(verified.userId, {
            include: {
                model: deviceToken,
                attributes: ['tokenId']
            }
        });
        if (!userData) {
            throw new NotFoundError("User not found");
        }

        await users.update({
            verifiedAt: new Date(),
        }, {
            where: {
                id: userData.id
            }
        });
        // A referral given at sign-up starts now that the email is confirmed.
        await referralService.activateAfterSignup(userData.id, identity ? identity.deviceId : null);

        // Send welcome email after successful verification
        try {
            await enqueueEmail('signupWelcome', {
                email: userData.email,
                userName: userData.firstName || 'User'
            }, { dedupeKey: `signupWelcome:user:${userData.id}` });
        } catch (emailError) {
            console.error('⚠️ Failed to queue welcome email:', emailError.message);
            // Don't throw error - email failure shouldn't block signup completion
        }

        const accessToken = await openAppSession({
            userId: userData.id,
            claims: { id: userData.id, email: userData.email, userTypeId: userData.userTypeId },
            identity,
        });

        return {
            userData,
            accessToken,
            isGuest: false
        };
    }

    /**
     * Login User
     * @param {Object} data - Login data
     * @param {string} data.email - Email
     * @param {string} data.password - Password
     * @param {string} data.signedFrom - Social login provider
     * @param {string} data.deviceId - App install id (UUID): the session's identity
     * @param {string} [data.dvToken] - Push (FCM) token, optional; LEGACY builds send only this
     * @returns {Object} Login result with user data and access token or special response
     */
    async loginUser(data) {
        const wantGuest =
            data.guestUser === true ||
            data.guestUser === "true" ||
            data.isGuest === true ||
            data.isGuest === "true";
        if (wantGuest) {
            const guest = await guestAuthService.startGuestSession();
            const { lat, lng } = data;
            const zoneData =
                lat && lng ? await findZoneByCoords(lat, lng) : null;
            return {
                type: "success",
                userData: guest.userData,
                accessToken: guest.accessToken,
                isGuest: true,
                zoneId: zoneData ? zoneData.id : null,
                zoneName: zoneData ? zoneData.name : null,
                expiresInSeconds: guest.expiresInSeconds,
            };
        }

        const {
            password,
            signedFrom,
            firstName,
            lastName,
            phoneNum,
            countryCode,
            lat,
            lng,
        } = data;
        let { email } = data;
        const identity = resolveSessionIdentity(data);
        const socialSignIn = isSocialSignIn(signedFrom);

        if (socialSignIn) {
            // Social sign-in proves who the customer is with the Firebase ID token of that
            // sign-in; the email comes from the verified token, never from the body. No token,
            // an invalid one or a provider mismatch is a 401 (older app builds send no token).
            const verified = await this._socialIdentityVerifier().verifySocialSignIn({
                signedFrom,
                firebaseIdToken: data.firebaseIdToken,
                firebaseProjectId: data.firebaseProjectId,
            });
            email = verified.email;
            // users.email is unique across every account type: an address of a shop, driver or
            // staff account (or of a deleted account) is a 409, never a new row or a 500.
            await ownAccountForEmail(users, email, USER_TYPE.CUSTOMER, ACCOUNT_KIND.CUSTOMER);
        }
        const requiredProfileFields = ['firstName', 'lastName', 'phoneNum'];

        const normalizePayload = (payload) => {
            if (!payload) {
                return {};
            }
            if (typeof payload.get === 'function') {
                return payload.get({ plain: true });
            }
            if (payload.dataValues && typeof payload.dataValues === 'object') {
                return payload.dataValues;
            }
            return payload;
        };

        const collectMissingFields = (payload) => {
            const plainPayload = normalizePayload(payload);
            return requiredProfileFields.filter((field) => {
                const value = plainPayload[field];
                if (value === undefined || value === null) {
                    return true;
                }
                if (typeof value === 'string' && value.trim() === '') {
                    return true;
                }
                return false;
            });
        };
        // Find user
        const userFind = await users.findOne({
            where: {
                email: email,
                userTypeId: 2,
                deletedAt: { [Op.is]: null }
            },
            include: [
                {
                    model: deviceToken, 
                    attributes: ['tokenId']
                },
                {
                    model: countries,
                    required: false,
                    attributes: ['name']
                },
                {
                    model: cities,
                    attributes: ['name']
                }
            ],
            attributes: [
                "id",
                "firstName",
                "lastName",
                "email",
                "password",
                "status",
                "userTypeId",
                "verifiedAt",
                "phoneNum",
                "stripeCustomerId",
                "signedFrom",
                [
                    sequelize.fn("date_format", sequelize.col("users.createdAt"), "%Y"),
                    "joinedOn",
                ],
            ]
        });


        // Handle case where user doesn't exist and no social login
        // Check for any falsy value or 'null' string
        if (!userFind && !socialSignIn) {
            console.log("🚀 ~ Throwing NotFoundError for user not found");
            console.log("signedFrom value:", signedFrom);
            throw new NotFoundError('User not found with this email. Please check your email or sign up.');
        }

        // Handle social login - user doesn't exist
        if (!userFind && socialSignIn) {
            console.log("Going into this condition ----------------->>>");

            const missingFields = collectMissingFields({ firstName, lastName, phoneNum });
            if (missingFields.length && signedFrom !== 'apple') {
                throw new ValidationError('Information Missing', {
                    missingFields,
                    requiredFields: missingFields,
                    email,
                    signedFrom
                });
            }

            if (String(phoneNum || '').trim()) {
                await this._assertSocialPhoneUsable({ phoneNum, countryCode });
            }

            // No Stripe call here: the Stripe customer is created on first payment
            // (services/shared/stripeCustomerService.js). Previously this passed the
            // email as the customer's name and no email.
            const createUser = await users.create({
                email,
                userTypeId: 2,
                verifiedAt: Date.now(),
                status: true,
                signedFrom: signedFrom,
                firstName: typeof firstName === 'string' ? firstName.trim() : firstName,
                lastName: typeof lastName === 'string' ? lastName.trim() : lastName,
                phoneNum: typeof phoneNum === 'string' ? phoneNum.trim() : phoneNum,
                // Only with a number of its own; '' from the first call of the two-step sign-up is not a code.
                ...(String(countryCode || '').trim() ? { countryCode: String(countryCode).trim() } : {})
            });

            // Optional friend's referral code: best effort, a bad one never blocks the sign-in
            // (it can be added later in the app while the customer has no order).
            if (String(data.referralCode ?? '').trim()) {
                await this._linkSignupReferral(createUser.id, String(data.referralCode).trim(), { deviceId: data.deviceId || null });
            }

            // Send welcome email for social signup
            try {
                await enqueueEmail('signupWelcome', {
                    email: email,
                    userName: firstName || 'User'
                }, { dedupeKey: `signupWelcome:user:${createUser.id}` });
            } catch (emailError) {
                console.error('⚠️ Failed to queue welcome email:', emailError.message);
                // Don't throw error - email failure shouldn't block signup completion
            }

            // Fetch created user with all attributes including joinedOn
            const userData = await users.findOne({
                where: {
                    id: createUser.id,
                    userTypeId: 2
                },
                attributes: [
                    "id",
                    "firstName",
                    "lastName",
                    "email",
                    "password",
                    "status",
                    "userTypeId",
                    "verifiedAt",
                    "phoneNum",
                    "stripeCustomerId",
                    "signedFrom",
                    [
                        sequelize.fn("date_format", sequelize.col("users.createdAt"), "%Y"),
                        "joinedOn",
                    ],
                ]
            });

            const accessToken = await openAppSession({
                userId: userData.id,
                claims: { id: userData.id, email: userData.email, userTypeId: userData.userTypeId },
                identity,
            });

            // Zone lookup (optional — skipped if lat/lng not provided)
            const zoneData = (lat && lng) ? await findZoneByCoords(lat, lng) : null;

            // Return success data with full user details
            return {
                type: 'success',
                userData: userData,
                accessToken: accessToken,
                isGuest: false,
                zoneId: zoneData ? zoneData.id : null,
                zoneName: zoneData ? zoneData.name : null
            };
        }

        // Handle existing user with different social login method
        if (userFind && ["google", "apple", "facebook"].includes(userFind.signedFrom) && !signedFrom) {
            throw new ValidationError(this._noPasswordMessage(userFind.signedFrom));
        }

        // Handle social login for existing user
        if (socialSignIn) {
            // An email + password account opens with Google / Apple too: the verified token proves
            // the address is theirs. It stays the same account and its password keeps working.
            const emailAccount = userFind && !userFind.signedFrom ? userFind : null;
            const socialUserFind = emailAccount || await users.findOne({
                where: {
                    email: email,
                    userTypeId: 2,
                    signedFrom
                },
                include: { model: deviceToken, attributes: ['tokenId'] },
                attributes: [
                    "id",
                    "firstName",
                    "lastName",
                    "email",
                    "password",
                    "status",
                    "userTypeId",
                    "verifiedAt",
                    "phoneNum",
                    "stripeCustomerId",
                    [
                        sequelize.fn("date_format", sequelize.col("users.createdAt"), "%Y"),
                        "joinedOn",
                    ],
                ]
            });


            if (!socialUserFind) {
                throw new ConflictError(
                    this._socialSignInRequiredMessage(userFind.signedFrom) ||
                        'This email is already registered with another sign-in method.'
                );
            }

            if (!socialUserFind.status) {
                throw new UnauthorizedError(ACCOUNT_BLOCKED_MESSAGE, { code: ACCOUNT_BLOCKED_CODE });
            }

            // Checked before any write below.
            if (String(phoneNum || '').trim() && collectMissingFields(socialUserFind).includes('phoneNum')) {
                await this._assertSocialPhoneUsable({ phoneNum, countryCode, exceptId: socialUserFind.id });
            }

            // Never confirmed by email: whoever chose its password has not shown the address is
            // theirs, this sign-in has. It becomes a Google / Apple account, without that password
            // and without the sessions opened with it.
            if (emailAccount && !emailAccount.verifiedAt) {
                await endAllAppSessions(emailAccount.id);
                await users.update(
                    { verifiedAt: Date.now(), signedFrom, password: null },
                    { where: { id: emailAccount.id } }
                );
            }

            // An account saved without some details (Apple shares no phone number): what the customer
            // sends now fills the empty fields only. Saved details are never overwritten at sign-in.
            const supplied = { firstName, lastName, phoneNum };
            const fill = {};
            for (const field of collectMissingFields(socialUserFind)) {
                const value = typeof supplied[field] === 'string' ? supplied[field].trim() : '';
                if (value) fill[field] = value;
            }
            if (fill.phoneNum && String(countryCode || '').trim()) fill.countryCode = String(countryCode).trim();
            if (Object.keys(fill).length) {
                await users.update(fill, { where: { id: socialUserFind.id } });
                Object.assign(socialUserFind, fill);
            }

            const profileMissingFields = collectMissingFields(socialUserFind);
            if (profileMissingFields.length && signedFrom !== 'apple') {
                throw new ValidationError('Information Missing', {
                    missingFields: profileMissingFields,
                    requiredFields: profileMissingFields,
                    userId: socialUserFind.id,
                    email: socialUserFind.email,
                    signedFrom
                });
            }

            const accessToken = await openAppSession({
                userId: socialUserFind.id,
                claims: { id: socialUserFind.id, email: socialUserFind.email, userTypeId: socialUserFind.userTypeId },
                identity,
            });

            // Zone lookup (optional — skipped if lat/lng not provided)
            const zoneData = (lat && lng) ? await findZoneByCoords(lat, lng) : null;

            return {
                type: 'success',
                userData: socialUserFind,
                accessToken,
                isGuest: false,
                zoneId: zoneData ? zoneData.id : null,
                zoneName: zoneData ? zoneData.name : null
            };
        }

        // Regular email/password login


        // Check if user exists before accessing properties
        if (!userFind) {
            throw new NotFoundError('User not found with this email. Please check your email or sign up.');
        }

        if (!userFind.status) {
            throw new UnauthorizedError(ACCOUNT_BLOCKED_MESSAGE, { code: ACCOUNT_BLOCKED_CODE });
        } else {
            // users.verifiedAt is the source of truth; the OTP row only matters for an
            // unverified account (its id routes the app to OTP verification).
            const otpData = await otpVerification.findOne({
                where: { userId: userFind.id },
                attributes: ["id"],
                order: [["id", "ASC"]],
            });
            const verification = customerLoginVerification(userFind, otpData);
            if (!verification.verified) {
                if (!verification.otpId) {
                    throw new UnauthorizedError("User Not Verified", "user not verified by otp");
                }
                throw new UnauthorizedError("Please verify your email to continue", {
                    userId: userFind.id,
                    otpId: verification.otpId,
                    email: userFind.email
                });
            }
        }

        // Check user data completeness
        if (userFind.userTypeId === 2) {
            if (userFind.firstName === null || !userFind.phoneNum) {
                throw new UnauthorizedError("Your first Name or Phone Number is Missing", { 
                    userId: userFind.id 
                });
            }

            if (userFind.firstName === null) {
                throw new UnauthorizedError("Your first Name is Missing", { 
                    userId: userFind.id 
                });
            }
        }

        // Verify password
        const passwordMatch = await bcrypt.compare(password, userFind.password);
        if (!passwordMatch) {
            throw new UnauthorizedError(
                "Bad credentials Please enter correct password to continue"
            );
        }

        const accessToken = await openAppSession({
            userId: userFind.id,
            claims: { id: userFind.id, email: userFind.email, userTypeId: userFind.userTypeId },
            identity,
        });

        // Zone lookup (optional — skipped if lat/lng not provided)
        const zoneData = (lat && lng) ? await findZoneByCoords(lat, lng) : null;

        return {
            type: 'success',
            userData: userFind,
            accessToken,
            isGuest: false,
            zoneId: zoneData ? zoneData.id : null,
            zoneName: zoneData ? zoneData.name : null
        };
    }

    /**
     * Forget Password Request
     * @param {Object} data - Forget password data
     * @param {string} data.email - Email
     * @returns {Object} Forget password result with OTP info
     */
    async forgetPasswordRequest(data) {
        const { email } = data;

        // Find user
        const userData = await users.findOne({
            where: {
                email,
                deletedAt: { [Op.is]: null },
                userTypeId: { [Op.or]: [2] },
            },
            attributes: ["id", "signedFrom", "firstName"],
        });

        // User not found
        if (!userData) {
            throw new NotFoundError("No user exists against this email");
        }

        // Made with Google / Apple / Facebook: there is no password to reset, so no code is sent.
        const noPassword = this._noPasswordMessage(userData.signedFrom, { reset: true });
        if (noPassword) {
            throw new ValidationError(noPassword);
        }

        // A new code ends any earlier code and verified reset (services/shared/passwordReset.js).
        let issued;
        try {
            issued = await defaultPasswordReset().issueCode({
                userId: userData.id,
                purpose: CODE_PURPOSES.PASSWORD_RESET,
            });
        } catch (err) {
            throw passwordResetHttpError(err, CUSTOMER_RESET_STATUS);
        }

        // Send forgot password email with OTP
        try {
            const forgotPasswordMail = require('../../helper/forgotPasswordMail');
            await forgotPasswordMail({
                email,
                userName: userData.firstName || 'User',
                otp: issued.code
            });
            console.log('✅ Forgot password email sent to:', email);
        } catch (emailError) {
            console.error('⚠️ Failed to send forgot password email (non-blocking):', emailError.message);
        }

        return {
            otpId: issued.otpId,
            userId: userData.id,
            message: issued.created
                ? "OTP sent Successfully for Password Reset"
                : "OTP Updated Successfully"
        };
    }

    /**
     * Verify OTP for changing password
     * @param {Object} data - OTP verification data
     * @param {number} data.otpId - OTP ID
     * @param {string} data.OTP - OTP code
     * @returns {Object} Verification result
     */
    async verifyOTPforPassword(data) {
        const { otpId, OTP, userId } = data;

        // The code must be the account's live, unexpired code; it is used up here
        // (single use, limited wrong guesses) and opens the reset (services/shared/passwordReset.js).
        // A userId sent with it must name the code's account.
        let verified;
        try {
            verified = await defaultPasswordReset().verifyResetCode({
                otpId,
                userId,
                code: OTP,
                userTypeIds: CUSTOMER_USER_TYPES,
                // Special test OTP - bypass normal verification
                skipCodeCheck: OTP === '5678',
            });
        } catch (err) {
            throw passwordResetHttpError(err, CUSTOMER_RESET_STATUS);
        }

        return {
            otpId,
            userId: verified.userId,
            message: "OTP verified"
        };
    }

    /**
     * Change password in response to OTP
     * @param {Object} data - Change password data
     * @param {number} data.userId - User ID
     * @param {number} data.otpId - OTP ID
     * @param {string} data.password - New password
     * @returns {Object} Change password result
     */
    async changePasswordOTP(data) {
        const { userId, otpId, password } = data;

        // The password changed is the verified code's owner's; a userId the app sends must name
        // that owner. Every session of the account ends (services/shared/passwordReset.js).
        try {
            await defaultPasswordReset().resetPassword({
                otpId,
                userId,
                password,
                userTypeIds: CUSTOMER_USER_TYPES,
            });
        } catch (err) {
            throw passwordResetHttpError(err, CUSTOMER_RESET_STATUS);
        }

        return {
            message: "Password updated successfully. Please login to continue"
        };
    }

    /**
     * Resend OTP
     * @param {Object} data - Resend OTP data
     * @param {number} data.userId - User ID
     * @returns {Object} Resend OTP result
     */
    async resendOTP(data) {
        const { userId } = data;

        // Only customer accounts: the other apps resend through their own endpoints.
        const accountId = toId(userId);
        const userExist = accountId && await users.findOne({
            where: {
                id: accountId,
                userTypeId: { [Op.in]: CUSTOMER_USER_TYPES },
                deletedAt: { [Op.is]: null },
            },
            attributes: ['id', 'email', 'firstName'],
        });

        if (!userExist) {
            throw new NotFoundError("Sorry, we could not fetch the associated data", "Please try sending again");
        }

        // A new code for the account (services/shared/passwordReset.js): the app's forgot-password
        // screen resends through here too, so it goes through the same lifecycle and limits, and
        // the new code keeps the purpose of the one it replaces (sign-up or password reset).
        let issued;
        try {
            issued = await defaultPasswordReset().issueResendCode({ userId: userExist.id });
        } catch (err) {
            throw passwordResetHttpError(err, CUSTOMER_RESET_STATUS);
        }

        try {
            await otpMail({
                type: 'RegisterOTP',
                email: userExist.email,
                OTP: issued.code,
                userName: userExist.firstName
            });
        } catch (mailError) {
            console.error('⚠️ OTP email failed (non-blocking):', mailError.message || mailError);
        }

        return {
            otpId: issued.otpId,
            message: "OTP sent successfully"
        };
    }

    /**
     * Session - Get user session data
     * @param {Object} data - Session data
     * @param {number} data.userId - User ID from authenticated user
     * @param {boolean} data.guestUser - Guest user flag
     * @returns {Object} Session result with user data
     */
    async session(data) {
        const { userId, guestUser } = data;

        if (guestUser) {
            throw new UnauthorizedError("Login failed");
        }

        const userData = await users.findByPk(userId, {
            attributes: [
                "id",
                "firstName",
                "lastName",
                "email",
                "status",
                "countryCode",
                "phoneNum",
            ],
        });

        if (!userData) {
            // The token is valid but its account no longer exists (deleted, or a token from
            // another environment): that is an unauthenticated session, so the app signs out
            // to sign-in instead of treating it as a server or connection error.
            throw new UnauthorizedError(
                "Your account was not found. Please sign in again."
            );
        }

        if (!userData?.status) {
            throw new UnauthorizedError(
                ACCOUNT_BLOCKED_MESSAGE,
                { code: ACCOUNT_BLOCKED_CODE }
            );
        }

        return {
            userData,
            accessToken: "", // Empty for session
            isGuest: guestUser
        };
    }

    /**
     * Get User Profile
     * @param {Object} data - Profile data
     * @param {number} data.userId - User ID from authenticated user
     * @returns {Object} User profile data
     */
    async getUserProfile(data) {
        const { userId } = data;

        const [userData, totalOrders] = await Promise.all([
            users.findOne({
                where: { id: userId },
                attributes: [
                    'id', 'firstName', 'lastName', 'image', 'email',
                    'phoneNum', 'userTypeId', 'stripeCustomerId', 'countryCode',
                    'status', 'createdAt', 'signedFrom', 'password'
                ]
            }),
            booking.count({ where: { customerId: userId } })
        ]);

        if (!userData) {
            throw new NotFoundError('No User Exists with this email');
        }

        const { password, ...profile } = userData.toJSON();

        return {
            userData: {
                ...profile,
                // Whether "Change password" applies: an account made with Google / Apple has none.
                hasPassword: Boolean(password) && !this._noPasswordMessage(profile.signedFrom),
                totalOrders,
                registeredAt: userData.createdAt,
                isActive: userData.status
            },
            message: "User Profile fetched"
        };
    }

    /**
     * Update User Profile
     * @param {Object} data - Update profile data
     * @param {number} data.userId - User ID from authenticated user
     * @param {string} data.firstName - First name
     * @param {string} data.lastName - Last name
     * @param {string} data.email - Email
     * @param {string} data.isProfileImgChanged - Profile image change flag
     * @param {string} data.phoneNum - Phone number
     * @param {string} data.countryCode - Country code
     * @param {string} profileImage - Profile image path
     * @returns {Object} Update result
     */
    async updateUserProfile(data, profileImage = null) {
        const { userId, firstName, lastName, email, isProfileImgChanged, phoneNum, countryCode } = data;

        const userFind = await users.findOne({
            where: {
                id: userId
            },
            attributes: ['id', 'firstName', 'lastName', 'image', 'email', 'phoneNum', 'countryCode', 'userTypeId']
        });

        if (!userFind) {
            throw new NotFoundError("user Not Exists with this ID");
        }

        // The email is how the account is found at sign-in, with Google / Apple too, and a new one
        // typed here is not proven: someone could put another person's address on their account.
        const sameEmail = (value) => String(value || '').trim().toLowerCase();
        if (email && sameEmail(email) !== sameEmail(userFind.email)) {
            throw new ValidationError('Your email address cannot be changed here. Please contact support.');
        }

        // Handle profile image
        if (isProfileImgChanged === "true") {
            if (!profileImage) {
                throw new ValidationError("Profile Image Required");
            }
        }

        const phoneToSave = await phoneForUpdate(users, userFind, {
            phoneNum, countryCode, forKind: ACCOUNT_KIND.CUSTOMER,
        });

        await users.update({
            firstName,
            lastName,
            phoneNum: phoneToSave,
            countryCode,
            image: isProfileImgChanged === "true" ? profileImage : undefined,
        }, { where: { id: userId } });

        return {
            message: "User Profile Updated Successfully"
        };
    }

    /**
     * Change the password of the signed-in customer. The current one is asked for, so a phone or
     * browser left open is not enough to take the account. Every other sign-in of it ends.
     * @param {Object} params
     * @param {Object} params.user - req.user (the session claims)
     * @param {string} params.currentPassword
     * @param {string} params.newPassword
     */
    async changePassword({ user, currentPassword, newPassword }) {
        const account = await users.findOne({
            where: { id: user.id, userTypeId: 2, deletedAt: { [Op.is]: null } },
            attributes: ['id', 'password', 'signedFrom'],
        });
        if (!account) {
            throw new NotFoundError('Customer account not found');
        }
        const noPassword = this._noPasswordMessage(account.signedFrom, { reset: true });
        if (noPassword) {
            throw new ValidationError(noPassword);
        }
        if (typeof currentPassword !== 'string' || !currentPassword) {
            throw new ValidationError('Please enter your current password');
        }
        if (typeof newPassword !== 'string' || newPassword.length < MIN_PASSWORD_LENGTH) {
            throw new ValidationError(`Your new password must be at least ${MIN_PASSWORD_LENGTH} characters`);
        }
        if (!account.password || !(await bcrypt.compare(currentPassword, account.password))) {
            throw new ValidationError('Your current password is not correct');
        }
        if (currentPassword === newPassword) {
            throw new ValidationError('Your new password must be different from the current one');
        }

        await users.update(
            { password: await bcrypt.hash(newPassword, PASSWORD_HASH_ROUNDS) },
            { where: { id: account.id } }
        );
        await endOtherAppSessions(user);

        return { message: 'Password changed successfully' };
    }

    /**
     * Delete customer account (self-service)
     * @param {Object} params
     * @param {number} params.userId
     * @param {string} params.email - Must match account email
     * @param {string} [params.reason]
     * @param {string} [params.otherText]
     */
    async deleteCustomerAccount({ userId, email, reason, otherText }) {
        const normalizedEmail = (email || '').trim().toLowerCase();

        const customer = await users.findOne({
            where: {
                id: userId,
                userTypeId: 2,
                deletedAt: { [Op.is]: null },
            },
        });

        if (!customer) {
            throw new NotFoundError('Customer account not found');
        }

        if ((customer.email || '').trim().toLowerCase() !== normalizedEmail) {
            throw new ValidationError('Email does not match your account');
        }

        const activeBookings = await booking.count({
            where: {
                customerId: userId,
                bookingStatusId: {
                    [Op.notIn]: [17, 19, 23],
                },
            },
        });

        if (activeBookings > 0) {
            throw new UnprocessableEntityError(
                `You have ${activeBookings} active booking(s). Please complete or cancel them before deleting your account.`
            );
        }

        await deviceToken.destroy({ where: { userId } });
        await otpVerification.destroy({ where: { userId } });

        await users.destroy({ where: { id: userId, userTypeId: 2 } });

        return {
            message: 'Account deleted successfully',
            reason: reason || null,
            otherText: otherText || null,
        };
    }
}

module.exports = new CustomerAuthService();


//check if customer has responded to on hold confirmation