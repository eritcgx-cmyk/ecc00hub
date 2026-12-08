// node invites.test.js  -- who counts as an invite, and which reward a count reaches
const assert = require("assert");
const store = require("./store");
store.save = async () => {}; // no Discord here
const inv = require("./invites");
const { tierFor, nextTier, S, uses } = inv._test;

(async () => {
  assert.equal(tierFor(2), null);
  assert.equal(tierFor(3).label, "7 days"); // 3 verified invites = a week
  assert.equal(tierFor(25).label, "7 days"); // one reward only
  assert.equal(nextTier(1).need, 3);
  assert.equal(nextTier(3), null);

  const s = S();
  s.codes.abc = "inviter";
  uses.set("abc", 0);
  const old = Date.now() - 30 * 86400_000;
  const guild = (n) => ({ invites: { fetch: async () => new Map([["abc", { code: "abc", uses: n }]]) } });
  const member = (id, n, created = old) => ({ id, guild: guild(n), user: { createdTimestamp: created } });

  await inv.onJoin(member("a", 1)); // new, old account: pending until linked
  assert.equal(s.pending.a, "inviter");
  await inv.onLinked("a");
  assert.equal(s.valid.inviter, 1);
  await inv.onLinked("a"); // linking another device doesn't count twice
  assert.equal(s.valid.inviter, 1);

  await inv.onJoin(member("b", 2, Date.now() - 86400_000)); // 1-day-old account
  assert.equal(s.pending.b, undefined);

  await inv.onLeave({ id: "c" }); // was here before
  await inv.onJoin(member("c", 3));
  assert.equal(s.pending.c, undefined);

  await inv.onJoin(member("inviter", 4)); // own link
  assert.equal(s.pending.inviter, undefined);

  await inv.onJoin(member("d", 5));
  await inv.onLeave({ id: "d" }); // left before linking: never counts
  await inv.onLinked("d");
  assert.equal(s.valid.inviter, 1);
  console.log("invites ok");
})().catch((e) => { console.error(e); process.exit(1); });
