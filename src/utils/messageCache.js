const MAX_CACHED_MESSAGES = 5000;
const cache = new Map();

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
