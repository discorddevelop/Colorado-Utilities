import { ChannelType, PermissionFlagsBits } from 'discord.js';
import { isDatabaseConnected, query } from '../db.js';
import { isIgnoredLogSourceChannel } from './auditLog.js';

export const MAX_CACHED_MESSAGES = 10000;
const RAM_CACHE_LIMIT = 5000;
const MAX_MEDIA_FILE_BYTES = 7 * 1024 * 1024;
const MAX_MEDIA_CACHE_BYTES = 25 * 1024 * 1024;
const MEDIA_EXT_RE = /\.(png|jpe?g|gif|webp|bmp|mp4|mov|webm|mkv|m4v)(\?|$)/i;

const cache = new Map();
const mediaCache = new Map(); // messageId -> { files: [{ name, contentType, buffer }], totalBytes, cachedAt }
let mediaCacheTotalBytes = 0;
let indexingInProgress = false;
let writesSincePrune = 0;

export function isMediaAttachment(att) {
  if (!att) return false;
  const ct = String(att.contentType || '').toLowerCase();
  if (ct.startsWith('image/') || ct.startsWith('video/')) return true;
  return MEDIA_EXT_RE.test(String(att.name || att.url || ''));
}

function evictMediaCacheIfNeeded() {
  const cutoff = Date.now() - 15 * 60 * 1000;
  for (const [key, item] of mediaCache.entries()) {
    if (item.cachedAt < cutoff || mediaCacheTotalBytes > MAX_MEDIA_CACHE_BYTES) {
      mediaCache.delete(key);
      mediaCacheTotalBytes = Math.max(0, mediaCacheTotalBytes - item.totalBytes);
    } else {
      break;
    }
  }
}

async function prefetchMediaBuffers(messageId, attachments) {
  const mediaAtts = attachments.filter((a) => isMediaAttachment(a) && (!a.size || a.size <= MAX_MEDIA_FILE_BYTES)).slice(0, 5);
  if (!mediaAtts.length) return;

  const files = [];
  let totalBytes = 0;
  for (const att of mediaAtts) {
    try {
      const res = await fetch(att.url || att.proxyURL, { signal: AbortSignal.timeout(8000) });
      if (!res.ok) continue;
      const arr = await res.arrayBuffer();
      if (!arr.byteLength || arr.byteLength > MAX_MEDIA_FILE_BYTES) continue;
      const buffer = Buffer.from(arr);
      files.push({
        name: att.name || 'media',
        contentType: att.contentType || res.headers.get('content-type') || '',
        buffer,
      });
      totalBytes += buffer.length;
    } catch {
      // Non-fatal
    }
  }

  if (!files.length) return;
  const existing = mediaCache.get(messageId);
  if (existing) {
    mediaCacheTotalBytes = Math.max(0, mediaCacheTotalBytes - existing.totalBytes);
    mediaCache.delete(messageId);
  }
  mediaCache.set(messageId, { files, totalBytes, cachedAt: Date.now() });
  mediaCacheTotalBytes += totalBytes;
  evictMediaCacheIfNeeded();
}

export async function consumeCachedMediaFiles(messageId, fallbackAttachments = []) {
  const cached = mediaCache.get(messageId);
  if (cached) {
    mediaCache.delete(messageId);
    mediaCacheTotalBytes = Math.max(0, mediaCacheTotalBytes - cached.totalBytes);
    return cached.files;
  }

  const mediaAtts = (Array.isArray(fallbackAttachments) ? fallbackAttachments : [])
    .filter((a) => isMediaAttachment(a) && (!a.size || a.size <= MAX_MEDIA_FILE_BYTES))
    .slice(0, 5);
  if (!mediaAtts.length) return [];

  const files = [];
  for (const att of mediaAtts) {
    for (const srcUrl of [att.proxyURL, att.url].filter(Boolean)) {
      try {
        const res = await fetch(srcUrl, { signal: AbortSignal.timeout(6000) });
        if (!res.ok) continue;
        const arr = await res.arrayBuffer();
        if (!arr.byteLength || arr.byteLength > MAX_MEDIA_FILE_BYTES) continue;
        files.push({
          name: att.name || 'media',
          contentType: att.contentType || res.headers.get('content-type') || '',
          buffer: Buffer.from(arr),
        });
        break;
      } catch {
        // Try next URL
      }
    }
  }
  return files;
}

