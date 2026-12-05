import { AuditLogEvent, Events } from 'discord.js';
import { isDatabaseConnected, query } from '../db.js';
import { fetchRecentAuditExecutor, isIgnoredLogSourceChannel, sendAuditLog, shouldUseAuditLog } from '../utils/auditLog.js';
import { isDotCommandContent, isSuppressedDelete } from '../utils/dotCommands.js';
import { deleteCachedMessage, getCachedMessage } from '../utils/messageCache.js';

export default {
  name: Events.MessageDelete,
  async execute(message) {
    if (!message.guild) return;
    const cached = getCachedMessage(message.id);
    deleteCachedMessage(message.id);

    if (message.author?.bot) return;
    if (!message.author && !cached) return;
    if (isIgnoredLogSourceChannel(message.channelId)) return;

    const content = typeof message.content === 'string' && !message.partial ? message.content : cached?.content || '';
    if (isSuppressedDelete(message.id) || isDotCommandContent(content)) return;

    const authorId = message.author?.id || cached?.authorId || null;
    const authorDisplay = message.author
      ? `${message.author.tag} (${message.author.id})`
      : `${cached.authorTag || 'Unknown'} (${cached.authorId || 'unknown'})`;

    const fields = [
      { name: 'Author', value: authorDisplay, inline: true },
      { name: 'Channel', value: `<#${message.channelId}>`, inline: true },
    ];

    let deletedByTag = null;
    if (shouldUseAuditLog('messages') && authorId) {
      const audit = await fetchRecentAuditExecutor(message.guild, AuditLogEvent.MessageDelete, {
        targetId: authorId,
        channelId: message.channelId,
      });
      if (audit?.executor) {
        deletedByTag = audit.executor.tag;
        fields.push({
          name: 'Deleted By',
          value: `<@${audit.executor.id}> (${audit.executor.tag})`,
          inline: true,
        });
      }
    }

    if (message.channel?.name?.startsWith('ticket-') && isDatabaseConnected()) {
      await query(
        `UPDATE ticket_messages SET deleted = TRUE, deleted_at = NOW(), deleted_by = $1 WHERE message_id = $2`,
        [deletedByTag, message.id]
      ).catch(() => {});
    }

    fields.push({ name: 'Content', value: (content || '(no text content)').slice(0, 1000), inline: false });

    await sendAuditLog(message.client, 'messageLogs', {
      title: 'Message Deleted',
      subType: 'delete',
      sourceChannelId: message.channelId,
      fields,
      color: 0xb91c1c,
    });
  },
};
