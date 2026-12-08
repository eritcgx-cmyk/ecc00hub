// Invite rewards. Every member gets one personal invite to the verify channel. A join through it only counts once
// that person links the script with their phrase, is new to the server and has a Discord account 7+ days old.
// 3 verified invites = 7 days of Premium, once per Discord account, and the one claiming must be verified too.
// Everything lives in store.data.invites (the #ecc00-data message), so deploys don't reset anyone.
const { ChannelType, PermissionFlagsBits, EmbedBuilder, ActionRowBuilder, ButtonBuilder, ButtonStyle } = require("discord.js");
const store = require("./store");

const TIERS = [{ need: 3, label: "7 days", minutes: 7 * 1440 }]; // one reward, one claim per account
const MIN_AGE = 7 * 86400_000;
const tierFor = (n) => TIERS.find((t) => n >= t.need) || null;
const nextTier = (n) => [...TIERS].reverse().find((t) => n < t.need) || null;

// codes: invite code -> inviter, pending: joiner -> inviter (joined, not linked yet), valid: inviter -> unclaimed,
// total: inviter -> lifetime, credited: joiner -> inviter (counted once, ever), seen: members who left (rejoins don't count)
const S = () => {
  const s = (store.data.invites ||= { codes: {}, pending: {}, valid: {}, total: {}, credited: {}, seen: {} });
  s.claimed ||= {}; // discordId -> when they took their one reward
  return s;
};
const uses = new Map(); // invite code -> uses, to see which invite a join came through
let deps = {};
let queue = Promise.resolve(); // joins one at a time, or two joins at once could read the same use counts
const claiming = new Set();

function init(d) { deps = d; }

async function load(guild) {
  for (const inv of (await guild.invites.fetch()).values()) uses.set(inv.code, inv.uses || 0);
  const s = S();
  let ch = store.data.inviteLogs && guild.channels.cache.get(store.data.inviteLogs);
  if (!ch) { // staff-only channel for claims
    const staff = guild.roles.cache.filter((r) => r.id !== guild.roles.everyone.id && r.permissions.has(PermissionFlagsBits.ManageGuild));
    ch = await guild.channels.create({
      name: "invite-logs", type: ChannelType.GuildText, topic: "Invite reward claims",
      permissionOverwrites: [
        { id: guild.roles.everyone.id, deny: [PermissionFlagsBits.ViewChannel] },
        { id: guild.client.user.id, allow: [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.SendMessages, PermissionFlagsBits.EmbedLinks] },
        ...staff.map((r) => ({ id: r.id, allow: [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.ReadMessageHistory] })),
      ],
    });
    store.data.inviteLogs = ch.id;
    await store.save();
  }
  console.log(`[invites] ${uses.size} invites, ${Object.keys(s.codes).length} reward links`);
}

const onCreate = (inv) => uses.set(inv.code, inv.uses || 0);
const onDelete = (inv) => uses.delete(inv.code);

function onJoin(member) {
  queue = queue.then(() => join(member)).catch((e) => console.error("invites join:", e.message));
  return queue;
}
async function join(member) {
  const s = S();
  let code = null;
  for (const inv of (await member.guild.invites.fetch()).values()) {
    if ((inv.uses || 0) > (uses.get(inv.code) ?? 0) && s.codes[inv.code]) code = inv.code;
    uses.set(inv.code, inv.uses || 0);
  }
  if (!code) return;
  const by = s.codes[code], id = member.id;
  if (by === id || s.seen[id] || s.credited[id] || Date.now() - member.user.createdTimestamp < MIN_AGE) return;
  s.pending[id] = by;
  await store.save();
}

async function onLeave(member) {
  const s = S();
  s.seen[member.id] = 1;
  delete s.pending[member.id];
  await store.save().catch((e) => console.error("invites leave:", e.message));
}

// gate.js calls this when someone links with their phrase: that's when their invite counts
async function onLinked(discordId) {
  const s = S(), by = s.pending[discordId];
  if (!by) return;
  delete s.pending[discordId];
  s.credited[discordId] = by;
  s.valid[by] = (s.valid[by] || 0) + 1;
  s.total[by] = (s.total[by] || 0) + 1;
  await store.save();
}

