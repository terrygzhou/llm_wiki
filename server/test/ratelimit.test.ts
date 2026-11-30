import { test } from "node:test"
import assert from "node:assert/strict"
import { RateLimiter, InFlight } from "../src/ratelimit.js"

test("RateLimiter allows up to max then rejects", () => {
  const limiter = new RateLimiter(3, 1000)
  assert.equal(limiter.allow(1000), true)
  assert.equal(limiter.allow(1001), true)
  assert.equal(limiter.allow(1002), true)
  assert.equal(limiter.allow(1003), false)
})

test("RateLimiter window slides", () => {
  const limiter = new RateLimiter(2, 1000)
  assert.equal(limiter.allow(1000), true)
  assert.equal(limiter.allow(1001), true)
  assert.equal(limiter.allow(1002), false)
  assert.equal(limiter.allow(2100), true)
})

test("InFlight acquire/release", () => {
  const inFlight = new InFlight(2)
  assert.equal(inFlight.acquire(), true)
  assert.equal(inFlight.acquire(), true)
  assert.equal(inFlight.acquire(), false)
  inFlight.release()
  assert.equal(inFlight.acquire(), true)
})
