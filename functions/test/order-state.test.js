"use strict";

const { test } = require("node:test");
const assert = require("node:assert");
const {
  STATUS,
  PREVIOUS_STEP,
  isOpen,
  fromPaymentIntent,
  fromRefund,
  reconcile,
} = require("../lib/order-state");

const S = STATUS;
const ALL_STATUSES = [...Object.values(S), undefined]; // undefined: an order from before payments
const ALL_PAYMENTS = ["unpaid", "failed", "authorized", "paid", "cancelled", "refunded", undefined];
const ALL_INTENTS = [
  "requires_payment_method",
  "requires_confirmation",
  "requires_action",
  "processing",
  "requires_capture",
  "succeeded",
  "canceled",
];

// The whole specification of fromPaymentIntent, written out independently of it.
function expected(status, paymentStatus, piStatus, declined) {
  const waiting = status === S.AWAITING_PAYMENT;
  const open = waiting || status === S.PENDING;
  const notCharged = ["unpaid", "failed", "authorized"].includes(paymentStatus);
  if (piStatus === "requires_capture" && waiting && ["unpaid", "failed"].includes(paymentStatus)) {
    return { status: S.PENDING, paymentStatus: "authorized" };
  }
  if (piStatus === "succeeded" && open && notCharged) {
    return { status: S.PENDING, paymentStatus: "paid" };
  }
  if (piStatus === "canceled" && open && notCharged) {
    return { status: S.CANCELLED, paymentStatus: "cancelled" };
  }
  if (piStatus === "requires_payment_method" && declined && waiting && paymentStatus === "unpaid") {
    return { paymentStatus: "failed" };
  }
  return null;
}

test("every order state meets every payment state exactly as specified", () => {
  let checked = 0;
  for (const status of ALL_STATUSES) {
    for (const paymentStatus of ALL_PAYMENTS) {
      for (const piStatus of ALL_INTENTS) {
        for (const declined of [false, true]) {
          const pi = { status: piStatus, last_payment_error: declined ? { code: "card_declined" } : null };
          const actual = fromPaymentIntent({ status, paymentStatus }, pi);
          assert.deepStrictEqual(
            actual,
            expected(status, paymentStatus, piStatus, declined),
            `${status} / ${paymentStatus} meeting ${piStatus}${declined ? " (declined)" : ""}`
          );
          checked += 1;
        }
      }
    }
  }
  assert.strictEqual(checked, 7 * 7 * 7 * 2);
});

test("a held card puts the order in front of the restaurant, also after a decline", () => {
  const held = { status: "requires_capture" };
  assert.deepStrictEqual(fromPaymentIntent({ status: S.AWAITING_PAYMENT, paymentStatus: "unpaid" }, held), {
    status: S.PENDING,
    paymentStatus: "authorized",
  });
  // the retry bug: a card that worked after a decline must not be swallowed
  assert.deepStrictEqual(fromPaymentIntent({ status: S.AWAITING_PAYMENT, paymentStatus: "failed" }, held), {
    status: S.PENDING,
    paymentStatus: "authorized",
  });
});

test("nothing can move an accepted, collected or cancelled order backwards", () => {
  for (const status of [S.IN_PROGRESS, S.READY, S.COLLECTED, S.CANCELLED]) {
    for (const paymentStatus of ALL_PAYMENTS) {
      for (const piStatus of ALL_INTENTS) {
        const pi = { status: piStatus, last_payment_error: { code: "x" } };
        assert.strictEqual(fromPaymentIntent({ status, paymentStatus }, pi), null, `${status} ${piStatus}`);
      }
    }
  }
});

test("a released hold never cancels an order whose money was taken", () => {
  for (const paymentStatus of ["paid", "refunded"]) {
    for (const status of [S.AWAITING_PAYMENT, S.PENDING]) {
      assert.strictEqual(fromPaymentIntent({ status, paymentStatus }, { status: "canceled" }), null);
    }
  }
});

