// Launch gate for the ECC00 loader. Every launch asks POST /api/session; this decides whether that Roblox
// account on that device may run that game, and if so hands back a short-lived signed ticket. The website
// (eccohub.xyz/api/load) checks the ticket's signature with the same GATE_SECRET and only then sends the script.
//
// Key modes (per game, falling back to the loader-wide default; set from Discord or the PC terminal):
//   keyless  anyone
//   discord  the player's Roblox account + device must be linked to a Discord account in the server
//            (loader shows a per-player phrase, they type it in the verify channel)
//   keyed    a JNKIE key: free checkpoint keys or premium keys
// Paid games always need a premium key. Every key is locked to one device.
//
// State that must survive redeploys (Render wipes its disk) lives as one message per record in a private
// #ecc00-db channel: "link <robloxId> <discordId> <hwid>" and "bind <sha256(key)> <hwid>".
// ponytail: one Discord message per record, loaded into memory at startup; move to a real DB past ~50k records.
const crypto = require("crypto");
const { ChannelType, PermissionFlagsBits } = require("discord.js");
const store = require("./store");
const jnkie = require("./jnkie");

const SECRET = process.env.GATE_SECRET || "";
const TICKET_SECONDS = 120;
const PHRASE_MINUTES = 15;
// the loader's Get Key button: eccohub.xyz/key explains Basic vs Basic+ and links both JNKIE flows
const KEY_PAGE = "https://eccohub.xyz/key";
const MODES = ["keyless", "discord", "keyed", "discordkey"]; // discordkey = Discord verify AND a key

const links = new Map(); // robloxId -> { discordId, hwid, msg }
const lastSeen = new Map(); // robloxId -> { discordId, tier } of their last allowed launch (key or link), for the logs
const binds = new Map(); // sha256(key) -> { hwid, msg }
const pending = new Map(); // phrase -> { robloxId, hwid, exp }
let dbChannel = null;
let games = { byPlace: new Map(), byKey: new Map() };

const settings = () => {
  store.data.gate ||= { defaultMode: "discord", modes: {}, off: {}, maintenance: null, verifyChannel: null, freeKeyHours: 24, build: {} };
  // game key -> where that game's protected build lives (Panda Vault or a JNKIE loader).
  // Kept here rather than in this public repo.
  store.data.gate.build ||= store.data.gate.panda || {};
  delete store.data.gate.panda; // old name of build; only ever read by the line above
  return store.data.gate;
};

// ---------------------------------------------------------------- storage
async function load(client) {
  const guild = store.home(client);
  if (!guild) return;
  dbChannel = guild.channels.cache.find((c) => c.name === "ecc00-db" && c.type === ChannelType.GuildText);
  if (!dbChannel) {
    dbChannel = await guild.channels.create({
      name: "ecc00-db", type: ChannelType.GuildText, topic: "ECC00 loader links. Don't delete or post here.",
      permissionOverwrites: [
        { id: guild.roles.everyone.id, deny: [PermissionFlagsBits.ViewChannel] },
        { id: client.user.id, allow: [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.SendMessages, PermissionFlagsBits.ReadMessageHistory] },
      ],
    });
  }
  let before;
  for (;;) {
    const page = await dbChannel.messages.fetch({ limit: 100, before });
    if (!page.size) break;
    for (const m of page.values()) {
      const [kind, a, b, c] = m.content.split(" ");
      // only the message id is kept: a whole Message per link/bind, held forever, was most of the bot's memory
      if (kind === "link" && !links.has(a)) links.set(a, { discordId: b, hwid: c, msg: m.id });
      else if (kind === "bind" && !binds.has(a)) binds.set(a, { hwid: b, msg: m.id });
    }
    before = page.last().id;
  }
  await refreshGames();
  setInterval(refreshGames, 10 * 60_000);
  console.log(`[gate] ${links.size} links, ${binds.size} key binds`);
}

