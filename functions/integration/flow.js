"use strict";
// The whole payment flow against the Firestore emulator, with Stripe faked so no
// real API calls are made. Run with: npm run test:integration (needs the Firebase
// CLI and Java).
const test = require("node:test");
const assert = require("node:assert");
const Module = require("node:module");

process.env.GCLOUD_PROJECT = process.env.GCLOUD_PROJECT || "demo-treasure-chope";
process.env.FIREBASE_CONFIG = JSON.stringify({ projectId: process.env.GCLOUD_PROJECT });
process.env.STRIPE_SECRET_KEY = "sk_test_fake";
process.env.STRIPE_WEBHOOK_SECRET = "whsec_fake";
process.env.STRIPE_CURRENCY = "sgd";
if (!process.env.FIRESTORE_EMULATOR_HOST) {
  throw new Error("Run inside `firebase emulators:exec --only firestore`.");
}

// A Stripe stand-in. `state` lets a test say what the API should do: refuse to
// cancel a PaymentIntent, report one as already succeeded, or throw.
const calls = { created: [], cancelled: [], refunds: [], refundsById: {} };
const state = {
  cancelRejects: null,
  statusById: {},
  refundStatus: "succeeded",
  refundThrows: null,
  // Stripe replays what a key first produced, an error included, for 24 hours
  idempotency: {},
};

async function idempotent(key, produce) {
  if (key && Object.prototype.hasOwnProperty.call(state.idempotency, key)) {
    const cached = state.idempotency[key];
    if (cached.error) throw new Error(cached.error);
    return cached.value;
  }
  try {
    const value = await produce();
    if (key) state.idempotency[key] = { value };
    return value;
  } catch (err) {
    if (key) state.idempotency[key] = { error: err.message };
    throw err;
  }
}

class FakeStripe {
  constructor(key) {
    this.key = key;
    this.paymentIntents = {
      create: async (params) => {
        const pi = {
          id: `pi_${calls.created.length + 1}`,
          client_secret: "cs_fake",
          status: "requires_payment_method",
          ...params,
        };
        calls.created.push(pi);
        return pi;
      },
      cancel: async (id) => {
        if (state.cancelRejects) throw new Error(state.cancelRejects);
        calls.cancelled.push(id);
        state.statusById[id] = "canceled";
        return { id, status: "canceled" };
      },
      retrieve: async (id) => {
        const pi = calls.created.find((p) => p.id === id);
        if (!pi) throw new Error(`No such payment_intent: ${id}`);
        return { ...pi, status: state.statusById[id] || pi.status };
      },
    };
    this.refunds = {
      create: async (params, opts = {}) =>
        idempotent(opts.idempotencyKey, async () => {
          calls.refunds.push(params);
          if (state.refundThrows) throw new Error(state.refundThrows);
          const pi = calls.created.find((p) => p.id === params.payment_intent);
          const already = Object.values(calls.refundsById)
            .filter((r) => r.payment_intent === params.payment_intent && r.status !== "failed")
            .reduce((sum, r) => sum + r.amount, 0);
          const id = `re_${calls.refunds.length}`;
          // create() without an amount refunds whatever is left, as Stripe does
          const refund = {
            id,
            status: state.refundStatus,
            payment_intent: params.payment_intent,
            amount: params.amount || (pi ? pi.amount - already : 0),
          };
          calls.refundsById[id] = refund;
          return refund;
        }),
      retrieve: async (id) => {
        const refund = calls.refundsById[id];
        if (!refund) throw new Error(`No such refund: ${id}`);
        return refund;
      },
      list: async ({ payment_intent }) => ({
        data: Object.values(calls.refundsById).filter((r) => r.payment_intent === payment_intent),
      }),
    };
    this.webhooks = {
      constructEvent: (body, sig, secret) => {
        if (!secret) throw new Error("no webhook secret configured");
        if (sig !== "good") throw new Error("bad signature");
        return JSON.parse(body.toString());
      },
    };
  }
}

