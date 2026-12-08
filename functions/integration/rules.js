"use strict";
// Firestore rules, against the emulator. Run with: npm run test:rules
//
// The rules change exactly one thing, so these tests check two sides of it: a
// browser cannot claim an order was paid for, and everything the app did before
// still works.
const { test, before, after, beforeEach, describe } = require("node:test");
const fs = require("node:fs");
const path = require("node:path");
const {
  initializeTestEnvironment,
  assertSucceeds,
  assertFails,
} = require("@firebase/rules-unit-testing");

const CUSTOMER = "customer_1";
const RESTAURANT = "restaurant_1";
const STRANGER = "stranger_1";
const ORDER = "order_1";

let testEnv;

function paidOrder(extra = {}) {
  return {
    customerId: CUSTOMER,
    restaurantId: RESTAURANT,
    status: "PENDING",
    paymentStatus: "paid",
    amountCents: 350,
    currency: "sgd",
    paymentIntentId: "pi_1",
    totalPrice: 3.5,
    itemsList: [{ id: "a", itemTitle: "Box A", itemPrice: "3.50" }],
    ...extra,
  };
}

before(async () => {
  testEnv = await initializeTestEnvironment({
    projectId: "demo-treasure-chope",
    firestore: {
      host: "127.0.0.1",
      port: 8080,
      rules: fs.readFileSync(path.join(__dirname, "..", "..", "firestore.rules"), "utf8"),
    },
  });
});

after(async () => {
  if (testEnv) await testEnv.cleanup();
});

beforeEach(async () => {
  await testEnv.clearFirestore();
  // seed as admin, the way the Cloud Functions write
  await testEnv.withSecurityRulesDisabled(async (ctx) => {
    const db = ctx.firestore();
    await db.doc(`users/${CUSTOMER}`).set({ userName: "Cust", isRestaurant: false });
    await db.doc(`users/${RESTAURANT}`).set({ userName: "Resto", isRestaurant: true });
    await db.doc(`users/${CUSTOMER}/myOrder/${ORDER}`).set(paidOrder());
    await db.doc(`users/${RESTAURANT}/orderRequest/${ORDER}`).set(paidOrder());
  });
});

const asCustomer = () => testEnv.authenticatedContext(CUSTOMER).firestore();
const asRestaurant = () => testEnv.authenticatedContext(RESTAURANT).firestore();
const asStranger = () => testEnv.authenticatedContext(STRANGER).firestore();
const loggedOut = () => testEnv.unauthenticatedContext().firestore();

