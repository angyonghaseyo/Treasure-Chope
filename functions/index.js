"use strict";

// Stripe payments, test mode only.
//
// At checkout the customer's card is held, not charged. The restaurant accepting
// the order is what charges it, and a customer who cancels before then has the
// hold released -- so this app never refunds anything, and every race between the
// two is settled by Stripe, which will not let a payment be both captured and
// cancelled.
//
// Every write to an order happens in this file. Browsers only read orders, which
// is what lets the security rules stay simple and the order's fields be trusted.
//
//   createPaymentIntent  customer    prices the basket from the menu, holds the card
//   checkPayment         customer    brings the order up to date after checkout
//   cancelOrder          customer    releases the hold, before the restaurant accepts
//   submitReview         customer    reviews a collected order and counts the rating
//   advanceOrder         restaurant  accept (charges the card), ready, collected
//   stripeWebhook        Stripe      keeps orders in step with their payments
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
const { buildOrderLines, assertTestKey, assertMinorUnits } = require("./lib/pricing");
const { STATUS, PREVIOUS_STEP, isOpen, reconcile } = require("./lib/order-state");

initializeApp();
const db = getFirestore();

const STRIPE_SECRET_KEY = defineSecret("STRIPE_SECRET_KEY");
const STRIPE_WEBHOOK_SECRET = defineSecret("STRIPE_WEBHOOK_SECRET");
const CURRENCY = defineString("STRIPE_CURRENCY", { default: "sgd" });

// Singapore. If you change this, change REACT_APP_FIREBASE_FUNCTIONS_REGION too.
setGlobalOptions({ region: "asia-southeast1", maxInstances: 3 }); // caps the bill if someone floods the endpoints

// events whose object carries a payment_intent and may have refunded part of it
const REFUND_EVENTS = [
  "charge.refunded",
  "charge.refund.updated",
  "refund.created",
  "refund.updated",
  "refund.failed",
];

let stripeClient;
function stripe() {
  if (!stripeClient) {
    const key = STRIPE_SECRET_KEY.value();
    assertTestKey(key);
    stripeClient = new Stripe(key);
  }
  return stripeClient;
}

// The current state of a payment, with its charge, straight from Stripe. Decisions
// are made on this rather than on an event's copy, so the order events arrive in
// does not matter.
function retrievePayment(id) {
  return stripe().paymentIntents.retrieve(id, { expand: ["latest_charge"] });
}

function requireAuth(request) {
  if (!request.auth) throw new HttpsError("unauthenticated", "You must be logged in.");
  return request.auth.uid;
}

// a document id: a "/" in it would address a different document altogether
function requireId(data, key) {
  const value = data && data[key];
  if (typeof value !== "string" || !value || value.includes("/") || value === "." || value === "..") {
    throw new HttpsError("invalid-argument", `${key} is required.`);
  }
  return value;
}

// The few fields the screens show about the other party. Only these are copied
// from a profile into an order: a profile is written by its owner, and a field
// there that shares a name with an order field -- id, rating, amountRefundedCents
// -- would otherwise end up steering the order.
function displayedProfile(data) {
  const shown = {};
  for (const key of ["userName", "userEmail"]) {
    if (typeof data[key] === "string") shown[key] = data[key];
  }
  return shown;
}

// an order is stored twice: the customer's copy and the restaurant's
function myOrderRef(customerId, orderId) {
  return db.collection("users").doc(customerId).collection("myOrder").doc(orderId);
}

function orderRequestRef(restaurantId, orderId) {
  return db.collection("users").doc(restaurantId).collection("orderRequest").doc(orderId);
}

// This Firebase project. A Stripe test account shared by a local emulator and the
// deployed app sends each of them the other's events.
function thisProject() {
  try {
    return JSON.parse(process.env.FIREBASE_CONFIG || "{}").projectId || process.env.GCLOUD_PROJECT;
  } catch (err) {
    return process.env.GCLOUD_PROJECT;
  }
}

// Only our server creates PaymentIntents, and it records whose order each one pays
// for, so this is the one place an order's identity can be trusted from.
function refsFromPayment(pi) {
  const { orderId, customerId, restaurantId, project } = pi.metadata || {};
  if (!orderId || !customerId || !restaurantId) return null;
  if (project && project !== thisProject()) return null; // another environment's order
  return {
    orderId,
    mine: myOrderRef(customerId, orderId),
    theirs: orderRequestRef(restaurantId, orderId),
  };
}

