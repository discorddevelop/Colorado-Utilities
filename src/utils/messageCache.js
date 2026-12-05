import { ChannelType, PermissionFlagsBits } from 'discord.js';
import { isIgnoredLogSourceChannel } from './auditLog.js';

export const MAX_CACHED_MESSAGES = 5000;
const cache = new Map();
let indexingInProgress = false;

export function cacheMessage(message) {
  if (!message?.id || !message.guild || message.author?.bot) return;
  if (typeof message.content !== 'string') return;
  if (cache.has(message.id)) {
    cache.delete(message.id);
  }
  cache.set(message.id, {
    content: message.content,
    authorId: message.author?.id || null,
    authorTag: message.author?.tag || null,
    channelId: message.channelId || null,
  });
  if (cache.size > MAX_CACHED_MESSAGES) {
    const oldestKey = cache.keys().next().value;
    if (oldestKey) cache.delete(oldestKey);
  }
}

export function getCachedMessage(messageId) {
  return cache.get(messageId) || null;
}

export function deleteCachedMessage(messageId) {
  cache.delete(messageId);
}

export function getMessageCacheStats() {
  return { size: cache.size, max: MAX_CACHED_MESSAGES, indexing: indexingInProgress };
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

      // Insert oldest-first so oldest indexed messages evict first as live traffic fills the 5,000 cap.
      for (const msg of collected.reverse()) {
        cacheMessage(msg);
        indexed += 1;
        if (indexed >= targetMax) break;
      }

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
  } finally {
    indexingInProgress = false;
  }

  return { indexed, channelsScanned, totalChannels, cacheSize: cache.size, max: MAX_CACHED_MESSAGES };
}
