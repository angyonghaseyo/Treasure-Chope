"use strict";

// Firestore rules tests. Run from the repo root with: npm --prefix functions run test:rules
// (needs Java 21 for the emulator). Kept out of test/ so plain `npm test` stays offline.
const { test, before, after, beforeEach, describe } = require("node:test");
const assert = require("node:assert");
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
    status: "PENDING",
    paymentStatus: "paid",
    amountCents: 800,
    currency: "sgd",
    customerId: CUSTOMER,
    restaurantId: RESTAURANT,
    totalPrice: 8,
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
  // seed as admin, bypassing rules, the way the Cloud Functions would
  await testEnv.withSecurityRulesDisabled(async (ctx) => {
    const db = ctx.firestore();
    await db.doc(`users/${CUSTOMER}`).set({ userName: "Cust", isRestaurant: false });
    await db.doc(`users/${RESTAURANT}`).set({ userName: "Resto", isRestaurant: true });
    await db.doc(`users/${CUSTOMER}/myOrder/${ORDER}`).set(paidOrder());
    await db.doc(`users/${RESTAURANT}/orderRequest/${ORDER}`).set(paidOrder());
    await db
      .doc(`users/${CUSTOMER}/myOrder/unpaid_1`)
      .set(paidOrder({ paymentStatus: "unpaid", status: "AWAITING PAYMENT" }));
  });
});

describe("public browsing", () => {
  test("a logged out visitor can list restaurants", async () => {
    const db = testEnv.unauthenticatedContext().firestore();
    await assertSucceeds(db.doc(`users/${RESTAURANT}`).get());
  });

  test("a logged out visitor can read a menu", async () => {
    const db = testEnv.unauthenticatedContext().firestore();
    await assertSucceeds(db.doc(`users/${RESTAURANT}/menuItems/item_1`).get());
  });

  test("a logged out visitor can read the orders archive the landing page counts", async () => {
    const db = testEnv.unauthenticatedContext().firestore();
    await assertSucceeds(db.doc(`orders/${RESTAURANT}`).get());
  });

  test("a logged out visitor cannot write anything", async () => {
    const db = testEnv.unauthenticatedContext().firestore();
    await assertFails(db.doc(`users/${CUSTOMER}`).set({ userName: "hacked" }));
  });
});

describe("order and payment fields are server only", () => {
  test("the customer cannot cancel their own order directly", async () => {
    const db = testEnv.authenticatedContext(CUSTOMER).firestore();
    await assertFails(db.doc(`users/${CUSTOMER}/myOrder/${ORDER}`).update({ status: "CANCELLED" }));
  });

  test("the customer cannot mark an unpaid order paid", async () => {
    const db = testEnv.authenticatedContext(CUSTOMER).firestore();
    await assertFails(
      db.doc(`users/${CUSTOMER}/myOrder/unpaid_1`).update({ paymentStatus: "paid" })
    );
  });

  test("rewriting a field with the value it already has changes nothing and is allowed", async () => {
    const db = testEnv.authenticatedContext(CUSTOMER).firestore();
    await assertSucceeds(
      db.doc(`users/${CUSTOMER}/myOrder/${ORDER}`).update({ paymentStatus: "paid" })
    );
  });

  test("the customer cannot change the amount", async () => {
    const db = testEnv.authenticatedContext(CUSTOMER).firestore();
    await assertFails(db.doc(`users/${CUSTOMER}/myOrder/${ORDER}`).update({ amountCents: 1 }));
  });

  test("the restaurant cannot move an order on directly", async () => {
    const db = testEnv.authenticatedContext(RESTAURANT).firestore();
    await assertFails(
      db.doc(`users/${RESTAURANT}/orderRequest/${ORDER}`).update({ status: "IN PROGRESS" })
    );
  });

  test("nobody can create an order document by hand", async () => {
    const db = testEnv.authenticatedContext(CUSTOMER).firestore();
    await assertFails(db.doc(`users/${CUSTOMER}/myOrder/free_lunch`).set(paidOrder()));
  });

  test("nobody can delete an order", async () => {
    const db = testEnv.authenticatedContext(CUSTOMER).firestore();
    await assertFails(db.doc(`users/${CUSTOMER}/myOrder/${ORDER}`).delete());
  });
});

