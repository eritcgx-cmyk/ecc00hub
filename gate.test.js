// node gate.test.js  -- every key mode through gate.session with fake Discord/JNKIE
process.env.GATE_SECRET = "test";
const assert = require("assert");
const jnkie = require("./jnkie");
const store = require("./store");
const gate = require("./gate");

const KEYS = {
  "PREMIUMKEY1": { key_value: "PREMIUMKEY1", is_premium: true, key_name: "ECC00 premium", discord_id: "42", created_at: new Date().toISOString() },
  "FREEKEY0001": { key_value: "FREEKEY0001", is_premium: false, created_at: new Date().toISOString() },
  "FREEKEY0002": { key_value: "FREEKEY0002", is_premium: false, created_at: new Date().toISOString() },
  "OLDFREEKEY1": { key_value: "OLDFREEKEY1", is_premium: false, created_at: new Date(Date.now() - 48 * 3600e3).toISOString() },
  "PENDINGKEY1": { key_value: "PENDINGKEY1", is_premium: false, is_invalidated: true, key_name: "ECC00 pending premium 10080", created_at: new Date().toISOString() },
  "STAFFPLUS01": { key_value: "STAFFPLUS01", is_premium: false, key_name: "ECC00 staff basic+", created_at: new Date(Date.now() - 48 * 3600e3).toISOString(), expires_at: new Date(Date.now() + 1e7).toISOString() },
  "BASICPLUS01": { key_value: "BASICPLUS01", is_premium: false, provider_name: "ECC00 Basic+", discord_id: "99", created_at: new Date().toISOString() },
  "RIVALSKEY01": { key_value: "RIVALSKEY01", is_premium: true, key_name: "ECC00 game:rivals", discord_id: "77", created_at: new Date().toISOString() },
};
jnkie.keyByValue = async (v) => KEYS[v] || null;
const client = { users: { fetch: async (id) => ({ username: "owner" + id, displayAvatarURL: () => "pfp" }) }, channels: { cache: new Map() } };
gate._setForTest({ send: async () => ({ delete: async () => {} }) }, [
  { key: "ftf", name: "Flee the Facility", file: "ftf.lua", places: [893973440] },
  { key: "mm2", name: "Murder Mystery 2", file: "mm2.lua", places: [142823291] },
  { key: "da_hood", name: "Da Hood", file: "dahood.lua", places: [2788229376], paid: true },
  { key: "freedraw", name: "Free Draw", file: "freedraw.lua", places: [1547610457], min: "basic+" },
  { key: "rivals", name: "Rivals", file: "rivals.lua", places: [17625359962], paid: true },
]);
const s = gate.settings();
const ask = (o) => gate.session(client, { robloxId: "1", hwid: "pc-a", placeId: "893973440", ...o });