const realLoad = Module._load;
Module._load = function (request, ...rest) {
  if (request === "stripe") return FakeStripe;
  return realLoad.call(this, request, ...rest);
};

const fns = require("../index.js");
const { getFirestore } = require("firebase-admin/firestore");
const db = getFirestore();

function fakeRes() {
  const res = { statusCode: 200, body: null };
  res.status = (c) => ((res.statusCode = c), res);
  res.send = (b) => ((res.body = b), res);
  res.json = (b) => ((res.body = b), res);
  return res;
}

function webhook(event, sig = "good") {
  const req = {
    method: "POST",
    rawBody: Buffer.from(JSON.stringify(event)),
    get: (h) => (h === "stripe-signature" ? sig : undefined),
    headers: {},
  };
  const res = fakeRes();
  return Promise.resolve(fns.stripeWebhook(req, res)).then(() => res);
}

const call = (fn, uid, data) => fn.run({ auth: uid ? { uid } : null, data });

const order = async (uid, rid, id) => {
  const [a, b] = await Promise.all([
    db.doc(`users/${uid}/myOrder/${id}`).get(),
    db.doc(`users/${rid}/orderRequest/${id}`).get(),
  ]);
  return [a.data(), b.data()];
};

// opens an order and takes the payment through to paid
async function paidOrder(itemIds = ["a"]) {
  const out = await call(fns.createPaymentIntent, "cust", { restaurantId: "rest", itemIds });
  const pi = calls.created.at(-1);
  state.statusById[pi.id] = "succeeded";
  await webhook({ type: "payment_intent.succeeded", livemode: false, data: { object: pi } });
  return { ...out, pi };
}

test.before(async () => {
  await db.doc("users/cust").set({ userName: "Ann", isRestaurant: false, userPassword: "secret" });
  await db.doc("users/rest").set({ userName: "Kopi Place", isRestaurant: true });
  await db.doc("users/rest/menuItems/a").set({ itemTitle: "Box A", itemPrice: "3.50", availability: true });
  await db.doc("users/rest/menuItems/b").set({ itemTitle: "Box B", itemPrice: "1.20", availability: true });
});

test.beforeEach(() => {
  state.cancelRejects = null;
  state.refundStatus = "succeeded";
  state.refundThrows = null;
});

test("the amount comes from the menu, not from the browser", async () => {
  const out = await call(fns.createPaymentIntent, "cust", {
    restaurantId: "rest",
    itemIds: ["a", "a", "b"],
    totalPrice: 0.01, // ignored
    amountCents: 1, // ignored
  });
  assert.strictEqual(out.amountCents, 820);
  assert.strictEqual(calls.created.at(-1).amount, 820);
  assert.strictEqual(calls.created.at(-1).currency, "sgd");

  const [mine, theirs] = await order("cust", "rest", out.orderId);
  assert.strictEqual(mine.amountCents, 820, "the charge is recorded on the order");
  assert.strictEqual(mine.status, "AWAITING PAYMENT");
  assert.strictEqual(mine.paymentStatus, "unpaid");
  assert.strictEqual(theirs.userUid, "cust");
  assert.strictEqual(theirs.userPassword, undefined, "a password must not be copied into an order");
});

test("a signed webhook marks both copies paid and shows the order to the restaurant", async () => {
  const { orderId } = await paidOrder();
  const [mine, theirs] = await order("cust", "rest", orderId);
  assert.strictEqual(mine.status, "PENDING");
  assert.strictEqual(mine.paymentStatus, "paid");
  assert.ok(mine.paidAt, "paidAt is stamped");
  assert.strictEqual(theirs.status, "PENDING");
  assert.strictEqual(theirs.paymentStatus, "paid");
});

