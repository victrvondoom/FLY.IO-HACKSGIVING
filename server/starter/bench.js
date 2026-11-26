import { planOvens } from "./src/roast.js";

const menu = [95, 60, 45, 45, 40, 35, 30, 30, 25, 20, 20, 15, 10];
const t0 = performance.now();
const { makespan } = planOvens(menu, 3);
const ms = performance.now() - t0;
if (makespan !== 160) {
  console.error(`wrong answer: makespan ${makespan}, expected 160`);
  process.exit(1);
}
console.log(`planned ${menu.length} dishes on 3 ovens, makespan ${makespan} min`);
console.log(`WISHBONE_METRIC ms=${ms.toFixed(1)}`);
