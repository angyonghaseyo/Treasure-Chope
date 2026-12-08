"use strict";

// Stripe payment functions (test mode only!)
//
// createPaymentIntent -> makes the order + payment intent
// stripeWebhook       -> stripe tells us when payment goes through, order becomes PENDING
// cancelOrder         -> customer cancels, we refund if they already paid
//
// keys go in firebase secrets or functions/.secret.local, see STRIPE_SETUP.md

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

// singapore region. if you change this, change REACT_APP_FIREBASE_FUNCTIONS_REGION too
setGlobalOptions({ region: "asia-southeast1", maxInstances: 10 });

const STATUS = {
  AWAITING_PAYMENT: "AWAITING PAYMENT",
  PENDING: "PENDING",
  CANCELLED: "CANCELLED",
  IN_PROGRESS: "IN PROGRESS",
  READY: "READY FOR COLLECTION",
  COLLECTED: "COLLECTED",
};

// what the restaurant may move an order to, from where
const RESTAURANT_TRANSITIONS = {
  [STATUS.IN_PROGRESS]: [STATUS.PENDING],
  [STATUS.READY]: [STATUS.IN_PROGRESS],
  [STATUS.COLLECTED]: [STATUS.READY],
};

// don't copy these into order docs
const PRIVATE_USER_FIELDS = ["userPassword"];

let stripeClient;
function stripe() {
  if (!stripeClient) {
    const key = STRIPE_SECRET_KEY.value();
    assertTestKey(key);
    stripeClient = new Stripe(key);
  }
  return stripeClient;
}

function publicProfile(data) {
  const copy = { ...data };
  PRIVATE_USER_FIELDS.forEach((field) => delete copy[field]);
  return copy;
}

function orderRefs(customerId, restaurantId, orderId) {
  return {
    myOrder: db.collection("users").doc(customerId).collection("myOrder").doc(orderId),
    orderRequest: db
      .collection("users")
      .doc(restaurantId)
      .collection("orderRequest")
      .doc(orderId),
  };
}

// orders are stored twice (customer + restaurant), keep both in sync
function refundPaymentStatus(refund) {
  if (refund.status === "failed" || refund.status === "canceled") return "refund_failed";
  return refund.status === "succeeded" ? "refunded" : "refund_pending"; // pending refunds are not money back yet
}

function updateBoth(batchOrTx, refs, fields) {
  batchOrTx.set(refs.myOrder, fields, { merge: true }); // merge so a missing copy cannot fail the whole webhook
  batchOrTx.set(refs.orderRequest, fields, { merge: true });
}

// create order + payment intent
exports.createPaymentIntent = onCall({ secrets: [STRIPE_SECRET_KEY] }, async (request) => {
  if (!request.auth) {
    throw new HttpsError("unauthenticated", "You must be logged in to order.");
  }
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
  if (!customerSnap.exists) {
    throw new HttpsError("failed-precondition", "Your profile was not found.");
  }
  if (customerSnap.get("isRestaurant")) {
    throw new HttpsError("permission-denied", "Restaurant accounts cannot place orders.");
  }
  if (!restaurantSnap.exists || !restaurantSnap.get("isRestaurant")) {
    throw new HttpsError("not-found", "Restaurant not found.");
  }

  const menuRef = db.collection("users").doc(restaurantId).collection("menuItems");
  const uniqueIds = [...new Set(itemIds)];
  const menuSnaps = uniqueIds.length
    ? await db.getAll(...uniqueIds.map((id) => menuRef.doc(id)))
    : [];
  const menuItemsById = new Map(
    menuSnaps.filter((s) => s.exists).map((s) => [s.id, s.data()])
  );

  let lines;
  try {
    lines = buildOrderLines(itemIds, menuItemsById);
  } catch (err) {
    throw new HttpsError("failed-precondition", err.message);
  }

  const orderId = db.collection("users").doc(customerId).collection("myOrder").doc().id;
  const currency = CURRENCY.value().toLowerCase();

  let paymentIntent;
  try {
    paymentIntent = await stripe().paymentIntents.create(
      {
        amount: lines.totalCents,
        currency,
        automatic_payment_methods: { enabled: true },
        description: `Treasure Chope order ${orderId}`,
        metadata: { orderId, customerId, restaurantId },
      },
      { idempotencyKey: `create-${orderId}` }
    );
  } catch (err) {
    logger.error("Stripe PaymentIntent creation failed", err);
    throw new HttpsError("internal", "Could not start the payment. Please try again.");
  }

  const common = {
    itemsList: lines.items,
    totalPrice: lines.totalCents / 100,
    amountCents: lines.totalCents,
    currency,
    status: STATUS.AWAITING_PAYMENT,
    paymentStatus: "unpaid",
    paymentIntentId: paymentIntent.id,
    customerId,
    restaurantId,
    createdAt: FieldValue.serverTimestamp(),
  };
  const refs = orderRefs(customerId, restaurantId, orderId);
  const batch = db.batch();
  // same structure as the old orderNow()
  batch.set(refs.myOrder, { ...publicProfile(restaurantSnap.data()), ...common });
  batch.set(refs.orderRequest, {
    ...publicProfile(customerSnap.data()),
    userUid: customerId,
    ...common,
  });
  await batch.commit();

  return {
    orderId,
    clientSecret: paymentIntent.client_secret,
    amountCents: lines.totalCents,
    currency,
  };
});

