import { AuditLogEvent, Events } from 'discord.js';
import { fetchRecentAuditExecutor, isIgnoredLogSourceChannel, sendAuditLog, shouldUseAuditLog } from '../utils/auditLog.js';
import { deleteCachedMessage } from '../utils/messageCache.js';

export default {
  name: Events.MessageDeleteBulk,
  async execute(messages, channel) {
    if (!channel?.guild) return;
    for (const msgId of messages.keys()) {
      deleteCachedMessage(msgId);
    }
    if (isIgnoredLogSourceChannel(channel.id)) return;

    const fields = [
      { name: 'Channel', value: `<#${channel.id}>`, inline: true },
      { name: 'Messages Deleted', value: String(messages.size), inline: true },
    ];

    if (shouldUseAuditLog('messages')) {
      const audit = await fetchRecentAuditExecutor(channel.guild, AuditLogEvent.MessageBulkDelete, {
        channelId: channel.id,
      });
      if (audit?.executor) {
        fields.push({
          name: 'Deleted By',
          value: `<@${audit.executor.id}> (${audit.executor.tag})`,
          inline: true,
        });
      }
    }

    await sendAuditLog(channel.client, 'messageLogs', {
      title: `Bulk Messages Deleted (${messages.size})`,
      subType: 'delete',
      sourceChannelId: channel.id,
      fields,
      color: 0xb91c1c,
    });
  },
};