test("an unsigned webhook is refused and changes nothing", async () => {
  const out = await call(fns.createPaymentIntent, "cust", { restaurantId: "rest", itemIds: ["a"] });
  const pi = calls.created.at(-1);
  const res = await webhook(
    { type: "payment_intent.succeeded", livemode: false, data: { object: pi } },
    "forged"
  );
  assert.strictEqual(res.statusCode, 400);
  const [mine] = await order("cust", "rest", out.orderId);
  assert.strictEqual(mine.paymentStatus, "unpaid");
});

test("a live-mode event is ignored", async () => {
  const out = await call(fns.createPaymentIntent, "cust", { restaurantId: "rest", itemIds: ["a"] });
  const pi = calls.created.at(-1);
  const res = await webhook({ type: "payment_intent.succeeded", livemode: true, data: { object: pi } });
  assert.strictEqual(res.statusCode, 200);
  const [mine] = await order("cust", "rest", out.orderId);
  assert.strictEqual(mine.paymentStatus, "unpaid", "a live event must not touch test data");
});

test("a redelivered success changes nothing the second time", async () => {
  const { orderId, pi } = await paidOrder();
  const [before] = await order("cust", "rest", orderId);

  // Stripe redelivers an event for about three days
  const res = await webhook({ type: "payment_intent.succeeded", livemode: false, data: { object: pi } });
  assert.strictEqual(res.statusCode, 200);

  const [after] = await order("cust", "rest", orderId);
  assert.strictEqual(after.status, "PENDING");
  assert.deepStrictEqual(after.paidAt, before.paidAt, "paidAt is not re-stamped");
});

test("a success cannot rewind an order the restaurant has worked on", async () => {
  const { orderId, pi } = await paidOrder();
  await db.doc(`users/cust/myOrder/${orderId}`).update({ status: "COLLECTED" });
  await db.doc(`users/rest/orderRequest/${orderId}`).update({ status: "COLLECTED" });

  await webhook({ type: "payment_intent.succeeded", livemode: false, data: { object: pi } });
  const [mine, theirs] = await order("cust", "rest", orderId);
  assert.strictEqual(mine.status, "COLLECTED", "a collected order must not reappear as PENDING");
  assert.strictEqual(theirs.status, "COLLECTED");
});

test("a late failure cannot unpay a paid order", async () => {
  const { orderId, pi } = await paidOrder();
  await webhook({ type: "payment_intent.payment_failed", livemode: false, data: { object: pi } });
  const [mine] = await order("cust", "rest", orderId);
  assert.strictEqual(mine.paymentStatus, "paid", "an earlier attempt failing must not undo it");
});

test("a failed payment is recorded and the order stays cancellable", async () => {
  const out = await call(fns.createPaymentIntent, "cust", { restaurantId: "rest", itemIds: ["a"] });
  const pi = calls.created.at(-1);
  await webhook({ type: "payment_intent.payment_failed", livemode: false, data: { object: pi } });
  const [mine] = await order("cust", "rest", out.orderId);
  assert.strictEqual(mine.paymentStatus, "failed");
  assert.strictEqual(mine.status, "AWAITING PAYMENT");

  const res = await call(fns.cancelOrder, "cust", { orderId: out.orderId });
  assert.strictEqual(res.status, "CANCELLED");
});

test("cancelling an unpaid order cancels the payment first", async () => {
  const out = await call(fns.createPaymentIntent, "cust", { restaurantId: "rest", itemIds: ["a"] });
  const pi = calls.created.at(-1);
  const res = await call(fns.cancelOrder, "cust", { orderId: out.orderId });
  assert.strictEqual(res.status, "CANCELLED");
  assert.ok(calls.cancelled.includes(pi.id), "the PaymentIntent is cancelled, so no payment can land");

  const [mine, theirs] = await order("cust", "rest", out.orderId);
  assert.strictEqual(mine.status, "CANCELLED");
  assert.strictEqual(theirs.status, "CANCELLED");
  assert.ok(mine.cancelledAt);
});

