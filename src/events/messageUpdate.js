import { Events } from 'discord.js';
import { isDatabaseConnected, query } from '../db.js';
import { isIgnoredLogSourceChannel, sendAuditLog } from '../utils/auditLog.js';
import { runMessageAutomod } from '../utils/automod.js';
import { cacheMessage, getCachedMessage } from '../utils/messageCache.js';

export default {
  name: Events.MessageUpdate,
  async execute(oldMessage, newMessage) {
    if (!newMessage?.guild) return;
    if (newMessage.partial) {
      newMessage = await newMessage.fetch().catch(() => null);
      if (!newMessage) return;
    }
    if (!newMessage.author || newMessage.author.bot) return;

    const cached = getCachedMessage(newMessage.id);
    const hasOldText = typeof oldMessage?.content === 'string' && !oldMessage.partial;
    const beforeContent = hasOldText ? oldMessage.content : cached ? cached.content : null;
    const afterContent = typeof newMessage.content === 'string' ? newMessage.content : '';

    // Always refresh cache with the latest text for future edits.
    cacheMessage(newMessage);

    // Ignore non-edit updates (such as Discord auto-generating a link preview embed).
    if (!newMessage.editedTimestamp) return;
    if (beforeContent !== null && beforeContent === afterContent) return;

    if (await runMessageAutomod(newMessage)) return;

    if (newMessage.channel?.name?.startsWith('ticket-') && isDatabaseConnected()) {
      await query(
        `UPDATE ticket_messages
         SET original_content = COALESCE(original_content, content),
             content = $1,
             edited = TRUE,
             edited_at = NOW()
         WHERE message_id = $2`,
        [afterContent, newMessage.id]
      ).catch(() => {});
    }

    if (isIgnoredLogSourceChannel(newMessage.channelId)) return;

    const beforeDisplay =
      beforeContent === null
        ? '*(unavailable: message was sent before last bot restart)*'
        : (beforeContent || '*(no text content)*').slice(0, 1000);

    await sendAuditLog(newMessage.client, 'messageLogs', {
      title: 'Message Edited',
      subType: 'edit',
      sourceChannelId: newMessage.channelId,
      fields: [
        { name: 'Author', value: `${newMessage.author.tag} (${newMessage.author.id})`, inline: true },
        { name: 'Channel', value: `<#${newMessage.channelId}> | [Jump](${newMessage.url})`, inline: true },
        { name: 'Before', value: beforeDisplay, inline: false },
        { name: 'After', value: (afterContent || '*(no text content)*').slice(0, 1000), inline: false },
      ],
      color: 0xd97706,
    });
  },
};
