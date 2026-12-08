"use strict";

const { test } = require("node:test");
const assert = require("node:assert");
const { canTransition, refundPaymentStatus, OWED_A_REFUND } = require("../lib/payment-status");

test("a card that succeeds after a decline is still collected", () => {
  // the retry bug: "failed" was read as "already handled" and the money was swallowed
  assert.equal(canTransition("failed", "paid"), true);
  assert.equal(canTransition("unpaid", "paid"), true);
});

test("a late failure cannot unpay a paid order", () => {
  assert.equal(canTransition("paid", "failed"), false);
  assert.equal(canTransition("refunded", "failed"), false);
});

test("a redelivered success cannot undo a refund", () => {
  assert.equal(canTransition("refunded", "paid"), false);
  assert.equal(canTransition("refund_pending", "paid"), false);
  assert.equal(canTransition("refund_failed", "paid"), false);
});

test("a refund can pend, fail and be retried", () => {
  assert.equal(canTransition("paid", "refund_pending"), true);
  assert.equal(canTransition("refund_pending", "refunded"), true);
  assert.equal(canTransition("refund_pending", "refund_failed"), true);
  assert.equal(canTransition("refund_failed", "refund_pending"), true, "a retry");
  assert.equal(canTransition("refund_failed", "refunded"), true);
});

test("a refund cannot start from an unpaid order", () => {
  assert.equal(canTransition("unpaid", "refund_pending"), false);
  assert.equal(canTransition("failed", "refunded"), false);
});

test("re-applying the same status writes nothing", () => {
  for (const s of ["unpaid", "failed", "paid", "refund_pending", "refunded", "refund_failed"]) {
    assert.equal(canTransition(s, s), false);
  }
});

test("an order from before Stripe accepts a first value", () => {
  assert.equal(canTransition(undefined, "paid"), true);
  assert.equal(canTransition(null, "paid"), true);
});

test("an unrecognised value is never written over or written", () => {
  assert.equal(canTransition("Paid", "failed"), false);
  assert.equal(canTransition("whatever", "paid"), false);
  assert.equal(canTransition("paid", "nonsense"), false);
  assert.equal(canTransition("paid", undefined), false);
});

test("a refund is only money back when Stripe says succeeded", () => {
  assert.equal(refundPaymentStatus({ status: "succeeded" }), "refunded");
  assert.equal(refundPaymentStatus({ status: "pending" }), "refund_pending");
  assert.equal(refundPaymentStatus({ status: "requires_action" }), "refund_pending");
  assert.equal(refundPaymentStatus({ status: "failed" }), "refund_failed");
  assert.equal(refundPaymentStatus({ status: "canceled" }), "refund_failed");
  assert.equal(refundPaymentStatus(undefined), "refund_pending", "never assume success");
});

test("the states that still owe money are the ones worth asking again", () => {
  assert.deepEqual(OWED_A_REFUND, ["refund_pending", "refund_failed"]);
  assert.ok(!OWED_A_REFUND.includes("refunded"));
  assert.ok(!OWED_A_REFUND.includes("paid"));
});