describe("a browser cannot claim an order was paid for", () => {
  const myOrder = `users/${CUSTOMER}/myOrder/${ORDER}`;
  const theirOrder = `users/${RESTAURANT}/orderRequest/${ORDER}`;

  test("the customer cannot mark their own order paid", async () => {
    await testEnv.withSecurityRulesDisabled(async (ctx) => {
      await ctx.firestore().doc(myOrder).set(paidOrder({ paymentStatus: "unpaid", status: "AWAITING PAYMENT" }));
    });
    await assertFails(asCustomer().doc(myOrder).update({ paymentStatus: "paid" }));
  });

  test("the customer cannot change the amount charged", async () => {
    await assertFails(asCustomer().doc(myOrder).update({ amountCents: 1 }));
  });

  test("the customer cannot repoint the order at another payment", async () => {
    await assertFails(asCustomer().doc(myOrder).update({ paymentIntentId: "pi_someone_else" }));
  });

  test("the customer cannot backdate the payment", async () => {
    await assertFails(asCustomer().doc(myOrder).update({ paidAt: new Date() }));
  });

  test("the customer cannot change the currency", async () => {
    await assertFails(asCustomer().doc(myOrder).update({ currency: "idr" }));
  });

  test("an unpaid order cannot be presented to the restaurant as confirmed", async () => {
    await testEnv.withSecurityRulesDisabled(async (ctx) => {
      await ctx
        .firestore()
        .doc(theirOrder)
        .set(paidOrder({ paymentStatus: "unpaid", status: "AWAITING PAYMENT" }));
    });
    await assertFails(asCustomer().doc(theirOrder).update({ status: "PENDING" }));
    await assertFails(asRestaurant().doc(theirOrder).update({ status: "PENDING" }));
  });

  // writing a field the value it already holds is not a change, so these start unpaid
  async function seedUnpaid() {
    await testEnv.withSecurityRulesDisabled(async (ctx) => {
      const db = ctx.firestore();
      const unpaid = paidOrder({ paymentStatus: "unpaid", status: "AWAITING PAYMENT" });
      await db.doc(myOrder).set(unpaid);
      await db.doc(theirOrder).set(unpaid);
    });
  }

  test("a payment field cannot be smuggled in with an allowed change", async () => {
    await seedUnpaid();
    await assertFails(
      asCustomer().doc(myOrder).update({ review: "Lovely", paymentStatus: "paid" })
    );
  });

  test("a stranger cannot do it either", async () => {
    await seedUnpaid();
    await assertFails(asStranger().doc(myOrder).update({ paymentStatus: "paid" }));
    await assertFails(asStranger().doc(theirOrder).update({ amountCents: 1 }));
  });

  test("a new order cannot be created already claiming to be paid", async () => {
    await assertFails(asCustomer().doc(`users/${CUSTOMER}/myOrder/forged`).set(paidOrder()));
    await assertFails(
      asRestaurant().doc(`users/${RESTAURANT}/orderRequest/forged`).set(paidOrder())
    );
  });

  test("a logged out visitor cannot write at all", async () => {
    await assertFails(loggedOut().doc(myOrder).update({ status: "COLLECTED" }));
    await assertFails(loggedOut().doc(`users/${CUSTOMER}/myOrder/forged`).set({ status: "PENDING" }));
  });
});

describe("everything the app did before still works", () => {
  const myOrder = `users/${CUSTOMER}/myOrder/${ORDER}`;
  const theirOrder = `users/${RESTAURANT}/orderRequest/${ORDER}`;

  test("the restaurant can move a paid order along", async () => {
    await assertSucceeds(asRestaurant().doc(theirOrder).update({ status: "IN PROGRESS" }));
    await assertSucceeds(asRestaurant().doc(myOrder).update({ status: "IN PROGRESS" }));
  });

  test("the customer can review and rate their order", async () => {
    await assertSucceeds(asCustomer().doc(myOrder).update({ review: "Great", rating: 5 }));
    await assertSucceeds(asCustomer().doc(theirOrder).update({ review: "Great", rating: 5 }));
  });

  test("the reviews list can read other people's order requests", async () => {
    // RestaurantDetails reads every order of a restaurant to show its reviews
    await assertSucceeds(asStranger().doc(theirOrder).get());
    await assertSucceeds(loggedOut().collection(`users/${RESTAURANT}/orderRequest`).get());
  });

  test("an order with no payment fields can still be created by a browser", async () => {
    // the version of the site that is deployed today writes orders this way
    const legacy = { status: "PENDING", totalPrice: 3.5, customerId: CUSTOMER, restaurantId: RESTAURANT };
    await assertSucceeds(asCustomer().doc(`users/${CUSTOMER}/myOrder/legacy_1`).set(legacy));
    await assertSucceeds(asCustomer().doc(`users/${RESTAURANT}/orderRequest/legacy_1`).set(legacy));
  });

  test("a legacy order with no payment status can still be moved along", async () => {
    await testEnv.withSecurityRulesDisabled(async (ctx) => {
      await ctx.firestore().doc(theirOrder).set({ status: "PENDING", customerId: CUSTOMER });
    });
    await assertSucceeds(asRestaurant().doc(theirOrder).update({ status: "IN PROGRESS" }));
  });

  test("profiles, menus and the archive are untouched", async () => {
    await assertSucceeds(asCustomer().doc(`users/${CUSTOMER}`).update({ userCity: "Singapore" }));
    await assertSucceeds(
      asRestaurant().doc(`users/${RESTAURANT}/menuItems/a`).set({ itemTitle: "Box A", itemPrice: "3.50" })
    );
    await assertSucceeds(asCustomer().doc(`orders/${RESTAURANT}/collected/${ORDER}`).set({ ok: true }));
    await assertSucceeds(loggedOut().doc(`users/${RESTAURANT}`).get());
  });

  test("a profile that still stores a password can be edited", async () => {
    // the field is a leftover copy; Firebase Auth owns the real credential
    await testEnv.withSecurityRulesDisabled(async (ctx) => {
      await ctx
        .firestore()
        .doc(`users/${CUSTOMER}`)
        .set({ userName: "Cust", isRestaurant: false, userPassword: "secret" });
    });
    await assertSucceeds(asCustomer().doc(`users/${CUSTOMER}`).update({ userCity: "Singapore" }));
  });
});

