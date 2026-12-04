import { Events } from 'discord.js';
import { getConfig } from '../configStore.js';
import { isDatabaseConnected, query } from '../db.js';
import { isBotAdmin } from '../utils/permissions.js';
import { sendAuditLog } from '../utils/auditLog.js';
import { handleDotCommand } from '../utils/dotCommands.js';

const spamTracker = new Map();
const INVITE_REGEX = /(discord\.gg|discord\.com\/invite|discordapp\.com\/invite)\/[a-z0-9-]+/i;

export default {
  name: Events.MessageCreate,
  async execute(message) {
    if (!message.guild || message.author.bot) return;

    // Dot commands take highest priority and auto-delete before any other handler runs.
    if (await handleDotCommand(message)) return;

    const config = getConfig();
    const settings = config.settings || {};

    // Record messages inside ticket channels for transcripts.
    if (message.channel.name?.startsWith('ticket-') && isDatabaseConnected()) {
      const attachments = Array.from(message.attachments.values()).map((a) => a.url);
      await query(
        `INSERT INTO ticket_messages (channel_id, author_id, author_tag, content, attachments)
         VALUES ($1, $2, $3, $4, $5::jsonb)`,
        [message.channel.id, message.author.id, message.author.tag, message.content || '', JSON.stringify(attachments)]
      ).catch(() => {});
    }

    // Track staff activity if member holds the configured staff role.
    const staffRoleId = settings.roles?.staff;
    if (staffRoleId && message.member?.roles?.cache?.has(staffRoleId) && isDatabaseConnected()) {
      await query(
        `INSERT INTO staff_activity (user_id, messages_count, last_active_at)
         VALUES ($1, 1, NOW())
         ON CONFLICT (user_id) DO UPDATE
         SET messages_count = staff_activity.messages_count + 1, last_active_at = NOW()`,
        [message.author.id]
      ).catch(() => {});
    }

    const automod = settings.automod || {};
    if (!automod.enabled) return;
    if (isBotAdmin(message.member, message.guild)) return;

    let violation = null;

    if (automod.antiInvite && INVITE_REGEX.test(message.content)) {
      violation = 'Unauthorized Discord invite link';
    }

    if (!violation && automod.antiMassMention) {
      const mentionCount = message.mentions.users.size + message.mentions.roles.size;
      if (mentionCount >= (automod.maxMentions || 5)) {
        violation = `Mass mention (${mentionCount} mentions)`;
      }
    }

    if (!violation && automod.wordFilter && Array.isArray(automod.filteredWords) && automod.filteredWords.length) {
      const lower = message.content.toLowerCase();
      const matched = automod.filteredWords.find((w) => w && lower.includes(w));
      if (matched) {
        violation = 'Filtered language detected';
      }
    }

    if (!violation && automod.antiSpam) {
      const now = Date.now();
      const windowMs = (automod.spamWindowSec || 5) * 1000;
      const limit = automod.spamLimit || 6;
      const timestamps = (spamTracker.get(message.author.id) || []).filter((t) => now - t < windowMs);
      timestamps.push(now);
      spamTracker.set(message.author.id, timestamps);
      if (timestamps.length >= limit) {
        spamTracker.set(message.author.id, []);
        violation = `Spam (${limit}+ messages in ${automod.spamWindowSec || 5}s)`;
        await message.member?.timeout(60_000, 'Automod: anti-spam').catch(() => {});
      }
    }

    if (violation) {
      await message.delete().catch(() => {});
      const warnMsg = await message.channel
        .send(`<@${message.author.id}> Message removed by automod: ${violation}.`)
        .catch(() => null);
      if (warnMsg) setTimeout(() => warnMsg.delete().catch(() => {}), 5000);

      await sendAuditLog(message.client, 'modLogs', {
        title: 'Automod Action',
        fields: [
          { name: 'Member', value: `${message.author.tag} (${message.author.id})`, inline: true },
          { name: 'Channel', value: `<#${message.channel.id}>`, inline: true },
          { name: 'Trigger', value: violation, inline: false },
        ],
        color: 0xd97706,
      });
    }
  },
};