describe("reviews still work", () => {
  test("the customer can add a review and rating to their order", async () => {
    const db = testEnv.authenticatedContext(CUSTOMER).firestore();
    await assertSucceeds(
      db.doc(`users/${CUSTOMER}/myOrder/${ORDER}`).update({ review: "good", rating: 5 })
    );
  });

  test("the customer can add the same review to the restaurant copy", async () => {
    const db = testEnv.authenticatedContext(CUSTOMER).firestore();
    await assertSucceeds(
      db.doc(`users/${RESTAURANT}/orderRequest/${ORDER}`).update({ review: "good", rating: 5 })
    );
  });

  test("a review cannot smuggle a status change along with it", async () => {
    const db = testEnv.authenticatedContext(CUSTOMER).firestore();
    await assertFails(
      db.doc(`users/${CUSTOMER}/myOrder/${ORDER}`).update({ review: "good", status: "CANCELLED" })
    );
  });

  test("the rating counters on a restaurant can be bumped by a customer", async () => {
    const db = testEnv.authenticatedContext(CUSTOMER).firestore();
    await assertSucceeds(
      db.doc(`users/${RESTAURANT}`).update({ totalRatingSummation: 5, totalOrdersRated: 1 })
    );
  });

  test("bumping counters cannot also change someone elses name", async () => {
    const db = testEnv.authenticatedContext(CUSTOMER).firestore();
    await assertFails(
      db.doc(`users/${RESTAURANT}`).update({ totalOrdersRated: 1, userName: "hacked" })
    );
  });
});

describe("profiles", () => {
  test("a user can edit their own profile", async () => {
    const db = testEnv.authenticatedContext(CUSTOMER).firestore();
    await assertSucceeds(db.doc(`users/${CUSTOMER}`).update({ userCity: "Singapore" }));
  });

  test("a user cannot edit someone elses profile", async () => {
    const db = testEnv.authenticatedContext(STRANGER).firestore();
    await assertFails(db.doc(`users/${CUSTOMER}`).update({ userCity: "nope" }));
  });

  test("a password cannot be written back into the profile", async () => {
    const db = testEnv.authenticatedContext(CUSTOMER).firestore();
    await assertFails(db.doc(`users/${CUSTOMER}`).update({ userPassword: "hunter2" }));
  });

  test("a new profile cannot be created carrying a password", async () => {
    const db = testEnv.authenticatedContext(STRANGER).firestore();
    await assertFails(db.doc(`users/${STRANGER}`).set({ userName: "x", userPassword: "hunter2" }));
  });

  test("a new profile without a password is fine", async () => {
    const db = testEnv.authenticatedContext(STRANGER).firestore();
    await assertSucceeds(db.doc(`users/${STRANGER}`).set({ userName: "x" }));
  });
});

describe("menus", () => {
  test("a restaurant can manage its own menu", async () => {
    const db = testEnv.authenticatedContext(RESTAURANT).firestore();
    await assertSucceeds(
      db.doc(`users/${RESTAURANT}/menuItems/item_1`).set({ name: "Pizza", price: 8 })
    );
  });

  test("a customer cannot edit a restaurants menu", async () => {
    const db = testEnv.authenticatedContext(CUSTOMER).firestore();
    await assertFails(
      db.doc(`users/${RESTAURANT}/menuItems/item_1`).set({ name: "Free", price: 0 })
    );
  });
});

describe("order privacy", () => {
  test("a stranger cannot read someone elses order", async () => {
    const db = testEnv.authenticatedContext(STRANGER).firestore();
    await assertFails(db.doc(`users/${CUSTOMER}/myOrder/${ORDER}`).get());
  });

  test("the customer can read their own order", async () => {
    const db = testEnv.authenticatedContext(CUSTOMER).firestore();
    await assertSucceeds(db.doc(`users/${CUSTOMER}/myOrder/${ORDER}`).get());
  });

  test("the restaurant can read its own order requests", async () => {
    const db = testEnv.authenticatedContext(RESTAURANT).firestore();
    await assertSucceeds(db.doc(`users/${RESTAURANT}/orderRequest/${ORDER}`).get());
  });
});