async function refreshGames() {
  try {
    const list = await fetch("https://eccohub.xyz/games.json").then((r) => r.json());
    const byPlace = new Map(), byKey = new Map();
    for (const [key, g] of Object.entries(list)) {
      byKey.set(key, { key, ...g });
      for (const p of g.places || []) byPlace.set(String(p), { key, ...g });
    }
    games = { byPlace, byKey };
  } catch (e) { console.error("[gate] games:", e.message); }
}

const dropMsg = (id) => id && dbChannel?.messages.delete(id).catch(() => {});
async function saveLink(robloxId, discordId, hwid) {
  const old = links.get(robloxId);
  dropMsg(old?.msg);
  const msg = await dbChannel.send(`link ${robloxId} ${discordId} ${hwid}`);
  links.set(robloxId, { discordId, hwid, msg: msg.id });
}
function dropLinksOf(discordId) {
  let n = 0;
  for (const [robloxId, l] of links) {
    if (l.discordId !== discordId) continue;
    dropMsg(l.msg);
    links.delete(robloxId);
    n++;
  }
  return n;
}

// first device to use a key owns it; anyone else is refused until staff/the owner resets it
async function bindKey(key, hwid) {
  const h = crypto.createHash("sha256").update(key).digest("hex");
  const b = binds.get(h);
  if (b) return b.hwid === hwid;
  const rec = { hwid, msg: null };
  binds.set(h, rec); // claimed before the await, so two devices at once can't both get in
  try { rec.msg = (await dbChannel.send(`bind ${h} ${hwid}`)).id; } catch (e) { binds.delete(h); throw e; }
  return true;
}
const isBound = (key) => binds.has(crypto.createHash("sha256").update(key).digest("hex"));
function resetBind(key) {
  const h = crypto.createHash("sha256").update(key).digest("hex");
  dropMsg(binds.get(h)?.msg);
  return binds.delete(h);
}

// ---------------------------------------------------------------- tickets
const b64 = (s) => Buffer.from(s).toString("base64url");
function ticket(body) {
  const data = b64(JSON.stringify({ ...body, e: Math.floor(Date.now() / 1000) + TICKET_SECONDS, n: crypto.randomBytes(6).toString("hex") }));
  return data + "." + crypto.createHmac("sha256", SECRET).update(data).digest("base64url");
}

// the same player on the same device always gets the same phrase, so a bot restart doesn't strand anyone
const WORDS = "amber blade cobra delta ember frost ghost hydra ion jade karma lunar mirage nova onyx pulse quartz raven storm titan ultra viper wolf xenon yeti zephyr".split(" ");
function phraseFor(robloxId, hwid) {
  const h = crypto.createHmac("sha256", SECRET).update(`${robloxId}:${hwid}`).digest();
  return `ecc00 ${WORDS[h[0] % WORDS.length]} ${WORDS[h[1] % WORDS.length]} ${h.readUInt16BE(2) % 900 + 100}`;
}

// No verify channel set yet: use one called "verify", or make it (everyone can type, the bot cleans up).
async function ensureVerifyChannel(client) {
  const guild = store.home(client);
  if (!guild) return;
  let ch = guild.channels.cache.find((c) => c.name === "verify" && c.type === ChannelType.GuildText);
  if (!ch) {
    ch = await guild.channels.create({
      name: "verify", type: ChannelType.GuildText, rateLimitPerUser: 5,
      topic: "Type the phrase the ECC00 loader shows you. Your message is deleted right after.",
    }).catch(() => null);
  }
  if (!ch) return;
  settings().verifyChannel = ch.id;
  await store.save().catch(() => {});
}

// ---------------------------------------------------------------- the launch check
const isId = (v) => /^\d{1,20}$/.test(String(v));
const isStr = (v, max) => typeof v === "string" && v.length > 0 && v.length <= max;

async function profileOf(client, discordId) {
  const u = discordId && await client.users.fetch(discordId).catch(() => null);
  return u ? { id: discordId, username: u.globalName || u.username, avatar: u.displayAvatarURL({ extension: "png", size: 128 }) } : null;
}

