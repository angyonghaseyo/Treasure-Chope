import { loadStripe } from "@stripe/stripe-js";

const publishableKey = process.env.REACT_APP_STRIPE_PUBLISHABLE_KEY || "";

// test mode only, live keys are blocked
export const stripeConfigError = !publishableKey
  ? "Payments are not set up yet: REACT_APP_STRIPE_PUBLISHABLE_KEY is missing from .env.local."
  : !publishableKey.startsWith("pk_test_")
  ? "Only Stripe TEST keys (pk_test_...) are allowed in this app."
  : null;

// load once outside components
export const stripePromise = stripeConfigError ? null : loadStripe(publishableKey);