(async () => {
  s.maintenance = "brb";
  assert.equal((await ask({})).reason, "brb");
  s.maintenance = null;

  s.modes.ftf = "keyless";
  let r = await ask({});
  assert.ok(r.ok && r.ticket && r.tier === "free" && !r.premium);

  s.modes.ftf = "discord";
  r = await ask({});
  assert.equal(r.need, "discord");
  assert.match(r.phrase, /^ecc00 \w+ \w+ \d{3}$/);
  assert.equal((await ask({})).phrase, r.phrase, "same player+device keeps the same phrase");
  // they type it in the verify channel
  s.verifyChannel = "chan";
  await gate.onMessage({ author: { id: "7", bot: false }, channelId: "chan", content: r.phrase.toUpperCase(), delete: async () => {}, channel: { send: async () => null } });
  r = await ask({});
  assert.ok(r.ok && r.profile.username === "owner7", "linked player gets in with their Discord profile");
  assert.equal((await ask({ hwid: "pc-b" })).need, "discord", "new device verifies again");
  gate.onLeave({ id: "7" });
  assert.equal((await ask({})).need, "discord", "leaving the server drops the link");

  s.modes.ftf = "keyed";
  assert.equal((await ask({})).need, "key");
  r = await ask({ key: "FREEKEY0001" });
  assert.ok(r.ok && r.tier === "free" && !r.premium, "free checkpoint key is not premium");
  assert.equal((await ask({ key: "OLDFREEKEY1" })).need, "key", "free key past its hours is refused");
  r = await ask({ key: "PREMIUMKEY1" });
  assert.ok(r.ok && r.premium && r.profile.username === "owner42");
  assert.match((await ask({ key: "PREMIUMKEY1", hwid: "pc-b" })).reason, /another device/, "key is locked to one device");
  // Basic+ on FTF: unlocks Auto Farm (ticket b flag) but NOT full premium (p flag) — regression guard
  r = await ask({ key: "BASICPLUS01" });
  const tbody = JSON.parse(Buffer.from(r.ticket.split(".")[0], "base64url").toString());
  assert.ok(r.ok && !r.premium && r.plan === "Basic+", "Basic+ key is not full premium on FTF");
  assert.ok(tbody.b === 1 && tbody.p === 0, "Basic+ ticket gives farm (b) but not premium (p)");

  assert.equal((await ask({ placeId: "2788229376", key: "FREEKEY0001", hwid: "pc-a" })).need, "key", "paid game refuses free keys");
  assert.ok((await ask({ placeId: "2788229376", key: "PREMIUMKEY1" })).ok, "paid game takes premium");
  // single-game key: ECC00 Private in Rivals only
  {
    const r = await ask({ placeId: "17625359962", key: "RIVALSKEY01", hwid: "pc-r" });
    assert.ok(r.ok && r.premium && r.plan === "ECC00 Private", "Rivals key opens Rivals as ECC00 Private");
    assert.equal((await ask({ placeId: "2788229376", key: "RIVALSKEY01", hwid: "pc-r" })).need, "key", "Rivals key is refused in another paid game");
    const f = await ask({ placeId: "893973440", key: "RIVALSKEY01", hwid: "pc-r" });
    assert.ok(!f.premium, "Rivals key is not premium in a free game");
    assert.ok((await ask({ placeId: "17625359962", key: "PREMIUMKEY1" })).ok, "full Premium still opens Rivals");
  }
  // Free Draw (min basic+): nothing below Basic+ gets a ticket, Basic+ gets no premium flag
  const fd = (key) => ask({ placeId: "1547610457", key });
  s.modes.freedraw = "keyless";
  assert.equal((await fd()).need, "key", "Free Draw never opens without a key, whatever the mode says");
  assert.match((await fd("FREEKEY0001")).reason, /Basic\+ or Premium/, "Free Draw refuses free keys");
  r = await fd("BASICPLUS01");
  assert.ok(r.ok && !r.premium && JSON.parse(Buffer.from(r.ticket.split(".")[0], "base64url").toString()).p === 0, "Basic+ opens Free Draw without premium");
  r = await fd("PREMIUMKEY1");
  assert.ok(r.ok && r.premium && JSON.parse(Buffer.from(r.ticket.split(".")[0], "base64url").toString()).p === 1, "Premium opens Free Draw with premium");
  s.testerCode = "testercode123";
  assert.equal((await fd("testercode123")).need, "key", "the tester code is a free user, so it stays out of Free Draw");
  // ScriptBlox tester code: skips Discord and the device lock, never premium
  s.testerCode = "testercode123";
  s.modes.ftf = "discord";
  for (const who of [{ robloxId: "90", hwid: "pc-x" }, { robloxId: "91", hwid: "pc-y" }]) {
    r = await ask({ ...who, key: "testercode123" });
    assert.ok(r.ok && r.tier === "free" && !r.premium, "tester passes on any account and device");
  }
  assert.ok(gate.lastSeen.get("90").tester, "tester launches are marked for the logs");
  s.modes.ftf = "keyed";
  assert.ok((await ask({ key: "testercode123" })).ok, "tester passes keyed mode too");
  s.modes.ftf = "discord";
  assert.equal((await ask({ robloxId: "92", hwid: "pc-z", key: "testercode124" })).need, "key", "wrong code is just a bad key");
  assert.equal((await ask({ robloxId: "92", hwid: "pc-z" })).need, "discord", "no code still needs Discord");
  assert.equal((await ask({ placeId: "2788229376", key: "testercode123" })).need, "key", "paid game refuses tester");
  s.testerCode = null;
  assert.equal((await ask({ robloxId: "90", hwid: "pc-x", key: "testercode123" })).need, "key", "old code stops once cleared");

  // discordkey: Discord verify AND a key, in that order
  s.modes.ftf = "discordkey";
  r = await ask({ robloxId: "50", hwid: "pc-k", key: "FREEKEY0002" });
  assert.equal(r.need, "discord", "a key alone isn't enough");
  await gate.onMessage({ author: { id: "8", bot: false }, channelId: "chan", content: r.phrase, delete: async () => {}, channel: { send: async () => null } });
  assert.equal((await ask({ robloxId: "50", hwid: "pc-k" })).need, "key", "verified but no key still needs a key");
  r = await ask({ robloxId: "50", hwid: "pc-k", key: "FREEKEY0002" });
  assert.ok(r.ok && r.profile.username === "owner8", "verified + key gets in");
  assert.ok(!r.premium && r.tier === "free", "FTF: a free key gets the regular script, not FTF premium");
  s.modes.mm2 = "discordkey";
  r = await ask({ robloxId: "50", hwid: "pc-k", key: "FREEKEY0002", placeId: "142823291" });
  assert.ok(r.ok && !r.premium && r.plan === "Basic", "MM2: a free key is never premium");
  s.modes.ftf = "keyed";
  assert.match((await ask({ key: "PENDINGKEY1" })).reason, /Redeem this key/);
  r = await ask({ key: "STAFFPLUS01" });
  assert.ok(r.ok && r.plan === "Basic+" && r.left > 0, "a generated Basic+ key outlives freeKeyHours");
  const real = jnkie.keyByValue;
  jnkie.keyByValue = async () => { throw new Error("down"); };
  assert.equal((await ask({ key: "PREMIUMKEY1" })).need, "retry", "a JNKIE outage isn't an invalid key");
  jnkie.keyByValue = real;
  s.off.ftf = true;
  assert.match((await ask({ key: "PREMIUMKEY1" })).reason, /turned off/);
  console.log("gate ok");
})().catch((e) => { console.error(e); process.exit(1); });

