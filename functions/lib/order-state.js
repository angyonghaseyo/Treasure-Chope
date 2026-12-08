"use strict";

// The order lifecycle, as pure functions so every rule can be tested on its own.
//
// An order has a `status` (what the customer and the restaurant see) and a
// `paymentStatus` (what the money is doing). At checkout the card is only held;
// it is charged when the restaurant accepts the order. Cancelling before then
// releases the hold, so nothing is ever refunded by this code: Stripe will not
// let a PaymentIntent be both captured and cancelled, which settles every race
// between a customer cancelling and a restaurant accepting.

const STATUS = {
  AWAITING_PAYMENT: "AWAITING PAYMENT",
  PENDING: "PENDING",
  IN_PROGRESS: "IN PROGRESS",
  READY: "READY FOR COLLECTION",
  COLLECTED: "COLLECTED",
  CANCELLED: "CANCELLED",
};

// the restaurant's three steps, each only from the one before it
const PREVIOUS_STEP = {
  [STATUS.IN_PROGRESS]: STATUS.PENDING,
  [STATUS.READY]: STATUS.IN_PROGRESS,
  [STATUS.COLLECTED]: STATUS.READY,
};

// payment states in which no money has been taken
const NOT_CHARGED = ["unpaid", "failed", "authorized"];

// not yet accepted by the restaurant, so the customer may still cancel
function isOpen(order) {
  return order.status === STATUS.AWAITING_PAYMENT || order.status === STATUS.PENDING;
}

// What a PaymentIntent's current state means for its order. Returns the fields to
// write, or null when the order has already moved past it -- so an event that is
// late, repeated or out of order can never move an order backwards.
function fromPaymentIntent(order, pi) {
  const open = isOpen(order) && NOT_CHARGED.includes(order.paymentStatus);
  switch (pi.status) {
    case "requires_capture": // the card is held; the restaurant can now see the order
      return order.status === STATUS.AWAITING_PAYMENT &&
        (order.paymentStatus === "unpaid" || order.paymentStatus === "failed")
        ? { status: STATUS.PENDING, paymentStatus: "authorized" }
        : null;
    case "succeeded": // charged: by the restaurant accepting, or by a person in Stripe
      return open ? { status: STATUS.PENDING, paymentStatus: "paid" } : null;
    case "canceled": // hold released, card never confirmed, or the hold expired
      return open ? { status: STATUS.CANCELLED, paymentStatus: "cancelled" } : null;
    case "requires_payment_method": // declined; the customer can try another card
      return pi.last_payment_error &&
        order.status === STATUS.AWAITING_PAYMENT &&
        order.paymentStatus === "unpaid"
        ? { paymentStatus: "failed" }
        : null;
    default: // processing, requires_action, requires_confirmation: nothing settled yet
      return null;
  }
}

// A refund can only come from a person in the Stripe dashboard. A part refund is
// recorded but leaves the order paid for; a full one marks it refunded and takes it
// off the restaurant's list unless it has already been collected.
function fromRefund(order, charge) {
  const fields = {};
  const refunded = charge.amount_refunded || 0;
  // never lower: two deliveries handled at once must not let the older one win
  if (refunded > (order.amountRefundedCents || 0)) fields.amountRefundedCents = refunded;
  if (charge.refunded && order.paymentStatus === "paid") {
    fields.paymentStatus = "refunded";
    if (order.status !== STATUS.COLLECTED && order.status !== STATUS.CANCELLED) {
      fields.status = STATUS.CANCELLED;
    }
  }
  return Object.keys(fields).length ? fields : null;
}

// Everything Stripe currently says about a payment, applied to its order at once.
// Refunds are only read from a charge that was actually captured: releasing a hold
// moves no money, and API versions before 2025-03-31 reported a released hold's
// charge as refunded all the same.
function reconcile(order, pi) {
  const fromIntent = fromPaymentIntent(order, pi) || {};
  const charge = pi.latest_charge;
  const fromCharge =
    charge && typeof charge === "object" && charge.captured
      ? fromRefund({ ...order, ...fromIntent }, charge) || {}
      : {};
  const fields = { ...fromIntent, ...fromCharge };
  return Object.keys(fields).length ? fields : null;
}

module.exports = {
  STATUS,
  PREVIOUS_STEP,
  NOT_CHARGED,
  isOpen,
  fromPaymentIntent,
  fromRefund,
  reconcile,
};
