import { Events } from 'discord.js';
import { sendAuditLog } from '../utils/auditLog.js';

export default {
  name: Events.MessageDelete,
  async execute(message) {
    if (!message.guild || message.author?.bot) return;

    await sendAuditLog(message.client, 'messageLogs', {
      title: 'Message Deleted',
      fields: [
        { name: 'Author', value: message.author ? `${message.author.tag} (${message.author.id})` : 'Unknown', inline: true },
        { name: 'Channel', value: `<#${message.channelId}>`, inline: true },
        { name: 'Content', value: (message.content || '(no text content)').slice(0, 1000), inline: false },
      ],
      color: 0xb91c1c,
    });
  },
};
