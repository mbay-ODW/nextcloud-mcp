"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { allowedClientIds, looksLikeNonAccessToken, checkIntrospection } = require("../build/oidcGuard.js");

const allowed = allowedClientIds("own");
const ok = (data, list = allowed) => checkIntrospection(data, list)[0];

test("own client is accepted", () => {
  assert.ok(ok({ active: true, client_id: "own" }));
  assert.ok(ok({ active: true, client_id: "own", token_use: "access_token" }));
});

test("everything else is denied", () => {
  for (const data of [
    { active: true, client_id: "other" },
    { active: true },
    { active: true, client_id: "" },
    { active: false, client_id: "own" },
    { active: "true", client_id: "own" },
    { active: true, client_id: "own", token_use: "refresh_token" },
    null,
    [],
    "active",
  ]) {
    assert.ok(!ok(data), JSON.stringify(data));
  }
});

test("refresh tokens and codes are recognised by prefix", () => {
  assert.ok(looksLikeNonAccessToken("authelia_rt_abc"));
  assert.ok(looksLikeNonAccessToken("authelia_ac_abc"));
  assert.ok(!looksLikeNonAccessToken("authelia_at_abc"));
});

test("a configured list replaces the default", () => {
  const list = allowedClientIds("own", " a, b ,");
  assert.deepEqual([...list], ["a", "b"]);
  assert.ok(!ok({ active: true, client_id: "own" }, list));
  assert.ok(ok({ active: true, client_id: "b" }, list));
});

test("an empty allow-list denies", () => {
  assert.equal(allowedClientIds("").size, 0);
  assert.ok(!ok({ active: true, client_id: "own" }, allowedClientIds("")));
});