function putInRam(messageId, entry) {
  if (cache.has(messageId)) {
    cache.delete(messageId);
  }
  cache.set(messageId, entry);
  if (cache.size > RAM_CACHE_LIMIT) {
    const oldestKey = cache.keys().next().value;
    if (oldestKey) cache.delete(oldestKey);
  }
}

async function pruneDatabaseCache() {
  if (!isDatabaseConnected()) return;
  await query(
    `DELETE FROM cached_messages
     WHERE message_id IN (
       SELECT message_id FROM cached_messages
       ORDER BY updated_at DESC
       OFFSET $1
     )`,
    [MAX_CACHED_MESSAGES]
  ).catch(() => {});
}

export function cacheMessage(message) {
  if (!message?.id || !message.guild || message.author?.bot) return;
  if (typeof message.content !== 'string') return;

  const attachments = message.attachments?.size
    ? Array.from(message.attachments.values()).map((a) => ({
        id: a.id,
        name: a.name || 'file',
        url: a.url,
        proxyURL: a.proxyURL || a.url,
        contentType: a.contentType || '',
        size: a.size || 0,
      }))
    : [];

  const entry = {
    content: message.content,
    authorId: message.author?.id || null,
    authorTag: message.author?.tag || null,
    channelId: message.channelId || null,
    attachments,
  };
  putInRam(message.id, entry);

  if (attachments.some(isMediaAttachment)) {
    prefetchMediaBuffers(message.id, attachments).catch(() => {});
  }

  if (isDatabaseConnected()) {
    writesSincePrune += 1;
    query(
      `INSERT INTO cached_messages (message_id, channel_id, author_id, author_tag, content, updated_at)
       VALUES ($1, $2, $3, $4, $5, NOW())
       ON CONFLICT (message_id) DO UPDATE
       SET content = EXCLUDED.content, author_tag = EXCLUDED.author_tag, updated_at = NOW()`,
      [message.id, entry.channelId || '', entry.authorId, entry.authorTag, entry.content]
    ).catch(() => {});

    if (writesSincePrune >= 250) {
      writesSincePrune = 0;
      pruneDatabaseCache();
    }
  }
}

export async function getCachedMessage(messageId) {
  if (!messageId) return null;
  const inRam = cache.get(messageId);
  if (inRam) return inRam;

  if (!isDatabaseConnected()) return null;
  try {
    const res = await query(
      `SELECT content, author_id, author_tag, channel_id
       FROM cached_messages
       WHERE message_id = $1
       LIMIT 1`,
      [messageId]
    );
    const row = res.rows[0];
    if (!row) return null;
    const entry = {
      content: row.content ?? '',
      authorId: row.author_id || null,
      authorTag: row.author_tag || null,
      channelId: row.channel_id || null,
    };
    putInRam(messageId, entry);
    return entry;
  } catch {
    return null;
  }
}

export function deleteCachedMessage(messageId) {
  if (!messageId) return;
  cache.delete(messageId);
  if (isDatabaseConnected()) {
    query('DELETE FROM cached_messages WHERE message_id = $1', [messageId]).catch(() => {});
  }
}

export function clearRamMessageCache(userId = null, messageIds = null) {
  if (Array.isArray(messageIds) && messageIds.length) {
    for (const id of messageIds) cache.delete(String(id));
    return;
  }
  if (userId) {
    for (const [k, v] of cache.entries()) {
      if (v?.authorId === userId) cache.delete(k);
    }
    return;
  }
  cache.clear();
}

export function getMessageCacheStats() {
  return { size: cache.size, max: MAX_CACHED_MESSAGES, indexing: indexingInProgress };
}

export async function getPersistedMessageCacheStats() {
  let dbCount = cache.size;
  if (isDatabaseConnected()) {
    const res = await query('SELECT COUNT(*)::int AS c FROM cached_messages').catch(() => null);
    if (res?.rows?.[0]) dbCount = Number(res.rows[0].c || 0);
  }
  return { size: dbCount, ramSize: cache.size, max: MAX_CACHED_MESSAGES, indexing: indexingInProgress };
}

