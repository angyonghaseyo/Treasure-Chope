"use strict";

// Stripe payments, test mode only. Three functions:
//
//   createPaymentIntent  the order and the PaymentIntent, priced from the menu
//   stripeWebhook        Stripe tells us the payment landed; the order becomes PENDING
//   cancelOrder          the customer backs out before paying
//
// Cancelling an unpaid order cancels the PaymentIntent, and Stripe will not let a
// cancelled one succeed afterwards, so no payment can land on a cancelled order.
// That is why the webhook never has to refund anything: the only refund is the one
// the customer asks for, in cancelOrder, on an order that is already paid.
//
// Keys live in Firebase secrets, or functions/.secret.local for the emulator.
// See STRIPE_SETUP.md.

const { onCall, onRequest, HttpsError } = require("firebase-functions/v2/https");
const { setGlobalOptions } = require("firebase-functions/v2");
const { defineSecret, defineString } = require("firebase-functions/params");
const logger = require("firebase-functions/logger");
const { initializeApp } = require("firebase-admin/app");
const { getFirestore, FieldValue } = require("firebase-admin/firestore");
const Stripe = require("stripe");
const { buildOrderLines, assertTestKey } = require("./lib/pricing");
const { OWED_A_REFUND, canTransition, refundPaymentStatus } = require("./lib/payment-status");

initializeApp();
const db = getFirestore();

const STRIPE_SECRET_KEY = defineSecret("STRIPE_SECRET_KEY");
const STRIPE_WEBHOOK_SECRET = defineSecret("STRIPE_WEBHOOK_SECRET");
const CURRENCY = defineString("STRIPE_CURRENCY", { default: "sgd" });

// Singapore. If you change this, change REACT_APP_FIREBASE_FUNCTIONS_REGION too.
setGlobalOptions({ region: "asia-southeast1", maxInstances: 10 });

const AWAITING_PAYMENT = "AWAITING PAYMENT";
const PENDING = "PENDING";
const CANCELLED = "CANCELLED";

// A PaymentIntent in one of these may still take the money, so the order must not
// be cancelled while it is: there would be a payment with no order to attach it to.
const MONEY_STILL_MOVING = ["processing", "requires_action", "requires_capture", "requires_confirmation"];

let stripeClient;
function stripe() {
  if (!stripeClient) {
    const key = STRIPE_SECRET_KEY.value();
    assertTestKey(key);
    stripeClient = new Stripe(key);
  }
  return stripeClient;
}

// the stored password is a leftover copy of something Firebase Auth owns; it must
// not be copied into an order document, which the other party can read
function publicProfile(data) {
  const copy = { ...data };
  delete copy.userPassword;
  return copy;
}

// an order is stored twice, once for the customer and once for the restaurant
function orderRefs(customerId, restaurantId, orderId) {
  return {
    mine: db.collection("users").doc(customerId).collection("myOrder").doc(orderId),
    theirs: db.collection("users").doc(restaurantId).collection("orderRequest").doc(orderId),
  };
}

// merge, so one missing copy cannot fail the write and leave the other behind
function writeBoth(tx, refs, fields) {
  tx.set(refs.mine, fields, { merge: true });
  tx.set(refs.theirs, fields, { merge: true });
}

