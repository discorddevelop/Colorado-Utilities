import { isDatabaseConnected, query } from '../db.js';
import { markSuppressedDelete } from './dotCommands.js';

const afkMap = new Map(); // userId -> { reason, since, noticeMessages: [{ channelId, messageId }] }
let loadedFromDb = false;

async function ensureAfkLoaded() {
  if (loadedFromDb) return;
  loadedFromDb = true;
  if (!isDatabaseConnected()) return;
  try {
    const res = await query('SELECT user_id, reason, since, notice_messages FROM afk_status');
    for (const row of res.rows) {
      afkMap.set(row.user_id, {
        reason: row.reason || 'AFK',
        since: new Date(row.since).getTime() || Date.now(),
        noticeMessages: Array.isArray(row.notice_messages) ? row.notice_messages : [],
      });
    }
  } catch {
    loadedFromDb = false;
  }
}

export async function setUserAfk(userId, reason = 'AFK') {
  await ensureAfkLoaded();
  const cleanReason = String(reason || 'AFK').trim().slice(0, 300) || 'AFK';
  const since = Date.now();
  const entry = { reason: cleanReason, since, noticeMessages: [] };
  afkMap.set(userId, entry);

  if (isDatabaseConnected()) {
    await query(
      `INSERT INTO afk_status (user_id, reason, since, notice_messages)
       VALUES ($1, $2, to_timestamp($3 / 1000.0), '[]'::jsonb)
       ON CONFLICT (user_id) DO UPDATE
       SET reason = EXCLUDED.reason, since = EXCLUDED.since, notice_messages = '[]'::jsonb`,
      [userId, cleanReason, since]
    ).catch(() => {});
  }
  return entry;
}

async function clearUserAfk(client, userId) {
  const entry = afkMap.get(userId);
  if (!entry) return null;
  afkMap.delete(userId);

  if (isDatabaseConnected()) {
    await query('DELETE FROM afk_status WHERE user_id = $1', [userId]).catch(() => {});
  }

  // Delete all previous AFK notice messages sent to other users while this user was AFK.
  const notices = Array.isArray(entry.noticeMessages) ? entry.noticeMessages : [];
  for (const notice of notices) {
    if (!notice?.channelId || !notice?.messageId) continue;
    try {
      const ch =
        client.channels.cache.get(notice.channelId) ||
        (await client.channels.fetch(notice.channelId).catch(() => null));
      if (!ch || !ch.isTextBased()) continue;
      const msg = await ch.messages.fetch(notice.messageId).catch(() => null);
      if (msg) {
        markSuppressedDelete(msg.id);
        await msg.delete().catch(() => {});
      }
    } catch {
      // Ignore already-deleted notices or inaccessible channels.
    }
  }

  return entry;
}

async function recordNoticeForAfkUser(userId, channelId, messageId) {
  const entry = afkMap.get(userId);
  if (!entry) return;
  entry.noticeMessages.push({ channelId, messageId });
  if (entry.noticeMessages.length > 50) {
    entry.noticeMessages = entry.noticeMessages.slice(-50);
  }
  if (isDatabaseConnected()) {
    await query('UPDATE afk_status SET notice_messages = $1::jsonb WHERE user_id = $2', [
      JSON.stringify(entry.noticeMessages),
      userId,
    ]).catch(() => {});
  }
}

export async function handleAfkOnMessage(message) {
  if (!message?.guild || !message.author || message.author.bot) return;
  await ensureAfkLoaded();

  // 1. If the sender is currently AFK, end their AFK status, notify them in chat, and remove all AFK notices.
  if (afkMap.has(message.author.id)) {
    await clearUserAfk(message.client, message.author.id);
    await message
      .reply({
        content: `Welcome back <@${message.author.id}>, your AFK status has ended.`,
        allowedMentions: { repliedUser: false, users: [] },
      })
      .catch(() => {});
  }

  // 2. Check if this message pings or replies to any AFK user(s).
  if (!afkMap.size) return;

  const targetIds = new Set();
  for (const user of message.mentions.users.values()) {
    if (user.id !== message.author.id && afkMap.has(user.id)) {
      targetIds.add(user.id);
    }
  }

  if (message.reference?.messageId) {
    let repliedAuthorId = message.mentions.repliedUser?.id || null;
    if (!repliedAuthorId) {
      const refMsg = await message.channel.messages.fetch(message.reference.messageId).catch(() => null);
      repliedAuthorId = refMsg?.author?.id || null;
    }
    if (repliedAuthorId && repliedAuthorId !== message.author.id && afkMap.has(repliedAuthorId)) {
      targetIds.add(repliedAuthorId);
    }
  }

  if (!targetIds.size) return;

  const lines = [];
  for (const uid of targetIds) {
    const entry = afkMap.get(uid);
    if (!entry) continue;
    const member =
      message.guild.members.cache.get(uid) || (await message.guild.members.fetch(uid).catch(() => null));
    const displayName = member?.displayName || member?.user?.username || 'That user';
    const ts = Math.floor(entry.since / 1000);
    lines.push(`**${displayName}** is currently AFK (<t:${ts}:R>): ${entry.reason}`);
  }

  if (!lines.length) return;

  const noticeMsg = await message
    .reply({
      content: lines.join('\n'),
      allowedMentions: { repliedUser: true, users: [] },
    })
    .catch(() => null);

  if (noticeMsg) {
    for (const uid of targetIds) {
      await recordNoticeForAfkUser(uid, noticeMsg.channelId, noticeMsg.id);
    }
  }
}