function assertPaymentIsFor(pi, expected) {
  const metadata = pi.metadata || {};
  for (const [key, value] of Object.entries(expected)) {
    if (metadata[key] !== value) {
      logger.error(`PaymentIntent ${pi.id} does not match ${key} ${value}`);
      throw new HttpsError("permission-denied", "This payment does not belong to this order.");
    }
  }
}

function stamp(fields) {
  const now = FieldValue.serverTimestamp();
  const stamped = { ...fields };
  if (fields.paymentStatus === "authorized") stamped.authorizedAt = now;
  if (fields.paymentStatus === "paid") stamped.paidAt = now;
  if (fields.status === STATUS.CANCELLED) stamped.cancelledAt = now;
  return stamped;
}

// Every change to an order goes through here: one transaction over both copies,
// written only if `decide` -- shown the order as it is at that moment -- returns
// fields. The first copy that exists is the one decided on. A copy that does not
// exist is left alone rather than recreated as a stub.
async function changeOrder(refs, decide) {
  const targets = refs.filter(Boolean);
  return db.runTransaction(async (tx) => {
    const snaps = await Promise.all(targets.map((ref) => tx.get(ref)));
    const existing = snaps.filter((snap) => snap.exists);
    if (!existing.length) return null;
    const order = existing[0].data();
    const fields = decide(order);
    if (!fields) return null;
    const stamped = stamp(fields);
    existing.forEach((snap) => tx.update(snap.ref, stamped));
    return { order, fields: stamped };
  });
}

// Makes an order agree with what Stripe says about its payment.
async function applyPayment(pi) {
  const refs = refsFromPayment(pi);
  if (!refs) {
    logger.warn("PaymentIntent without order metadata", pi.id);
    return null;
  }
  const result = await changeOrder([refs.mine, refs.theirs], (order) =>
    order.paymentIntentId === pi.id ? reconcile(order, pi) : null
  );
  if (!result && pi.status === "succeeded") {
    // money was taken, so it must belong to an order someone can still see --
    // unless it was refunded, in which case it is accounted for
    const snap = await refs.mine.get();
    const accountedFor =
      snap.exists &&
      snap.get("paymentIntentId") === pi.id &&
      (snap.get("status") !== STATUS.CANCELLED || snap.get("paymentStatus") === "refunded");
    if (!accountedFor) {
      logger.error(
        `Payment ${pi.id} was charged but order ${refs.orderId} is not live; refund it in the Stripe dashboard`
      );
    }
  }
  return result;
}

// A bank pulling a payment back. It is not something this app decides, so it is
// recorded on the order and answered in the Stripe dashboard. The dispute is read
// fresh from Stripe, like payments are, so the order events arrive in does not matter.
async function recordDispute(event) {
  const dispute = await stripe().disputes.retrieve(event.id);
  const pi = await retrievePayment(dispute.payment_intent);
  const refs = refsFromPayment(pi);
  if (!refs) return;
  logger.error(
    `Order ${refs.orderId} has a dispute (${dispute.status}); respond in the Stripe dashboard`
  );
  await changeOrder([refs.mine, refs.theirs], (order) =>
    order.paymentIntentId === pi.id &&
    (order.disputeId !== dispute.id || order.disputeStatus !== dispute.status)
      ? { disputeId: dispute.id, disputeStatus: dispute.status || "unknown" }
      : null
  );
}

// What the landing page counts: the same documents the restaurant's screen used to
// write itself -- a parent per person, and a copy of the order under each.
async function archiveCollected(restaurantId, customerId, orderId) {
  const order = (await orderRequestRef(restaurantId, orderId).get()).data();
  if (!order) return;
  const places = [[restaurantId, "completedOrdersForOneRestaurant"]];
  if (customerId) places.push([customerId, "completedOrdersForOneUser"]);
  for (const [owner, collection] of places) {
    const parent = db.collection("orders").doc(owner);
    try {
      await parent.create({ createdAt: FieldValue.serverTimestamp() });
    } catch (err) {
      if (err.code !== 6) throw err; // 6 is ALREADY_EXISTS: keep the first createdAt
    }
    await parent.collection(collection).doc(orderId).set(order);
  }
}

