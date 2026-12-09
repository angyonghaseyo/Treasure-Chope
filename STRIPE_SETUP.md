# Stripe payments (test mode)

Ordering used to show a picture of a QR code and mark the order PENDING without
taking any money. It now takes the payment through Stripe, in test mode only.

## How it works

The customer's card is **held at checkout and charged when the restaurant
accepts the order**. Cancelling before then releases the hold, so this app never
refunds anything itself.

1. The browser sends the restaurant and the menu item ids. `createPaymentIntent`
   prices the basket **from the menu in Firestore**, never from an amount the
   browser sends, and holds the card (`capture_method: manual`). The order is
   `AWAITING PAYMENT`.
2. The customer confirms the card with Stripe directly; the card never reaches
   us. `checkPayment` (and Stripe's webhook, which does the same thing) moves the
   order to `PENDING` with the card held. The restaurant sees it now.
3. The restaurant presses **Mark as Preparing**. `advanceOrder` charges the card
   and only then moves the order to `IN PROGRESS`. Ready and Collected follow;
   collecting also archives the order for the landing page's count.
4. Until the restaurant accepts, the customer can cancel. `cancelOrder` releases
   the hold and cancels the order only once Stripe confirms the payment is
   cancelled, and a cancelled payment can never be charged.

Stripe will not let one payment be both charged and cancelled, so a customer
cancelling at the moment a restaurant accepts has exactly one outcome, and the
loser gets a clear message. If the restaurant never answers, the hold expires
seven days after the card was authorised and the order leaves its list.

Every change to an order is made by these Cloud Functions. Browsers only read
orders, which is what keeps the security rules short. Each function decides on
the payment's current state, fetched from Stripe, rather than on an event's copy
of it, so the order events arrive in does not matter.

## Refunds and disputes

After the restaurant has accepted, money goes back only through a person in the
Stripe dashboard (Payments → the payment → Refund). The webhook records it on
the order: a full refund marks the order refunded and takes it off the
restaurant's list unless it was already collected; a part refund is recorded in
`amountRefundedCents` and the order carries on. A dispute is recorded on the
order and logged; answer it in the dashboard.

## What you need

- A Stripe account in test mode, for `sk_test_...` and `pk_test_...`
- The Firebase CLI, and Java for the emulators
- The Blaze plan, because Cloud Functions need it

## Local setup

```bash
npm install                 # use npm; yarn.lock is not kept up to date
cd functions && npm install && cd ..
```

`src/config/firebaseConfig.js` is git-ignored, so a fresh clone needs it: copy
the web app config from Firebase console → Project settings → Your apps, in the
shape `export default { apiKey: ..., projectId: ..., ... }`.

Create `functions/.secret.local` (git-ignored, never commit it):

```
STRIPE_SECRET_KEY=sk_test_your_key
STRIPE_WEBHOOK_SECRET=whsec_from_stripe_listen
```

Create `.env.local` in the project root. `npm run build` reads this one, so it
holds only what the deployed site needs too:

```
REACT_APP_STRIPE_PUBLISHABLE_KEY=pk_test_your_key
REACT_APP_FIREBASE_FUNCTIONS_REGION=asia-southeast1
```

And `.env.development.local`, which only `npm start` reads:

```
REACT_APP_FUNCTIONS_EMULATOR_URL=http://localhost:5001
```

Keep the emulator address out of `.env.local`: a build that picked it up would
send every order on the live site to `localhost`. The app also ignores it outside
development, but there is no reason to ship it.

**Use a separate Firebase project for local testing.** Only the Functions
emulator runs here, so the local functions read and write the real Firestore of
whichever project you point them at. Against the live project, a test order with
a held card appears in a real restaurant's Pending tab. Create a second project,
add a web app to it, and use its config while testing.

Then, in three terminals:

```bash
firebase emulators:start --only functions
stripe listen --forward-to http://localhost:5001/<project>/asia-southeast1/stripeWebhook
npm start
```

`stripe listen` prints the `whsec_...` to put in `.secret.local`. Restart the
functions emulator after you add it. Every payment records the Firebase project
it belongs to, so a local emulator and the deployed app sharing one Stripe test
account each ignore the other's payments. The happy path does not depend on the
webhook, because the browser calls `checkPayment` after checkout, but the hold
expiring and dashboard refunds do.

Pay with `4242 4242 4242 4242`, any future expiry, any CVC and any postcode.
`4000 0000 0000 0002` is declined, if you want to see that path. In the Stripe
dashboard a held payment shows as **Uncaptured** until the restaurant accepts.

## Tests

```bash
cd functions
npm test                 # the order lifecycle and pricing, no emulator needed
npm run test:integration # every flow against the Firestore emulator, Stripe faked
npm run test:rules       # the security rules
```

None of them needs a network or a Stripe account. Port 8080 must be free, so
stop any other emulator first.

## Live keys are refused

`assertTestKey` rejects anything that is not `sk_test_`/`rk_test_`, and the
webhook ignores `livemode` events. Taking real money needs a deliberate change
here, not just a different key.

## Security rules

`firestore.rules`:

- Orders, the collected-orders archive and the rating counters are written only
  by the Cloud Functions. No browser can create, change or delete them.
- The customer's copy of an order is readable only by that customer. The
  restaurant's copy stays public, because the reviews on a restaurant's page are
  read from it by visitors who are not logged in.
- A menu is written only by its restaurant. This matters: the server prices every
  order from it.
- A profile is written only by its owner, never deleted, and never stores a
  password. Profiles stay publicly readable, because the landing page, the
  restaurant list and the review lookups read them.

## Deploying

**The order matters.** The site that is live today writes orders directly from
the browser, and these rules refuse that, so the rules must go last, after the
new site is live.

1. **Read the rules that are live now** (Firebase console → Firestore → Rules)
   and keep a copy. This repo never had a rules file, so nobody here knows what
   is deployed; you want to be able to put it back.
2. Set the Stripe secret key: `firebase functions:secrets:set STRIPE_SECRET_KEY`.
3. In the Stripe dashboard, add a webhook endpoint at
   `https://asia-southeast1-<project>.cloudfunctions.net/stripeWebhook` (the URL
   is fixed, so it can be added before the function exists), subscribed to
   `payment_intent.amount_capturable_updated`, `payment_intent.succeeded`,
   `payment_intent.payment_failed`, `payment_intent.canceled`, `charge.refunded`,
   `charge.refund.updated`, `refund.created`, `refund.updated`, `refund.failed`,
   `charge.dispute.created`, `charge.dispute.updated` and
   `charge.dispute.closed`. Store its signing secret:
   `firebase functions:secrets:set STRIPE_WEBHOOK_SECRET`.
4. Deploy the functions: `firebase deploy --only functions`. A function reads
   its secrets when it is deployed, so after rotating either secret, deploy the
   functions again.
5. Deploy the site and the rules together, in one command:

   ```bash
   npm run build && firebase deploy --only hosting,firestore:rules
   ```

   Together, because the old site writes orders straight from the browser. Before
   the rules land, a restaurant tab still running the old site could mark a held
   order collected without it ever being charged; after they land, the old site's
   writes are refused. One command keeps the time between the two to seconds.
6. Ask restaurants to reload the page. A tab still running the old site can no
   longer change orders, and it does not say so.

The new functions work under whatever rules are live, because every write they
make goes through the server, so step 4 cannot break anything that works today.

### Passwords already stored

Profiles created before this change, and the order copies and archived orders
made from them, hold a plaintext copy of the password, which is publicly
readable. New profiles and orders no longer do. To clear the old copies, sign in
once with `gcloud auth application-default login` (no key file to leak), then:

```bash
cd functions
node scripts/strip-stored-passwords.js --project <id>
```

If you use a downloaded service-account key instead, keep it outside the repo,
pass it with `GOOGLE_APPLICATION_CREDENTIALS=/path/to/key.json`, and delete the
key in Google Cloud afterwards.

That only reports what it would change; add `--apply` to clear them. Signing in
is unaffected: Firebase Auth holds the real credential.

## Known limits

- **Cards only.** A hold needs a payment method that supports one, and PayNow
  does not.
- A hold lasts seven days from authorisation. A restaurant that has not accepted
  by then cannot, and the order is cancelled.
- A free item can be ordered alongside paid ones, but a basket of only free items
  is refused: a card payment cannot be smaller than S$0.50.
- Only two-decimal currencies. A zero-decimal one (JPY, KRW, VND...) is refused
  where the order is priced, since prices here are in cents and would be charged
  a hundred times over. `MIN_AMOUNT_CENTS` is Stripe's SGD minimum.
- A refund that succeeds and later fails at the bank is not reflected back; check
  the payment in the dashboard.
- Orders cancelled from the app are kept, marked `CANCELLED`, where the old site
  deleted them. Neither screen shows them.
- `firebase.json` now declares functions and firestore as well as hosting, so a
  bare `firebase deploy` does more than it used to. Use `--only`, as above.
- Edit Profile no longer shows a password field. It never changed the password
  you sign in with, which Firebase Auth holds; it only rewrote the stored copy.
- Unchanged from before: the reviews on a restaurant's page find each reviewer by
  the email on their profile, which the reviewer can edit.
