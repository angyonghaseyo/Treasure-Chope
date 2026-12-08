"use strict";
// Firestore rules, against the emulator. Run with: npm run test:rules
//
// Two halves. Everything the screens do must still be allowed -- each test names
// the screen it stands for. Everything that moved to the Cloud Functions must be
// refused to every browser, owners included.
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

function order(extra = {}) {
  return {
    customerId: CUSTOMER,
    restaurantId: RESTAURANT,
    status: "PENDING",
    paymentStatus: "authorized",
    amountCents: 350,
    currency: "sgd",
    paymentIntentId: "pi_1",
    totalPrice: 3.5,
    userEmail: "ann@example.com",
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
  // seeded the way the Cloud Functions write, bypassing the rules
  await testEnv.withSecurityRulesDisabled(async (ctx) => {
    const db = ctx.firestore();
    await db.doc(`users/${CUSTOMER}`).set({ userName: "Ann", userEmail: "ann@example.com", isRestaurant: false });
    await db.doc(`users/${RESTAURANT}`).set({ userName: "Kopi", isRestaurant: true, totalOrdersRated: 2, totalRatingSummation: 8 });
    await db.doc(`users/${RESTAURANT}/menuItems/a`).set({ itemTitle: "Box A", itemPrice: "3.50", chooseItemType: "Bakery", availability: true });
    await db.doc(`users/${CUSTOMER}/myOrder/${ORDER}`).set(order());
    await db.doc(`users/${RESTAURANT}/orderRequest/${ORDER}`).set(order({ status: "COLLECTED", review: "Nice", rating: 4 }));
    await db.doc(`orders/${RESTAURANT}`).set({ createdAt: new Date() });
    await db.doc(`orders/${RESTAURANT}/completedOrdersForOneRestaurant/${ORDER}`).set(order({ status: "COLLECTED" }));
  });
});

const asCustomer = () => testEnv.authenticatedContext(CUSTOMER).firestore();
const asRestaurant = () => testEnv.authenticatedContext(RESTAURANT).firestore();
const asStranger = () => testEnv.authenticatedContext(STRANGER).firestore();
const loggedOut = () => testEnv.unauthenticatedContext().firestore();

