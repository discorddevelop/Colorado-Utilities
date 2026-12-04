import { EmbedBuilder, Events } from 'discord.js';
import { getConfig } from '../configStore.js';
import { isDatabaseConnected, query } from '../db.js';
import { getBrandColorInt, sendAuditLog } from '../utils/auditLog.js';

const recentJoins = [];

export default {
  name: Events.GuildMemberAdd,
  async execute(member) {
    const config = getConfig();
    const settings = config.settings || {};

    if (isDatabaseConnected()) {
      await query(
        `INSERT INTO member_history (user_id, event_type, details) VALUES ($1, 'join', $2)`,
        [member.id, `Joined ${member.guild.name}`]
      ).catch(() => {});
    }

    // Anti-raid join rate check.
    const automod = settings.automod || {};
    if (automod.enabled && automod.antiRaid) {
      const now = Date.now();
      const windowMs = (automod.raidWindowSec || 15) * 1000;
      recentJoins.push(now);
      while (recentJoins.length && now - recentJoins[0] > windowMs) {
        recentJoins.shift();
      }
      if (recentJoins.length >= (automod.raidThreshold || 8)) {
        await sendAuditLog(member.client, 'modLogs', {
          title: 'Anti-Raid Alert',
          description: `${recentJoins.length} accounts joined within ${automod.raidWindowSec || 15} seconds. Latest: ${member.user.tag} (${member.id}).`,
          color: 0xb91c1c,
        });
      }
    }

    const unverifiedRoleId = settings.roles?.unverified;
    if (unverifiedRoleId && member.guild.roles.cache.has(unverifiedRoleId)) {
      await member.roles.add(unverifiedRoleId, 'Auto-assigned unverified role on join').catch(() => {});
    }

    const welcome = settings.welcome || {};
    const welcomeChannelId = settings.channels?.welcome;
    if (welcome.enabled && welcomeChannelId) {
      const ch = member.guild.channels.cache.get(welcomeChannelId);
      if (ch && ch.isTextBased()) {
        const text = (welcome.message || 'Welcome {user} to {server}.')
          .replace(/\{user\}/g, `<@${member.id}>`)
          .replace(/\{username\}/g, member.user.username)
          .replace(/\{server\}/g, settings.serverName || member.guild.name)
          .replace(/\{memberCount\}/g, String(member.guild.memberCount));

        const embed = new EmbedBuilder()
          .setTitle(welcome.title || `Welcome to ${member.guild.name}`)
          .setDescription(text)
          .setThumbnail(member.user.displayAvatarURL({ size: 256 }))
          .setColor(getBrandColorInt())
          .setFooter({ text: `Member #${member.guild.memberCount}` })
          .setTimestamp();

        await ch.send({ embeds: [embed] }).catch(() => {});
      }
    }

    await sendAuditLog(member.client, 'memberLogs', {
      title: 'Member Joined',
      fields: [
        { name: 'User', value: `${member.user.tag} (${member.id})`, inline: true },
        { name: 'Account Created', value: `<t:${Math.floor(member.user.createdTimestamp / 1000)}:R>`, inline: true },
        { name: 'Member Count', value: String(member.guild.memberCount), inline: true },
      ],
      color: 0x10b981,
    });
  },
};
