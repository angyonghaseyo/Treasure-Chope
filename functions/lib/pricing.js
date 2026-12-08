"use strict";

// stripe minimum for SGD is $0.50
const MIN_AMOUNT_CENTS = 50;
// well above any real basket; an order document holds a copy of every item and
// Firestore caps a document at 1 MiB
const MAX_ITEMS = 200;

// "4.50" -> 450. A free item is allowed -- a restaurant may give something away --
// but the basket as a whole must still reach Stripe's minimum.
function priceToCents(price) {
  if (price === "" || price === null || price === undefined) {
    throw new Error(`Invalid item price: ${price}`);
  }
  const dollars = Number(price);
  if (!Number.isFinite(dollars) || dollars < 0) {
    throw new Error(`Invalid item price: ${price}`);
  }
  return Math.round(dollars * 100);
}

// calculate total using prices from firestore, not whatever the frontend sends
// itemIds can repeat (same item added twice)
function buildOrderLines(itemIds, menuItemsById) {
  if (!Array.isArray(itemIds) || itemIds.length === 0) {
    throw new Error("Your basket is empty.");
  }
  if (itemIds.length > MAX_ITEMS) {
    throw new Error(`You can order at most ${MAX_ITEMS} items at once.`);
  }

  let totalCents = 0;
  const items = itemIds.map((id) => {
    const item = menuItemsById.get(id);
    if (!item) {
      throw new Error("An item in your basket is no longer on the menu.");
    }
    if (item.availability === false) {
      throw new Error(`${item.itemTitle || "An item"} is sold out.`);
    }
    totalCents += priceToCents(item.itemPrice);
    return { ...item, id };
  });

  if (totalCents < MIN_AMOUNT_CENTS) {
    // a card payment cannot be smaller, so a basket of only free items is refused too
    throw new Error("The minimum order is S$0.50, so free items need something else in the basket.");
  }
  return { items, totalCents };
}

// Stripe takes the amount in the currency's smallest unit. These have no minor
// unit at all, so sending cents would charge 100 times the price.
const ZERO_DECIMAL = [
  "bif", "clp", "djf", "gnf", "jpy", "kmf", "krw", "mga",
  "pyg", "rwf", "ugx", "vnd", "vuv", "xaf", "xof", "xpf",
];

function assertMinorUnits(currency) {
  if (ZERO_DECIMAL.includes(String(currency).toLowerCase())) {
    throw new Error(
      `STRIPE_CURRENCY=${currency} has no minor unit; prices here are in cents and would be charged 100x.`
    );
  }
}

// only allow test keys
function assertTestKey(key) {
  if (!key || !/^(sk|rk)_test_/.test(key)) {
    throw new Error(
      "STRIPE_SECRET_KEY must be a Stripe TEST key (sk_test_... or rk_test_...). Live keys are refused."
    );
  }
}

module.exports = {
  ZERO_DECIMAL,
  assertMinorUnits,
  MIN_AMOUNT_CENTS,
  MAX_ITEMS,
  priceToCents,
  buildOrderLines,
  assertTestKey,
};
