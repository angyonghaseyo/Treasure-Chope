# Stripe payments (test mode only)

Treasure Chope takes payments with Stripe in **test mode**. No real money ever moves.
The code refuses live keys in three places: the browser only accepts `pk_test_...`,
the Cloud Functions only accept `sk_test_...` / `rk_test_...`, and the webhook ignores
live-mode events.

## How it works

```
Browser                         Cloud Functions (asia-southeast1)        Stripe
-------                         ---------------------------------        ------
Confirm & Pay ───────────────▶  createPaymentIntent
                                 - prices the basket from Firestore
                                 - writes the order, status AWAITING PAYMENT
                                 - creates a PaymentIntent  ─────────────▶
          ◀───── clientSecret ──
Payment Element (card form) ─────────────────────────────────────────────▶ confirm
                                stripeWebhook  ◀──── payment_intent.succeeded
                                 - order status PENDING, paymentStatus paid
Restaurant sees it in "Pending"
Customer cancels ────────────▶  cancelOrder
                                 - only while PENDING / AWAITING PAYMENT
                                 - status CANCELLED, refund  ────────────▶
```

* Prices are always read on the server, so a customer cannot change what they pay.
* An order only reaches the restaurant's **Pending** tab after Stripe confirms payment.
  Restaurants also see a green **Paid** badge.
* If the customer closes the payment window, the unpaid order is cancelled. If a
  payment still lands on a cancelled order, the webhook refunds it automatically.
* Order fields added: `paymentStatus` (`unpaid`, `paid`, `failed`, `refund_pending`,
  `refunded`, `refund_failed`), `paymentIntentId`, `amountCents`, `currency`,
  `createdAt`, `paidAt`, `cancelledAt`, `refundId`.
* Currency is SGD. Change it with the `STRIPE_CURRENCY` param if needed.

## 1. Create a free Stripe account and get test keys

1. Sign up at <https://dashboard.stripe.com/register>. You do not need to activate
   the account or enter business or bank details to use test mode.
2. Make sure the **Test mode** toggle (top right) is on.
3. Open <https://dashboard.stripe.com/test/apikeys> and copy:
   * **Publishable key** `pk_test_...` (safe in the browser)
   * **Secret key** `sk_test_...` (server only, never commit it)

PayNow (optional): in **Settings → Payment methods** (test mode) you can turn on
PayNow. It only appears for accounts registered in Singapore and SGD payments.
The checkout uses the Payment Element, so it shows PayNow automatically once enabled.

## 2. Configure the web app

```bash
cp .env.example .env.local
# edit .env.local and paste your pk_test_ key
```

`.env.local` is gitignored. Restart `npm start` after changing it.

## 3. Deploy the Cloud Functions

> **Firebase Blaze plan required.** Deploying Cloud Functions needs the
> pay-as-you-go Blaze plan (a billing account on file). The no-cost usage
> included in Blaze (2 million invocations a month) is far more than this app
> needs, so expect a bill of S$0. You can set a budget alert in Google Cloud.
> If you don't want Blaze, use the local emulator instead (section 5).

```bash
npm install -g firebase-tools
firebase login
firebase use <your-project-id>

cd functions && npm install && cd ..

# Store the secret key in Google Secret Manager (you'll be prompted to paste it)
firebase functions:secrets:set STRIPE_SECRET_KEY
# Temporary value until step 4 gives you the real one
firebase functions:secrets:set STRIPE_WEBHOOK_SECRET

firebase deploy --only functions
```

The deploy prints the URL of `stripeWebhook`, something like
`https://asia-southeast1-<project-id>.cloudfunctions.net/stripeWebhook`.

## 4. Add the webhook in Stripe

1. Open <https://dashboard.stripe.com/test/webhooks> and click **Add endpoint**.
2. URL: the `stripeWebhook` URL from the deploy.
3. Events: `payment_intent.succeeded`, `payment_intent.payment_failed`, `charge.refunded`,
   `refund.updated` (the last one finalises refunds that start out `pending`, e.g. PayNow).
4. After saving, reveal the **Signing secret** (`whsec_...`) and store it:

```bash
firebase functions:secrets:set STRIPE_WEBHOOK_SECRET
firebase deploy --only functions   # picks up the new secret version
```

## 5. Run everything locally (no Blaze needed)

The Functions emulator runs the functions on your machine. They still read and write
your real Firestore project, so use a dev project.

```bash
# Server secrets for the emulator (gitignored)
cp functions/.secret.local.example functions/.secret.local
# put your sk_test_ key in it

# Let the emulator use your Google credentials to reach Firestore
gcloud auth application-default login

# In .env.local, uncomment REACT_APP_FUNCTIONS_EMULATOR_URL=http://localhost:5001
firebase emulators:start --only functions
```

Forward Stripe webhooks to the emulator with the Stripe CLI
(<https://docs.stripe.com/stripe-cli>):

```bash
stripe login
stripe listen \
  --events payment_intent.succeeded,payment_intent.payment_failed,charge.refunded,refund.updated \
  --forward-to http://localhost:5001/<project-id>/asia-southeast1/stripeWebhook
```

Recent Stripe CLI versions refuse to start without `--events`.

`stripe listen` prints a `whsec_...` secret. Put it in `functions/.secret.local` as
`STRIPE_WEBHOOK_SECRET` and restart the emulator. Then run `npm start`.

## 6. Test cards

| Card number           | Result                          |
|-----------------------|---------------------------------|
| 4242 4242 4242 4242   | Succeeds                        |
| 4000 0025 0000 3155   | Asks for 3D Secure, then succeeds |
| 4000 0000 0000 9995   | Declined (insufficient funds)   |

Use any future expiry date, any 3-digit CVC and any postal code. More at
<https://docs.stripe.com/testing>.

## 7. Tests

```bash
cd functions
npm test                   # pricing and test-key checks
npm run test:integration   # full order flow on the Firestore emulator, Stripe faked (needs Java)
```

## Security follow-up

The browser still writes order status directly (restaurants move orders to
IN PROGRESS and so on), and this repo has no Firestore security rules file. Until
rules are added, a determined user could edit `status` or `paymentStatus` on their
own order documents. Recommended next step: add `firestore.rules` that block clients
from writing `paymentStatus`, `paymentIntentId`, `amountCents` and `totalPrice`, and
only let a restaurant change `status` on orders where `paymentStatus == "paid"`.
