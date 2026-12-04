import { EmbedBuilder, Events } from 'discord.js';
import { getConfig } from '../configStore.js';
import { isDatabaseConnected, query } from '../db.js';
import { getBrandColorInt, sendAuditLog } from '../utils/auditLog.js';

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

    await sendAuditLog(member.client, 'memberLogs', {
      title: 'Member Left',
      fields: [
        { name: 'User', value: `${member.user?.tag || 'Unknown'} (${member.id})`, inline: true },
        { name: 'Member Count', value: String(member.guild.memberCount), inline: true },
      ],
      color: 0xb91c1c,
    });
  },
};
