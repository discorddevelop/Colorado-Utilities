import { AuditLogEvent, EmbedBuilder, Events } from 'discord.js';
import { getConfig } from '../configStore.js';
import { isDatabaseConnected, query } from '../db.js';
import { fetchRecentAuditExecutor, getBrandColorInt, sendAuditLog, shouldUseAuditLog } from '../utils/auditLog.js';

export default {
  name: Events.GuildMemberRemove,
  async execute(member) {
    const config = getConfig();
    const settings = config.settings || {};

    if (isDatabaseConnected()) {
      await query(
        `INSERT INTO member_history (user_id, event_type, details) VALUES ($1, 'leave', $2)`,
        [member.id, `Left ${member.guild.name}`]
      ).catch(() => {});
    }

    const welcome = settings.welcome || {};
    const goodbyeChannelId = settings.channels?.goodbye || settings.channels?.welcome;
    if (welcome.goodbyeEnabled && goodbyeChannelId) {
      const ch = member.guild.channels.cache.get(goodbyeChannelId);
      if (ch && ch.isTextBased()) {
        const text = (welcome.goodbyeMessage || '{user} has left {server}.')
          .replace(/\{user\}/g, member.user?.tag || member.id)
          .replace(/\{server\}/g, settings.serverName || member.guild.name);

        const embed = new EmbedBuilder()
          .setDescription(text)
          .setColor(getBrandColorInt())
          .setTimestamp();
        await ch.send({ embeds: [embed] }).catch(() => {});
      }
    }

    let title = 'Member Left';
    const fields = [
      { name: 'User', value: `${member.user?.tag || 'Unknown'} (${member.id})`, inline: true },
      { name: 'Member Count', value: String(member.guild.memberCount), inline: true },
    ];

    if (shouldUseAuditLog('members')) {
      const kickAudit = await fetchRecentAuditExecutor(member.guild, AuditLogEvent.MemberKick, {
        targetId: member.id,
      });
      if (kickAudit?.executor) {
        title = 'Member Kicked';
        fields.push({ name: 'Kicked By', value: `<@${kickAudit.executor.id}> (${kickAudit.executor.tag})`, inline: true });
        if (kickAudit.reason) fields.push({ name: 'Reason', value: kickAudit.reason, inline: false });
      } else {
        const banAudit = await fetchRecentAuditExecutor(member.guild, AuditLogEvent.MemberBanAdd, {
          targetId: member.id,
          delayMs: 0,
        });
        if (banAudit?.executor) {
          title = 'Member Banned';
          fields.push({ name: 'Banned By', value: `<@${banAudit.executor.id}> (${banAudit.executor.tag})`, inline: true });
          if (banAudit.reason) fields.push({ name: 'Reason', value: banAudit.reason, inline: false });
        }
      }
    }

    await sendAuditLog(member.client, 'memberLogs', {
      title,
      subType: 'leave',
      fields,
      color: 0xb91c1c,
    });
  },
};
