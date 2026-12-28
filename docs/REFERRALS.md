# Refer a friend

A customer shares their code (`JDC` + 6 letters/digits, e.g. `JDCK7M2QX`). A new customer
who joins with it gets money off their **first order**. The inviter gets **credit** once
that order is delivered and paid. Admins set the amounts and see every referral.

Code: `services/referrals/referralService.js` (flows, reports), `services/referrals/referralRules.js`
(pure rules: codes, settings checks, labels, misuse checks). Tables: `referral_programs`,
`customer_referrals`, `referral_events`, plus `users.referralCode` and `promotions.systemKey`
(migration `20261222150000-referrals`).

## Settings (Admin → Referrals → Settings)

| Field | Meaning | Limits |
|---|---|---|
| enabled | Referrals on/off | off: codes are refused, links stop, friends already linked keep their offer |
| friendDiscountMode / Value | £ off or % off the friend's first order | £ > 0 (≤ 1000), % 1–100, 2 decimals |
| friendMaxDiscount | most a % can give | only for % |
| friendMinOrder | smallest laundry order for the offer | 0 or more |
| friendValidDays | days after joining to use it | 1–365 |
| rewardAmount | inviter's credit per friend | 0 or more (0 = friend only) |
| rewardMaxPerReferrer | most rewards one inviter can earn | 1–1000 or empty (no limit) |
| rewardExpiryDays | reward credit expiry | empty = normal credit expiry |
| currency | the money of the offer and reward | 3 letters, default GBP |

Every save is a new version in `referral_programs` (who, when, note) — the history list.

## The friend's discount is a Promotions offer

Saving new friend-offer values makes a promotion with `systemKey = 'referral'`:
automatic, `targeted`, not stackable, once per customer, rules **First order** and
**Customer segment `referral-offer:<promotionId>`**. A customer is in that segment while
their referral is `active` and not past `expiresAt` (`contextBuilder.loadCustomerFacts`).

So checkout, bills, receipts, cancel/refund, usage counts and the Promotions report work
as for any offer, and:

- **Best offer wins**: if another offer gives more on the same order, that one is used.
- A friend keeps the offer they joined with, even after the settings change.
- It is hidden from Admin → Promotions and cannot be edited, paused or cloned there.
- Its name shows on the customer's bill ("Referral discount: £10 off first order").
- **The platform pays it all**: the shop's "who pays" % is never taken from it
  (`utils/promotionFunding.js` `platformOnlyDiscount`).

## Linking a friend

| Where | How |
|---|---|
| Sign-up (email) | `POST /customer/registerCustomer` `referralCode` — a bad code is a 400 before the account is made. Linked as `unverified`, starts at OTP. |
| Sign-up (Google/Apple) | `POST /customer/loginUser` `referralCode` — new accounts only; a bad code never blocks sign-in. |
| After a new Google/Apple sign-in | `loginUser` answers `data.referralPrompt: { friendOffer }` (`signInPrompt`) when the account was made in the last 30 minutes, referrals are on, and there is no referral and no order yet (not when a code was just added with the sign-in). The app / website then show an optional "Got a friend's code?" step (Apply → `POST /customer/referral/apply`, or Skip). No code box above the Google / Apple buttons any more (from 28 Dec 2026); a code from an invite link is still sent with the sign-in. |
| App / website after joining | `POST /customer/referral/apply { code }` |
| Checkout code box | **Not a way in (from 28 Dec 2026).** The box is for discount codes only. `/customer/applyCoupon` and `/promotions/validate-code` answer 400 with the reason and never link: `REFERRAL_SIGNUP_ONLY` ("Invite codes can only be added when you sign up"), or for a customer already linked to that code `REFERRAL_ALREADY_ON_ACCOUNT` (applies by itself, no code needed) / `REFERRAL_IN_REVIEW` / `REFERRAL_REJECTED` / `REFERRAL_NOT_NEW` / `REFERRAL_EXPIRED`. `/promotions/evaluate` and `createBooking` drop a referral code silently, never failing the order. Backend only, so old app builds behave the same. |
| Invite link | `https://www.justdrycleans.com/invite/CODE` (shared from the app and website). App installed → opens the app (Android App Links, iOS Universal Links). Not installed → website invite page: Android goes to Google Play with `referrer=ref=CODE` (the app reads it after install), iPhone gets the App Store and sees the code, computers sign up on the website. Older `/?ref=CODE` links still work on the website. The page checks the code with `GET /customer/referral/check?code=` (public, rate limited) |

Refused (400, `details.code`): referrals off (`REFERRAL_OFF`), unknown code or inviter
blocked / unverified (`REFERRAL_INVALID`), own code (`REFERRAL_SELF`), a second code
(`REFERRAL_ALREADY_USED`), customer already has an order (`REFERRAL_NOT_NEW`), joined more
than *validDays* ago (`REFERRAL_TOO_LATE`), rejected by an admin (`REFERRAL_REJECTED`).
Same code twice: no error. Codes are case-free; spaces and dashes are ignored.

**Checked by an admin first** (`status = review`, no offer until approved): the friend has the
inviter's phone number, email (Gmail dots and `+tags` ignored) or app install.

## Inviter's reward

When the friend's **first non-cancelled order** is Completed (17) and paid:
`postDeliveryService` hook, and the minute sweep in `promotionJobs` for orders paid later.
Credit is an `ADJUST` lot with idempotency key `referral-reward-<id>` (once only).

- Order went to one of the inviter's own addresses → reward waits for an admin (`review`).
- Inviter over `rewardMaxPerReferrer` → `capped`, no credit.
- Inviter blocked or deleted, reward 0, referral rejected → `none`.
- Friend's first order refunded in full → before the reward: `none`; after: the unspent
  part of the reward credit is taken back (`reversed`).
- Push to the inviter: "Referral reward added".

## Admin

`/admin/referrals*` (permission **Promotions**; zone-only staff cannot use it):
summary, all referrals (filters, search by code/name/email/phone, CSV), top referrers,
one referral with its full history, customer card, settings + history, review
(`approve` / `reject` with a reason).

Each referral row shows: inviter, friend, code, how linked, status and flags, first order
(id, status, total, paid), discount given on it (committed), discount held (not paid yet),
reward and its status.

## Customer

`GET /customer/referral`: own code, link, share message, offer, reward, terms, friends
(first name + initial and progress only), earned credit, who invited me and whether my
offer is ready / used / expired, and whether a code can still be added.

## Tests

- `node tests/referralRules.test.js` (in `npm test`)
- `PROMO_TEST_BASE_URL=http://localhost:3010 npm run test:referral-e2e` — local stack only,
  90 checks: sign-up, checkout code box refused, discount, reward, limit, review, refund, reports,
  settings change.
