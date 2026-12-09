import React, { useState } from "react";
import Modal from "react-bootstrap/Modal";
import { Elements, PaymentElement, useElements, useStripe } from "@stripe/react-stripe-js";
import { stripePromise, stripeConfigError } from "../config/stripe";

const BRAND = "#1d0a15";

function formatAmount(amountCents, currency) {
  return new Intl.NumberFormat("en-SG", {
    style: "currency",
    currency: (currency || "sgd").toUpperCase(),
  }).format(amountCents / 100);
}

function CheckoutForm({ amountCents, currency, onPaid, onSubmitting }) {
  const stripe = useStripe();
  const elements = useElements();
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState(null);

  const busy = (value) => {
    setSubmitting(value);
    onSubmitting(value);
  };

  const handleSubmit = async (event) => {
    event.preventDefault();
    if (!stripe || !elements || submitting) return;
    busy(true);
    setError(null);

    let result;
    try {
      result = await stripe.confirmPayment({
        elements,
        confirmParams: {
          // only used if the payment method needs a redirect
          return_url: `${window.location.origin}/my-orders`,
        },
        redirect: "if_required",
      });
    } catch (err) {
      // a network failure throws rather than returning an error; let them try again
      result = { error: { message: (err && err.message) || "The payment could not be completed." } };
    }
    const { error: stripeError, paymentIntent } = result;

    if (stripeError) {
      setError(stripeError.message);
      busy(false);
      return;
    }
    // the server brings the order up to date; the modal just reports the outcome
    onPaid(paymentIntent && paymentIntent.status);
  };

  return (
    <form onSubmit={handleSubmit}>
      <PaymentElement />
      {error && (
        <div className="alert alert-danger mt-3 mb-0" role="alert">
          {error}
        </div>
      )}
      <button
        type="submit"
        disabled={!stripe || submitting}
        className="btn btn-block mt-3"
        style={{ backgroundColor: BRAND, color: "white" }}
      >
        {submitting ? "Processing..." : `Place order and hold ${formatAmount(amountCents, currency)}`}
      </button>
    </form>
  );
}

// checkout = { orderId, clientSecret, amountCents, currency } from createPaymentIntent
export default function StripeCheckout({ checkout, onPaid, onClose }) {
  if (!checkout) return null;
  // keyed by order, so nothing carries over from one checkout to the next
  return (
    <CheckoutModal key={checkout.orderId} checkout={checkout} onPaid={onPaid} onClose={onClose} />
  );
}

function CheckoutModal({ checkout, onPaid, onClose }) {
  // While the card is being confirmed the modal cannot be closed: closing cancels
  // the order, and a payment finishing a moment later would then report success
  // for an order that no longer exists.
  const [submitting, setSubmitting] = useState(false);
  const close = () => {
    if (!submitting) onClose();
  };
  return (
    <Modal show onHide={close} centered backdrop="static" keyboard={!submitting}>
      <Modal.Header closeButton={!submitting}>
        <Modal.Title style={{ color: BRAND, fontSize: "18px" }}>Pay for your order</Modal.Title>
      </Modal.Header>
      <Modal.Body>
        {stripeConfigError && (
          <div className="alert alert-danger py-2" style={{ fontSize: "13px" }} role="alert">
            {stripeConfigError}
          </div>
        )}
        <div className="alert alert-info py-2" style={{ fontSize: "13px" }} role="note">
          Your card is <b>held, not charged</b>. You are charged when the restaurant accepts
          your order, and the hold is released if you cancel before then.
        </div>
        <div className="alert alert-warning py-2" style={{ fontSize: "13px" }} role="note">
          <b>Test mode.</b> No real money moves. Use card 4242 4242 4242 4242, any future
          expiry date, any CVC and any postal code.
        </div>
        <Elements
          stripe={stripePromise}
          options={{
            clientSecret: checkout.clientSecret,
            appearance: { theme: "stripe", variables: { colorPrimary: "#c13f86" } },
          }}
        >
          <CheckoutForm
            amountCents={checkout.amountCents}
            currency={checkout.currency}
            onPaid={onPaid}
            onSubmitting={setSubmitting}
          />
        </Elements>
      </Modal.Body>
    </Modal>
  );
}