// stripe webhook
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
      switch (event.type) {
        case "payment_intent.succeeded":
          await handlePaymentSucceeded(event.data.object);
          break;
        case "payment_intent.payment_failed":
          await setPaymentStatus(event.data.object, "failed");
          break;
        case "charge.refunded": {
          const charge = event.data.object;
          if (charge.payment_intent && charge.refunded) {
            const pi = await stripe().paymentIntents.retrieve(charge.payment_intent);
            await setPaymentStatus(pi, "refunded");
          }
          break;
        }
        case "refund.updated":
        case "charge.refund.updated": {
          const refund = event.data.object;
          if (refund.payment_intent) {
            const pi = await stripe().paymentIntents.retrieve(refund.payment_intent);
            await setPaymentStatus(pi, refundPaymentStatus(refund)); // a pending refund can still fail later
          }
          break;
        }
        default:
          break;
      }
      res.status(200).json({ received: true });
    } catch (err) {
      logger.error(`Failed to handle ${event.type}`, err);
      // stripe will retry if we return 500
      res.status(500).send("handler error");
    }
  }
);

async function handlePaymentSucceeded(pi) {
  const { orderId, customerId, restaurantId } = pi.metadata || {};
  if (!orderId || !customerId || !restaurantId) {
    logger.warn("PaymentIntent without order metadata", pi.id);
    return;
  }
  const refs = orderRefs(customerId, restaurantId, orderId);

  const outcome = await db.runTransaction(async (tx) => {
    const snap = await tx.get(refs.myOrder);
    if (!snap.exists) return "missing";
    const order = snap.data();
    if (order.paymentStatus === "paid" || order.paymentStatus === "refunded") return "duplicate";
    if (order.status === STATUS.CANCELLED) return "cancelled";
    updateBoth(tx, refs, {
      status: STATUS.PENDING,
      paymentStatus: "paid",
      paidAt: FieldValue.serverTimestamp(),
    });
    return "paid";
  });

  // order got cancelled before payment finished, so refund it
  if (outcome === "cancelled" || outcome === "missing") {
    logger.warn(`Payment for ${outcome} order ${orderId}; refunding`, pi.id);
    await stripe().refunds.create(
      { payment_intent: pi.id },
      { idempotencyKey: `refund-${orderId}` }
    );
  }
}

async function setPaymentStatus(pi, paymentStatus) {
  const { orderId, customerId, restaurantId } = pi.metadata || {};
  if (!orderId || !customerId || !restaurantId) return;
  const refs = orderRefs(customerId, restaurantId, orderId);
  const snap = await refs.myOrder.get();
  if (!snap.exists) return;
  // don't overwrite paid with failed (e.g. first card declined, second worked)
  if (paymentStatus === "failed" && snap.get("paymentStatus") === "paid") return;
  // stripe does not promise event order, so a late pending must not undo a settled refund
  if (paymentStatus === "refund_pending" && snap.get("paymentStatus") === "refunded") return;
  const batch = db.batch();
  updateBoth(batch, refs, { paymentStatus });
  await batch.commit();
}

