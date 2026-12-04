import { Events } from 'discord.js';
import { getConfig } from '../configStore.js';
import { sendAuditLog } from '../utils/auditLog.js';
import { isDotCommandContent, isSuppressedDelete } from '../utils/dotCommands.js';

function isConfiguredLogChannel(channelId) {
  const ch = getConfig().settings?.channels || {};
  const logIds = [
    ch.logs,
    ch.modLogs,
    ch.memberLogs,
    ch.messageLogs,
    ch.dotCommandLogs,
    ch.roleLogs,
    ch.voiceLogs,
    ch.ticketLogs,
    ch.roleRequestLogs,
    ch.staffLogs,
  ].filter(Boolean);
  return logIds.includes(channelId);
}

export default {
  name: Events.MessageDelete,
  async execute(message) {
    if (!message.guild) return;
    // Skip bot messages, uncached partial messages (such as old audit embeds), and anything inside log channels.
    if (!message.author || message.author.bot) return;
    if (isConfiguredLogChannel(message.channelId)) return;
    if (isSuppressedDelete(message.id) || isDotCommandContent(message.content)) return;

    await sendAuditLog(message.client, 'messageLogs', {
      title: 'Message Deleted',
      fields: [
        { name: 'Author', value: `${message.author.tag} (${message.author.id})`, inline: true },
        { name: 'Channel', value: `<#${message.channelId}>`, inline: true },
        { name: 'Content', value: (message.content || '(no text content)').slice(0, 1000), inline: false },
      ],
      color: 0xb91c1c,
    });
  },
};
