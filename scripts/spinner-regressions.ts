// Planted tests: the spinner shows only while a job actually works. Run: bun scripts/spinner-regressions.ts
import assert from "node:assert";
import { showsSpinner } from "../components/panel/cards";

// Working stages with an active run spin.
for (const stage of ["triage", "investigating", "implementing", "verifying"] as const) {
  assert.equal(showsSpinner(stage, "active"), true, stage);
}
// A run row stays active through pr/waiting/merged/failed; none of those spin (SF-7 merged case).
for (const stage of ["queued", "pr", "waiting", "merged", "failed"] as const) {
  assert.equal(showsSpinner(stage, "active"), false, stage);
}
assert.equal(showsSpinner("implementing", "ended"), false);
assert.equal(showsSpinner(null, "active"), false);
assert.equal(showsSpinner("implementing", null), false);

console.log("spinner regressions: PASS");
