import { AuditLogEvent, ChannelType, Events } from 'discord.js';
import { getConfig } from '../configStore.js';
import { fetchRecentAuditExecutor, sendAuditLog, shouldUseAuditLog } from '../utils/auditLog.js';

const TYPE_NAMES = {
  [ChannelType.GuildText]: 'Text Channel',
  [ChannelType.GuildVoice]: 'Voice Channel',
  [ChannelType.GuildCategory]: 'Category',
  [ChannelType.GuildAnnouncement]: 'Announcement Channel',
  [ChannelType.GuildForum]: 'Forum Channel',
  [ChannelType.GuildStageVoice]: 'Stage Channel',
};

export default {
  name: Events.ChannelCreate,
  async execute(channel) {
    if (!channel?.guild) return;
    // Skip ticket and investigation channels (already logged by ticket/infraction systems).
    const ticketCat = getConfig().settings?.tickets?.categoryId;
    const uiCat = getConfig().settings?.infractions?.uiCategoryId;
    if ((ticketCat && channel.parentId === ticketCat) || (uiCat && channel.parentId === uiCat)) return;

    const fields = [
      { name: 'Channel', value: `<#${channel.id}> (${channel.name})`, inline: true },
      { name: 'Type', value: TYPE_NAMES[channel.type] || 'Channel', inline: true },
    ];

    if (shouldUseAuditLog('server')) {
      const audit = await fetchRecentAuditExecutor(channel.guild, AuditLogEvent.ChannelCreate, {
        targetId: channel.id,
      });
      if (audit?.executor) {
        if (audit.executor.id === channel.client.user?.id) return;
        fields.push({
          name: 'Created By',
          value: `<@${audit.executor.id}> (${audit.executor.tag})`,
          inline: true,
        });
      }
    }

    await sendAuditLog(channel.client, 'serverLogs', {
      title: 'Channel Created',
      subType: 'channel',
      fields,
      color: 0x10b981,
    });
  },
};
