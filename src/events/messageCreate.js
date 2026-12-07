import { Events } from 'discord.js';
import { getConfig } from '../configStore.js';
import { isDatabaseConnected, query } from '../db.js';
import { runMessageAutomod } from '../utils/automod.js';
import { handleAfkOnMessage } from '../utils/afkHelper.js';
import { handleDotCommand } from '../utils/dotCommands.js';
import { cacheMessage } from '../utils/messageCache.js';
import { STAFF_TEAM_ROLE_ID } from '../utils/staffHierarchy.js';
import { cacheTicketMediaAttachment, isTicketChannel, mirrorMediaToTicketArchive } from '../utils/ticketHelper.js';

export default {
  name: Events.MessageCreate,
  async execute(message) {
    if (!message.guild || message.author.bot) return;

    // Dot commands take highest priority and auto-delete before any other handler runs.
    if (await handleDotCommand(message)) return;

    cacheMessage(message);

    const config = getConfig();
    const settings = config.settings || {};

    if (isTicketChannel(message.channel)) {
      if (message.attachments.size > 0) {
        const attList = Array.from(message.attachments.values()).map((a) => ({ url: a.url, name: a.name }));
        for (const att of attList) {
          cacheTicketMediaAttachment(message.channel.id, att.url, att.name, message.guild).catch(() => {});
        }
        mirrorMediaToTicketArchive(message.guild, message.channel.id, message.author.tag, attList).catch(() => {});
      }
      if (isDatabaseConnected()) {
        const attachments = Array.from(message.attachments.values()).map((a) => a.url);
        const avatar = message.author.displayAvatarURL({ size: 128 });
        await query(
          `INSERT INTO ticket_messages (channel_id, message_id, author_id, author_tag, author_avatar, content, attachments)
           VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb)`,
          [message.channel.id, message.id, message.author.id, message.author.tag, avatar, message.content || '', JSON.stringify(attachments)]
        ).catch(() => {});
      }
    }

    const staffRoleId = settings.roles?.staff || STAFF_TEAM_ROLE_ID;
    if (staffRoleId && message.member?.roles?.cache?.has(staffRoleId) && isDatabaseConnected()) {
      await query(
        `INSERT INTO staff_activity (user_id, messages_count, last_active_at)
         VALUES ($1, 1, NOW())
         ON CONFLICT (user_id) DO UPDATE
         SET messages_count = staff_activity.messages_count + 1, last_active_at = NOW()`,
        [message.author.id]
      ).catch(() => {});
    }

    await handleAfkOnMessage(message);
    await runMessageAutomod(message);
  },
};
