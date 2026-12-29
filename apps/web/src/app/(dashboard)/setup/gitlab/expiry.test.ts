import { expect, test } from "bun:test";
import { expiryOf } from "./expiry";

const now = new Date("2026-12-29T12:00:00Z");

test.each([
  [null, false, "does not expire"],
  ["2027-06-30", false, "expires on 2027-06-30"],
  ["2027-01-05", true, "before then"],
  ["2026-12-30", true, "before then"],
  ["2026-12-29", true, "expired on 2026-12-29"],
] as const)("a token that expires on %p", (expiresOn, due, text) => {
  expect(expiryOf(expiresOn, now)).toEqual({ due, text: expect.stringContaining(text) });
});
