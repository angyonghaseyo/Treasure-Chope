# Stripe payments (test mode)

Ordering used to show a picture of a QR code and mark the order PENDING without
taking any money. It now charges a card through Stripe, in test mode only.

## How it works

1. The browser sends the restaurant id and the list of menu item ids.
2. `createPaymentIntent` prices the basket **from the menu in Firestore**, opens a
   Stripe PaymentIntent and writes the order with `status: AWAITING PAYMENT`.
3. The browser confirms the card with Stripe directly. The card never reaches us.
4. Stripe calls `stripeWebhook`. That is the only thing that marks an order paid
   and moves it to `PENDING`, where the restaurant sees it.
5. `cancelOrder` on an unpaid order cancels the PaymentIntent first, so no
   payment can land afterwards. If Stripe refuses the cancellation because the
   money is still moving (`processing`, `requires_action`), the order is left
   open and the customer is asked to wait -- cancelling then would strand a
   payment on a cancelled order. If the payment already succeeded, it is
   recorded and then refunded.

Cancelling a **paid** order refunds it through Stripe and marks the order
`refunded`. If the refund comes back pending it settles via the `refund.updated`
webhook; if it fails, the order stays visible to the customer with a button to
ask again, and each attempt uses a fresh idempotency key because Stripe replays
a cached error for 24 hours.

A refund made by hand in the Stripe dashboard also reaches the order through the
same webhook. A refund of only part of the charge does **not** settle the order,
so the restaurant can still fulfil food that is still paid for.

## What you need

- A Stripe account in test mode, for `sk_test_...` and `pk_test_...`
- The Firebase CLI, and Java for the emulators
- The Blaze plan, because Cloud Functions need it

## Local setup

```bash
npm install                 # use npm; yarn.lock is not kept up to date
cd functions && npm install && cd ..
```

Create `functions/.secret.local` (git-ignored, never commit it):

```
STRIPE_SECRET_KEY=sk_test_your_key
STRIPE_WEBHOOK_SECRET=whsec_from_stripe_listen
```

Create `.env.local` in the project root:

```
REACT_APP_STRIPE_PUBLISHABLE_KEY=pk_test_your_key
REACT_APP_FUNCTIONS_EMULATOR_URL=http://localhost:5001
REACT_APP_FIREBASE_FUNCTIONS_REGION=asia-southeast1
```

Then, in three terminals:

```bash
firebase emulators:start --only functions
stripe listen --forward-to http://localhost:5001/<project>/asia-southeast1/stripeWebhook
npm start
```

`stripe listen` prints the `whsec_...` to put in `.secret.local`. Restart the
functions emulator after you add it.

Pay with `4242 4242 4242 4242`, any future expiry, any CVC and any postcode.
`4000 0000 0000 0002` is declined, if you want to see that path.

## Tests

```bash
cd functions
npm test                 # pricing, no emulator needed
npm run test:integration # the whole flow, Firestore emulator, Stripe faked
npm run test:rules       # the security rules
```

All three need no network and no Stripe account. Port 8080 must be free, so stop
any other emulator first.

## Live keys are refused

`assertTestKey` rejects anything that is not `sk_test_`/`rk_test_`, and the
webhook ignores `livemode` events. Taking real money needs a deliberate change
here, not just a different key.

## Security rules

`firestore.rules` changes one thing: a browser cannot write `paymentStatus`,
`amountCents`, `paymentIntentId`, `paidAt` or `currency` on an order, and cannot
move an unpaid order to `PENDING`. Everything else keeps the access it had.

An unpaid order cannot be moved to a status that means the restaurant is working
on it, and a paid order cannot be deleted, because it is the record the payment
reconciles against. An unpaid or pre-Stripe order can still be deleted, which is
what the deployed site does when a customer cancels.

Known limitation, unchanged from before: any signed-in user can still write other
people's orders, profiles, menus and the archive. That was true before this
change and is a separate piece of work.

## Deploying

```bash
firebase deploy --only firestore:rules
firebase functions:secrets:set STRIPE_SECRET_KEY
firebase functions:secrets:set STRIPE_WEBHOOK_SECRET   # from the real endpoint
firebase deploy --only functions
npm run build && firebase deploy --only hosting
```

Add the webhook endpoint in the Stripe dashboard pointing at the deployed
`stripeWebhook` URL, subscribed to `payment_intent.succeeded`,
`payment_intent.payment_failed` and `refund.updated`, and use the signing secret
it gives you.

The rules can be deployed before the new site because orders written by the
currently deployed version carry no payment fields, so they still pass.