exports.createPaymentIntent = onCall({ secrets: [STRIPE_SECRET_KEY] }, async (request) => {
  if (!request.auth) throw new HttpsError("unauthenticated", "You must be logged in to order.");
  const customerId = request.auth.uid;
  const { restaurantId, itemIds } = request.data || {};
  if (typeof restaurantId !== "string" || !restaurantId) {
    throw new HttpsError("invalid-argument", "restaurantId is required.");
  }
  if (!Array.isArray(itemIds) || !itemIds.every((id) => typeof id === "string" && id)) {
    throw new HttpsError("invalid-argument", "itemIds must be a list of menu item ids.");
  }

  const [customerSnap, restaurantSnap] = await Promise.all([
    db.collection("users").doc(customerId).get(),
    db.collection("users").doc(restaurantId).get(),
  ]);
  if (!customerSnap.exists) throw new HttpsError("failed-precondition", "Your profile was not found.");
  if (customerSnap.get("isRestaurant")) {
    throw new HttpsError("permission-denied", "Restaurant accounts cannot place orders.");
  }
  if (!restaurantSnap.exists || !restaurantSnap.get("isRestaurant")) {
    throw new HttpsError("not-found", "Restaurant not found.");
  }

  // price from the menu in Firestore, never from the amount the browser sends
  const menuRef = db.collection("users").doc(restaurantId).collection("menuItems");
  const uniqueIds = [...new Set(itemIds)];
  // getAll() refuses an empty list, and an empty basket is reported by buildOrderLines
  const menuSnaps = uniqueIds.length
    ? await db.getAll(...uniqueIds.map((id) => menuRef.doc(id)))
    : [];
  const menu = new Map(menuSnaps.filter((s) => s.exists).map((s) => [s.id, s.data()]));

  let lines;
  try {
    lines = buildOrderLines(itemIds, menu);
  } catch (err) {
    throw new HttpsError("failed-precondition", err.message);
  }

  const orderId = db.collection("users").doc(customerId).collection("myOrder").doc().id;
  const currency = CURRENCY.value().toLowerCase();

  let pi;
  try {
    pi = await stripe().paymentIntents.create({
      amount: lines.totalCents,
      currency,
      automatic_payment_methods: { enabled: true },
      description: `Treasure Chope order ${orderId}`,
      metadata: { orderId, customerId, restaurantId },
    });
  } catch (err) {
    logger.error("Stripe PaymentIntent creation failed", err);
    throw new HttpsError("internal", "Could not start the payment. Please try again.");
  }

  const common = {
    itemsList: lines.items,
    totalPrice: lines.totalCents / 100,
    amountCents: lines.totalCents,
    currency,
    status: AWAITING_PAYMENT,
    paymentStatus: "unpaid",
    paymentIntentId: pi.id,
    customerId,
    restaurantId,
    createdAt: FieldValue.serverTimestamp(),
  };
  const refs = orderRefs(customerId, restaurantId, orderId);
  const batch = db.batch();
  // the same shape the old client-side orderNow() wrote, so the screens still work
  batch.set(refs.mine, { ...publicProfile(restaurantSnap.data()), ...common });
  batch.set(refs.theirs, { ...publicProfile(customerSnap.data()), userUid: customerId, ...common });
  await batch.commit();

  return { orderId, clientSecret: pi.client_secret, amountCents: lines.totalCents, currency };
});

exports.stripeWebhook = onRequest(
  { secrets: [STRIPE_SECRET_KEY, STRIPE_WEBHOOK_SECRET] },
  async (req, res) => {
    if (req.method !== "POST") {
      res.status(405).send("Method Not Allowed");
      return;
    }

    let event;
    try {
      event = stripe().webhooks.constructEvent(
        req.rawBody,
        req.get("stripe-signature"),
        STRIPE_WEBHOOK_SECRET.value()
      );
    } catch (err) {
      logger.warn("Rejected webhook with a bad signature", err.message);
      res.status(400).send(`Webhook Error: ${err.message}`);
      return;
    }

    if (event.livemode) {
      logger.warn(`Ignoring LIVE-mode event ${event.id}; this app only runs in test mode.`);
      res.status(200).send("ignored live event");
      return;
    }

    try {
      if (event.type === "payment_intent.succeeded") {
        await markPaid(event.data.object);
      } else if (event.type === "payment_intent.payment_failed") {
        await markFailed(event.data.object);
      } else if (event.type === "refund.updated" || event.type === "charge.refund.updated") {
        await handleRefundUpdated(event.data.object);
      }
      res.status(200).json({ received: true });
    } catch (err) {
      // 500 so Stripe retries; it keeps trying for about three days
      logger.error(`Failed to handle ${event.type}`, err);
      res.status(500).send("handler error");
    }
  }
);

function orderFromMetadata(pi) {
  const { orderId, customerId, restaurantId } = pi.metadata || {};
  if (!orderId || !customerId || !restaurantId) {
    logger.warn("PaymentIntent without order metadata", pi.id);
    return null;
  }
  return { orderId, refs: orderRefs(customerId, restaurantId, orderId) };
}

