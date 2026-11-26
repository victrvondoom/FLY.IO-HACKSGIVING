// Minutes to roast a turkey at 325°F: about 13 min/lb unstuffed, 15 min/lb stuffed.
export function roastMinutes(weightLb, stuffed = false) {
  if (!(weightLb > 0)) throw new RangeError("weight must be positive");
  const perLb = stuffed ? 13 : 15;
  return Math.round(weightLb * perLb);
}

// Assign dishes (cook minutes each) to ovens so that the last oven finishes as early as possible.
// Returns { makespan, assignment } where assignment[i] is the oven index for dishes[i].
export function planOvens(dishes, ovens) {
  if (ovens < 1) throw new RangeError("need at least one oven");
  let best = { makespan: Infinity, assignment: [] };
  const assignment = new Array(dishes.length).fill(0);
  const total = Math.pow(ovens, dishes.length);
  for (let n = 0; n < total; n++) {
    let x = n;
    const load = new Array(ovens).fill(0);
    for (let i = 0; i < dishes.length; i++) {
      assignment[i] = x % ovens;
      x = Math.floor(x / ovens);
      load[assignment[i]] += dishes[i];
    }
    const makespan = Math.max(...load);
    if (makespan < best.makespan) best = { makespan, assignment: [...assignment] };
  }
  return best;
}
