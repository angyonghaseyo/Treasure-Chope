"use strict";

// Stripe payments, test mode only. Three functions:
//
//   createPaymentIntent  the order and the PaymentIntent, priced from the menu
//   stripeWebhook        Stripe tells us the payment landed; the order becomes PENDING
//   cancelOrder          the customer backs out before paying
//
// A paid order is not cancellable here. Refunds are made in the Stripe dashboard,
// by a person, which is why this file has no refund code at all.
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
    if (snap.get("paymentStatus") !== "unpaid") return; // already handled
    if (snap.get("status") === CANCELLED) {
      // cancelOrder cancels the PaymentIntent first and a cancelled one cannot
      // succeed, so this should be unreachable. Shout rather than refund silently.
      logger.error(`Payment ${pi.id} landed on cancelled order ${order.orderId}; refund in the dashboard`);
      return;
    }
    writeBoth(tx, order.refs, {
      status: PENDING,
      paymentStatus: "paid",
      paidAt: FieldValue.serverTimestamp(),
    });
  });
}

async function markFailed(pi) {
  const order = orderFromMetadata(pi);
  if (!order) return;
  await db.runTransaction(async (tx) => {
    const snap = await tx.get(order.refs.mine);
    // only an order still waiting: a failed earlier attempt must not unpay a paid one
    if (!snap.exists || snap.get("paymentStatus") !== "unpaid") return;
    writeBoth(tx, order.refs, { paymentStatus: "failed" });
  });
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

  if (order.status === CANCELLED) return { status: CANCELLED }; // already done
  if (order.paymentStatus === "paid") {
    throw new HttpsError(
      "failed-precondition",
      "This order has been paid for. Please contact the restaurant to cancel and be refunded."
    );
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
      const live = await stripe().paymentIntents.retrieve(order.paymentIntentId);
      if (live && live.status === "succeeded") {
        // the payment went through while we were cancelling, or a webhook was lost
        await markPaid(live);
        throw new HttpsError(
          "failed-precondition",
          "Your payment went through, so the order stands. Please contact the restaurant to cancel and be refunded."
        );
      }
      // already cancelled, or never confirmed: either way there is nothing to collect
      logger.info(`PaymentIntent for ${orderId} was not cancellable: ${err.message}`);
    }
  }

  await db.runTransaction(async (tx) => {
    const fresh = await tx.get(mineRef);
    if (!fresh.exists || fresh.get("status") === CANCELLED) return;
    if (fresh.get("paymentStatus") === "paid") return; // raced us; leave it alone
    writeBoth(tx, refs, { status: CANCELLED, cancelledAt: FieldValue.serverTimestamp() });
  });

  return { status: CANCELLED };
});