test("only the restaurant's three steps exist, each from the one before", () => {
  assert.deepStrictEqual(PREVIOUS_STEP, {
    [S.IN_PROGRESS]: S.PENDING,
    [S.READY]: S.IN_PROGRESS,
    [S.COLLECTED]: S.READY,
  });
  assert.strictEqual(PREVIOUS_STEP[S.CANCELLED], undefined, "a restaurant cannot cancel through a step");
  assert.strictEqual(PREVIOUS_STEP[S.PENDING], undefined, "nor confirm an order itself");
});

test("an order is open only until the restaurant accepts it", () => {
  for (const status of ALL_STATUSES) {
    assert.strictEqual(
      isOpen({ status }),
      status === S.AWAITING_PAYMENT || status === S.PENDING,
      String(status)
    );
  }
});

test("a part refund is recorded but leaves the order paid for", () => {
  const order = { status: S.IN_PROGRESS, paymentStatus: "paid" };
  assert.deepStrictEqual(fromRefund(order, { amount_refunded: 50, refunded: false }), {
    amountRefundedCents: 50,
  });
});

test("a full refund settles the order and takes it off the restaurant's list", () => {
  for (const status of [S.PENDING, S.IN_PROGRESS, S.READY]) {
    assert.deepStrictEqual(fromRefund({ status, paymentStatus: "paid" }, { amount_refunded: 350, refunded: true }), {
      amountRefundedCents: 350,
      paymentStatus: "refunded",
      status: S.CANCELLED,
    });
  }
});

test("a full refund of a collected order keeps it in the history", () => {
  assert.deepStrictEqual(
    fromRefund({ status: S.COLLECTED, paymentStatus: "paid" }, { amount_refunded: 350, refunded: true }),
    { amountRefundedCents: 350, paymentStatus: "refunded" }
  );
});

test("the amount refunded never goes down, and repeating changes nothing", () => {
  const order = { status: S.IN_PROGRESS, paymentStatus: "paid", amountRefundedCents: 200 };
  assert.strictEqual(fromRefund(order, { amount_refunded: 50, refunded: false }), null, "an older delivery");
  assert.strictEqual(fromRefund(order, { amount_refunded: 200, refunded: false }), null, "the same one again");
  const settled = { status: S.CANCELLED, paymentStatus: "refunded", amountRefundedCents: 350 };
  assert.strictEqual(fromRefund(settled, { amount_refunded: 350, refunded: true }), null);
});

test("a refund on an order that was never charged changes only the amount", () => {
  assert.deepStrictEqual(
    fromRefund({ status: S.PENDING, paymentStatus: "authorized" }, { amount_refunded: 350, refunded: true }),
    { amountRefundedCents: 350 }
  );
});

test("a released hold is not mistaken for a refund", () => {
  // Stripe reports an uncaptured charge that was released as refunded
  const pi = {
    status: "canceled",
    latest_charge: { captured: false, amount_refunded: 350, refunded: true },
  };
  assert.deepStrictEqual(reconcile({ status: S.PENDING, paymentStatus: "authorized" }, pi), {
    status: S.CANCELLED,
    paymentStatus: "cancelled",
  });
});

test("a refund is read from a captured charge, together with the payment's state", () => {
  const pi = {
    status: "succeeded",
    latest_charge: { captured: true, amount_refunded: 350, refunded: true },
  };
  assert.deepStrictEqual(reconcile({ status: S.IN_PROGRESS, paymentStatus: "paid" }, pi), {
    amountRefundedCents: 350,
    paymentStatus: "refunded",
    status: S.CANCELLED,
  });
});

test("a charge that is only an id, not the expanded object, is ignored", () => {
  const pi = { status: "succeeded", latest_charge: "ch_123" };
  assert.strictEqual(reconcile({ status: S.IN_PROGRESS, paymentStatus: "paid" }, pi), null);
});

test("reconciling an order that is already up to date writes nothing", () => {
  const pi = { status: "succeeded", latest_charge: { captured: true, amount_refunded: 0, refunded: false } };
  assert.strictEqual(reconcile({ status: S.IN_PROGRESS, paymentStatus: "paid" }, pi), null);
});
