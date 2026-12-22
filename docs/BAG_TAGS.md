# Bag tag QR (shop scan)

The driver prints one tag per bag at pickup (agent app). Each tag carries a QR:

    https://www.justdrycleans.com/t/<orderTrackId>/<bag>      e.g. /t/2277-123456/2

- Phone camera, agent app installed: App Links / Universal Links open the agent app
  (website serves `/.well-known/assetlinks.json` and `apple-app-site-association` for `/t/*`).
- No app: the website `/t/...` page explains the tag is for shop staff.
- In-app scanner (agent app): reads the QR, a bare order number (`2277-123456`), or
  `justdrycleansagent://t/<orderTrackId>/<bag>`.

## API

`GET /agent/scanTag?code=<scanned text>` (agent session). Code: `utils/bagTagCode.js`
(parsing), `services/Agent/bagTagScanService.js` (rules), `controllers/Agent/bagTagController.js`.

| Case | Answer |
|---|---|
| Not one of the forms above (other sites, customer invite links, junk) | 400 "This isn't a Just Dry Cleans bag tag" |
| Unknown order, or another shop's order | 404 "No order for this tag at your shop" (same answer: ids cannot be probed) |
| Staff without board rights, not assigned | 403 "This order isn't assigned to you" |
| Status 7 (in transit) | `markReceived`; `canMarkReceived` = same rule as `PATCH reachedAtDeliveryShopStatus` |
| Status 8, 9 | `addServices` |
| Status 1-6 | `notCollected` |
| Anything else | `openOrder` with a `message` |

`bag` above the order's `totalBags` sets `bagOutOfRange: true` (reprinted / wrong tag).

## Fixed alongside

- `requireBookingAssignee`: owner/manager bypass now also requires the booking to be in
  their own shop (before, any shop's owner/manager could mark another shop's booking
  received, 7 → 8). Other shop → 404.
- `GET /agent/orderDetailsById` with neither `bookingId` nor `orderTrackId` → 400 (was a
  query on `orderTrackId: undefined`).

Tests: `node utils/bagTagCode.test.js`, `node tests/bagTagScan.test.js` (both in `npm test`).

## Receipt QR and shop notes per line (2026-12-22)

- Receipts carry `https://www.justdrycleans.com/r/<orderTrackId>` (`receiptUrl` in `utils/bagTagCode.js`).
  The customer app claims `/r/*` (opens that order); without the app the website `/r/...` page opens
  the order (signed in) or the public tracking page. The agent scanner (and `scanTag`) also accepts it.
- `customerSelectedServiceLines.instructions` (migration 20261222160000): the shop's note for one
  service line, with or without add-ons. Sent as `serviceLines[].instructions` (trimmed, max 500,
  blank = none) on AgentAddSerivces / updateInvoice / invoice drafts; returned in every
  `serviceLines` read (agent invoice, admin, customer booking details) and on each garment tag as
  `lineInstructions` (`printLabelData`). Add-on notes stay in `customerSelectedServiceAddOns.instructions`.