// customer cancels
exports.cancelOrder = onCall({ secrets: [STRIPE_SECRET_KEY] }, async (request) => {
  if (!request.auth) {
    throw new HttpsError("unauthenticated", "You must be logged in.");
  }
  const customerId = request.auth.uid;
  const { orderId } = request.data || {};
  if (typeof orderId !== "string" || !orderId) {
    throw new HttpsError("invalid-argument", "orderId is required.");
  }

  const myOrderRef = db.collection("users").doc(customerId).collection("myOrder").doc(orderId);

  // cancel in a transaction first so the restaurant cant accept it at the same time
  const order = await db.runTransaction(async (tx) => {
    const snap = await tx.get(myOrderRef);
    if (!snap.exists) {
      throw new HttpsError("not-found", "Order not found.");
    }
    const data = snap.data();
    const refs = orderRefs(customerId, data.restaurantId, orderId);
    const requestSnap = await tx.get(refs.orderRequest); // read the restaurant copy too, so its accept conflicts with us
    const restaurantStatus = requestSnap.exists ? requestSnap.get("status") : data.status;
    if (
      data.status !== STATUS.PENDING &&
      data.status !== STATUS.AWAITING_PAYMENT
    ) {
      throw new HttpsError(
        "failed-precondition",
        "This order can no longer be cancelled because the restaurant has started on it."
      );
    }
    if (restaurantStatus !== STATUS.PENDING && restaurantStatus !== STATUS.AWAITING_PAYMENT) {
      throw new HttpsError(
        "failed-precondition",
        "This order can no longer be cancelled because the restaurant has started on it."
      );
    }
    const wasPaid = data.paymentStatus === "paid";
    updateBoth(tx, refs, {
      status: STATUS.CANCELLED,
      paymentStatus: wasPaid ? "refund_pending" : "cancelled",
      cancelledAt: FieldValue.serverTimestamp(),
    });
    return { ...data, wasPaid, refs };
  });

  if (!order.paymentIntentId) {
    return { status: STATUS.CANCELLED, refunded: false };
  }

  if (order.wasPaid) {
    try {
      const refund = await stripe().refunds.create(
        { payment_intent: order.paymentIntentId },
        { idempotencyKey: `refund-${orderId}` }
      );
      const paymentStatus = refundPaymentStatus(refund);
      const batch = db.batch();
      updateBoth(batch, order.refs, {
        paymentStatus,
        refundId: refund.id,
      });
      await batch.commit();
      return { status: STATUS.CANCELLED, refunded: paymentStatus === "refunded" };
    } catch (err) {
      logger.error(`Refund failed for order ${orderId}`, err);
      const batch = db.batch();
      updateBoth(batch, order.refs, { paymentStatus: "refund_failed" });
      await batch.commit();
      throw new HttpsError(
        "internal",
        "The order was cancelled but the refund failed. Please contact support."
      );
    }
  }

  // not paid yet, just cancel the payment intent
  try {
    await stripe().paymentIntents.cancel(order.paymentIntentId);
  } catch (err) {
    // probably already cancelled. if it got paid instead, the webhook refunds it
    logger.info(`Could not cancel PaymentIntent for ${orderId}: ${err.message}`);
  }
  return { status: STATUS.CANCELLED, refunded: false };
});

// restaurant moves an order along. both copies change together so a cancel
// landing at the same time cannot leave them disagreeing.
exports.updateOrderStatus = onCall(async (request) => {
  if (!request.auth) {
    throw new HttpsError("unauthenticated", "You must be logged in.");
  }
  const restaurantId = request.auth.uid;
  const { orderId, status } = request.data || {};
  if (typeof orderId !== "string" || !orderId) {
    throw new HttpsError("invalid-argument", "orderId is required.");
  }
  const allowedFrom = RESTAURANT_TRANSITIONS[status];
  if (!allowedFrom) {
    throw new HttpsError("invalid-argument", `Cannot move an order to ${status}.`);
  }

  const orderRequestRef = db
    .collection("users")
    .doc(restaurantId)
    .collection("orderRequest")
    .doc(orderId);

  return db.runTransaction(async (tx) => {
    const requestSnap = await tx.get(orderRequestRef);
    if (!requestSnap.exists) {
      throw new HttpsError("not-found", "Order not found.");
    }
    const current = requestSnap.data();
    const refs = orderRefs(current.customerId, restaurantId, orderId); // customer comes from the order, not the caller
    const mySnap = await tx.get(refs.myOrder); // read both, so a concurrent cancel conflicts with us
    if (current.status === status) {
      return { status, alreadyApplied: true }; // a retried call must not look like a failure
    }
    if (current.status === STATUS.CANCELLED || (mySnap.exists && mySnap.get("status") === STATUS.CANCELLED)) {
      throw new HttpsError("failed-precondition", "This order was cancelled by the customer.");
    }
    if (current.paymentStatus !== "paid") {
      throw new HttpsError("failed-precondition", "This order has not been paid for.");
    }
    if (!allowedFrom.includes(current.status)) {
      throw new HttpsError("failed-precondition", `Cannot go from ${current.status} to ${status}.`);
    }
    updateBoth(tx, refs, { status });
    return { status };
  });
});