// Only ever moves an order out of "unpaid", so a redelivered event is a no-op and
// cannot rewind an order the restaurant has already worked on.
async function markPaid(pi) {
  const order = orderFromMetadata(pi);
  if (!order) return;
  await db.runTransaction(async (tx) => {
    const snap = await tx.get(order.refs.mine);
    if (!snap.exists) {
      // nothing to attach the money to, so a person has to refund it by hand
      logger.error(`Payment ${pi.id} for missing order ${order.orderId}; refund in the dashboard`);
      return;
    }
    const expected = snap.get("paymentIntentId");
    if (expected && expected !== pi.id) {
      // metadata pointing at someone else's order would otherwise mark this one paid
      logger.error(`Payment ${pi.id} does not match order ${order.orderId} (${expected})`);
      return;
    }
    if (!canTransition(snap.get("paymentStatus"), "paid")) return; // already handled
    if (snap.get("status") === CANCELLED) {
      // cancelOrder cancels the PaymentIntent first and a cancelled one cannot
      // succeed, so this should be unreachable. Shout rather than act on a guess.
      logger.error(`Payment ${pi.id} landed on cancelled order ${order.orderId}; refund by hand`);
      return;
    }
    writeBoth(tx, order.refs, {
      status: PENDING,
      paymentStatus: "paid",
      paidAt: FieldValue.serverTimestamp(),
    });
  });
}

// The only function that writes paymentStatus. `facts` is a record of something
// that happened -- a refund id, an attempt count -- so it is written whether or not
// the status itself may move. It deliberately cannot write the order's `status`:
// passing that through here is what let a redelivered event rewind a collected
// order to PENDING in an earlier version.
async function setPaymentStatus(refs, next, facts = {}) {
  return db.runTransaction(async (tx) => {
    const snap = await tx.get(refs.mine);
    if (!snap.exists) return false;
    const fields = { ...facts };
    delete fields.status;
    delete fields.paidAt;
    if (canTransition(snap.get("paymentStatus"), next)) fields.paymentStatus = next;
    if (Object.keys(fields).length === 0) return false;
    writeBoth(tx, refs, fields);
    return fields.paymentStatus !== undefined;
  });
}

// Idempotent without storing anything: Stripe is asked what refunds the payment
// already has. A refund covering the charge is this order's refund, whoever made
// it. Otherwise one is created under a key derived from how many refunds exist, so
// a retry after a failure gets a fresh key -- Stripe replays a cached error for 24h
// under the same key, and an attempt counter of our own could drift from reality.
async function refundOnce(pi, orderId, attempt) {
  const existing = await stripe().refunds.list({ payment_intent: pi.id, limit: 10 });
  const refunds = (existing && existing.data) || [];
  const live = refunds.filter((r) => r.status !== "failed" && r.status !== "canceled");
  const covering = live.find((r) => r.amount >= pi.amount);
  if (covering) return covering; // already refunded, by us or by a person
  if (live.length) {
    // a part refund was made elsewhere; create() sends back whatever is left, so
    // the customer still ends up whole, but say so since the amounts differ
    logger.warn(`Order ${orderId} already had a partial refund; refunding the remainder`);
  }
  // A failed attempt must not reuse its key: Stripe replays the cached error for
  // 24 hours, and an API error leaves no refund object to count instead.
  return stripe().refunds.create(
    { payment_intent: pi.id },
    { idempotencyKey: `refund-${orderId}-${attempt}` }
  );
}

async function markFailed(pi) {
  const order = orderFromMetadata(pi);
  if (!order) return;
  await db.runTransaction(async (tx) => {
    const snap = await tx.get(order.refs.mine);
    // the guard refuses paid -> failed, so a late failure cannot unpay a paid order
    if (!snap.exists || !canTransition(snap.get("paymentStatus"), "failed")) return;
    writeBoth(tx, order.refs, { paymentStatus: "failed" });
  });
}

// A refund can land as pending and settle later, and a person can refund from the
// Stripe dashboard. Either way this is how the order finds out.
async function handleRefundUpdated(refund) {
  if (!refund || !refund.payment_intent) return;
  const pi = await stripe().paymentIntents.retrieve(refund.payment_intent);
  const order = orderFromMetadata(pi);
  if (!order) return;
  if (refund.amount && pi.amount && refund.amount < pi.amount) {
    // a goodwill refund of part of the order is not the order being refunded, and
    // saying it was would stop the restaurant fulfilling food that is still paid for
    logger.warn(`Partial refund ${refund.id} on ${pi.id}; payment status unchanged`);
    return;
  }
  await setPaymentStatus(order.refs, refundPaymentStatus(refund), { refundId: refund.id });
}

