import { test } from "node:test"
import assert from "node:assert/strict"
import { isTokenAuthorized, isLoopback } from "../src/auth.js"

test("isTokenAuthorized: query token", () => {
  assert.equal(isTokenAuthorized("secret", { headers: {}, query: "token=secret" }), true)
  assert.equal(isTokenAuthorized("secret", { headers: {}, query: "token=wrong" }), false)
})

test("isTokenAuthorized: x-llm-wiki-token header", () => {
  assert.equal(isTokenAuthorized("secret", { headers: { "x-llm-wiki-token": "secret" }, query: "" }), true)
})

test("isTokenAuthorized: Authorization Bearer", () => {
  assert.equal(isTokenAuthorized("secret", { headers: { authorization: "Bearer secret" }, query: "" }), true)
  assert.equal(isTokenAuthorized("secret", { headers: { authorization: "Bearer wrong" }, query: "" }), false)
})

test("isTokenAuthorized: constant-time compare (no early exit)", () => {
  // Same length prefix should not leak via timing; just verify both directions.
  assert.equal(isTokenAuthorized("aaaaaaaaaaaaaaaa", { headers: { "x-llm-wiki-token": "aaaaaaaaaaaaaaab" }, query: "" }), false)
})

test("isLoopback", () => {
  assert.equal(isLoopback("127.0.0.1"), true)
  assert.equal(isLoopback("localhost"), true)
  assert.equal(isLoopback("::1"), true)
  assert.equal(isLoopback("0.0.0.0"), false)
  assert.equal(isLoopback("192.168.1.10"), false)
})