test("cancelling twice is harmless", async () => {
  const out = await call(fns.createPaymentIntent, "cust", { restaurantId: "rest", itemIds: ["a"] });
  await call(fns.cancelOrder, "cust", { orderId: out.orderId });
  const again = await call(fns.cancelOrder, "cust", { orderId: out.orderId });
  assert.strictEqual(again.status, "CANCELLED");
});

test("cancelling a paid order refunds it", async () => {
  const { orderId, pi } = await paidOrder();
  const before = calls.refunds.length;
  const res = await call(fns.cancelOrder, "cust", { orderId });
  assert.strictEqual(res.status, "CANCELLED");
  assert.strictEqual(res.refunded, true);
  assert.strictEqual(calls.refunds.length, before + 1);
  assert.strictEqual(calls.refunds.at(-1).payment_intent, pi.id);

  const [mine, theirs] = await order("cust", "rest", orderId);
  assert.strictEqual(mine.status, "CANCELLED");
  assert.strictEqual(mine.paymentStatus, "refunded");
  assert.ok(mine.refundId, "the refund is recorded so it can be reconciled");
  assert.strictEqual(theirs.paymentStatus, "refunded");
  assert.strictEqual(theirs.refundId, mine.refundId);
});

test("cancelling twice does not refund twice", async () => {
  const { orderId } = await paidOrder();
  await call(fns.cancelOrder, "cust", { orderId });
  const before = calls.refunds.length;
  const again = await call(fns.cancelOrder, "cust", { orderId });
  assert.strictEqual(again.refunded, false, "already settled, nothing left to do");
  assert.strictEqual(calls.refunds.length, before, "no second refund");
  const [mine] = await order("cust", "rest", orderId);
  assert.strictEqual(mine.paymentStatus, "refunded", "the status must not regress");
});

test("a refund that comes back pending settles when Stripe says so", async () => {
  state.refundStatus = "pending";
  const { orderId, pi } = await paidOrder();
  const res = await call(fns.cancelOrder, "cust", { orderId });
  assert.strictEqual(res.refunded, false, "pending is not money back yet");
  assert.strictEqual(res.refundPending, true);

  const [pendingOrder] = await order("cust", "rest", orderId);
  assert.strictEqual(pendingOrder.paymentStatus, "refund_pending");
  assert.ok(pendingOrder.refundId);

  // asking again must not start a second refund
  const before = calls.refunds.length;
  await call(fns.cancelOrder, "cust", { orderId });
  assert.strictEqual(calls.refunds.length, before, "the pending refund is reused");

  calls.refundsById[pendingOrder.refundId].status = "succeeded";
  await webhook({
    type: "refund.updated",
    livemode: false,
    data: { object: { ...calls.refundsById[pendingOrder.refundId] } },
  });
  const [settled] = await order("cust", "rest", orderId);
  assert.strictEqual(settled.paymentStatus, "refunded");
});

test("a refund that fails can be asked for again", async () => {
  const { orderId } = await paidOrder();
  state.refundThrows = "insufficient funds in the platform account";
  await assert.rejects(call(fns.cancelOrder, "cust", { orderId }), /did not go through/);

  const [failed] = await order("cust", "rest", orderId);
  assert.strictEqual(failed.status, "CANCELLED", "the order is still cancelled");
  assert.strictEqual(failed.paymentStatus, "refund_failed");

  // Stripe replays a cached error under the same key, so the retry needs a new one
  state.refundThrows = null;
  const retry = await call(fns.cancelOrder, "cust", { orderId });
  assert.strictEqual(retry.refunded, true, "the retry reaches Stripe, not a replayed error");
  const [settled] = await order("cust", "rest", orderId);
  assert.strictEqual(settled.paymentStatus, "refunded");
});

test("a refund made in the Stripe dashboard reaches the order", async () => {
  const { orderId, pi } = await paidOrder();
  const refund = { id: "re_dash", status: "succeeded", payment_intent: pi.id, amount: pi.amount };
  calls.refundsById[refund.id] = refund;
  await webhook({ type: "refund.updated", livemode: false, data: { object: refund } });
  const [mine] = await order("cust", "rest", orderId);
  assert.strictEqual(mine.paymentStatus, "refunded");
  assert.strictEqual(mine.refundId, "re_dash");
});

