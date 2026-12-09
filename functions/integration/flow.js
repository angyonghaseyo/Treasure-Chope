"use strict";
// The whole order and payment flow against the Firestore emulator, with Stripe
// faked so no real API calls are made. Run with: npm run test:integration (needs
// the Firebase CLI and Java).
const test = require("node:test");
const assert = require("node:assert");
const Module = require("node:module");
const crypto = require("node:crypto");

process.env.GCLOUD_PROJECT = process.env.GCLOUD_PROJECT || "demo-treasure-chope";
process.env.FIREBASE_CONFIG = JSON.stringify({ projectId: process.env.GCLOUD_PROJECT });
process.env.STRIPE_SECRET_KEY = "sk_test_fake";
process.env.STRIPE_WEBHOOK_SECRET = "whsec_fake";
process.env.STRIPE_CURRENCY = "sgd";
if (!process.env.FIRESTORE_EMULATOR_HOST) {
  throw new Error("Run inside `firebase emulators:exec --only firestore`.");
}

// ---------------------------------------------------------------------------
// A Stripe stand-in that keeps PaymentIntents in Stripe's own state machine, so it
// refuses what Stripe refuses -- cancelling a charged payment, capturing one that
// is not held -- without a test having to arrange it.

const stripeState = {
  intents: new Map(),
  charges: new Map(),
  disputes: new Map(),
  calls: { create: [], cancel: [], capture: [] },
  // method -> { before: message } fails the call without effect;
  // method -> { after: message } applies it at Stripe, then loses the reply
  fail: {},
};
const CANCELLABLE = ["requires_payment_method", "requires_capture", "requires_confirmation", "requires_action"];

