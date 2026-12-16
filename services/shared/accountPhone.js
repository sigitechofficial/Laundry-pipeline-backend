'use strict';

/**
 * Who uses a phone number.
 *
 * Unlike an email (services/shared/accountEmail.js), a number is only kept apart within one kind
 * of account: two customers cannot share one, nor can two shop owners, but a shop owner may also
 * be a customer with the same number. Shop and admin staff are not checked: a team may share the
 * shop's number and signs in by email.
 *
 * The apps store the number without the country code, admin also as typed, so "07911 123456",
 * "7911123456" and "+447911123456" are compared as the same number.
 */

const { Op } = require('sequelize');
const { ConflictError, ValidationError } = require('../../middlewares/universalErrorHandler');
const { USER_TYPE, ACCOUNT_KIND } = require('./accountEmail');

const PHONE_IN_USE_CODE = 'PHONE_IN_USE';
const DEFAULT_COUNTRY = '44';

const USER_TYPE_OF = Object.freeze({
    [ACCOUNT_KIND.CUSTOMER]: USER_TYPE.CUSTOMER,
    [ACCOUNT_KIND.SHOP]: USER_TYPE.AGENT,
});

const IN_USE_MESSAGE = Object.freeze({
    [ACCOUNT_KIND.CUSTOMER]: 'A customer account with this phone number already exists. Please use a different number.',
    [ACCOUNT_KIND.SHOP]: 'A shop account with this phone number already exists. Please use a different number.',
});

const UNFINISHED_MESSAGE =
    'This phone number was used in a sign-up that was not completed. Please sign up with the same email address as before, or use a different number.';

const digitsOf = (value) => String(value ?? '').replace(/\D/g, '');

/**
 * @returns {{ national: string, country: string|null }} `national` without country code and
 *   leading 0 ('' when there is no number); `country` null when nothing says which one it is.
 */
function parsePhone(phoneNum, countryCode) {
    const raw = String(phoneNum ?? '').trim();
    let digits = digitsOf(raw);
    let country = digitsOf(countryCode) || null;
    const international = raw.startsWith('+') || digits.startsWith('00');
    if (digits.startsWith('00')) digits = digits.slice(2);

    const code = country || DEFAULT_COUNTRY;
    // More than 10 digits: a number typed with its country code in front.
    if (digits.startsWith(code) && (international || digits.length > 10)) {
        digits = digits.slice(code.length);
        country = code;
    } else if (international) {
        // Another country's code than the one given: compared as a whole.
        return { national: digits, country: null };
    }
    return { national: digits.replace(/^0+/, ''), country };
}

function samePhone(a, b) {
    const left = parsePhone(a.phoneNum, a.countryCode);
    const right = parsePhone(b.phoneNum, b.countryCode);
    if (!left.national || left.national !== right.national) return false;
    return !left.country || !right.country || left.country === right.country;
}

/** Every way this number may have been saved. */
function storedForms(phoneNum, countryCode) {
    const { national, country } = parsePhone(phoneNum, countryCode);
    if (!national) return [];
    const code = country || DEFAULT_COUNTRY;
    return [...new Set([
        String(phoneNum).trim(),
        national,
        `0${national}`,
        `${code}${national}`,
        `+${code}${national}`,
        `${code}0${national}`,
        `+${code}0${national}`,
        `+${national}`,
    ])];
}

/** Null when the number can be dialled; else what to tell the person. */
function phoneFormatError(phoneNum, countryCode) {
    if (!String(phoneNum ?? '').trim()) return 'Phone number is required';
    const { national, country } = parsePhone(phoneNum, countryCode);
    const length = national.length + (country ? country.length : 0);
    if (/[a-z]/i.test(String(phoneNum)) || national.length < 6 || length > 15) {
        return 'Please enter a valid phone number.';
    }
    return null;
}

/**
 * The live account of this kind that uses the number; null when it is free.
 * @param {object} users the users model
 * @param {{ phoneNum, countryCode, forKind: string, exceptId?: number, confirmedOnly?: boolean }} q
 */
async function findPhoneOwner(users, { phoneNum, countryCode, forKind, exceptId, confirmedOnly = false }) {
    const forms = storedForms(phoneNum, countryCode);
    if (!forms.length) return null;
    const rows = await users.findAll({
        where: {
            phoneNum: { [Op.in]: forms },
            userTypeId: USER_TYPE_OF[forKind],
            deletedAt: { [Op.is]: null },
        },
        attributes: ['id', 'phoneNum', 'countryCode', 'verifiedAt'],
    });
    const owners = rows.filter((row) =>
        Number(row.id) !== Number(exceptId) &&
        (!confirmedOnly || row.verifiedAt) &&
        samePhone(row, { phoneNum, countryCode }));
    return owners.find((row) => row.verifiedAt) || owners[0] || null;
}

/**
 * @param {object} q as findPhoneOwner, plus `signUp`: the person is signing up with email, where
 *   the same email continues a sign-up that was never confirmed.
 * @throws {ConflictError} 409 PHONE_IN_USE
 */
async function assertPhoneFree(users, { signUp = false, ...query }) {
    const owner = await findPhoneOwner(users, query);
    if (!owner) return;
    const message = signUp && !owner.verifiedAt ? UNFINISHED_MESSAGE : IN_USE_MESSAGE[query.forKind];
    throw new ConflictError(message, { code: PHONE_IN_USE_CODE });
}

/**
 * The phone number to save on `account` when its profile is edited; undefined = leave it as it is.
 * An unchanged number always passes, so accounts that already share one can still be edited.
 * @param {{ id, phoneNum, countryCode }} account
 */
async function phoneForUpdate(users, account, { phoneNum, countryCode, forKind }) {
    if (phoneNum === undefined) return undefined;
    const next = String(phoneNum ?? '').trim();
    const current = String(account.phoneNum ?? '').trim();
    if (!next && !current) return undefined;
    const code = countryCode || account.countryCode;
    if (current && samePhone({ phoneNum: next, countryCode: code }, account)) return next;

    const problem = phoneFormatError(next, code);
    if (problem) throw new ValidationError(problem);
    await assertPhoneFree(users, {
        phoneNum: next, countryCode: code, forKind, exceptId: account.id, confirmedOnly: true,
    });
    return next;
}

module.exports = {
    PHONE_IN_USE_CODE,
    parsePhone,
    samePhone,
    phoneFormatError,
    findPhoneOwner,
    assertPhoneFree,
    phoneForUpdate,
};
