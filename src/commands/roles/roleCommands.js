import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  EmbedBuilder,
  SlashCommandBuilder,
} from 'discord.js';
import { getConfig } from '../../configStore.js';
import { isDatabaseConnected, query } from '../../db.js';
import { getBrandColorInt, sendAuditLog } from '../../utils/auditLog.js';
import { isBotAdmin } from '../../utils/permissions.js';

export const commands = [
  {
    category: 'Roles',
    defaultAccess: 'everyone',
    data: new SlashCommandBuilder()
      .setName('request')
      .setDescription('Request a server role for staff review')
      .addRoleOption((o) => o.setName('role').setDescription('Role you are requesting').setRequired(true))
      .addStringOption((o) => o.setName('reason').setDescription('Short reason for this request').setRequired(false)),
    async execute(interaction) {
      const config = getConfig();
      const rrCfg = config.settings?.roleRequests || {};
      if (!rrCfg.enabled) {
        return interaction.reply({ content: 'Role requests are currently disabled.', ephemeral: true });
      }

      const role = interaction.options.getRole('role', true);
      const reason = interaction.options.getString('reason') || 'No reason provided';

      if (Array.isArray(rrCfg.requestableRoleIds) && rrCfg.requestableRoleIds.length > 0) {
        if (!rrCfg.requestableRoleIds.includes(role.id)) {
          return interaction.reply({
            content: `${role.name} is not in the list of requestable roles. Use /rolelist to see available roles.`,
            ephemeral: true,
          });
        }
      }

      if (interaction.member.roles.cache.has(role.id)) {
        return interaction.reply({ content: `You already have the ${role.name} role.`, ephemeral: true });
      }

      if (!isDatabaseConnected()) {
        return interaction.reply({ content: 'Database is currently unavailable.', ephemeral: true });
      }

      // Bot Admins bypass role request approval and cooldown.
      if (isBotAdmin(interaction.member, interaction.guild)) {
        const botHighest = interaction.guild.members.me?.roles?.highest?.position ?? 0;
        if (role.managed || role.position >= botHighest) {
          return interaction.reply({ content: `I cannot assign **${role.name}** due to role hierarchy.`, ephemeral: true });
        }
        await interaction.member.roles.add(role.id, 'Role request approved by System').catch(() => {});
        const inserted = await query(
          `INSERT INTO role_requests (user_id, user_tag, role_id, role_name, reason, status, reviewer_id, reviewer_tag, reviewed_at)
           VALUES ($1, $2, $3, $4, $5, 'approved', $6, $7, NOW()) RETURNING id`,
          [interaction.user.id, interaction.user.tag, role.id, role.name, reason, interaction.client.user.id, 'System']
        );
        await sendAuditLog(interaction.client, 'roleRequestLogs', {
          title: `Role Request #${inserted.rows[0].id} Approved`,
          color: 0x10b981,
          fields: [
            { name: 'Member', value: `${interaction.user.tag} (${interaction.user.id})`, inline: true },
            { name: 'Role', value: role.name, inline: true },
            { name: 'Approved By', value: 'System', inline: true },
          ],
        });
        return interaction.reply({ content: `Assigned **${role.name}** (approved by System).`, ephemeral: true });
      }

      const dup = await query(
        `SELECT id FROM role_requests WHERE user_id = $1 AND role_id = $2 AND status = 'pending' LIMIT 1`,
        [interaction.user.id, role.id]
      );
      if (dup.rows.length) {
        return interaction.reply({
          content: `You already have a pending request for ${role.name} (#${dup.rows[0].id}).`,
          ephemeral: true,
        });
      }

      const cooldownSec = Number(rrCfg.cooldownSeconds) || 300;
      const recent = await query(
        `SELECT created_at FROM role_requests WHERE user_id = $1 ORDER BY id DESC LIMIT 1`,
        [interaction.user.id]
      );
      if (recent.rows.length) {
        const elapsedSec = (Date.now() - new Date(recent.rows[0].created_at).getTime()) / 1000;
        if (elapsedSec < cooldownSec) {
          const wait = Math.ceil(cooldownSec - elapsedSec);
          return interaction.reply({
            content: `Please wait ${wait} seconds before submitting another role request.`,
            ephemeral: true,
          });
        }
      }

      const reviewChannelId = config.settings?.channels?.roleRequestChannel || interaction.channelId;
      const reviewChannel = interaction.guild.channels.cache.get(reviewChannelId) || interaction.channel;

      const inserted = await query(
        `INSERT INTO role_requests (user_id, user_tag, role_id, role_name, reason, status, channel_id)
         VALUES ($1, $2, $3, $4, $5, 'pending', $6) RETURNING id`,
        [interaction.user.id, interaction.user.tag, role.id, role.name, reason, reviewChannel.id]
      );
      const reqId = inserted.rows[0].id;

      const embed = new EmbedBuilder()
        .setTitle(`Role Request #${reqId}`)
        .setColor(getBrandColorInt())
        .addFields(
          { name: 'Requester', value: `<@${interaction.user.id}> (${interaction.user.tag})`, inline: true },
          { name: 'Requested Role', value: `<@&${role.id}>`, inline: true },
          { name: 'Reason', value: reason, inline: false }
        )
        .setTimestamp();

      const row = new ActionRowBuilder().addComponents(
        new ButtonBuilder().setCustomId(`rolereq_approve:${reqId}`).setLabel('Approve').setStyle(ButtonStyle.Success),
        new ButtonBuilder().setCustomId(`rolereq_deny:${reqId}`).setLabel('Deny').setStyle(ButtonStyle.Danger)
      );

      const sent = await reviewChannel.send({ embeds: [embed], components: [row] });
      await query('UPDATE role_requests SET message_id = $1 WHERE id = $2', [sent.id, reqId]);

      await sendAuditLog(interaction.client, 'roleRequestLogs', {
        title: `Role Request #${reqId} Submitted`,
        fields: [
          { name: 'Requester', value: `${interaction.user.tag} (${interaction.user.id})`, inline: true },
          { name: 'Role', value: role.name, inline: true },
        ],
      });

      return interaction.reply({
        content: `Role request #${reqId} for **${role.name}** has been submitted for staff review.`,
        ephemeral: true,
      });
    },
  },
  {
    category: 'Roles',
    defaultAccess: 'everyone',
    data: new SlashCommandBuilder()
      .setName('roleinfo')
      .setDescription('Show details about a server role')
      .addRoleOption((o) => o.setName('role').setDescription('Role to inspect').setRequired(true)),
    async execute(interaction) {
      const role = interaction.options.getRole('role', true);
      const embed = new EmbedBuilder()
        .setTitle(`Role: ${role.name}`)
        .setColor(role.color || getBrandColorInt())
        .addFields(
          { name: 'ID', value: role.id, inline: true },
          { name: 'Color', value: role.hexColor, inline: true },
          { name: 'Members', value: String(role.members.size), inline: true },
          { name: 'Position', value: String(role.position), inline: true },
          { name: 'Mentionable', value: role.mentionable ? 'Yes' : 'No', inline: true },
          { name: 'Created', value: `<t:${Math.floor(role.createdTimestamp / 1000)}:D>`, inline: true }
        );
      return interaction.reply({ embeds: [embed] });
    },
  },
  {
    category: 'Roles',
    defaultAccess: 'everyone',
    data: new SlashCommandBuilder()
      .setName('rolelist')
      .setDescription('List available requestable server roles'),
    async execute(interaction) {
      const rrCfg = getConfig().settings?.roleRequests || {};
      const ids = Array.isArray(rrCfg.requestableRoleIds) ? rrCfg.requestableRoleIds : [];

      let lines = [];
      if (ids.length) {
        lines = ids
          .map((id) => interaction.guild.roles.cache.get(id))
          .filter(Boolean)
          .map((r) => `<@&${r.id}> (${r.members.size} members)`);
      } else {
        lines = interaction.guild.roles.cache
          .filter((r) => r.id !== interaction.guild.id && !r.managed)
          .sort((a, b) => b.position - a.position)
          .first(30)
          .map((r) => `<@&${r.id}>`);
      }

      const embed = new EmbedBuilder()
        .setTitle(ids.length ? 'Requestable Roles' : 'Server Roles (Top 30)')
        .setDescription(lines.join('\n') || 'No roles available.')
        .setColor(getBrandColorInt());
      return interaction.reply({ embeds: [embed] });
    },
  },
];
