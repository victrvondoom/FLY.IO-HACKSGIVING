import { test } from "node:test";
import assert from "node:assert/strict";
import { roastMinutes, planOvens } from "../src/roast.js";

test("unstuffed turkey roasts 13 min per pound", () => {
  assert.equal(roastMinutes(10), 130);
});

test("stuffed turkey needs longer: 15 min per pound", () => {
  assert.equal(roastMinutes(10, true), 150);
});

test("rejects impossible weights", () => {
  assert.throws(() => roastMinutes(0), RangeError);
});

test("oven plan is optimal on small menus", () => {
  assert.equal(planOvens([30, 30, 60], 2).makespan, 60);
  assert.equal(planOvens([45, 20, 20, 25, 40], 2).makespan, 80);
  const p = planOvens([10, 20, 30, 40], 3);
  assert.equal(p.makespan, 40);
  assert.equal(p.assignment.length, 4);
});