test("a part refund does not settle the order or block the restaurant", async () => {
  const { orderId, pi } = await paidOrder();
  const refund = { id: "re_goodwill", status: "succeeded", payment_intent: pi.id, amount: 50 };
  calls.refundsById[refund.id] = refund;
  await webhook({ type: "refund.updated", livemode: false, data: { object: refund } });
  const [mine] = await order("cust", "rest", orderId);
  assert.strictEqual(mine.paymentStatus, "paid", "the order is still paid for");

  // cancelling now refunds only what is left, so the customer still ends up whole
  const res = await call(fns.cancelOrder, "cust", { orderId });
  assert.strictEqual(res.refunded, true);
  assert.strictEqual(calls.refunds.at(-1).payment_intent, pi.id);
  const [mine2] = await order("cust", "rest", orderId);
  const made = calls.refundsById[mine2.refundId];
  assert.strictEqual(made.amount, pi.amount - 50, "only the remainder is sent back");
});

test("a redelivered success cannot unrefund a cancelled order", async () => {
  const { orderId, pi } = await paidOrder();
  await call(fns.cancelOrder, "cust", { orderId });
  await webhook({ type: "payment_intent.succeeded", livemode: false, data: { object: pi } });
  const [mine] = await order("cust", "rest", orderId);
  assert.strictEqual(mine.paymentStatus, "refunded", "must not go back to paid");
  assert.strictEqual(mine.status, "CANCELLED", "and must not be handed to the restaurant");
});

test("a PaymentIntent that was already cancelled still cancels the order", async () => {
  const out = await call(fns.createPaymentIntent, "cust", { restaurantId: "rest", itemIds: ["a"] });
  state.cancelRejects = "This PaymentIntent is already canceled";
  const res = await call(fns.cancelOrder, "cust", { orderId: out.orderId });
  assert.strictEqual(res.status, "CANCELLED");
});

test("an order the restaurant has started cannot be cancelled", async () => {
  const { orderId } = await paidOrder();
  await db.doc(`users/cust/myOrder/${orderId}`).update({ paymentStatus: "unpaid", status: "IN PROGRESS" });
  await assert.rejects(call(fns.cancelOrder, "cust", { orderId }), /started on it/);
});

test("bad requests are refused", async () => {
  await assert.rejects(
    call(fns.createPaymentIntent, null, { restaurantId: "rest", itemIds: ["a"] }),
    /logged in/
  );
  await assert.rejects(call(fns.createPaymentIntent, "cust", { itemIds: ["a"] }), /restaurantId/);
  await assert.rejects(
    call(fns.createPaymentIntent, "cust", { restaurantId: "rest", itemIds: [] }),
    /basket is empty/
  );
  await assert.rejects(
    call(fns.createPaymentIntent, "cust", { restaurantId: "rest", itemIds: ["nope"] }),
    /no longer on the menu/
  );
  await assert.rejects(
    call(fns.createPaymentIntent, "rest", { restaurantId: "rest", itemIds: ["a"] }),
    /cannot place orders/
  );
  await assert.rejects(call(fns.cancelOrder, "cust", { orderId: "nope" }), /not found/);
  await assert.rejects(call(fns.cancelOrder, null, { orderId: "x" }), /logged in/);

  const res = await webhook({ type: "payment_intent.succeeded", data: { object: {} } });
  assert.strictEqual(res.statusCode, 200, "an event without order metadata is acknowledged");
});

test("a GET is refused", async () => {
  const res = fakeRes();
  await fns.stripeWebhook({ method: "GET", get: () => undefined, headers: {} }, res);
  assert.strictEqual(res.statusCode, 405);
});

