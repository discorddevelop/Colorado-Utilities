import { Events } from 'discord.js';
import { sendAuditLog } from '../utils/auditLog.js';
import { runMessageAutomod } from '../utils/automod.js';

export default {
  name: Events.MessageUpdate,
  async execute(oldMessage, newMessage) {
    if (!newMessage.guild || newMessage.author?.bot) return;
    if (oldMessage.content === newMessage.content) return;

    if (await runMessageAutomod(newMessage)) return;

    await sendAuditLog(newMessage.client, 'messageLogs', {
      title: 'Message Edited',
      subType: 'edit',
      sourceChannelId: newMessage.channelId,
      fields: [
        { name: 'Author', value: `${newMessage.author.tag} (${newMessage.author.id})`, inline: true },
        { name: 'Channel', value: `<#${newMessage.channelId}>`, inline: true },
        { name: 'Before', value: (oldMessage.content || '(empty)').slice(0, 500), inline: false },
        { name: 'After', value: (newMessage.content || '(empty)').slice(0, 500), inline: false },
      ],
      color: 0xd97706,
    });
  },
};