function isTester(key, code) {
  if (!code || typeof key !== "string") return false;
  const a = Buffer.from(key), b = Buffer.from(code);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

async function session(client, b) {
  const s = settings();
  if (!SECRET) return { ok: false, reason: "Loader is not set up yet." };
  if (!s.verifyChannel) await ensureVerifyChannel(client);
  if (!isId(b.robloxId) || !isStr(b.hwid, 128) || !isId(b.placeId)) return { ok: false, reason: "Bad request." };
  if (s.maintenance) return { ok: false, reason: s.maintenance };
  const robloxId = String(b.robloxId), hwid = b.hwid;

  const UNIVERSAL = { key: "universal", name: "Universal", file: "universal.lua" };
  // the loader's game picker can ask for Universal instead of the detected game
  const game = b.want === "universal" ? UNIVERSAL : (games.byPlace.get(String(b.placeId)) || UNIVERSAL);
  if (s.off[game.key]) return { ok: false, reason: `${game.name} is turned off right now.` };
  const mode = game.paid || game.min ? "keyed" : (s.modes[game.key] || s.defaultMode || "discord");
  const about = { mode, game: game.key, name: game.name }; // every answer says which game, so the loader can show it

  // a key always counts, in any mode: it's how premium unlocks
  let tier = "free", profile = null, keyed = false, ends = null;
  // ScriptBlox testers: one shared code that passes on any account or device, as a free user only
  const tester = isTester(b.key, s.testerCode);
  if (tester) keyed = true;
  else if (isStr(b.key, 128) && /^[\w-]{8,128}$/.test(b.key)) {
    let k;
    try { k = await jnkie.keyByValue(b.key); }
    catch { return { ok: false, need: "retry", reason: "Can't check keys right now. Try again in a minute.", ...about }; } // outage isn't a bad key
    if (jnkie.isPending(k)) return { ok: false, need: "key", getKey: KEY_PAGE, reason: "Redeem this key in the Discord panel first.", ...about };
    if (!jnkie.active(k)) return { ok: false, need: "key", getKey: KEY_PAGE, reason: "That key is invalid or expired. Get a new one.", ...about };
    if (!(await bindKey(b.key, hwid))) return { ok: false, need: "key", getKey: KEY_PAGE, reason: "This key is locked to another device. Reset HWID in the Discord panel.", ...about };
    keyed = true;
    // Basic+ keys come from their own JNKIE provider (2 Lootlabs checkpoints): it unlocks Auto Farm
    tier = jnkie.planOf(k);
    ends = jnkie.endsAt(k) ? Math.floor(Date.parse(jnkie.endsAt(k)) / 1000) : null;
    profile = await profileOf(client, k.discord_id);
  }

  // discord: verify OR a key. discordkey: verify AND a key (ScriptBlox testers still skip verify)
  if ((mode === "discord" && !keyed) || (mode === "discordkey" && !tester)) {
    const link = links.get(robloxId);
    if (!link || link.hwid !== hwid) {
      const phrase = phraseFor(robloxId, hwid);
      if (pending.size > 5000) for (const [k, v] of pending) if (v.exp < Date.now()) pending.delete(k); // spam can't grow it forever
      pending.set(phrase, { robloxId, hwid, exp: Date.now() + PHRASE_MINUTES * 60_000 });
      const ch = s.verifyChannel && client.channels.cache.get(s.verifyChannel);
      return { ok: false, need: "discord", phrase, channel: "#" + ((ch && ch.name.normalize("NFKC").replace(/[^ -~]/g, "")) || "verify"), getKey: KEY_PAGE, ...about };
    }
    profile = await profileOf(client, link.discordId);
  }
  if ((mode === "keyed" || mode === "discordkey") && !keyed) return { ok: false, need: "key", getKey: KEY_PAGE, reason: "This game needs a key.", ...about };
  // Only a paid key is premium (or /freepremium for that game). Free and Basic+ keys never are; Basic+ just
  // unlocks Auto Farm (the ticket's b flag).
  // A single-game key ("game:rivals") is premium in its own game only; anywhere else it's a plain key.
  const premium = jnkie.isPaid(tier) || jnkie.gameOf(tier) === game.key || Boolean(store.data.freePremium[game.key]);
  if (game.paid && !premium) return { ok: false, need: "key", getKey: KEY_PAGE, reason: `${game.name} needs a premium key.`, ...about };
  // min: "basic+" games (Free Draw) open with a Basic+ or premium key only
  if (game.min === "basic+" && !premium && tier !== "basic+") return { ok: false, need: "key", getKey: KEY_PAGE, reason: `${game.name} needs a Basic+ or Premium key.`, ...about };

  const plan = premium ? "ECC00 Private" : tier === "basic+" ? "Basic+" : keyed ? "Basic" : "Keyless";
  // the exec-log reads these server-side, so a spoofed /api/exec POST can't claim a plan the gate didn't grant
  if (profile) lastSeen.set(robloxId, { discordId: profile.id, tier, plan, keyed, premium });
  else if (tester) lastSeen.set(robloxId, { tester: true, tier, plan, keyed, premium });
  return {
    ok: true, mode, tier, plan, premium, profile, game: game.key, name: game.name,
    left: ends ? Math.max(0, ends - Math.floor(Date.now() / 1000)) : null, // seconds until the key runs out: the loader stops then
    // Luraph-protected build (Panda Vault or JNKIE), handed over only once the gate has passed
    // ...except JNKIE builds for testers: JNKIE only takes real JNKIE keys, so testers get the sealed Blob copy
    // ...and sealed games (Panda or JNKIE) never get their link at all: eccohub.xyz/api/load serves it for the ticket
    build: buildFor(s, game.key, tester),
    // ff: premium features staff made free (/freefeature); /api/load serves those modules to this ticket too
    ticket: ticket({ g: game.key, f: game.file, p: premium ? 1 : 0, b: premium || tier === "basic+" ? 1 : 0, r: robloxId, ff: (store.data.freeFeatures || {})[game.key] || [] }),
  };
}

function buildFor(s, key, tester) {
  const link = s.build[key] || null;
  const isJnkie = /^https:\/\/api\.jnkie\.com\//.test(link || "");
  if (isJnkie && tester) return null; // JNKIE only takes real JNKIE keys
  // sealed (Panda and JNKIE alike): the link never reaches the player; eccohub.xyz/api/load serves it for the ticket
  return s.sealed?.[key] || s.sealed?.all ? null : link;
}

// ---------------------------------------------------------------- Discord side
// A message in the verify channel that matches someone's phrase links that Roblox account to its author.
async function onMessage(m) {
  const s = settings();
  if (m.author.bot || !s.verifyChannel || m.channelId !== s.verifyChannel) return;
  const phrase = m.content.trim().toLowerCase().replace(/\s+/g, " ");
  const p = pending.get(phrase);
  m.delete().catch(() => {}); // keep the channel clean: phrases are single-use anyway
  if (!p || p.exp < Date.now()) {
    const r = await m.channel.send(`${m.author}, that phrase isn't active. Copy it again from the loader.`).catch(() => null);
    return r && setTimeout(() => r.delete().catch(() => {}), 8000);
  }
  pending.delete(phrase);
  await saveLink(p.robloxId, m.author.id, p.hwid);
  if (onLinked) onLinked(m.author.id).catch((e) => console.error("on linked:", e.message));
  const r = await m.channel.send(`${m.author}, you're linked. Go back to Roblox, the loader opens by itself.`).catch(() => null);
  if (r) setTimeout(() => r.delete().catch(() => {}), 8000);
}

let onLinked = null; // invites.js: a link is what makes an invite count
const setOnLinked = (f) => { onLinked = f; };

const onLeave = (member) => { const n = dropLinksOf(member.id); if (n) console.log(`[gate] ${member.id} left, dropped ${n} links`); };

const gameList = () => [...games.byKey.values()];

// gate.test.js swaps in a fake db channel and game list
const _setForTest = (db, list) => { dbChannel = db; games = { byPlace: new Map(list.flatMap((g) => g.places.map((p) => [String(p), g]))), byKey: new Map(list.map((g) => [g.key, g])) }; };

module.exports = { setOnLinked, buildFor, _setForTest, load, session, onMessage, onLeave, settings, isBound, resetBind, dropLinksOf, refreshGames, gameList, links, lastSeen, MODES };