describe("everything the screens do is still allowed", () => {
  test("Home: a visitor counts restaurants, users and collected orders", async () => {
    const db = loggedOut();
    await assertSucceeds(db.collection("users").where("isRestaurant", "==", true).get());
    await assertSucceeds(db.collection("users").get());
    await assertSucceeds(db.collection("orders").get());
    await assertSucceeds(db.collection(`orders/${RESTAURANT}/completedOrdersForOneRestaurant`).get());
  });

  test("RestaurantDetails: a visitor reads the menu, by category too", async () => {
    const db = loggedOut();
    await assertSucceeds(db.doc(`users/${RESTAURANT}`).get());
    await assertSucceeds(db.collection(`users/${RESTAURANT}/menuItems`).get());
    await assertSucceeds(
      db.collection(`users/${RESTAURANT}/menuItems`).where("chooseItemType", "==", "Bakery").get()
    );
  });

  test("RestaurantDetails: a visitor reads the reviews and looks up who wrote them", async () => {
    const db = loggedOut();
    await assertSucceeds(
      db.collection(`users/${RESTAURANT}/orderRequest`).where("status", "==", "COLLECTED").get()
    );
    await assertSucceeds(db.collection("users").where("userEmail", "==", "ann@example.com").get());
  });

  test("store: each person follows their own orders", async () => {
    await assertSucceeds(asCustomer().collection(`users/${CUSTOMER}/myOrder`).get());
    await assertSucceeds(asRestaurant().collection(`users/${RESTAURANT}/orderRequest`).get());
    await assertSucceeds(asRestaurant().collection(`users/${RESTAURANT}/menuItems`).get());
    await assertSucceeds(asCustomer().doc(`users/${CUSTOMER}`).get());
  });

  test("MyOrders: the customer reads both copies to find an existing review", async () => {
    await assertSucceeds(asCustomer().doc(`users/${CUSTOMER}/myOrder/${ORDER}`).get());
    await assertSucceeds(asCustomer().doc(`users/${RESTAURANT}/orderRequest/${ORDER}`).get());
  });

  test("signing up creates your own profile", async () => {
    await assertSucceeds(
      testEnv.authenticatedContext("newcomer").firestore().doc("users/newcomer").set({
        userName: "New",
        userEmail: "new@example.com",
        isRestaurant: false,
        userFavorites: [],
      })
    );
  });

  test("EditProfile: you edit your own profile and picture", async () => {
    const db = asCustomer();
    await assertSucceeds(db.doc(`users/${CUSTOMER}`).update({ userCity: "Singapore" }));
    await assertSucceeds(db.doc(`users/${CUSTOMER}`).update({ imageName: "me.png" }));
    await assertSucceeds(db.doc(`users/${CUSTOMER}`).update({ userProfileImageUrl: "https://x/me.png" }));
  });

  test("EditProfile: a profile that still holds a password stays editable", async () => {
    await testEnv.withSecurityRulesDisabled(async (ctx) => {
      await ctx.firestore().doc(`users/${CUSTOMER}`).update({ userPassword: "secret" });
    });
    await assertSucceeds(asCustomer().doc(`users/${CUSTOMER}`).update({ userCity: "Singapore" }));
  });

  test("Restaurants: you keep your own favourites", async () => {
    await assertSucceeds(asCustomer().doc(`users/${CUSTOMER}`).update({ userFavorites: [RESTAURANT] }));
  });

  test("AddMenuItems and MyFoods: a restaurant manages its own menu", async () => {
    const db = asRestaurant();
    await assertSucceeds(db.collection(`users/${RESTAURANT}/menuItems`).add({ itemTitle: "Box B", itemPrice: "1.20" }));
    await assertSucceeds(db.doc(`users/${RESTAURANT}/menuItems/a`).update({ availability: false }));
  });
});

describe("what the Cloud Functions do is refused to every browser", () => {
  const myOrder = `users/${CUSTOMER}/myOrder/${ORDER}`;
  const theirOrder = `users/${RESTAURANT}/orderRequest/${ORDER}`;
  const everyone = () => [
    ["the customer", asCustomer()],
    ["the restaurant", asRestaurant()],
    ["a stranger", asStranger()],
    ["a visitor", loggedOut()],
  ];

  test("nobody writes an order: not its status, payment, review or owner", async () => {
    const changes = [
      { status: "IN PROGRESS" },
      { status: "CANCELLED" },
      { paymentStatus: "paid" },
      { amountCents: 1 },
      { paymentIntentId: "pi_other" },
      { restaurantId: "decoy" },
      { customerId: "someone" },
      { review: "Great", rating: 5 },
    ];
    for (const [who, db] of everyone()) {
      for (const change of changes) {
        await assertFails(db.doc(myOrder).update(change), `${who} ${JSON.stringify(change)} on myOrder`);
        await assertFails(db.doc(theirOrder).update(change), `${who} ${JSON.stringify(change)} on orderRequest`);
      }
    }
  });

  test("nobody creates or deletes an order", async () => {
    for (const [who, db] of everyone()) {
      await assertFails(db.doc(`users/${CUSTOMER}/myOrder/forged`).set(order()), `${who} create myOrder`);
      await assertFails(db.doc(`users/${RESTAURANT}/orderRequest/forged`).set(order()), `${who} create orderRequest`);
      await assertFails(db.doc(myOrder).delete(), `${who} delete myOrder`);
      await assertFails(db.doc(theirOrder).delete(), `${who} delete orderRequest`);
    }
  });

  test("nobody writes the archive the landing page counts", async () => {
    for (const [who, db] of [...everyone()]) {
      await assertFails(db.doc(`orders/${RESTAURANT}`).set({ createdAt: new Date() }), `${who} parent`);
      await assertFails(
        db.doc(`orders/${RESTAURANT}/completedOrdersForOneRestaurant/fake`).set(order()),
        `${who} archive`
      );
      await assertFails(
        db.doc(`orders/${RESTAURANT}/completedOrdersForOneRestaurant/${ORDER}`).delete(),
        `${who} delete`
      );
    }
  });

  test("nobody bumps a restaurant's ratings, which are counted per collected order", async () => {
    // not even the restaurant itself: these are the server's to count
    for (const [who, db] of [
      ["the restaurant", asRestaurant()],
      ["the customer", asCustomer()],
      ["a stranger", asStranger()],
      ["a visitor", loggedOut()],
    ]) {
      await assertFails(
        db.doc(`users/${RESTAURANT}`).update({ totalOrdersRated: 3, totalRatingSummation: 13 }),
        who
      );
      await assertFails(db.doc(`users/${RESTAURANT}`).update({ totalOrdersRated: 99999 }), who);
    }
  });
});

