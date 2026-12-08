"use strict";

// stripe minimum for SGD is $0.50
const MIN_AMOUNT_CENTS = 50;
// sanity limit
const MAX_ITEMS = 50;

// "4.50" -> 450
function priceToCents(price) {
  const dollars = Number(price);
  if (!Number.isFinite(dollars) || dollars <= 0) {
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
    throw new Error("The minimum order is S$0.50.");
  }
  return { items, totalCents };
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
  MIN_AMOUNT_CENTS,
  MAX_ITEMS,
  priceToCents,
  buildOrderLines,
  assertTestKey,
};