exports.cancelOrder = onCall({ secrets: [STRIPE_SECRET_KEY] }, async (request) => {
  if (!request.auth) throw new HttpsError("unauthenticated", "You must be logged in.");
  const customerId = request.auth.uid;
  const { orderId } = request.data || {};
  if (typeof orderId !== "string" || !orderId) {
    throw new HttpsError("invalid-argument", "orderId is required.");
  }

  const mineRef = db.collection("users").doc(customerId).collection("myOrder").doc(orderId);
  const snap = await mineRef.get();
  if (!snap.exists) throw new HttpsError("not-found", "Order not found.");
  const order = snap.data();
  const refs = orderRefs(customerId, order.restaurantId, orderId);

  // a cancel whose refund never finished can be asked for again
  const owedARefund = order.status === CANCELLED && OWED_A_REFUND.includes(order.paymentStatus);
  if (order.status === CANCELLED && !owedARefund) return { status: CANCELLED, refunded: false };

  if (order.paymentStatus === "paid" || owedARefund) {
    return refundAndCancel(orderId, order, refs);
  }
  if (order.status !== AWAITING_PAYMENT && order.status !== PENDING) {
    throw new HttpsError(
      "failed-precondition",
      "This order can no longer be cancelled because the restaurant has started on it."
    );
  }

  // Cancel the payment before the order. Stripe will not let a cancelled
  // PaymentIntent succeed afterwards, so no payment can land on a cancelled order.
  if (order.paymentIntentId) {
    try {
      await stripe().paymentIntents.cancel(order.paymentIntentId);
    } catch (err) {
      // Stripe refusing to cancel is the strongest signal that money may still
      // arrive, so decide on what the PaymentIntent actually says, not on the error.
      const live = await stripe().paymentIntents.retrieve(order.paymentIntentId);
      const status = live && live.status;

      if (status === "succeeded") {
        // it went through while we were cancelling, or the webhook never arrived
        await markPaid(live);
        return refundAndCancel(orderId, { ...order, paymentStatus: "paid" }, refs);
      }
      if (MONEY_STILL_MOVING.includes(status)) {
        // cancelling the order now would strand the payment on a cancelled order,
        // and there would be nothing to refund against
        logger.warn(`Cannot cancel ${orderId}: PaymentIntent is ${status}`);
        throw new HttpsError(
          "failed-precondition",
          "Your payment is still going through. Please wait a moment and try again."
        );
      }
      // genuinely nothing to collect: already cancelled, or never confirmed
      logger.info(`PaymentIntent for ${orderId} was not cancellable: ${err.message}`);
    }
  }

  await db.runTransaction(async (tx) => {
    const fresh = await tx.get(mineRef);
    if (!fresh.exists || fresh.get("status") === CANCELLED) return;
    if (fresh.get("paymentStatus") === "paid") return; // raced us; leave it alone
    writeBoth(tx, refs, { status: CANCELLED, cancelledAt: FieldValue.serverTimestamp() });
  });

  return { status: CANCELLED, refunded: false };
});

// The order is cancelled and the money sent back. The debt is written down before
// Stripe is called, so a failure in the middle leaves an order that says it is owed
// a refund rather than one that looks settled.
async function refundAndCancel(orderId, order, refs) {
  if (!order.paymentIntentId) {
    logger.error(`Order ${orderId} owes a refund but has no paymentIntentId`);
    throw new HttpsError(
      "internal",
      "This order needs a refund but we cannot issue it automatically. Please contact the restaurant."
    );
  }

  await db.runTransaction(async (tx) => {
    const fresh = await tx.get(refs.mine);
    if (!fresh.exists) return;
    const fields = { status: CANCELLED, cancelledAt: FieldValue.serverTimestamp() };
    if (canTransition(fresh.get("paymentStatus"), "refund_pending")) {
      fields.paymentStatus = "refund_pending";
    }
    writeBoth(tx, refs, fields);
  });

  const attempt = order.refundAttempts || 0;
  let refund;
  try {
    const pi = await stripe().paymentIntents.retrieve(order.paymentIntentId);
    refund = await refundOnce(pi, orderId, attempt);
  } catch (err) {
    logger.error(`Refund failed for order ${orderId}`, err);
    // the only place the attempt is counted, so it cannot drift
    await setPaymentStatus(refs, "refund_failed", { refundAttempts: attempt + 1 });
    throw new HttpsError(
      "internal",
      "The order is cancelled but the refund did not go through. Please contact the restaurant."
    );
  }

  const next = refundPaymentStatus(refund);
  await setPaymentStatus(refs, next, { refundId: refund.id });
  return { status: CANCELLED, refunded: next === "refunded", refundPending: next === "refund_pending" };
}
