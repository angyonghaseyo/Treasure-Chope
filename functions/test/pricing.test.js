"use strict";
const test = require("node:test");
const assert = require("node:assert");
const { priceToCents, buildOrderLines, assertTestKey, assertMinorUnits } = require("../lib/pricing");

test("priceToCents handles strings and float rounding", () => {
  assert.strictEqual(priceToCents("4.50"), 450);
  assert.strictEqual(priceToCents(0.1 + 0.2), 30);
  assert.strictEqual(priceToCents("19.99"), 1999);
  assert.throws(() => priceToCents("abc"));
  assert.throws(() => priceToCents(-1));
  assert.throws(() => priceToCents(""), /Invalid/, "an empty price is not a free one");
  assert.throws(() => priceToCents(null));
  assert.throws(() => priceToCents(undefined));
});

test("a free item is allowed, as the menu screen lets a restaurant set one", () => {
  assert.strictEqual(priceToCents("0"), 0);
  assert.strictEqual(priceToCents(0), 0);
  const menu = new Map([
    ["box", { itemTitle: "Box", itemPrice: "3.50", availability: true }],
    ["free", { itemTitle: "Free bread", itemPrice: "0", availability: true }],
  ]);
  const { totalCents, items } = buildOrderLines(["box", "free"], menu);
  assert.strictEqual(totalCents, 350);
  assert.strictEqual(items.length, 2, "the free item is still on the order");
  assert.throws(() => buildOrderLines(["free"], menu), /minimum/, "but not a basket of only free items");
});

test("buildOrderLines uses server prices and counts repeats", () => {
  const menu = new Map([
    ["a", { itemTitle: "Nasi Lemak", itemPrice: "3.50", availability: true }],
    ["b", { itemTitle: "Kopi", itemPrice: "1.20", availability: true }],
  ]);
  const { items, totalCents } = buildOrderLines(["a", "a", "b"], menu);
  assert.strictEqual(totalCents, 820);
  assert.strictEqual(items.length, 3);
  assert.strictEqual(items[0].id, "a");
});

test("buildOrderLines rejects bad carts", () => {
  const menu = new Map([
    ["a", { itemTitle: "Cheap", itemPrice: "0.20", availability: true }],
    ["s", { itemTitle: "Gone", itemPrice: "5", availability: false }],
  ]);
  assert.throws(() => buildOrderLines([], menu), /empty/);
  assert.throws(() => buildOrderLines(["x"], menu), /no longer/);
  assert.throws(() => buildOrderLines(["s"], menu), /sold out/);
  assert.throws(() => buildOrderLines(["a"], menu), /minimum/);
  assert.throws(() => buildOrderLines(new Array(201).fill("a"), menu), /at most/);
  const fiftyOne = new Map([["a", { itemTitle: "Box", itemPrice: "1", availability: true }]]);
  assert.strictEqual(buildOrderLines(new Array(51).fill("a"), fiftyOne).items.length, 51, "a big order is fine");
});

test("assertTestKey refuses live keys", () => {
  assert.doesNotThrow(() => assertTestKey("sk_test_123"));
  assert.doesNotThrow(() => assertTestKey("rk_test_123"));
  assert.throws(() => assertTestKey("sk_live_123"), /TEST/);
  assert.throws(() => assertTestKey(""), /TEST/);
  assert.throws(() => assertTestKey(undefined), /TEST/);
});

test("a currency with no minor unit is refused, so nobody is charged 100 times over", () => {
  for (const currency of ["jpy", "JPY", "krw", "vnd", "clp"]) {
    assert.throws(() => assertMinorUnits(currency), /100x/, currency);
  }
  for (const currency of ["sgd", "SGD", "usd", "eur", "myr"]) {
    assert.doesNotThrow(() => assertMinorUnits(currency), currency);
  }
});