describe("privacy and the price everything is charged from", () => {
  test("only the customer reads their own copy of an order", async () => {
    const myOrder = `users/${CUSTOMER}/myOrder/${ORDER}`;
    await assertFails(asStranger().doc(myOrder).get());
    await assertFails(loggedOut().doc(myOrder).get());
    await assertFails(asRestaurant().doc(myOrder).get(), "the restaurant reads its own copy instead");
    await assertFails(asStranger().collection(`users/${CUSTOMER}/myOrder`).get());
  });

  test("nobody but the restaurant can change its menu prices", async () => {
    const item = `users/${RESTAURANT}/menuItems/a`;
    for (const db of [asCustomer(), asStranger(), loggedOut()]) {
      await assertFails(db.doc(item).update({ itemPrice: "0.01" }));
      await assertFails(db.doc(`users/${RESTAURANT}/menuItems/cheap`).set({ itemPrice: "0.01" }));
      await assertFails(db.doc(item).delete());
    }
  });

  test("a profile is only written by its owner, and never deleted", async () => {
    for (const db of [asStranger(), loggedOut(), asRestaurant()]) {
      await assertFails(db.doc(`users/${CUSTOMER}`).update({ userName: "Hijacked" }));
      await assertFails(db.doc(`users/${CUSTOMER}`).set({ isRestaurant: true }));
    }
    await assertFails(asStranger().doc(`users/${RESTAURANT}`).update({ isRestaurant: false }));
    await assertFails(asCustomer().doc(`users/${CUSTOMER}`).delete(), "not even by its owner");
    await assertFails(asStranger().doc("users/nobody_yet").set({ userName: "Squatter" }));
  });

  test("a new profile cannot start with ratings it never earned", async () => {
    await assertFails(
      testEnv.authenticatedContext("newcomer").firestore().doc("users/newcomer").set({
        userName: "New",
        isRestaurant: true,
        totalOrdersRated: 1000,
        totalRatingSummation: 5000,
      })
    );
  });

  test("writing the profile back with its counters unchanged is still fine", async () => {
    // Edit Profile used to write the whole profile back, counters included
    await assertSucceeds(
      asRestaurant().doc(`users/${RESTAURANT}`).update({
        userName: "Kopi Renamed",
        totalOrdersRated: 2,
        totalRatingSummation: 8,
      })
    );
  });

  test("a password is never stored in a profile", async () => {
    await assertFails(
      testEnv.authenticatedContext("newcomer").firestore().doc("users/newcomer").set({ userName: "New", userPassword: "pw" })
    );
    await assertFails(asCustomer().doc(`users/${CUSTOMER}`).update({ userPassword: "pw" }));
    await testEnv.withSecurityRulesDisabled(async (ctx) => {
      await ctx.firestore().doc(`users/${CUSTOMER}`).update({ userPassword: "old" });
    });
    await assertFails(asCustomer().doc(`users/${CUSTOMER}`).update({ userPassword: "changed" }));
  });

  test("anything not listed is closed", async () => {
    for (const db of [asCustomer(), loggedOut()]) {
      await assertFails(db.doc("secrets/x").get());
      await assertFails(db.doc("secrets/x").set({ a: 1 }));
      await assertFails(db.doc(`users/${CUSTOMER}/notes/x`).set({ a: 1 }));
    }
  });
});
