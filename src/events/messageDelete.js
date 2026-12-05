import { Events } from 'discord.js';
import { isIgnoredLogSourceChannel, sendAuditLog } from '../utils/auditLog.js';
import { isDotCommandContent, isSuppressedDelete } from '../utils/dotCommands.js';

export default {
  name: Events.MessageDelete,
  async execute(message) {
    if (!message.guild) return;
    if (!message.author || message.author.bot) return;
    if (isIgnoredLogSourceChannel(message.channelId)) return;
    if (isSuppressedDelete(message.id) || isDotCommandContent(message.content)) return;

    await sendAuditLog(message.client, 'messageLogs', {
      title: 'Message Deleted',
      subType: 'delete',
      sourceChannelId: message.channelId,
      fields: [
        { name: 'Author', value: `${message.author.tag} (${message.author.id})`, inline: true },
        { name: 'Channel', value: `<#${message.channelId}>`, inline: true },
        { name: 'Content', value: (message.content || '(no text content)').slice(0, 1000), inline: false },
      ],
      color: 0xb91c1c,
    });
  },
};