// sealed Panda games never hand out their link; JNKIE links still go out (except to testers)
{
  const { buildFor } = require("./gate");
  const s = { build: { mm2: "https://vault.pandauth.com/vss/a", da_hood: "https://api.jnkie.com/x" }, sealed: { mm2: true } };
  const a = require("assert");
  a.strictEqual(buildFor(s, "mm2", false), null, "sealed Panda game hides its link");
  a.strictEqual(buildFor({ ...s, sealed: {} }, "mm2", false), "https://vault.pandauth.com/vss/a", "unsealed still gets it");
  a.strictEqual(buildFor({ ...s, sealed: { all: true } }, "mm2", false), null, "seal all");
  a.strictEqual(buildFor(s, "da_hood", false), "https://api.jnkie.com/x", "unsealed JNKIE link handed out");
  a.strictEqual(buildFor({ ...s, sealed: { da_hood: true } }, "da_hood", false), null, "sealed JNKIE game hides its link");
  a.strictEqual(buildFor({ ...s, sealed: { all: true } }, "da_hood", false), null, "seal all covers JNKIE too");
  a.strictEqual(buildFor(s, "da_hood", true), null, "testers skip JNKIE");
  console.log("seal ok");
}

// Basic+ = a free key from the "ECC00 Basic+" JNKIE provider; premium keys keep their own tier
{
  const { planOf } = require("./jnkie");
  const a = require("assert");
  a.strictEqual(planOf({ is_premium: false, provider_name: "ECC00 Basic+" }), "basic+");
  a.strictEqual(planOf({ is_premium: false, provider_name: "ECC00 Free Key" }), "free");
  a.strictEqual(planOf({ is_premium: false }), "free");
  a.strictEqual(planOf({ is_premium: true, key_name: "ECC00 premium", provider_name: "ECC00 Premium" }), "premium");
  const { isPaid, gameOf } = require("./jnkie");
  a.strictEqual(planOf({ is_premium: true, key_name: "ECC00 game:rivals" }), "game:rivals");
  a.strictEqual(gameOf("game:rivals"), "rivals");
  a.strictEqual(isPaid("game:rivals"), false, "a single-game key is not full Premium");
  a.strictEqual(isPaid("premium"), true);
  console.log("plans ok");
}
