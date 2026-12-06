import { ChannelType, Events } from 'discord.js';
import { isIgnoredLogSourceChannel, sendAuditLog } from '../utils/auditLog.js';

export default {
  name: Events.ThreadCreate,
  async execute(thread, newlyCreated) {
    if (!newlyCreated || !thread?.guild) return;
    if (isIgnoredLogSourceChannel(thread.parentId)) return;
    // Skip bot-created threads (such as ticket media archive threads or infraction proof threads).
    if (thread.ownerId && thread.ownerId === thread.client.user?.id) return;

    const isForum = thread.parent?.type === ChannelType.GuildForum || thread.parent?.type === ChannelType.GuildMedia;
    await sendAuditLog(thread.client, 'serverLogs', {
      title: isForum ? 'Forum Post Created' : 'Thread Created',
      subType: 'thread',
      sourceChannelId: thread.parentId,
      fields: [
        { name: isForum ? 'Post' : 'Thread', value: `<#${thread.id}> (${thread.name})`, inline: true },
        ...(thread.parentId ? [{ name: isForum ? 'Forum' : 'Parent Channel', value: `<#${thread.parentId}>`, inline: true }] : []),
        ...(thread.ownerId ? [{ name: 'Created By', value: `<@${thread.ownerId}>`, inline: true }] : []),
      ],
      color: 0x10b981,
    });
  },
};