exports.createPaymentIntent = onCall({ secrets: [STRIPE_SECRET_KEY] }, async (request) => {
  const customerId = requireAuth(request);
  const restaurantId = requireId(request.data, "restaurantId");
  const { itemIds } = request.data || {};
  if (
    !Array.isArray(itemIds) ||
    !itemIds.every((id) => typeof id === "string" && id && !id.includes("/"))
  ) {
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
  // getAll() refuses an empty list; an empty basket is reported by buildOrderLines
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

  // a refused key or currency is a misconfiguration, so say so rather than
  // "please try again", which would hide it behind what looks like a passing fault
  let client;
  try {
    assertMinorUnits(currency);
    client = stripe();
  } catch (err) {
    logger.error("Payments are misconfigured", err);
    throw new HttpsError("failed-precondition", err.message);
  }

  let pi;
  try {
    pi = await client.paymentIntents.create({
      amount: lines.totalCents,
      currency,
      // hold the card now; the restaurant accepting the order is what charges it
      capture_method: "manual",
      // a hold needs a method that supports one: cards do, PayNow does not.
      // (payment_method_types was removed from the API; this replaced it.)
      allowed_payment_method_types: ["card"],
      description: `Treasure Chope order ${orderId}`,
      metadata: { orderId, customerId, restaurantId, project: thisProject() },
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
    status: STATUS.AWAITING_PAYMENT,
    paymentStatus: "unpaid",
    paymentIntentId: pi.id,
    customerId,
    restaurantId,
    createdAt: FieldValue.serverTimestamp(),
  };
  const batch = db.batch();
  // the fields the old client-side orderNow() gave the screens, from ids we know
  batch.set(myOrderRef(customerId, orderId), {
    ...displayedProfile(restaurantSnap.data()),
    userUid: restaurantId,
    ...common,
  });
  batch.set(orderRequestRef(restaurantId, orderId), {
    ...displayedProfile(customerSnap.data()),
    userUid: customerId,
    ...common,
  });
  await batch.commit();

  return { orderId, clientSecret: pi.client_secret, amountCents: lines.totalCents, currency };
});

// Called by the browser once the card is confirmed, so the order reaches the
// restaurant straight away rather than waiting on the webhook. It only ever makes
// the order agree with Stripe, so calling it more than once is harmless.
exports.checkPayment = onCall({ secrets: [STRIPE_SECRET_KEY] }, async (request) => {
  const customerId = requireAuth(request);
  const orderId = requireId(request.data, "orderId");
  const snap = await myOrderRef(customerId, orderId).get();
  if (!snap.exists) throw new HttpsError("not-found", "Order not found.");
  const paymentIntentId = snap.get("paymentIntentId");
  if (paymentIntentId) {
    const pi = await retrievePayment(paymentIntentId);
    assertPaymentIsFor(pi, { orderId, customerId });
    await applyPayment(pi);
  }
  const now = (await myOrderRef(customerId, orderId).get()).data() || {};
  return { status: now.status, paymentStatus: now.paymentStatus || null };
});

exports.cancelOrder = onCall({ secrets: [STRIPE_SECRET_KEY] }, async (request) => {
  const customerId = requireAuth(request);
  const orderId = requireId(request.data, "orderId");
  const snap = await myOrderRef(customerId, orderId).get();
  if (!snap.exists) throw new HttpsError("not-found", "Order not found.");
  const order = snap.data();

  if (order.status === STATUS.CANCELLED) return { status: STATUS.CANCELLED };
  if (!isOpen(order)) {
    throw new HttpsError(
      "failed-precondition",
      "The restaurant has already accepted this order, so it can no longer be cancelled here. Please contact the restaurant."
    );
  }

  if (order.paymentIntentId) {
    // The order is cancelled only once Stripe says the payment is cancelled, and a
    // cancelled payment can never be charged -- so no money can ever arrive for an
    // order that has been cancelled.
    let pi = await retrievePayment(order.paymentIntentId);
    assertPaymentIsFor(pi, { orderId, customerId });
    if (pi.status !== "canceled" && pi.status !== "succeeded") {
      try {
        await stripe().paymentIntents.cancel(pi.id);
      } catch (err) {
        logger.warn(`Could not cancel PaymentIntent ${pi.id}: ${err.message}`);
      }
      pi = await retrievePayment(pi.id); // decide on what Stripe says now, not on the error
    }
    // both copies are found through the payment, never through a field a person typed
    await applyPayment(pi);
    if (pi.status === "succeeded") {
      throw new HttpsError(
        "failed-precondition",
        "Your card has already been charged because the restaurant accepted this order. Please contact the restaurant."
      );
    }
    if (pi.status !== "canceled") {
      throw new HttpsError(
        "unavailable",
        "We could not release your payment just now. Please try again in a moment."
      );
    }
    return { status: STATUS.CANCELLED };
  }

  // an order from before payments were taken has nothing to release
  const refs = [myOrderRef(customerId, orderId)];
  const restaurantId = order.restaurantId || order.userUid;
  if (restaurantId) {
    const theirsRef = orderRequestRef(restaurantId, orderId);
    const theirs = await theirsRef.get();
    // only the restaurant's copy that really is this customer's order
    if (theirs.exists && (theirs.get("customerId") || theirs.get("userUid")) === customerId) {
      refs.push(theirsRef);
    }
  }
  await changeOrder(refs, (current) => (isOpen(current) ? { status: STATUS.CANCELLED } : null));
  return { status: STATUS.CANCELLED };
});

exports.submitReview = onCall(async (request) => {
  const customerId = requireAuth(request);
  const orderId = requireId(request.data, "orderId");
  const data = request.data || {};
  const review = typeof data.review === "string" ? data.review.trim() : "";
  const rating = Number(data.rating);
  if (!review || review.length > 5000) {
    throw new HttpsError("invalid-argument", "Please write a review of up to 5000 characters.");
  }
  if (!Number.isInteger(rating) || rating < 1 || rating > 5) {
    throw new HttpsError("invalid-argument", "The rating must be a whole number from 1 to 5.");
  }

  const mineRef = myOrderRef(customerId, orderId);
  await db.runTransaction(async (tx) => {
    const mine = await tx.get(mineRef);
    if (!mine.exists) throw new HttpsError("not-found", "Order not found.");
    const order = mine.data();
    if (order.status !== STATUS.COLLECTED) {
      throw new HttpsError("failed-precondition", "An order can be reviewed once it has been collected.");
    }
    const restaurantId = order.restaurantId || order.userUid;
    if (!restaurantId) throw new HttpsError("failed-precondition", "This order cannot be reviewed.");

    const theirsRef = orderRequestRef(restaurantId, orderId);
    const restaurantRef = db.collection("users").doc(restaurantId);
    const [theirs, restaurant] = await Promise.all([tx.get(theirsRef), tx.get(restaurantRef)]);
    const theirsIsThisOrder =
      theirs.exists && (theirs.get("customerId") || theirs.get("userUid")) === customerId;
    // the restaurant's own copy must confirm this order, or anyone could rate anyone
    if (!theirsIsThisOrder) {
      throw new HttpsError("failed-precondition", "This order cannot be reviewed.");
    }
    const reviewed = (snap) => snap.get("review") || snap.get("rating");
    if (reviewed(mine) || reviewed(theirs)) {
      throw new HttpsError("already-exists", "You have already reviewed this order.");
    }

    tx.update(mineRef, { review, rating });
    tx.update(theirsRef, { review, rating });
    // counted here, once per collected order, so a rating cannot be added by anyone
    // who did not order, nor twice by someone who did
    if (restaurant.exists) {
      tx.update(restaurantRef, {
        totalRatingSummation: (Number(restaurant.get("totalRatingSummation")) || 0) + rating,
        totalOrdersRated: (Number(restaurant.get("totalOrdersRated")) || 0) + 1,
      });
    }
  });
  return { review, rating };
});

exports.advanceOrder = onCall({ secrets: [STRIPE_SECRET_KEY] }, async (request) => {
  const restaurantId = requireAuth(request);
  const orderId = requireId(request.data, "orderId");
  const status = request.data && request.data.status;
  const from = PREVIOUS_STEP[status];
  if (!from) throw new HttpsError("invalid-argument", `An order cannot be moved to ${status}.`);

  // the restaurant's own copy, so a restaurant can only move its own orders
  const theirsRef = orderRequestRef(restaurantId, orderId);
  const snap = await theirsRef.get();
  if (!snap.exists) throw new HttpsError("not-found", "Order not found.");
  const order = snap.data();
  const customerId = order.customerId || order.userUid;

  if (order.status === status) {
    // a second click, or a retry after a lost reply; the archive is safe to repeat
    if (status === STATUS.COLLECTED) await archiveCollected(restaurantId, customerId, orderId);
    return { status, alreadyApplied: true };
  }
  if (order.status === STATUS.CANCELLED) {
    throw new HttpsError("failed-precondition", "This order was cancelled.");
  }
  if (order.status !== from) {
    throw new HttpsError(
      "failed-precondition",
      `This order is ${order.status}, so it cannot be moved to ${status}.`
    );
  }

  // the customer's copy, only if it really is this restaurant's order
  const refs = [theirsRef];
  if (customerId) {
    const mineRef = myOrderRef(customerId, orderId);
    const mine = await mineRef.get();
    if (mine.exists && (mine.get("restaurantId") || mine.get("userUid")) === restaurantId) {
      refs.push(mineRef);
    }
  }

  // An order with a payment never moves forward until the money is taken. That is
  // normally this accept step, but it also covers an order that reached a later
  // step some other way, so nothing is ever handed over without being charged.
  const fields = { status };
  if (order.paymentIntentId && order.paymentStatus !== "paid") {
    let pi = await retrievePayment(order.paymentIntentId);
    assertPaymentIsFor(pi, customerId ? { orderId, restaurantId, customerId } : { orderId, restaurantId });
    if (pi.status === "requires_capture") {
      try {
        await stripe().paymentIntents.capture(pi.id);
      } catch (err) {
        logger.warn(`Could not capture PaymentIntent ${pi.id}: ${err.message}`);
      }
      pi = await retrievePayment(pi.id); // decide on what Stripe says now, not on the error
    }
    if (pi.status === "canceled") {
      await applyPayment(pi); // released or expired: take it off the restaurant's list
      throw new HttpsError(
        "failed-precondition",
        "The customer cancelled this order, or the card hold expired, so it has been taken off your list."
      );
    }
    if (pi.status !== "succeeded") {
      throw new HttpsError("failed-precondition", "This order has not been paid for, so it cannot be started.");
    }
    fields.paymentStatus = "paid";
  }

  let result;
  try {
    result = await changeOrder(refs, (current) =>
      current.status === from && current.paymentIntentId === order.paymentIntentId ? fields : null
    );
  } catch (err) {
    if (fields.paymentStatus === "paid") {
      // charged, but the order did not move: pressing the button again finishes it
      logger.error(`Order ${orderId} was charged but not moved to ${status}`, err);
      throw new HttpsError(
        "aborted",
        "The payment was taken but the order did not update. Please press the button again."
      );
    }
    throw err;
  }
  if (!result) {
    const now = (await theirsRef.get()).data();
    if (!now || now.status !== status) {
      throw new HttpsError(
        "aborted",
        "This order changed while you were updating it. Please refresh and try again."
      );
    }
  }
  if (status === STATUS.COLLECTED) await archiveCollected(restaurantId, customerId, orderId);
  return { status };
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
      // the raw bytes Stripe signed; a parsed and re-serialised body would not match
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
      const object = event.data.object;
      if (event.type.startsWith("payment_intent.")) {
        await applyPayment(await retrievePayment(object.id));
      } else if (REFUND_EVENTS.includes(event.type) && object.payment_intent) {
        await applyPayment(await retrievePayment(object.payment_intent));
      } else if (event.type.startsWith("charge.dispute.") && object.payment_intent) {
        await recordDispute(object);
      }
      // answered only after the write: responding ends the invocation
      res.status(200).json({ received: true });
    } catch (err) {
      // 500 so Stripe retries; it keeps trying for about three days
      logger.error(`Failed to handle ${event.type}`, err);
      res.status(500).send("handler error");
    }
  }
);
