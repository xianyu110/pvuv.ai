# Conversion funnel dashboard

The site dashboard → **Funnel** section computes an ordered funnel over the
selected date range, clean traffic only (bots and crawlers excluded).

## Steps

Each step is a page path or a custom event name (2–8 steps).

- Page steps match the path exactly, as before.
- A page value containing `*` is a pattern: `*` stands for any run of
  characters and matching is case-sensitive. `/zh/*` = every page under `/zh/`.
- A pattern starting with `*/` also matches the path without the prefix, so
  `*/pricing` matches `/pricing`, `/zh/pricing`, `/ja/pricing`, …

## What the result shows

- Visitors at each step, share of step 1, conversion from the previous step,
  drop count and drop rate, median time from the previous step, and the
  behaviour of the visitors who left (unchanged).
- Summary: entered, completed, overall conversion, biggest drop.
- **Compare previous period**: reruns the same funnel on the period of the
  same length immediately before the selected one and shows the change.
- Breakdowns: source, first-touch source, channel (sessions.channel),
  market (CN / overseas / unknown), country, device, browser, OS.
- **First-touch attribution**: entered, converted (reached the last step),
  conversion rate and revenue of converters, grouped by the source that first
  brought the visitor (`ft_source`, else the host of `ft_referrer`).

API: `GET /api/sites/:id/funnel?period=7d&steps=<json>&breakdown=market&compare=1`
(console) and the same on the API worker under `/v1/`. Existing responses keep
their fields; new fields are additive.

## Cost

No new tables, no migration, no cron work. A funnel reads the site's events in
the selected period once per pass (plus a primary-key lookup of the session
for the channel). Compare doubles that, and only when the checkbox is on.

## Nor Canvas: events to send

Nor Canvas loads the tracker (`site/src/components/analytics/pvuv.tsx`,
`data-site="h6xXq5nD"`) but sends no custom events today, so signup, checkout
and payment steps cannot be counted. Suggested funnel:

| # | Step | Type | Value |
|---|------|------|-------|
| 1 | Visit | page | `/*` |
| 2 | Browse prompt library | page | `*/prompts*` |
| 3 | Copy a prompt | event | `copy_prompt` |
| 4 | Sign up | event | `signup` |
| 5 | View pricing | page | `*/pricing` |
| 6 | Click checkout | event | `checkout_click` |
| 7 | Payment success | event | `purchase` |

Browser calls (the tracker exposes `window.pvuv(cmd, name, props)`):

```js
// after a successful registration (sign-up form / OAuth return)
window.pvuv?.('event', 'signup', { method: 'google' });

// pricing page view is a page step (*/pricing), no event needed;
// optional if pricing is shown as a modal/paywall instead of a page:
window.pvuv?.('event', 'pricing_view', { from: 'paywall' });

// when the user clicks a plan / credit pack checkout button
window.pvuv?.('event', 'checkout_click', { product_id });

// optional: copy button in the prompt library
window.pvuv?.('event', 'copy_prompt');
```

Payment success should be recorded server-side from the payment webhook, so a
closed tab after paying does not lose the conversion:

1. In `POST /api/payment/checkout`, read the `_pv_id` (visitor) and `_pv_sid`
   (session) cookies and store them on the order (e.g. in order metadata).
   These are anonymous analytics ids, not personal data.
2. When the Waffo webhook marks the order paid for the first time (idempotent:
   only on the transition to `paid`), POST to the ingest endpoint:

```ts
await fetch('https://in.momoai.asia/in', {
  method: 'POST',
  headers: {
    'content-type': 'application/json',
    // ingest only accepts events whose Origin host is in the site's allowed domains
    origin: 'https://norcanvas.com',
    'user-agent': 'Mozilla/5.0 (norcanvas-server)',
  },
  body: JSON.stringify({
    s: 'h6xXq5nD',
    e: 'purchase',
    u: 'https://norcanvas.com/settings/billing',
    vid: order.pvVisitorId || `srv_${order.orderNo}`,
    sid: order.pvSessionId || `srv_${order.orderNo}`,
    p: { revenue: amountMajor, currency: 'CNY', product_id: order.productId },
  }),
});
```

   Do not send email, name, or user id. Send the amount in major units
   (yuan, not fen). Revenue in a currency other than USD is stored in
   `revenue` and shown by the attribution table when `revenue_usd` is empty.
3. Never let analytics failures fail the webhook: wrap in try/catch.

Caveats to verify before shipping: a server request has no browser signals, so
check that the realtime verdict for these events is not `bot`/`crawler`
(otherwise the funnel drops them); and if the order has no stored visitor id,
the purchase is counted as a separate visitor and will not join that visitor's
earlier steps.