async function persistBatchMessages(messages) {
  if (!messages.length || !isDatabaseConnected()) return;
  const ids = [];
  const channelIds = [];
  const authorIds = [];
  const authorTags = [];
  const contents = [];

  for (const msg of messages) {
    ids.push(msg.id);
    channelIds.push(msg.channelId || '');
    authorIds.push(msg.author?.id || null);
    authorTags.push(msg.author?.tag || null);
    contents.push(msg.content);
  }

  await query(
    `INSERT INTO cached_messages (message_id, channel_id, author_id, author_tag, content, updated_at)
     SELECT * FROM UNNEST($1::text[], $2::text[], $3::text[], $4::text[], $5::text[]) AS t(message_id, channel_id, author_id, author_tag, content)
     CROSS JOIN (SELECT NOW() AS updated_at) n
     ON CONFLICT (message_id) DO UPDATE
     SET content = EXCLUDED.content, author_tag = EXCLUDED.author_tag, updated_at = NOW()`,
    [ids, channelIds, authorIds, authorTags, contents]
  ).catch(() => {});
}

export async function indexRecentGuildMessages(guild, { maxTotal = 2000, perChannel = 400, onProgress = null } = {}) {
  if (!guild) return { indexed: 0, channelsScanned: 0, totalChannels: 0, cacheSize: cache.size, max: MAX_CACHED_MESSAGES };
  if (indexingInProgress) {
    return { alreadyRunning: true, indexed: 0, channelsScanned: 0, totalChannels: 0, cacheSize: cache.size, max: MAX_CACHED_MESSAGES };
  }

  indexingInProgress = true;
  const targetMax = Math.min(Math.max(Number(maxTotal) || 2000, 100), 2000);
  const perCh = Math.min(Math.max(Number(perChannel) || 400, 50), 1000);
  let indexed = 0;
  let channelsScanned = 0;
  let totalChannels = 0;

  try {
    const me = guild.members.me;
    const readableChannels = Array.from(guild.channels.cache.values())
      .filter((ch) => {
        if (ch.type !== ChannelType.GuildText && ch.type !== ChannelType.GuildAnnouncement) return false;
        if (isIgnoredLogSourceChannel(ch.id)) return false;
        const perms = me ? ch.permissionsFor(me) : null;
        return Boolean(perms?.has(PermissionFlagsBits.ViewChannel) && perms?.has(PermissionFlagsBits.ReadMessageHistory));
      })
      .sort((a, b) => {
        const aId = a.lastMessageId ? BigInt(a.lastMessageId) : 0n;
        const bId = b.lastMessageId ? BigInt(b.lastMessageId) : 0n;
        return aId < bId ? 1 : aId > bId ? -1 : 0;
      });

    totalChannels = readableChannels.length;

    for (const ch of readableChannels) {
      if (indexed >= targetMax) break;
      channelsScanned += 1;

      const collected = [];
      let beforeId = undefined;

      while (collected.length < perCh && indexed + collected.length < targetMax) {
        const pageLimit = Math.min(100, perCh - collected.length, targetMax - (indexed + collected.length));
        const msgs = await ch.messages.fetch({ limit: pageLimit, ...(beforeId ? { before: beforeId } : {}) }).catch(() => null);
        if (!msgs?.size) break;

        for (const msg of msgs.values()) {
          beforeId = msg.id;
          if (msg.author?.bot || typeof msg.content !== 'string') continue;
          if (!cache.has(msg.id)) {
            collected.push(msg);
          }
        }

        if (msgs.size < pageLimit) break;
        await new Promise((r) => setTimeout(r, 150));
      }

      const ordered = collected.reverse().slice(0, targetMax - indexed);
      for (const msg of ordered) {
        putInRam(msg.id, {
          content: msg.content,
          authorId: msg.author?.id || null,
          authorTag: msg.author?.tag || null,
          channelId: msg.channelId || null,
        });
        indexed += 1;
      }
      await persistBatchMessages(ordered);

      if (typeof onProgress === 'function') {
        await onProgress({
          indexed,
          targetMax,
          channelsScanned,
          totalChannels,
          currentChannel: ch.name,
          cacheSize: cache.size,
          max: MAX_CACHED_MESSAGES,
        }).catch(() => {});
      }

      await new Promise((r) => setTimeout(r, 150));
    }

    await pruneDatabaseCache();
  } finally {
    indexingInProgress = false;
  }

  const stats = await getPersistedMessageCacheStats();
  return { indexed, channelsScanned, totalChannels, cacheSize: stats.size, max: MAX_CACHED_MESSAGES };
}
