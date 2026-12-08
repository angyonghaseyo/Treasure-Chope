"use strict";

// Every write of paymentStatus goes through canTransition. Stripe promises no
// ordering and redelivers events for about three days, so a late or repeated event
// must never move an order somewhere it has already moved past. A refund is not
// one-way -- it can pend, fail and be retried -- so the moves are listed, not ranked.
const ALLOWED = {
  unpaid: ["paid", "failed"],
  failed: ["paid"], // the customer tried another card
  paid: ["refund_pending", "refunded", "refund_failed"],
  refund_pending: ["refunded", "refund_failed"],
  refund_failed: ["refund_pending", "refunded"], // a retried refund
  refunded: [], // terminal here; a bank reversal is a chargeback, handled by a person
};

// A cancelled order in one of these still owes the customer money, so the refund
// may be attempted again.
const OWED_A_REFUND = ["refund_pending", "refund_failed"];

function canTransition(current, next) {
  if (!ALLOWED[next]) return false; // not a status we recognise
  if (current === undefined || current === null) return true; // an order from before Stripe
  if (current === next) return false; // nothing to write
  const allowed = ALLOWED[current];
  if (!allowed) return false; // an unrecognised stored value: refuse rather than guess
  return allowed.includes(next);
}

// Stripe refund statuses are pending, succeeded, failed, canceled, requires_action.
// Anything that is not plainly finished or plainly broken is still in flight.
function refundPaymentStatus(refund) {
  if (!refund || !refund.status) return "refund_pending";
  if (refund.status === "succeeded") return "refunded";
  if (refund.status === "failed" || refund.status === "canceled") return "refund_failed";
  return "refund_pending";
}

module.exports = { ALLOWED, OWED_A_REFUND, canTransition, refundPaymentStatus };
