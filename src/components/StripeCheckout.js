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

function CheckoutForm({ amountCents, currency, onPaid }) {
  const stripe = useStripe();
  const elements = useElements();
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState(null);

  const handleSubmit = async (event) => {
    event.preventDefault();
    if (!stripe || !elements) return;
    setSubmitting(true);
    setError(null);

    const { error: stripeError, paymentIntent } = await stripe.confirmPayment({
      elements,
      confirmParams: {
        // only used if the payment method needs a redirect
        return_url: `${window.location.origin}/my-orders`,
      },
      redirect: "if_required",
    });

    if (stripeError) {
      setError(stripeError.message);
      setSubmitting(false);
      return;
    }
    // webhook updates the order, we just close the modal here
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
        {submitting ? "Processing..." : `Pay ${formatAmount(amountCents, currency)}`}
      </button>
    </form>
  );
}

// checkout = { orderId, clientSecret, amountCents, currency } from createPaymentIntent
export default function StripeCheckout({ checkout, onPaid, onClose }) {
  if (!checkout) return null;
  return (
    <Modal show onHide={onClose} centered backdrop="static">
      <Modal.Header closeButton>
        <Modal.Title style={{ color: BRAND, fontSize: "18px" }}>Pay for your order</Modal.Title>
      </Modal.Header>
      <Modal.Body>
        {stripeConfigError && (
          <div className="alert alert-danger py-2" style={{ fontSize: "13px" }} role="alert">
            {stripeConfigError}
          </div>
        )}
        <div
          className="alert alert-warning py-2"
          style={{ fontSize: "13px" }}
          role="note"
        >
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
          />
        </Elements>
      </Modal.Body>
    </Modal>
  );
}