test("a card that succeeds after a decline is still collected", async () => {
  // the Payment Element lets the customer retry on the same PaymentIntent
  const out = await call(fns.createPaymentIntent, "cust", { restaurantId: "rest", itemIds: ["a"] });
  const pi = calls.created.at(-1);
  await webhook({ type: "payment_intent.payment_failed", livemode: false, data: { object: pi } });
  const [declined] = await order("cust", "rest", out.orderId);
  assert.strictEqual(declined.paymentStatus, "failed");

  state.statusById[pi.id] = "succeeded";
  await webhook({ type: "payment_intent.succeeded", livemode: false, data: { object: pi } });

  const [paid] = await order("cust", "rest", out.orderId);
  assert.strictEqual(paid.paymentStatus, "paid", "the second attempt must not be swallowed");
  assert.strictEqual(paid.status, "PENDING", "and the restaurant must see it");
});

test("an order is not cancelled while the payment is still going through", async () => {
  const out = await call(fns.createPaymentIntent, "cust", { restaurantId: "rest", itemIds: ["a"] });
  const pi = calls.created.at(-1);
  // Stripe cannot cancel a processing PaymentIntent: the money is in flight
  state.statusById[pi.id] = "processing";
  state.cancelRejects = "You cannot cancel this PaymentIntent because it has a status of processing";

  await assert.rejects(call(fns.cancelOrder, "cust", { orderId: out.orderId }), /still going through/);

  const [mine] = await order("cust", "rest", out.orderId);
  assert.strictEqual(mine.status, "AWAITING PAYMENT", "cancelling would strand the payment");

  // when it settles, the order is paid as normal
  state.statusById[pi.id] = "succeeded";
  await webhook({ type: "payment_intent.succeeded", livemode: false, data: { object: pi } });
  const [after] = await order("cust", "rest", out.orderId);
  assert.strictEqual(after.paymentStatus, "paid");
});

test("a cancel during 3DS does not strand the payment", async () => {
  const out = await call(fns.createPaymentIntent, "cust", { restaurantId: "rest", itemIds: ["a"] });
  const pi = calls.created.at(-1);
  state.statusById[pi.id] = "requires_action";
  state.cancelRejects = "network error"; // a plain API blip, not a refusal
  await assert.rejects(call(fns.cancelOrder, "cust", { orderId: out.orderId }), /still going through/);
  const [mine] = await order("cust", "rest", out.orderId);
  assert.strictEqual(mine.status, "AWAITING PAYMENT");
});

test("a cancel that finds the payment already through refunds it", async () => {
  const out = await call(fns.createPaymentIntent, "cust", { restaurantId: "rest", itemIds: ["a"] });
  const pi = calls.created.at(-1);
  // the payment landed and the webhook never arrived
  state.statusById[pi.id] = "succeeded";
  state.cancelRejects = "You cannot cancel a succeeded PaymentIntent";

  const res = await call(fns.cancelOrder, "cust", { orderId: out.orderId });
  assert.strictEqual(res.refunded, true, "the customer asked to cancel, so refund them");
  const [mine] = await order("cust", "rest", out.orderId);
  assert.strictEqual(mine.status, "CANCELLED");
  assert.strictEqual(mine.paymentStatus, "refunded");
});

test("a payment for a different order is not applied", async () => {
  const a = await call(fns.createPaymentIntent, "cust", { restaurantId: "rest", itemIds: ["a"] });
  const b = await call(fns.createPaymentIntent, "cust", { restaurantId: "rest", itemIds: ["b"] });
  const piB = calls.created.at(-1);
  // a PaymentIntent carrying the wrong order's metadata
  const forged = { ...piB, metadata: { ...piB.metadata, orderId: a.orderId } };
  await webhook({ type: "payment_intent.succeeded", livemode: false, data: { object: forged } });

  const [mineA] = await order("cust", "rest", a.orderId);
  assert.strictEqual(mineA.paymentStatus, "unpaid", "the amounts would not reconcile");
  assert.ok(b.orderId);
});
