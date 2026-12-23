import { mergeNotifications } from "../mcp/factory-control";

let failures = 0;
const check = (name: string, ok: boolean) => { console.log(`${ok ? "ok" : "FAIL"} ${name}`); if (!ok) failures++; };

const merged = mergeNotifications(
  { target: "owner", channelId: null, events: { questions: true, reviews: true, failures: true, reverts: true, stops: true, merges: true }, quietHours: null },
  { events: { merges: false } },
);
check("partial events merge keeps others", merged.events.merges === false && merged.events.questions === true && merged.target === "owner");

const quiet = mergeNotifications(null, { quietHours: { start: "22:00", end: "08:00", timeZone: "Europe/Sofia" } });
check("quiet hours set on defaults", quiet.quietHours?.timeZone === "Europe/Sofia" && quiet.target === "owner");

let threw = false;
try { mergeNotifications(null, { target: "channel", channelId: "nope" }); } catch { threw = true; }
check("channel target validates channel id", threw);

if (failures) process.exit(1);
console.log("factory-control regressions passed");
