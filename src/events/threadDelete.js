import { AuditLogEvent, ChannelType, Events } from 'discord.js';
import { fetchRecentAuditExecutor, isIgnoredLogSourceChannel, sendAuditLog, shouldUseAuditLog } from '../utils/auditLog.js';

export default {
  name: Events.ThreadDelete,
  async execute(thread) {
    if (!thread?.guild) return;
    if (isIgnoredLogSourceChannel(thread.parentId)) return;

    const isForum = thread.parent?.type === ChannelType.GuildForum || thread.parent?.type === ChannelType.GuildMedia;
    const fields = [
      { name: isForum ? 'Post Title' : 'Thread Name', value: thread.name || thread.id, inline: true },
      ...(thread.parentId ? [{ name: isForum ? 'Forum' : 'Parent Channel', value: `<#${thread.parentId}>`, inline: true }] : []),
      ...(thread.ownerId ? [{ name: 'Created By', value: `<@${thread.ownerId}>`, inline: true }] : []),
    ];

    if (shouldUseAuditLog('server')) {
      const audit = await fetchRecentAuditExecutor(thread.guild, AuditLogEvent.ThreadDelete, {
        targetId: thread.id,
      });
      if (audit?.executor) {
        fields.push({
          name: 'Deleted By',
          value: `<@${audit.executor.id}> (${audit.executor.tag})`,
          inline: true,
        });
      }
    }

    await sendAuditLog(thread.client, 'serverLogs', {
      title: isForum ? 'Forum Post Deleted' : 'Thread Deleted',
      subType: 'thread',
      sourceChannelId: thread.parentId,
      fields,
      color: 0xb91c1c,
    });
  },
};