describe("an unpaid order cannot be turned into work for the restaurant", () => {
  const theirOrder = `users/${RESTAURANT}/orderRequest/${ORDER}`;

  async function seedUnpaidOrder() {
    await testEnv.withSecurityRulesDisabled(async (ctx) => {
      await ctx
        .firestore()
        .doc(theirOrder)
        .set(paidOrder({ paymentStatus: "unpaid", status: "AWAITING PAYMENT" }));
    });
  }

  for (const status of ["PENDING", "IN PROGRESS", "READY FOR COLLECTION", "COLLECTED"]) {
    test(`it cannot be moved to ${status}`, async () => {
      await seedUnpaidOrder();
      await assertFails(asRestaurant().doc(theirOrder).update({ status }));
      await assertFails(asCustomer().doc(theirOrder).update({ status }));
    });
  }

  test("nor after a declined payment", async () => {
    await testEnv.withSecurityRulesDisabled(async (ctx) => {
      await ctx
        .firestore()
        .doc(theirOrder)
        .set(paidOrder({ paymentStatus: "failed", status: "AWAITING PAYMENT" }));
    });
    await assertFails(asRestaurant().doc(theirOrder).update({ status: "IN PROGRESS" }));
  });

  test("but it can still be cancelled", async () => {
    await seedUnpaidOrder();
    await assertSucceeds(asCustomer().doc(theirOrder).update({ status: "CANCELLED" }));
  });
});

describe("a paid order is a record of money", () => {
  test("it cannot be deleted to hide the payment", async () => {
    await assertFails(asCustomer().doc(`users/${CUSTOMER}/myOrder/${ORDER}`).delete());
    await assertFails(asRestaurant().doc(`users/${RESTAURANT}/orderRequest/${ORDER}`).delete());
  });

  test("an unpaid or pre-Stripe one can still be deleted, as before", async () => {
    await testEnv.withSecurityRulesDisabled(async (ctx) => {
      const db = ctx.firestore();
      await db.doc(`users/${CUSTOMER}/myOrder/unpaid_1`).set(paidOrder({ paymentStatus: "unpaid" }));
      await db.doc(`users/${CUSTOMER}/myOrder/legacy_1`).set({ status: "PENDING", totalPrice: 3.5 });
    });
    await assertSucceeds(asCustomer().doc(`users/${CUSTOMER}/myOrder/unpaid_1`).delete());
    await assertSucceeds(asCustomer().doc(`users/${CUSTOMER}/myOrder/legacy_1`).delete());
  });
});

describe("a legacy order that stays PENDING can still be written", () => {
  test("a review on a PENDING order with no payment fields is allowed", async () => {
    // reading a missing key errors in rules, which would deny the write
    await testEnv.withSecurityRulesDisabled(async (ctx) => {
      await ctx
        .firestore()
        .doc(`users/${CUSTOMER}/myOrder/legacy_2`)
        .set({ status: "PENDING", totalPrice: 3.5, customerId: CUSTOMER });
    });
    await assertSucceeds(
      asCustomer().doc(`users/${CUSTOMER}/myOrder/legacy_2`).update({ review: "Nice", rating: 4 })
    );
  });
});
