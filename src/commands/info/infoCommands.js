import { EmbedBuilder, SlashCommandBuilder } from 'discord.js';
import { isDatabaseConnected, query } from '../../db.js';
import { getBrandColorInt } from '../../utils/auditLog.js';

export const commands = [
  {
    category: 'Info',
    defaultAccess: 'everyone',
    data: new SlashCommandBuilder()
      .setName('userinfo')
      .setDescription('Display account and server details for a member')
      .addUserOption((o) => o.setName('member').setDescription('Member to inspect').setRequired(false)),
    async execute(interaction) {
      const user = interaction.options.getUser('member') || interaction.user;
      const member = await interaction.guild.members.fetch(user.id).catch(() => null);
      const roles = member
        ? member.roles.cache
            .filter((r) => r.id !== interaction.guild.id)
            .sort((a, b) => b.position - a.position)
            .map((r) => `<@&${r.id}>`)
            .slice(0, 15)
        : [];

      const embed = new EmbedBuilder()
        .setTitle(user.tag)
        .setThumbnail(user.displayAvatarURL({ size: 256 }))
        .setColor(getBrandColorInt())
        .addFields(
          { name: 'User ID', value: user.id, inline: true },
          { name: 'Account Created', value: `<t:${Math.floor(user.createdTimestamp / 1000)}:D>`, inline: true },
          {
            name: 'Joined Server',
            value: member?.joinedTimestamp ? `<t:${Math.floor(member.joinedTimestamp / 1000)}:D>` : 'N/A',
            inline: true,
          },
          { name: `Roles (${roles.length})`, value: roles.join(' ') || 'None', inline: false }
        );
      return interaction.reply({ embeds: [embed] });
    },
  },
  {
    category: 'Info',
    defaultAccess: 'everyone',
    data: new SlashCommandBuilder()
      .setName('serverinfo')
      .setDescription('Display statistics about this Discord server'),
    async execute(interaction) {
      const g = interaction.guild;
      const embed = new EmbedBuilder()
        .setTitle(g.name)
        .setThumbnail(g.iconURL({ size: 256 }))
        .setColor(getBrandColorInt())
        .addFields(
          { name: 'Server ID', value: g.id, inline: true },
          { name: 'Owner', value: `<@${g.ownerId}>`, inline: true },
          { name: 'Members', value: String(g.memberCount), inline: true },
          { name: 'Channels', value: String(g.channels.cache.size), inline: true },
          { name: 'Roles', value: String(g.roles.cache.size), inline: true },
          { name: 'Created', value: `<t:${Math.floor(g.createdTimestamp / 1000)}:D>`, inline: true }
        );
      return interaction.reply({ embeds: [embed] });
    },
  },
  {
    category: 'Info',
    defaultAccess: 'everyone',
    data: new SlashCommandBuilder()
      .setName('avatar')
      .setDescription('Display a member avatar in full resolution')
      .addUserOption((o) => o.setName('member').setDescription('Member to view').setRequired(false)),
    async execute(interaction) {
      const user = interaction.options.getUser('member') || interaction.user;
      const url = user.displayAvatarURL({ size: 1024 });
      const embed = new EmbedBuilder()
        .setTitle(`${user.tag} Avatar`)
        .setImage(url)
        .setColor(getBrandColorInt());
      return interaction.reply({ embeds: [embed] });
    },
  },
  {
    category: 'Info',
    defaultAccess: 'everyone',
    data: new SlashCommandBuilder()
      .setName('membercount')
      .setDescription('Show current server member count'),
    async execute(interaction) {
      const g = interaction.guild;
      const bots = g.members.cache.filter((m) => m.user.bot).size;
      return interaction.reply(`**${g.name}** currently has **${g.memberCount}** total members (${bots} cached bots).`);
    },
  },
  {
    category: 'Info',
    defaultAccess: 'everyone',
    data: new SlashCommandBuilder()
      .setName('profile')
      .setDescription('View member stats, moderation count, and recent role history')
      .addUserOption((o) => o.setName('member').setDescription('Member to view').setRequired(false)),
    async execute(interaction) {
      const user = interaction.options.getUser('member') || interaction.user;
      const member = await interaction.guild.members.fetch(user.id).catch(() => null);

      let caseCount = 0;
      let roleHistory = [];
      if (isDatabaseConnected()) {
        const c = await query('SELECT COUNT(*)::int AS count FROM mod_cases WHERE user_id = $1', [user.id]);
        caseCount = c.rows[0]?.count || 0;
        const h = await query(
          `SELECT details, created_at FROM member_history WHERE user_id = $1 AND event_type = 'roles' ORDER BY id DESC LIMIT 6`,
          [user.id]
        );
        roleHistory = h.rows;
      }

      const historyText = roleHistory.length
        ? roleHistory.map((r) => `<t:${Math.floor(new Date(r.created_at).getTime() / 1000)}:d>: ${r.details}`).join('\n')
        : 'No recorded role changes yet.';

      const embed = new EmbedBuilder()
        .setTitle(`Member Profile: ${user.tag}`)
        .setThumbnail(user.displayAvatarURL({ size: 256 }))
        .setColor(getBrandColorInt())
        .addFields(
          {
            name: 'Joined Server',
            value: member?.joinedTimestamp ? `<t:${Math.floor(member.joinedTimestamp / 1000)}:R>` : 'N/A',
            inline: true,
          },
          { name: 'Highest Role', value: member ? member.roles.highest.name : 'N/A', inline: true },
          { name: 'Moderation Cases', value: String(caseCount), inline: true },
          { name: 'Recent Role History', value: historyText, inline: false }
        );
      return interaction.reply({ embeds: [embed] });
    },
  },
  {
    category: 'Info',
    defaultAccess: 'everyone',
    data: new SlashCommandBuilder()
      .setName('joined')
      .setDescription('Check when a member created their account and joined the server')
      .addUserOption((o) => o.setName('member').setDescription('Member to check').setRequired(false)),
    async execute(interaction) {
      const user = interaction.options.getUser('member') || interaction.user;
      const member = await interaction.guild.members.fetch(user.id).catch(() => null);
      const created = `<t:${Math.floor(user.createdTimestamp / 1000)}:F> (<t:${Math.floor(user.createdTimestamp / 1000)}:R>)`;
      const joined = member?.joinedTimestamp
        ? `<t:${Math.floor(member.joinedTimestamp / 1000)}:F> (<t:${Math.floor(member.joinedTimestamp / 1000)}:R>)`
        : 'Not in server';
      return interaction.reply(`**${user.tag}**\nAccount Created: ${created}\nJoined Server: ${joined}`);
    },
  },
];