function panel() {
  const { brand, LOGO } = deps;
  const rewards = "**3 invites** — 7 days Premium (one per account)";
  return {
    embeds: [brand(new EmbedBuilder()).setTitle("Invite Rewards").setThumbnail(LOGO)
      .setDescription(`Invite friends and earn free **Premium**.\n\n${rewards}\n\n**How it works**\n`
        + "1. Verify yourself: link the script by typing your phrase in the verify channel.\n"
        + "2. Press **Create Link** to get your personal invite.\n"
        + "3. Each friend joins and verifies the same way.\n"
        + "4. Press **Claim Reward** at 3 verified invites.")
      .addFields(
        { name: "Why isn't my invite counting?", value: "It counts once your friend links the script with their phrase. Until then it shows as pending in Get Stats." },
        { name: "Who doesn't count?", value: "You, people who were in the server before, and Discord accounts under 7 days old." },
        { name: "How many times can I claim?", value: "Once per Discord account. You and all 3 friends need to be verified." },
        { name: "I already have Premium", value: "The week adds onto your current time. Lifetime Premium can't be extended, so you can't claim." },
        { name: "My friend left the server", value: "Once an invite has counted it stays counted." })],
    components: [new ActionRowBuilder().addComponents(
      new ButtonBuilder().setCustomId("inv:stats").setLabel("Get Stats").setStyle(ButtonStyle.Secondary),
      new ButtonBuilder().setCustomId("inv:link").setLabel("Create Link").setStyle(ButtonStyle.Primary),
      new ButtonBuilder().setCustomId("inv:claim").setLabel("Claim Reward").setStyle(ButtonStyle.Success))],
  };
}

const myCode = (id) => Object.keys(S().codes).find((c) => S().codes[c] === id && uses.has(c));

async function button(i, action) {
  const s = S(), id = i.user.id;
  if (action === "stats") {
    const n = s.valid[id] || 0, pend = Object.values(s.pending).filter((x) => x === id).length;
    const next = nextTier(n), now = tierFor(n), code = myCode(id);
    return i.reply({ ephemeral: true, embeds: [deps.brand(new EmbedBuilder()).setTitle("Your invites").addFields(
      { name: "Valid", value: String(n), inline: true },
      { name: "Pending", value: String(pend), inline: true },
      { name: "All time", value: String(s.total[id] || 0), inline: true },
      { name: "Claimable now", value: now ? `${now.label} Premium` : "Nothing yet" },
      { name: "Next reward", value: next ? `${next.label} Premium at ${next.need} (${next.need - n} more)` : "You've reached the top reward" },
      { name: "Your link", value: code ? `https://discord.gg/${code}` : "Press Create Link" })] });
  }
  if (action === "link") {
    const have = myCode(id);
    if (have) return i.reply({ ephemeral: true, content: `Your invite link: https://discord.gg/${have}` });
    const ch = i.guild.channels.cache.get(deps.verifyChannel());
    if (!ch) return i.reply({ ephemeral: true, content: "The verify channel isn't set up yet. Ask staff." });
    const inv = await ch.createInvite({ maxAge: 0, maxUses: 0, unique: true, reason: `Invite rewards: ${i.user.tag}` });
    s.codes[inv.code] = id;
    uses.set(inv.code, 0);
    await store.save();
    return i.reply({ ephemeral: true, content: `Your invite link: https://discord.gg/${inv.code}\nIt counts once your friend links the script with their phrase.` });
  }
  if (action === "claim") {
    if (claiming.has(id)) return i.reply({ ephemeral: true, content: "Already claiming, wait a second." });
    if (s.claimed[id]) return i.reply({ ephemeral: true, content: "You already claimed your invite reward. It's one per account." });
    if (deps.isLinked && !deps.isLinked(id)) return i.reply({ ephemeral: true, content: "Verify first: link the script by typing your phrase in the verify channel, then claim." });
    const t = tierFor(s.valid[id] || 0);
    if (!t) return i.reply({ ephemeral: true, content: `You need ${TIERS[TIERS.length - 1].need} valid invites to claim. You have ${s.valid[id] || 0}.` });
    claiming.add(id);
    try {
      await i.deferReply({ ephemeral: true });
      const { jnkie } = deps;
      const key = await jnkie.generate("premium", t.minutes);
      let done;
      try { done = await jnkie.redeem(id, key); }
      catch (e) { // nothing given: drop the unused key, keep the invites
        const k = await jnkie.keyByValue(key).catch(() => null);
        if (k) await jnkie.remove(k).catch(() => {});
        throw e;
      }
      s.valid[id] -= t.need;
      s.claimed[id] = Date.now();
      await store.save();
      await deps.premiumRole(i.guild, id, true);
      const ends = done.expires_at ? `<t:${Math.floor(Date.parse(done.expires_at) / 1000)}:R>` : "never";
      const log = store.data.inviteLogs && i.guild.channels.cache.get(store.data.inviteLogs);
      log?.send({ embeds: [deps.brand(new EmbedBuilder()).setTitle("Invite reward claimed")
        .setDescription(`${i.user} claimed **${t.label} Premium** for ${t.need} invites.\nLeft: ${s.valid[id]} · all time: ${s.total[id] || 0} · Premium ends ${ends}`).setTimestamp()] })
        .catch((e) => console.error("invite log:", e.message));
      return i.editReply({ content: `You got **${t.label} Premium**. It ends ${ends}.` });
    } finally { claiming.delete(id); }
  }
}

module.exports = { init, load, onCreate, onDelete, onJoin, onLeave, onLinked, panel, button, _test: { tierFor, nextTier, join, S, uses } };
