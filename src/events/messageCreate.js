import { Events } from 'discord.js';
import { APP_CONFIG } from '../config.js';
import { getConfig } from '../configStore.js';
import { isDatabaseConnected, query } from '../db.js';
import { sendAuditLog } from '../utils/auditLog.js';
import { runMessageAutomod } from '../utils/automod.js';
import { handleAfkOnMessage } from '../utils/afkHelper.js';
import { sendMemberDm } from '../utils/dmNotice.js';
import { handleDotCommand } from '../utils/dotCommands.js';
import { cacheMessage } from '../utils/messageCache.js';
import { hasRoleOrAbove, isBotAdmin } from '../utils/permissions.js';
import { isDepartmentPersonnel } from '../utils/staffHierarchy.js';
import { cacheTicketMediaAttachment, isTicketChannel, mirrorMediaToTicketArchive } from '../utils/ticketHelper.js';

const HONEYPOT_EXEMPT_MIN_ROLE_ID = '1582520140468330536'; // Fire Chief & above

export default {
  name: Events.MessageCreate,
  async execute(message) {
    if (!message.guild || message.author.bot) return;

    // Dot commands take highest priority and auto-delete before any other handler runs.
    if (await handleDotCommand(message)) return;

    cacheMessage(message);

    const config = getConfig();
    const settings = config.settings || {};

    const honeypotId = settings.channels?.honeypot;
    if (honeypotId && message.channel.id === honeypotId) {
      const member = message.member || (await message.guild.members.fetch(message.author.id).catch(() => null));
      const exempt =
        message.author.id === message.guild.ownerId ||
        isBotAdmin(member || message.author.id, message.guild) ||
        (member && hasRoleOrAbove(member, HONEYPOT_EXEMPT_MIN_ROLE_ID));
      if (!exempt) {
        await message.delete().catch(() => {});
        const appealBase = (APP_CONFIG.adminPagesUrls?.[0] || '').replace(/\/+$/, '');
        const appealLine = appealBase ? `\n\nIf this was a mistake, submit an appeal here: ${appealBase}/appeal` : '';
        await sendMemberDm(message.guild, message.author, {
          title: 'Automatically Banned (Anti-Bot Honeypot)',
          description: `You were automatically banned from **${message.guild.name}** for messaging in the **#do-not-type** anti-bot honeypot channel.${appealLine}`,
          color: 0xdc2626,
        }).catch(() => {});
        await message.guild.members
          .ban(message.author.id, {
            deleteMessageSeconds: 3600,
            reason: 'Triggered #do-not-type anti-bot honeypot',
          })
          .catch(() => {});
        await sendAuditLog(message.guild, {
          title: 'Honeypot Auto-Ban Triggered',
          color: 0xdc2626,
          useModChannel: true,
          fields: [
            { name: 'User', value: `${message.author.tag} (${message.author.id})`, inline: true },
            { name: 'Channel', value: `<#${honeypotId}>`, inline: true },
            { name: 'Message', value: (message.content || '(attachment / empty)').slice(0, 1000), inline: false },
          ],
        }).catch(() => {});
        return;
      }
    }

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

    if (isDepartmentPersonnel(message.member, settings.roles?.staff) && isDatabaseConnected()) {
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