// The parameters the installed Stripe SDK says PaymentIntent creation accepts, read
// from its own type definitions. A parameter Stripe removes -- payment_method_types
// went in API 2026-09-30, and every checkout would have failed -- fails here too.
const CREATE_PARAMS = (() => {
  const fs = require("node:fs");
  const file = require("node:path").join(__dirname, "..", "node_modules", "stripe", "cjs", "resources", "PaymentIntents.d.ts");
  const lines = fs.readFileSync(file, "utf8").split("\n");
  const start = lines.findIndex((line) => /interface PaymentIntentCreateParams \{/.test(line));
  const keys = new Set();
  let depth = 0;
  for (let i = start; i < lines.length; i++) {
    if (depth === 1) {
      const match = lines[i].match(/^\s*([a-z_]+)\??:/);
      if (match) keys.add(match[1]);
    }
    depth += (lines[i].match(/\{/g) || []).length - (lines[i].match(/\}/g) || []).length;
    if (i > start && depth === 0) break;
  }
  if (keys.size < 10) throw new Error(`Could not read the SDK's PaymentIntent parameters from ${file}`);
  return keys;
})();

function stripeError(message) {
  const err = new Error(message);
  err.type = "StripeInvalidRequestError";
  return err;
}

function maybeFail(method, phase) {
  const planned = stripeState.fail[method];
  if (planned && planned[phase]) {
    delete stripeState.fail[method];
    throw stripeError(planned[phase]);
  }
}

const clone = (value) => JSON.parse(JSON.stringify(value));

function intent(id) {
  const pi = stripeState.intents.get(id);
  if (!pi) throw stripeError(`No such payment_intent: '${id}'`);
  return pi;
}

class FakeStripe {
  constructor(key) {
    this.key = key;
    this.paymentIntents = {
      create: async (params) => {
        maybeFail("create", "before");
        for (const key of Object.keys(params)) {
          if (!CREATE_PARAMS.has(key)) {
            const err = stripeError(`Received unknown parameter: ${key}`);
            err.code = key === "payment_method_types" ? "payment_method_types_no_longer_supported" : "parameter_unknown";
            err.statusCode = 400;
            throw err;
          }
        }
        const id = `pi_${stripeState.calls.create.length + 1}`;
        const pi = {
          id,
          object: "payment_intent",
          client_secret: `${id}_secret_${crypto.randomBytes(4).toString("hex")}`,
          status: "requires_payment_method",
          amount: params.amount,
          currency: params.currency,
          capture_method: params.capture_method,
          payment_method_types: params.payment_method_types,
          metadata: { ...(params.metadata || {}) },
          latest_charge: null,
          last_payment_error: null,
        };
        stripeState.intents.set(id, pi);
        stripeState.calls.create.push(clone(params));
        return clone(pi);
      },
      retrieve: async (id, opts = {}) => {
        maybeFail("retrieve", "before");
        const pi = clone(intent(id));
        if (pi.latest_charge && (opts.expand || []).includes("latest_charge")) {
          pi.latest_charge = clone(stripeState.charges.get(pi.latest_charge));
        }
        return pi;
      },
      cancel: async (id) => {
        maybeFail("cancel", "before");
        const pi = intent(id);
        if (!CANCELLABLE.includes(pi.status)) {
          throw stripeError(`You cannot cancel this PaymentIntent because it has a status of ${pi.status}.`);
        }
        // since API 2025-03-31 releasing a hold creates no refund: the charge stays
        // uncaptured and unrefunded
        pi.status = "canceled";
        stripeState.calls.cancel.push(id);
        maybeFail("cancel", "after");
        return clone(pi);
      },
      capture: async (id) => {
        maybeFail("capture", "before");
        const pi = intent(id);
        if (pi.status !== "requires_capture") {
          throw stripeError(`This PaymentIntent could not be captured because it has a status of ${pi.status}.`);
        }
        pi.status = "succeeded";
        stripeState.charges.get(pi.latest_charge).captured = true;
        stripeState.calls.capture.push(id);
        if (stripeState.onCapture) {
          const hook = stripeState.onCapture;
          stripeState.onCapture = null;
          await hook(id);
        }
        maybeFail("capture", "after");
        return clone(pi);
      },
    };
    this.disputes = {
      retrieve: async (id) => {
        const dispute = stripeState.disputes.get(id);
        if (!dispute) throw stripeError(`No such dispute: '${id}'`);
        return clone(dispute);
      },
    };
    // a real HMAC over the real bytes, the way Stripe verifies, so a wrong secret,
    // a changed body or a stale timestamp fail as they would in production
    this.webhooks = {
      constructEvent: (body, header, secret, tolerance = 300) => {
        if (!secret) throw new Error("No webhook secret configured");
        if (!header) throw new Error("No stripe-signature header");
        const parts = {};
        String(header)
          .split(",")
          .forEach((pair) => {
            const [k, v] = pair.split("=");
            parts[k] = v;
          });
        const signed = crypto
          .createHmac("sha256", secret)
          .update(`${parts.t}.${body.toString()}`)
          .digest("hex");
        if (parts.v1 !== signed) throw new Error("No signatures found matching the expected signature");
        const age = Math.floor(Date.now() / 1000) - Number(parts.t);
        if (!Number.isFinite(age) || age > tolerance) throw new Error("Timestamp outside the tolerance zone");
        return JSON.parse(body.toString());
      },
    };
  }
}

// What the customer's browser and Stripe do between our calls.
const browser = {
  holdCard(piId) {
    const pi = intent(piId);
    const chargeId = `ch_${piId}`;
    stripeState.charges.set(chargeId, {
      id: chargeId,
      amount: pi.amount,
      captured: false,
      amount_refunded: 0,
      refunded: false,
    });
    pi.latest_charge = chargeId;
    pi.last_payment_error = null;
    pi.status = "requires_capture";
  },
  decline(piId) {
    const pi = intent(piId);
    pi.status = "requires_payment_method";
    pi.last_payment_error = { code: "card_declined" };
  },
  processing(piId) {
    intent(piId).status = "processing";
  },
};
const dashboard = {
  expireHold(piId) {
    intent(piId).status = "canceled"; // seven days after the card was authorised
  },
  capture(piId) {
    const pi = intent(piId);
    pi.status = "succeeded";
    stripeState.charges.get(pi.latest_charge).captured = true;
  },
  refund(piId, amount) {
    const charge = stripeState.charges.get(intent(piId).latest_charge);
    charge.amount_refunded += amount;
    charge.refunded = charge.amount_refunded >= charge.amount;
  },
};

const realLoad = Module._load;
Module._load = function (request, ...rest) {
  if (request === "stripe") return FakeStripe;
  return realLoad.call(this, request, ...rest);
};

const fns = require("../index.js");
const { getFirestore, Timestamp } = require("firebase-admin/firestore");
const db = getFirestore();

// makes the next Firestore transaction fail, as a timeout or contention would
function failNextTransaction() {
  const original = db.runTransaction;
  db.runTransaction = async () => {
    db.runTransaction = original;
    throw new Error("transaction aborted");
  };
}

function listenToLogger() {
  const logger = require("firebase-functions/logger");
  const lines = [];
  const original = logger.error;
  logger.error = (...args) => lines.push(args.map(String).join(" "));
  return { lines, stop: () => (logger.error = original) };
}

// ---------------------------------------------------------------------------

function fakeRes() {
  const res = { statusCode: 200, body: null };
  res.status = (code) => ((res.statusCode = code), res);
  res.send = (body) => ((res.body = body), res);
  res.json = (body) => ((res.body = body), res);
  return res;
}

function signature(rawBody, secret = process.env.STRIPE_WEBHOOK_SECRET, at = Date.now()) {
  const t = Math.floor(at / 1000);
  const v1 = crypto.createHmac("sha256", secret).update(`${t}.${rawBody.toString()}`).digest("hex");
  return `t=${t},v1=${v1}`;
}

async function sendRaw(rawBody, header) {
  const res = fakeRes();
  await fns.stripeWebhook(
    {
      method: "POST",
      rawBody,
      get: (h) => (h === "stripe-signature" ? header : undefined),
      headers: {},
    },
    res
  );
  return res;
}

function deliver(type, object, extra = {}) {
  const event = {
    id: `evt_${crypto.randomBytes(4).toString("hex")}`,
    type,
    livemode: false,
    created: Math.floor(Date.now() / 1000),
    data: { object },
    ...extra,
  };
  const rawBody = Buffer.from(JSON.stringify(event));
  return sendRaw(rawBody, signature(rawBody));
}

const call = (fn, uid, data) => fn.run({ auth: uid ? { uid } : null, data });

async function copies(orderId, customer = "cust", restaurant = "rest") {
  const [mine, theirs] = await Promise.all([
    db.doc(`users/${customer}/myOrder/${orderId}`).get(),
    db.doc(`users/${restaurant}/orderRequest/${orderId}`).get(),
  ]);
  return [mine.data(), theirs.data()];
}

async function placeOrder(itemIds = ["a"]) {
  const out = await call(fns.createPaymentIntent, "cust", { restaurantId: "rest", itemIds });
  return { ...out, piId: `pi_${stripeState.calls.create.length}` };
}

// placed, card held, and the order in front of the restaurant
async function heldOrder(itemIds = ["a"]) {
  const order = await placeOrder(itemIds);
  browser.holdCard(order.piId);
  await call(fns.checkPayment, "cust", { orderId: order.orderId });
  return order;
}

const advance = (orderId, status, restaurant = "rest") =>
  call(fns.advanceOrder, restaurant, { orderId, status });

async function acceptedOrder() {
  const order = await heldOrder();
  await advance(order.orderId, "IN PROGRESS");
  return order;
}

async function collectedOrder() {
  const order = await acceptedOrder();
  await advance(order.orderId, "READY FOR COLLECTION");
  await advance(order.orderId, "COLLECTED");
  return order;
}

test.before(async () => {
  await db.doc("users/cust").set({ userName: "Ann", isRestaurant: false, userPassword: "secret" });
  await db.doc("users/thief").set({ userName: "Mal", isRestaurant: false });
  await db.doc("users/rest").set({ userName: "Kopi Place", isRestaurant: true, userPassword: "also-secret" });
  await db.doc("users/rest2").set({ userName: "Other Place", isRestaurant: true });
  await db.doc("users/rest/menuItems/a").set({ itemTitle: "Box A", itemPrice: "3.50", availability: true });
  await db.doc("users/rest/menuItems/b").set({ itemTitle: "Box B", itemPrice: "1.20", availability: true });
  await db.doc("users/rest/menuItems/free").set({ itemTitle: "Bread", itemPrice: "0", availability: true });
});

test.beforeEach(() => {
  stripeState.fail = {};
});

// --- checkout ---------------------------------------------------------------

test("the price comes from the menu and the card is only held", async () => {
  const out = await call(fns.createPaymentIntent, "cust", {
    restaurantId: "rest",
    itemIds: ["a", "a", "b"],
    totalPrice: 0.01, // ignored
    amountCents: 1, // ignored
  });
  const params = stripeState.calls.create.at(-1);
  assert.strictEqual(params.amount, 820);
  assert.strictEqual(params.currency, "sgd");
  assert.strictEqual(params.capture_method, "manual", "held at checkout, charged on accept");
  assert.deepStrictEqual(params.allowed_payment_method_types, ["card"], "only methods that can be held");
  assert.strictEqual(params.payment_method_types, undefined, "removed from the API; sending it is a 400");
  assert.deepStrictEqual(params.metadata, {
    orderId: out.orderId,
    customerId: "cust",
    restaurantId: "rest",
    project: process.env.GCLOUD_PROJECT,
  });

  const pi = stripeState.intents.get(`pi_${stripeState.calls.create.length}`);
  assert.strictEqual(out.clientSecret, pi.client_secret, "the browser gets this payment's secret");
  assert.strictEqual(out.amountCents, 820);

  const [mine, theirs] = await copies(out.orderId);
  for (const copy of [mine, theirs]) {
    assert.strictEqual(copy.status, "AWAITING PAYMENT");
    assert.strictEqual(copy.paymentStatus, "unpaid");
    assert.strictEqual(copy.amountCents, 820);
    assert.strictEqual(copy.totalPrice, 8.2, "the price shown is the price charged");
    assert.strictEqual(copy.currency, "sgd");
    assert.strictEqual(copy.paymentIntentId, pi.id);
    assert.strictEqual(copy.customerId, "cust");
    assert.strictEqual(copy.restaurantId, "rest");
    assert.deepStrictEqual(
      copy.itemsList.map((item) => item.id),
      ["a", "a", "b"],
      "every item reaches the order"
    );
    assert.ok(copy.createdAt instanceof Timestamp);
    assert.strictEqual(copy.userPassword, undefined, "a password is never copied into an order");
  }
  assert.strictEqual(theirs.userUid, "cust", "the restaurant's screen finds the customer by this");
  assert.strictEqual(mine.userUid, "rest");
  assert.strictEqual(mine.userName, "Kopi Place", "the customer's copy shows the restaurant");
  assert.strictEqual(theirs.userName, "Ann", "the restaurant's copy shows the customer");
});

test("bad requests are refused", async () => {
  const place = (uid, data) => call(fns.createPaymentIntent, uid, data);
  await assert.rejects(place(null, { restaurantId: "rest", itemIds: ["a"] }), /logged in/);
  await assert.rejects(place("cust", { itemIds: ["a"] }), /restaurantId/);
  await assert.rejects(place("cust", { restaurantId: "rest/menuItems", itemIds: ["a"] }), /restaurantId/);
  await assert.rejects(place("cust", { restaurantId: "rest", itemIds: ["a/b"] }), /itemIds/);
  await assert.rejects(place("cust", { restaurantId: "rest", itemIds: [] }), /basket is empty/);
  await assert.rejects(place("cust", { restaurantId: "rest", itemIds: ["nope"] }), /no longer on the menu/);
  await assert.rejects(place("rest", { restaurantId: "rest", itemIds: ["a"] }), /cannot place orders/);
  await assert.rejects(place("cust", { restaurantId: "thief", itemIds: ["a"] }), /Restaurant not found/);
  await assert.rejects(place("nobody", { restaurantId: "rest", itemIds: ["a"] }), /profile was not found/);
  for (const fn of [fns.cancelOrder, fns.checkPayment, fns.advanceOrder, fns.submitReview]) {
    await assert.rejects(call(fn, null, { orderId: "x" }), /logged in/);
    await assert.rejects(call(fn, "cust", { orderId: "x/y" }), /orderId/);
  }
});

test("identity comes from the caller, never from the request", async () => {
  const out = await call(fns.createPaymentIntent, "cust", {
    restaurantId: "rest",
    itemIds: ["a"],
    customerId: "someone_else",
  });
  assert.ok((await db.doc(`users/cust/myOrder/${out.orderId}`).get()).exists);
  assert.strictEqual((await db.doc(`users/someone_else/myOrder/${out.orderId}`).get()).exists, false);
  assert.strictEqual(stripeState.calls.create.at(-1).metadata.customerId, "cust");
});

test("a parameter the Stripe SDK does not define is refused, as Stripe would", async () => {
  // the fake is checked against the installed SDK, so this is what a removed
  // parameter looks like -- the failure that would otherwise only show in production
  const stripe = new FakeStripe("sk_test_fake");
  await assert.rejects(
    stripe.paymentIntents.create({ amount: 100, currency: "sgd", payment_method_types: ["card"] }),
    (err) => err.code === "payment_method_types_no_longer_supported"
  );
  await assert.rejects(stripe.paymentIntents.create({ amount: 100, currency: "sgd", made_up: 1 }), /unknown/);
});

test("only what the screens show is copied from a profile into an order", async () => {
  // a profile is written by its owner; nothing in it may steer an order
  const planted = {
    id: "some-other-order",
    rating: 1,
    review: "planted",
    amountRefundedCents: 99999999,
    disputeEventAt: 9999999999,
    status: "COLLECTED",
    paymentStatus: "paid",
    restaurantId: "elsewhere",
    customerId: "someone",
    userUid: "someone",
    userPassword: "pw",
    userCity: "Singapore",
  };
  await db.doc("users/rest").update(planted);
  await db.doc("users/cust").update(planted);
  try {
    const order = await placeOrder();
    const [mine, theirs] = await copies(order.orderId);
    for (const copy of [mine, theirs]) {
      for (const key of ["id", "rating", "review", "amountRefundedCents", "disputeEventAt", "userPassword", "userCity"]) {
        assert.strictEqual(copy[key], undefined, `${key} must not be copied`);
      }
      assert.strictEqual(copy.status, "AWAITING PAYMENT");
      assert.strictEqual(copy.paymentStatus, "unpaid");
      assert.strictEqual(copy.restaurantId, "rest");
      assert.strictEqual(copy.customerId, "cust");
    }
    assert.strictEqual(mine.userUid, "rest");
    assert.strictEqual(theirs.userUid, "cust");
    assert.strictEqual(mine.userName, "Kopi Place");
    assert.strictEqual(theirs.userName, "Ann");
  } finally {
    const { FieldValue } = require("firebase-admin/firestore");
    const clear = Object.fromEntries(
      Object.keys(planted).filter((k) => k !== "userPassword").map((k) => [k, FieldValue.delete()])
    );
    await db.doc("users/rest").update(clear);
    await db.doc("users/cust").update(clear);
  }
});

test("a free item rides along in a paid basket, but cannot be ordered alone", async () => {
  const out = await call(fns.createPaymentIntent, "cust", { restaurantId: "rest", itemIds: ["a", "free"] });
  assert.strictEqual(out.amountCents, 350);
  const [mine] = await copies(out.orderId);
  assert.deepStrictEqual(mine.itemsList.map((item) => item.id), ["a", "free"]);
  await assert.rejects(
    call(fns.createPaymentIntent, "cust", { restaurantId: "rest", itemIds: ["free"] }),
    /minimum order/
  );
});

// --- the hold ---------------------------------------------------------------

test("a held card puts the order in front of the restaurant without charging it", async () => {
  const order = await placeOrder();
  browser.holdCard(order.piId);
  const checked = await call(fns.checkPayment, "cust", { orderId: order.orderId });
  assert.deepStrictEqual(checked, { status: "PENDING", paymentStatus: "authorized" });

  const [mine, theirs] = await copies(order.orderId);
  for (const copy of [mine, theirs]) {
    assert.strictEqual(copy.status, "PENDING");
    assert.strictEqual(copy.paymentStatus, "authorized");
    assert.ok(copy.authorizedAt instanceof Timestamp);
  }
  assert.ok(!stripeState.calls.capture.includes(order.piId), "nothing is charged at checkout");
});

test("the webhook alone does the same, and both together are harmless", async () => {
  const order = await placeOrder();
  browser.holdCard(order.piId);
  const res = await deliver("payment_intent.amount_capturable_updated", { id: order.piId });
  assert.strictEqual(res.statusCode, 200);
  const [afterWebhook] = await copies(order.orderId);
  assert.strictEqual(afterWebhook.status, "PENDING");

  await call(fns.checkPayment, "cust", { orderId: order.orderId });
  await deliver("payment_intent.amount_capturable_updated", { id: order.piId });
  const [again] = await copies(order.orderId);
  assert.deepStrictEqual(again.authorizedAt, afterWebhook.authorizedAt, "nothing is written twice");
});

test("a card that works after a decline is held, not swallowed", async () => {
  const order = await placeOrder();
  browser.decline(order.piId);
  await deliver("payment_intent.payment_failed", { id: order.piId });
  const [declined] = await copies(order.orderId);
  assert.strictEqual(declined.paymentStatus, "failed");
  assert.strictEqual(declined.status, "AWAITING PAYMENT");

  browser.holdCard(order.piId); // another card, same payment
  await call(fns.checkPayment, "cust", { orderId: order.orderId });
  const [held] = await copies(order.orderId);
  assert.strictEqual(held.paymentStatus, "authorized");
  assert.strictEqual(held.status, "PENDING");
});

test("a late decline cannot undo a held card", async () => {
  const order = await heldOrder();
  // an earlier attempt's event, delivered late: the payment itself is still held
  await deliver("payment_intent.payment_failed", { id: order.piId });
  const [mine] = await copies(order.orderId);
  assert.strictEqual(mine.paymentStatus, "authorized");
});

test("checking someone else's order is refused", async () => {
  const order = await placeOrder();
  await assert.rejects(call(fns.checkPayment, "thief", { orderId: order.orderId }), /not found/);
});

// --- the restaurant accepts: the only place money is taken -------------------

test("accepting charges the card once and moves both copies", async () => {
  const order = await heldOrder();
  const res = await advance(order.orderId, "IN PROGRESS");
  assert.deepStrictEqual(res, { status: "IN PROGRESS" });
  assert.deepStrictEqual(
    stripeState.calls.capture.filter((id) => id === order.piId),
    [order.piId],
    "captured exactly once"
  );
  const [mine, theirs] = await copies(order.orderId);
  for (const copy of [mine, theirs]) {
    assert.strictEqual(copy.status, "IN PROGRESS");
    assert.strictEqual(copy.paymentStatus, "paid");
    assert.ok(copy.paidAt instanceof Timestamp);
  }
});

test("two accepts at once charge once, and both succeed", async () => {
  const order = await heldOrder();
  const results = await Promise.all([
    advance(order.orderId, "IN PROGRESS"),
    advance(order.orderId, "IN PROGRESS"),
  ]);
  for (const result of results) assert.strictEqual(result.status, "IN PROGRESS");
  assert.strictEqual(stripeState.calls.capture.filter((id) => id === order.piId).length, 1);
});

test("an accept whose reply from Stripe is lost still completes", async () => {
  const order = await heldOrder();
  stripeState.fail.capture = { after: "socket hang up" }; // charged at Stripe, reply lost
  await advance(order.orderId, "IN PROGRESS");
  const [mine] = await copies(order.orderId);
  assert.strictEqual(mine.status, "IN PROGRESS");
  assert.strictEqual(mine.paymentStatus, "paid");
});

test("an accept that Stripe failed can simply be tried again", async () => {
  const order = await heldOrder();
  stripeState.fail.capture = { before: "Stripe is having a moment" };
  await assert.rejects(advance(order.orderId, "IN PROGRESS"), /not been paid/);
  const [untouched] = await copies(order.orderId);
  assert.strictEqual(untouched.status, "PENDING", "nothing moved without the money");

  await advance(order.orderId, "IN PROGRESS"); // no idempotency key to replay a stale error
  const [accepted] = await copies(order.orderId);
  assert.strictEqual(accepted.paymentStatus, "paid");
});

test("an order charged but not moved says so, and pressing again finishes it", async () => {
  const order = await heldOrder();
  const log = listenToLogger();
  failNextTransaction(); // the money is taken, then the order write fails
  try {
    await assert.rejects(advance(order.orderId, "IN PROGRESS"), /payment was taken.*press the button again/);
  } finally {
    log.stop();
  }
  assert.ok(log.lines.some((line) => line.includes(order.orderId) && line.includes("charged")), "logged");
  assert.strictEqual(stripeState.intents.get(order.piId).status, "succeeded");

  await advance(order.orderId, "IN PROGRESS");
  const [mine] = await copies(order.orderId);
  assert.strictEqual(mine.status, "IN PROGRESS");
  assert.strictEqual(mine.paymentStatus, "paid");
  assert.strictEqual(stripeState.calls.capture.filter((id) => id === order.piId).length, 1, "charged once");
});

test("an expired hold cannot be accepted, and the order leaves the list", async () => {
  const order = await heldOrder();
  dashboard.expireHold(order.piId); // seven days passed with no answer
  await assert.rejects(advance(order.orderId, "IN PROGRESS"), /hold expired/);
  const [mine, theirs] = await copies(order.orderId);
  assert.strictEqual(mine.status, "CANCELLED");
  assert.strictEqual(theirs.status, "CANCELLED");
  assert.strictEqual(mine.paymentStatus, "cancelled");
});

test("a restaurant cannot accept another restaurant's order", async () => {
  const order = await heldOrder();
  await assert.rejects(advance(order.orderId, "IN PROGRESS", "rest2"), /not found/);
  assert.ok(!stripeState.calls.capture.includes(order.piId));
});

test("a payment that names another restaurant is never charged", async () => {
  const order = await heldOrder();
  // an order copy pointing at a payment that is not this restaurant's
  await db.doc(`users/rest2/orderRequest/${order.orderId}`).set({
    status: "PENDING",
    paymentStatus: "authorized",
    paymentIntentId: order.piId,
    customerId: "cust",
  });
  await assert.rejects(advance(order.orderId, "IN PROGRESS", "rest2"), /does not belong/);
  assert.ok(!stripeState.calls.capture.includes(order.piId));
});

test("an unpaid order cannot be accepted", async () => {
  const order = await placeOrder(); // never confirmed
  await assert.rejects(advance(order.orderId, "IN PROGRESS"), /AWAITING PAYMENT/);
  // even if something marked it PENDING, the money is checked, not the field
  await db.doc(`users/rest/orderRequest/${order.orderId}`).update({ status: "PENDING" });
  await assert.rejects(advance(order.orderId, "IN PROGRESS"), /not been paid/);
});

test("steps go in order, and repeating one is harmless", async () => {
  const order = await heldOrder();
  await assert.rejects(advance(order.orderId, "READY FOR COLLECTION"), /cannot be moved/);
  await assert.rejects(advance(order.orderId, "COLLECTED"), /cannot be moved/);
  await assert.rejects(advance(order.orderId, "PENDING"), /cannot be moved to PENDING/);
  await assert.rejects(advance(order.orderId, "CANCELLED"), /cannot be moved to CANCELLED/);
  await advance(order.orderId, "IN PROGRESS");
  assert.deepStrictEqual(await advance(order.orderId, "IN PROGRESS"), {
    status: "IN PROGRESS",
    alreadyApplied: true,
  });
  await advance(order.orderId, "READY FOR COLLECTION");
  await assert.rejects(advance(order.orderId, "IN PROGRESS"), /cannot be moved/, "no going back");
});

test("an order that skipped the accept some other way is charged before it moves on", async () => {
  const order = await heldOrder();
  // its status moved without the card being charged
  for (const path of [`users/cust/myOrder/${order.orderId}`, `users/rest/orderRequest/${order.orderId}`]) {
    await db.doc(path).update({ status: "IN PROGRESS" });
  }
  await advance(order.orderId, "READY FOR COLLECTION");
  assert.ok(stripeState.calls.capture.includes(order.piId), "charged before being handed over");
  const [mine] = await copies(order.orderId);
  assert.strictEqual(mine.paymentStatus, "paid");
});

// --- the customer cancels: the hold is released, nothing is refunded ---------

test("cancelling before paying cancels the payment and the order", async () => {
  const order = await placeOrder();
  assert.deepStrictEqual(await call(fns.cancelOrder, "cust", { orderId: order.orderId }), {
    status: "CANCELLED",
  });
  assert.strictEqual(stripeState.intents.get(order.piId).status, "canceled");
  const [mine, theirs] = await copies(order.orderId);
  for (const copy of [mine, theirs]) {
    assert.strictEqual(copy.status, "CANCELLED");
    assert.strictEqual(copy.paymentStatus, "cancelled");
    assert.ok(copy.cancelledAt instanceof Timestamp);
  }
});

test("cancelling a held order releases the hold without charging anything", async () => {
  const order = await heldOrder();
  await call(fns.cancelOrder, "cust", { orderId: order.orderId });
  assert.strictEqual(stripeState.intents.get(order.piId).status, "canceled");
  assert.ok(!stripeState.calls.capture.includes(order.piId), "never charged");
  const [mine] = await copies(order.orderId);
  assert.strictEqual(mine.status, "CANCELLED");
  assert.strictEqual(mine.paymentStatus, "cancelled");
  assert.strictEqual(mine.amountRefundedCents, undefined, "a released hold is not a refund");
});

test("cancelling twice is harmless", async () => {
  const order = await heldOrder();
  await call(fns.cancelOrder, "cust", { orderId: order.orderId });
  assert.deepStrictEqual(await call(fns.cancelOrder, "cust", { orderId: order.orderId }), {
    status: "CANCELLED",
  });
});

test("an accepted order cannot be cancelled here", async () => {
  const order = await acceptedOrder();
  await assert.rejects(call(fns.cancelOrder, "cust", { orderId: order.orderId }), /already accepted/);
  assert.strictEqual(stripeState.intents.get(order.piId).status, "succeeded");
  const [mine] = await copies(order.orderId);
  assert.strictEqual(mine.status, "IN PROGRESS");
});

test("if the restaurant charges first, the cancel is refused", async () => {
  const order = await heldOrder();
  dashboard.capture(order.piId); // the accept reached Stripe a moment before the cancel
  await assert.rejects(call(fns.cancelOrder, "cust", { orderId: order.orderId }), /already been charged/);
  const [mine] = await copies(order.orderId);
  assert.notStrictEqual(mine.status, "CANCELLED", "money was taken, so the order stands");
  assert.strictEqual(mine.paymentStatus, "paid");
});

test("if the customer cancels first, the accept is refused", async () => {
  const order = await heldOrder();
  await call(fns.cancelOrder, "cust", { orderId: order.orderId });
  await assert.rejects(advance(order.orderId, "IN PROGRESS"), /cancelled/);
  assert.ok(!stripeState.calls.capture.includes(order.piId));
});

test("a cancel whose reply from Stripe is lost still completes", async () => {
  const order = await heldOrder();
  stripeState.fail.cancel = { after: "socket hang up" }; // released at Stripe, reply lost
  await call(fns.cancelOrder, "cust", { orderId: order.orderId });
  const [mine] = await copies(order.orderId);
  assert.strictEqual(mine.status, "CANCELLED");
});

test("a cancel that fails changes nothing and can be tried again", async () => {
  const order = await heldOrder();
  stripeState.fail.cancel = { before: "Stripe is having a moment" };
  await assert.rejects(call(fns.cancelOrder, "cust", { orderId: order.orderId }), /try again/);
  const [untouched] = await copies(order.orderId);
  assert.strictEqual(untouched.status, "PENDING", "only cancelled once Stripe says so");
  await call(fns.cancelOrder, "cust", { orderId: order.orderId });
  const [cancelled] = await copies(order.orderId);
  assert.strictEqual(cancelled.status, "CANCELLED");
});

test("a payment still going through is not cancelled under it", async () => {
  const order = await placeOrder();
  browser.processing(order.piId);
  await assert.rejects(call(fns.cancelOrder, "cust", { orderId: order.orderId }), /try again/);
  const [mine] = await copies(order.orderId);
  assert.strictEqual(mine.status, "AWAITING PAYMENT");
  // it lands as a hold, which can then be released
  browser.holdCard(order.piId);
  await call(fns.cancelOrder, "cust", { orderId: order.orderId });
  assert.strictEqual(stripeState.intents.get(order.piId).status, "canceled");
});

test("someone else's order cannot be cancelled", async () => {
  const order = await heldOrder();
  await assert.rejects(call(fns.cancelOrder, "thief", { orderId: order.orderId }), /not found/);
  assert.strictEqual(stripeState.intents.get(order.piId).status, "requires_capture");
});

test("an order pointing at someone else's payment cannot release it", async () => {
  const victim = await heldOrder();
  await db.doc(`users/thief/myOrder/${victim.orderId}`).set({
    status: "PENDING",
    paymentIntentId: victim.piId,
    restaurantId: "rest",
  });
  await assert.rejects(call(fns.cancelOrder, "thief", { orderId: victim.orderId }), /does not belong/);
  assert.strictEqual(stripeState.intents.get(victim.piId).status, "requires_capture");
  const [mine] = await copies(victim.orderId);
  assert.strictEqual(mine.status, "PENDING");
});

// --- webhooks ---------------------------------------------------------------

test("webhooks: signed, fresh, from test mode, and posted", async () => {
  const order = await placeOrder();
  browser.holdCard(order.piId);
  const event = {
    type: "payment_intent.amount_capturable_updated",
    livemode: false,
    data: { object: { id: order.piId } },
  };
  const raw = Buffer.from(JSON.stringify(event));

  assert.strictEqual((await sendRaw(raw, "t=1,v1=deadbeef")).statusCode, 400, "forged");
  assert.strictEqual((await sendRaw(raw, signature(raw, "whsec_other"))).statusCode, 400, "wrong secret");
  const hourAgo = Date.now() - 60 * 60 * 1000;
  assert.strictEqual((await sendRaw(raw, signature(raw, undefined, hourAgo))).statusCode, 400, "replayed");
  const tampered = Buffer.from(raw.toString().replace("amount_capturable_updated", "succeeded"));
  assert.strictEqual((await sendRaw(tampered, signature(raw))).statusCode, 400, "changed after signing");

  const live = Buffer.from(JSON.stringify({ ...event, livemode: true }));
  assert.strictEqual((await sendRaw(live, signature(live))).statusCode, 200);
  const [untouched] = await copies(order.orderId);
  assert.strictEqual(untouched.status, "AWAITING PAYMENT", "nothing above did anything");

  const res = fakeRes();
  await fns.stripeWebhook({ method: "GET", get: () => undefined, headers: {} }, res);
  assert.strictEqual(res.statusCode, 405);
});

test("the exact bytes Stripe signed are what is verified", async () => {
  const order = await placeOrder();
  browser.holdCard(order.piId);
  // Stripe's own spacing and key order, not what JSON.stringify would produce
  const raw = Buffer.from(
    `{\n  "type": "payment_intent.amount_capturable_updated",\n  "data": { "object": { "id": "${order.piId}" } },\n  "livemode": false\n}`
  );
  const res = await sendRaw(raw, signature(raw));
  assert.strictEqual(res.statusCode, 200);
  const [mine] = await copies(order.orderId);
  assert.strictEqual(mine.status, "PENDING");
});

test("a webhook that fails answers 500 so Stripe tries again", async () => {
  const order = await placeOrder();
  stripeState.fail.retrieve = { before: "Stripe is down" };
  const res = await deliver("payment_intent.amount_capturable_updated", { id: order.piId });
  assert.strictEqual(res.statusCode, 500, "a 200 here would lose the event for good");
});

test("the order is written before the webhook answers", async () => {
  const order = await placeOrder();
  browser.holdCard(order.piId);
  const event = {
    type: "payment_intent.amount_capturable_updated",
    livemode: false,
    data: { object: { id: order.piId } },
  };
  const raw = Buffer.from(JSON.stringify(event));
  const res = fakeRes();
  let reading = null;
  res.json = () => {
    reading = db.doc(`users/cust/myOrder/${order.orderId}`).get();
    return res;
  };
  await fns.stripeWebhook({ method: "POST", rawBody: raw, get: () => signature(raw), headers: {} }, res);
  assert.ok(reading, "it answered");
  assert.strictEqual((await reading).get("status"), "PENDING", "responding ends the invocation");
});

test("an event for a payment with no order is acknowledged and ignored", async () => {
  const pi = await new FakeStripe("sk_test_fake").paymentIntents.create({ amount: 100, currency: "sgd" });
  const res = await deliver("payment_intent.succeeded", { id: pi.id });
  assert.strictEqual(res.statusCode, 200);
});

test("a stale event cannot bring a cancelled order back", async () => {
  const order = await heldOrder();
  await call(fns.cancelOrder, "cust", { orderId: order.orderId });
  // the hold event, delivered again long after
  await deliver("payment_intent.amount_capturable_updated", { id: order.piId });
  const [mine, theirs] = await copies(order.orderId);
  assert.strictEqual(mine.status, "CANCELLED");
  assert.strictEqual(theirs.status, "CANCELLED");
});

test("a hold that expires takes the order off the restaurant's list", async () => {
  const order = await heldOrder();
  dashboard.expireHold(order.piId);
  await deliver("payment_intent.canceled", { id: order.piId });
  const [mine, theirs] = await copies(order.orderId);
  assert.strictEqual(mine.status, "CANCELLED");
  assert.strictEqual(theirs.status, "CANCELLED");
});

test("a charge taken by a person in Stripe is recorded and not taken twice", async () => {
  const order = await heldOrder();
  dashboard.capture(order.piId);
  await deliver("payment_intent.succeeded", { id: order.piId });
  const [paid] = await copies(order.orderId);
  assert.strictEqual(paid.paymentStatus, "paid");
  assert.strictEqual(paid.status, "PENDING", "still the restaurant's to accept");
  await advance(order.orderId, "IN PROGRESS");
  assert.ok(!stripeState.calls.capture.includes(order.piId), "no second charge");
  const [accepted] = await copies(order.orderId);
  assert.strictEqual(accepted.status, "IN PROGRESS");
});

// --- refunds made by a person in the Stripe dashboard -------------------------

test("a full refund of an accepted order takes it off the restaurant's list", async () => {
  const order = await acceptedOrder();
  dashboard.refund(order.piId, 350);
  await deliver("charge.refunded", { id: `ch_${order.piId}`, payment_intent: order.piId });
  const [mine, theirs] = await copies(order.orderId);
  for (const copy of [mine, theirs]) {
    assert.strictEqual(copy.paymentStatus, "refunded");
    assert.strictEqual(copy.status, "CANCELLED");
    assert.strictEqual(copy.amountRefundedCents, 350);
  }
});

test("events after a full refund do not raise the alarm", async () => {
  const order = await acceptedOrder();
  dashboard.refund(order.piId, 350);
  const log = listenToLogger();
  try {
    await deliver("charge.refunded", { id: `ch_${order.piId}`, payment_intent: order.piId });
    await deliver("refund.created", { id: "re_full", payment_intent: order.piId });
    await deliver("payment_intent.succeeded", { id: order.piId }); // a late redelivery
  } finally {
    log.stop();
  }
  assert.ok(
    !log.lines.some((line) => line.includes("refund it in the Stripe dashboard")),
    "a refunded order is accounted for; telling someone to refund it again would be wrong"
  );
});

test("a payment from another environment is left alone", async () => {
  const order = await heldOrder();
  // the same Stripe test account, used by another Firebase project
  intent(order.piId).metadata.project = "some-other-project";
  dashboard.capture(order.piId);
  const log = listenToLogger();
  try {
    const res = await deliver("payment_intent.succeeded", { id: order.piId });
    assert.strictEqual(res.statusCode, 200);
  } finally {
    log.stop();
  }
  const [mine] = await copies(order.orderId);
  assert.strictEqual(mine.paymentStatus, "authorized", "not ours to act on");
  assert.strictEqual(log.lines.length, 0, "and not ours to raise an alarm about");
  intent(order.piId).metadata.project = process.env.GCLOUD_PROJECT;
});

test("a part refund is recorded and the order carries on", async () => {
  const order = await acceptedOrder();
  dashboard.refund(order.piId, 50);
  await deliver("refund.created", { id: "re_1", payment_intent: order.piId });
  dashboard.refund(order.piId, 100);
  await deliver("refund.created", { id: "re_2", payment_intent: order.piId });
  const [mine] = await copies(order.orderId);
  assert.strictEqual(mine.amountRefundedCents, 150, "every refund on the payment counts");
  assert.strictEqual(mine.paymentStatus, "paid");
  assert.strictEqual(mine.status, "IN PROGRESS");
  await advance(order.orderId, "READY FOR COLLECTION");
});

test("a full refund of a collected order keeps it in the history", async () => {
  const order = await collectedOrder();
  dashboard.refund(order.piId, 350);
  await deliver("charge.refunded", { id: `ch_${order.piId}`, payment_intent: order.piId });
  const [mine] = await copies(order.orderId);
  assert.strictEqual(mine.status, "COLLECTED");
  assert.strictEqual(mine.paymentStatus, "refunded");
});

test("a released hold is not recorded as a refund", async () => {
  const order = await heldOrder();
  await call(fns.cancelOrder, "cust", { orderId: order.orderId });
  // API versions before 2025-03-31 reported a released hold's charge as refunded
  Object.assign(stripeState.charges.get(`ch_${order.piId}`), { refunded: true, amount_refunded: 350 });
  await deliver("charge.refunded", { id: `ch_${order.piId}`, payment_intent: order.piId });
  const [mine] = await copies(order.orderId);
  assert.strictEqual(mine.paymentStatus, "cancelled");
  assert.strictEqual(mine.amountRefundedCents, undefined);
});

// --- disputes ---------------------------------------------------------------

test("a dispute is recorded without touching the order or its payment", async () => {
  const order = await collectedOrder();
  const setDispute = (status) =>
    stripeState.disputes.set("dp_1", { id: "dp_1", status, payment_intent: order.piId });
  setDispute("needs_response");
  await deliver("charge.dispute.created", { id: "dp_1", status: "needs_response", payment_intent: order.piId });
  setDispute("won");
  await deliver("charge.dispute.closed", { id: "dp_1", status: "won", payment_intent: order.piId });
  // an older delivery arriving last, even in the same second, must not win
  await deliver("charge.dispute.created", { id: "dp_1", status: "needs_response", payment_intent: order.piId });
  const [mine, theirs] = await copies(order.orderId);
  for (const copy of [mine, theirs]) {
    assert.strictEqual(copy.disputeId, "dp_1");
    assert.strictEqual(copy.disputeStatus, "won", "Stripe's current status, not the event's copy");
    assert.strictEqual(copy.status, "COLLECTED");
    assert.strictEqual(copy.paymentStatus, "paid");
  }
});

// --- collection and the landing page's count --------------------------------

test("a collected order is archived where the landing page counts it", async () => {
  const order = await collectedOrder();
  const restaurantCopy = await db.doc(`orders/rest/completedOrdersForOneRestaurant/${order.orderId}`).get();
  const customerCopy = await db.doc(`orders/cust/completedOrdersForOneUser/${order.orderId}`).get();
  assert.ok(restaurantCopy.exists);
  assert.ok(customerCopy.exists);
  assert.strictEqual(restaurantCopy.get("status"), "COLLECTED");
  assert.strictEqual(restaurantCopy.get("amountCents"), 350);
  const parent = await db.doc("orders/rest").get();
  assert.ok(parent.exists, "the landing page lists these parents");
  const createdAt = parent.get("createdAt");

  await advance(order.orderId, "COLLECTED"); // a second click
  const again = await db.doc("orders/rest").get();
  assert.deepStrictEqual(again.get("createdAt"), createdAt, "the first createdAt is kept");
  const count = await db.collection("orders/rest/completedOrdersForOneRestaurant").get();
  assert.strictEqual(count.docs.filter((d) => d.id === order.orderId).length, 1, "counted once");
});

// --- reviews ----------------------------------------------------------------

test("a review of a collected order lands on both copies and is counted once", async () => {
  await db.doc("users/rest").update({ totalRatingSummation: 8, totalOrdersRated: 2 });
  const order = await collectedOrder();
  await call(fns.submitReview, "cust", { orderId: order.orderId, review: "  Lovely  ", rating: 5 });
  const [mine, theirs] = await copies(order.orderId);
  for (const copy of [mine, theirs]) {
    assert.strictEqual(copy.review, "Lovely");
    assert.strictEqual(copy.rating, 5);
  }
  const restaurant = (await db.doc("users/rest").get()).data();
  assert.strictEqual(restaurant.totalRatingSummation, 13);
  assert.strictEqual(restaurant.totalOrdersRated, 3);

  await assert.rejects(
    call(fns.submitReview, "cust", { orderId: order.orderId, review: "Again", rating: 1 }),
    /already reviewed/
  );
  const after = (await db.doc("users/rest").get()).data();
  assert.strictEqual(after.totalOrdersRated, 3, "not counted twice");
});

test("a review needs the restaurant's own copy to confirm the order", async () => {
  const order = await collectedOrder();
  await db.doc(`users/rest/orderRequest/${order.orderId}`).delete();
  const before = (await db.doc("users/rest").get()).data();
  await assert.rejects(
    call(fns.submitReview, "cust", { orderId: order.orderId, review: "Hmm", rating: 1 }),
    /cannot be reviewed/
  );
  const after = (await db.doc("users/rest").get()).data();
  assert.strictEqual(after.totalOrdersRated, before.totalOrdersRated, "nothing counted");
});

test("a rating total stored as text is still added to, not overwritten", async () => {
  await db.doc("users/rest").update({ totalRatingSummation: "10", totalOrdersRated: "2" });
  const order = await collectedOrder();
  await call(fns.submitReview, "cust", { orderId: order.orderId, review: "Good", rating: 4 });
  const restaurant = (await db.doc("users/rest").get()).data();
  assert.strictEqual(restaurant.totalRatingSummation, 14);
  assert.strictEqual(restaurant.totalOrdersRated, 3);
});

test("only a collected order can be reviewed, only by its customer, only sensibly", async () => {
  const accepted = await acceptedOrder();
  await assert.rejects(
    call(fns.submitReview, "cust", { orderId: accepted.orderId, review: "Early", rating: 5 }),
    /once it has been collected/
  );
  const collected = await collectedOrder();
  await assert.rejects(
    call(fns.submitReview, "thief", { orderId: collected.orderId, review: "Fake", rating: 1 }),
    /not found/
  );
  for (const rating of [0, 6, 2.5, "five", null]) {
    await assert.rejects(
      call(fns.submitReview, "cust", { orderId: collected.orderId, review: "Hm", rating }),
      /whole number from 1 to 5/
    );
  }
  for (const review of ["", "   ", "x".repeat(5001), 42]) {
    await assert.rejects(
      call(fns.submitReview, "cust", { orderId: collected.orderId, review, rating: 3 }),
      /write a review/
    );
  }
});

// --- orders placed before payments existed ---------------------------------

test("an order from before payments moves through every step with no charge", async () => {
  const id = "legacy_after_ids";
  const legacy = { status: "PENDING", totalPrice: 3.5, customerId: "cust", restaurantId: "rest" };
  await db.doc(`users/cust/myOrder/${id}`).set({ ...legacy, userUid: "rest" });
  await db.doc(`users/rest/orderRequest/${id}`).set({ ...legacy, userUid: "cust" });
  for (const status of ["IN PROGRESS", "READY FOR COLLECTION", "COLLECTED"]) {
    await advance(id, status);
  }
  const [mine, theirs] = await copies(id);
  assert.strictEqual(mine.status, "COLLECTED");
  assert.strictEqual(theirs.status, "COLLECTED");
  assert.strictEqual(mine.paymentStatus, undefined, "nothing invented");
  assert.ok((await db.doc(`orders/rest/completedOrdersForOneRestaurant/${id}`).get()).exists);
});

test("an order from before April 2024, with only userUid, still works for both sides", async () => {
  // the oldest shape: the other party is known only through the spread-in profile
  const id = "legacy_userUid_only";
  await db.doc(`users/cust/myOrder/${id}`).set({ status: "PENDING", totalPrice: 3.5, userUid: "rest" });
  await db.doc(`users/rest/orderRequest/${id}`).set({ status: "PENDING", totalPrice: 3.5, userUid: "cust" });
  await advance(id, "IN PROGRESS");
  const [mine, theirs] = await copies(id);
  assert.strictEqual(theirs.status, "IN PROGRESS");
  assert.strictEqual(mine.status, "IN PROGRESS", "the customer's copy moves too");

  const id2 = "legacy_userUid_only_2";
  await db.doc(`users/cust/myOrder/${id2}`).set({ status: "PENDING", totalPrice: 3.5, userUid: "rest" });
  await db.doc(`users/rest/orderRequest/${id2}`).set({ status: "PENDING", totalPrice: 3.5, userUid: "cust" });
  await call(fns.cancelOrder, "cust", { orderId: id2 });
  const [mine2, theirs2] = await copies(id2);
  assert.strictEqual(mine2.status, "CANCELLED");
  assert.strictEqual(theirs2.status, "CANCELLED");
});

test("cancelling an old order cannot reach a copy that is not the customer's", async () => {
  const victim = "legacy_victim";
  await db.doc(`users/rest/orderRequest/${victim}`).set({
    status: "IN PROGRESS",
    customerId: "cust",
    restaurantId: "rest",
  });
  // a forged copy of the thief's own, naming the victim's restaurant and order id
  await db.doc(`users/thief/myOrder/${victim}`).set({ status: "PENDING", restaurantId: "rest" });
  await call(fns.cancelOrder, "thief", { orderId: victim });
  const theirs = (await db.doc(`users/rest/orderRequest/${victim}`).get()).data();
  assert.strictEqual(theirs.status, "IN PROGRESS", "the real order is untouched");
  assert.strictEqual(theirs.cancelledAt, undefined);
});

test("moving an order never conjures a copy that was missing", async () => {
  const order = await heldOrder();
  await db.doc(`users/cust/myOrder/${order.orderId}`).delete();
  await advance(order.orderId, "IN PROGRESS");
  assert.strictEqual((await db.doc(`users/cust/myOrder/${order.orderId}`).get()).exists, false);
  const theirs = (await db.doc(`users/rest/orderRequest/${order.orderId}`).get()).data();
  assert.strictEqual(theirs.status, "IN PROGRESS");
});

test("money taken for an order that is gone is reported, not silently kept", async () => {
  const order = await heldOrder();
  await db.doc(`users/cust/myOrder/${order.orderId}`).delete();
  await db.doc(`users/rest/orderRequest/${order.orderId}`).delete();
  dashboard.capture(order.piId);
  // the functions logger writes to the stream itself, so listen to it directly
  const logger = require("firebase-functions/logger");
  const logged = [];
  const original = logger.error;
  logger.error = (...args) => logged.push(args.map(String).join(" "));
  try {
    const res = await deliver("payment_intent.succeeded", { id: order.piId });
    assert.strictEqual(res.statusCode, 200);
  } finally {
    logger.error = original;
  }
  assert.ok(
    logged.some((line) => line.includes(order.piId) && line.includes("refund it in the Stripe dashboard")),
    "a person is told to give the money back"
  );
  assert.strictEqual((await db.doc(`users/cust/myOrder/${order.orderId}`).get()).exists, false);
});

// --- configuration ----------------------------------------------------------

test("a live key and a zero-decimal currency are refused where they are used", () => {
  // a fresh process, so the module reads its configuration from scratch
  const { execFileSync } = require("node:child_process");
  const script = `
    const Module = require("node:module");
    const realLoad = Module._load;
    Module._load = function (r, ...rest) {
      if (r === "stripe") {
        return class {
          constructor() {
            this.paymentIntents = { create: async () => ({ id: "pi_cfg", client_secret: "s" }) };
          }
        };
      }
      return realLoad.call(this, r, ...rest);
    };
    const fns = require(${JSON.stringify(require.resolve("../index.js"))});
    fns.createPaymentIntent
      .run({ auth: { uid: "cust" }, data: { restaurantId: "rest", itemIds: ["a"] } })
      .then(
        () => { console.log("ACCEPTED"); process.exit(0); },
        (err) => { console.log("REFUSED " + err.message); process.exit(0); }
      );
  `;
  const run = (env) =>
    execFileSync(process.execPath, ["-e", script], { env: { ...process.env, ...env }, encoding: "utf8" });
  assert.match(run({ STRIPE_SECRET_KEY: "sk_live_pretend" }), /REFUSED .*TEST key/);
  assert.match(run({ STRIPE_CURRENCY: "jpy" }), /REFUSED .*100x/);
  assert.match(run({}), /ACCEPTED/, "and the same set-up with a test key works");
});

// --- cases the mutation audit found untested ---------------------------------

test("a refund landing while the restaurant accepts is not overwritten", async () => {
  const order = await heldOrder();
  stripeState.onCapture = async (piId) => {
    // a person refunds in the dashboard the moment the card is charged
    dashboard.refund(piId, 350);
    await deliver("charge.refunded", { id: `ch_${piId}`, payment_intent: piId });
  };
  await assert.rejects(advance(order.orderId, "IN PROGRESS"), /changed while you were updating/);
  const [mine, theirs] = await copies(order.orderId);
  for (const copy of [mine, theirs]) {
    assert.strictEqual(copy.status, "CANCELLED", "a refunded order is not handed to the kitchen");
    assert.strictEqual(copy.paymentStatus, "refunded");
  }
});

test("a charge and a full refund seen together leave the order refunded, not paid", async () => {
  const order = await heldOrder();
  dashboard.capture(order.piId);
  dashboard.refund(order.piId, 350);
  await deliver("payment_intent.succeeded", { id: order.piId });
  const [mine] = await copies(order.orderId);
  assert.strictEqual(mine.paymentStatus, "refunded");
  assert.strictEqual(mine.status, "CANCELLED");
  await assert.rejects(advance(order.orderId, "IN PROGRESS"), /cancelled/);
  assert.ok(!stripeState.calls.capture.includes(order.piId));
});

test("a webhook acts on Stripe's current state, not the event's stale copy", async () => {
  const order = await heldOrder();
  await call(fns.cancelOrder, "cust", { orderId: order.orderId });
  // a realistic, full but out-of-date payload claiming the payment succeeded
  const stale = { ...clone(intent(order.piId)), status: "succeeded", latest_charge: `ch_${order.piId}` };
  await deliver("payment_intent.succeeded", stale);
  const [mine] = await copies(order.orderId);
  assert.strictEqual(mine.status, "CANCELLED");
  assert.strictEqual(mine.paymentStatus, "cancelled");
});

test("a payment event never recreates a missing copy", async () => {
  const order = await placeOrder();
  await db.doc(`users/rest/orderRequest/${order.orderId}`).delete();
  browser.holdCard(order.piId);
  await deliver("payment_intent.amount_capturable_updated", { id: order.piId });
  assert.strictEqual((await db.doc(`users/rest/orderRequest/${order.orderId}`).get()).exists, false);
  const [mine] = await copies(order.orderId);
  assert.strictEqual(mine.status, "PENDING");
});

test("every refund event the endpoint listens for is handled", async () => {
  for (const type of ["refund.updated", "refund.failed", "charge.refund.updated"]) {
    const order = await acceptedOrder();
    dashboard.refund(order.piId, 100);
    const res = await deliver(type, { id: `re_${type}`, payment_intent: order.piId });
    assert.strictEqual(res.statusCode, 200, type);
    const [mine] = await copies(order.orderId);
    assert.strictEqual(mine.amountRefundedCents, 100, type);
  }
});

test("an order reviewed on only one copy cannot be reviewed again", async () => {
  const order = await collectedOrder();
  await db.doc(`users/rest/orderRequest/${order.orderId}`).update({ review: "Earlier", rating: 4 });
  await assert.rejects(
    call(fns.submitReview, "cust", { orderId: order.orderId, review: "Again", rating: 5 }),
    /already reviewed/
  );
});

test("pressing Collected again repairs an archive that was lost", async () => {
  const order = await collectedOrder();
  const archived = `orders/rest/completedOrdersForOneRestaurant/${order.orderId}`;
  await db.doc(archived).delete();
  await advance(order.orderId, "COLLECTED");
  assert.ok((await db.doc(archived).get()).exists);
});

test("a profile holding order-shaped fields cannot make an unpaid order acceptable", async () => {
  await db.doc("users/cust").update({ status: "PENDING", paymentStatus: "paid" });
  try {
    const order = await placeOrder();
    const [, theirs] = await copies(order.orderId);
    assert.strictEqual(theirs.status, "AWAITING PAYMENT");
    assert.strictEqual(theirs.paymentStatus, "unpaid");
    await assert.rejects(advance(order.orderId, "IN PROGRESS"), /AWAITING PAYMENT/);
  } finally {
    const { FieldValue } = require("firebase-admin/firestore");
    await db.doc("users/cust").update({ status: FieldValue.delete(), paymentStatus: FieldValue.delete() });
  }
});
