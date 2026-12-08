"use strict";
// full flow test on the firestore emulator, stripe is faked so no real api calls
// run with: npm run test:integration (needs firebase cli + java)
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

// fake stripe
const calls = { created: [], refunds: [], cancelled: [] };
class FakeStripe {
  constructor(key) {
    this.key = key;
    this.paymentIntents = {
      create: async (params) => {
        const pi = { id: `pi_${calls.created.length + 1}`, client_secret: "cs_fake", ...params };
        calls.created.push(pi);
        return pi;
      },
      cancel: async (id) => calls.cancelled.push(id),
      retrieve: async (id) => calls.created.find((p) => p.id === id),
    };
    this.refunds = {
      create: async (params) => {
        calls.refunds.push(params);
        return { id: `re_${calls.refunds.length}`, status: "succeeded" };
      },
    };
    this.webhooks = {
      constructEvent: (body, sig) => {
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

test.before(async () => {
  await db.doc("users/cust").set({ userName: "Ann", isRestaurant: false, userPassword: "secret" });
  await db.doc("users/rest").set({ userName: "Kopi Place", isRestaurant: true });
  await db.doc("users/rest/menuItems/a").set({ itemTitle: "Box A", itemPrice: "3.50", availability: true });
  await db.doc("users/rest/menuItems/b").set({ itemTitle: "Box B", itemPrice: "1.20", availability: true });
});

test("pay, webhook, then cancel and refund", async () => {
  const out = await call(fns.createPaymentIntent, "cust", { restaurantId: "rest", itemIds: ["a", "a", "b"] });
  assert.strictEqual(out.amountCents, 820);
  assert.strictEqual(calls.created.at(-1).amount, 820);
  assert.strictEqual(calls.created.at(-1).currency, "sgd");

  let [mine, theirs] = await order("cust", "rest", out.orderId);
  assert.strictEqual(mine.status, "AWAITING PAYMENT");
  assert.strictEqual(theirs.paymentStatus, "unpaid");
  assert.strictEqual(theirs.userUid, "cust");
  assert.strictEqual(theirs.userPassword, undefined, "password must not be copied");

  const bad = await webhook({ type: "payment_intent.succeeded", data: { object: {} } }, "forged");
  assert.strictEqual(bad.statusCode, 400);

  const pi = calls.created.at(-1);
  const ok = await webhook({ type: "payment_intent.succeeded", livemode: false, data: { object: pi } });
  assert.strictEqual(ok.statusCode, 200);
  [mine, theirs] = await order("cust", "rest", out.orderId);
  assert.strictEqual(theirs.status, "PENDING");
  assert.strictEqual(mine.paymentStatus, "paid");

  // Stripe retries the same event: nothing changes.
  await webhook({ type: "payment_intent.succeeded", livemode: false, data: { object: pi } });

  const cancel = await call(fns.cancelOrder, "cust", { orderId: out.orderId });
  assert.deepStrictEqual(cancel, { status: "CANCELLED", refunded: true });
  assert.strictEqual(calls.refunds.at(-1).payment_intent, pi.id);
  [mine, theirs] = await order("cust", "rest", out.orderId);
  assert.strictEqual(theirs.status, "CANCELLED");
  assert.strictEqual(theirs.paymentStatus, "refunded");
});

test("cannot cancel once the restaurant started", async () => {
  const out = await call(fns.createPaymentIntent, "cust", { restaurantId: "rest", itemIds: ["a"] });
  await webhook({ type: "payment_intent.succeeded", livemode: false, data: { object: calls.created.at(-1) } });
  await db.doc(`users/cust/myOrder/${out.orderId}`).update({ status: "IN PROGRESS" });
  await assert.rejects(call(fns.cancelOrder, "cust", { orderId: out.orderId }), /started/);
});

test("abandoned checkout cancels the PaymentIntent, late payment is refunded", async () => {
  const out = await call(fns.createPaymentIntent, "cust", { restaurantId: "rest", itemIds: ["b"] });
  const pi = calls.created.at(-1);
  const res = await call(fns.cancelOrder, "cust", { orderId: out.orderId });
  assert.strictEqual(res.refunded, false);
  assert.ok(calls.cancelled.includes(pi.id));

  const before = calls.refunds.length;
  await webhook({ type: "payment_intent.succeeded", livemode: false, data: { object: pi } });
  assert.strictEqual(calls.refunds.length, before + 1, "late payment on a cancelled order is refunded");
  const [mine] = await order("cust", "rest", out.orderId);
  assert.strictEqual(mine.status, "CANCELLED");
});

test("rejects bad requests", async () => {
  await assert.rejects(call(fns.createPaymentIntent, null, { restaurantId: "rest", itemIds: ["a"] }), /logged in/);
  await assert.rejects(call(fns.createPaymentIntent, "rest", { restaurantId: "rest", itemIds: ["a"] }), /Restaurant accounts/);
  await assert.rejects(call(fns.createPaymentIntent, "cust", { restaurantId: "rest", itemIds: ["zzz"] }), /no longer/);
  await assert.rejects(call(fns.cancelOrder, "someoneElse", { orderId: "nope" }), /not found/);
  const live = await webhook({ type: "payment_intent.succeeded", livemode: true, data: { object: {} } });
  assert.strictEqual(live.body, "ignored live event");
});
