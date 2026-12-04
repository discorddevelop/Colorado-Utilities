import { EmbedBuilder, SlashCommandBuilder } from 'discord.js';
import { getConfig } from '../../configStore.js';
import { isDatabaseConnected, query } from '../../db.js';
import { getBrandColorInt, sendAuditLog } from '../../utils/auditLog.js';

async function recordStaffAction(targetUser, actorUser, type, details) {
  if (!isDatabaseConnected()) return;
  await query(
    `INSERT INTO staff_records (user_id, user_tag, actor_id, actor_tag, type, details)
     VALUES ($1, $2, $3, $4, $5, $6)`,
    [targetUser.id, targetUser.tag || targetUser.username, actorUser.id, actorUser.tag, type, details]
  );
}

export const commands = [
  {
    category: 'Staff',
    defaultAccess: 'everyone',
    data: new SlashCommandBuilder()
      .setName('staff-list')
      .setDescription('List current server staff members'),
    async execute(interaction) {
      const config = getConfig();
      const staffRoleId = config.settings?.roles?.staff;
      const hierarchy = config.settings?.staff?.hierarchyRoleIds || [];
      const roleIds = hierarchy.length ? hierarchy : staffRoleId ? [staffRoleId] : [];

      if (!roleIds.length) {
        return interaction.reply({
          content: 'No staff role is configured yet. Set it in the Admin Panel.',
          ephemeral: true,
        });
      }

      await interaction.guild.members.fetch().catch(() => {});
      const sections = [];
      for (const rId of roleIds) {
        const role = interaction.guild.roles.cache.get(rId);
        if (!role) continue;
        const members = role.members.map((m) => `<@${m.id}>`).slice(0, 25);
        sections.push(`**${role.name}** (${role.members.size})\n${members.join(', ') || 'None'}`);
      }

      const embed = new EmbedBuilder()
        .setTitle(`${config.settings?.serverName || interaction.guild.name} Staff Roster`)
        .setDescription(sections.join('\n\n') || 'No staff members found.')
        .setColor(getBrandColorInt());
      return interaction.reply({ embeds: [embed] });
    },
  },
  {
    category: 'Staff',
    defaultAccess: 'staff',
    data: new SlashCommandBuilder()
      .setName('staff-info')
      .setDescription('View staff record, notes, warnings, and activity for a staff member')
      .addUserOption((o) => o.setName('member').setDescription('Staff member to inspect').setRequired(true)),
    async execute(interaction) {
      const user = interaction.options.getUser('member', true);
      const member = await interaction.guild.members.fetch(user.id).catch(() => null);

      let records = [];
      let activity = null;
      if (isDatabaseConnected()) {
        const r = await query(
          'SELECT type, actor_tag, details, created_at FROM staff_records WHERE user_id = $1 ORDER BY id DESC LIMIT 10',
          [user.id]
        );
        records = r.rows;
        const a = await query('SELECT * FROM staff_activity WHERE user_id = $1', [user.id]);
        activity = a.rows[0] || null;
      }

      const historyText = records.length
        ? records
            .map(
              (r) =>
                `**[${r.type.toUpperCase()}]** (<t:${Math.floor(new Date(r.created_at).getTime() / 1000)}:d>) by ${r.actor_tag}: ${r.details}`
            )
            .join('\n')
        : 'No staff records.';

      const embed = new EmbedBuilder()
        .setTitle(`Staff Info: ${user.tag}`)
        .setColor(getBrandColorInt())
        .addFields(
          {
            name: 'Highest Role',
            value: member ? member.roles.highest.name : 'Not in server',
            inline: true,
          },
          {
            name: 'Activity',
            value: activity
              ? `${activity.messages_count} msgs | ${activity.commands_count} cmds | ${activity.voice_minutes}m voice`
              : 'No tracked activity yet',
            inline: true,
          },
          { name: 'Recent Staff History', value: historyText.slice(0, 1000), inline: false }
        );
      return interaction.reply({ embeds: [embed] });
    },
  },
  {
    category: 'Staff',
    defaultAccess: 'admin',
    data: new SlashCommandBuilder()
      .setName('staff-promote')
      .setDescription('Promote a staff member to a new role')
      .addUserOption((o) => o.setName('member').setDescription('Staff member').setRequired(true))
      .addRoleOption((o) => o.setName('role').setDescription('Role to grant').setRequired(true))
      .addStringOption((o) => o.setName('reason').setDescription('Promotion reason').setRequired(false)),
    async execute(interaction) {
      const user = interaction.options.getUser('member', true);
      const role = interaction.options.getRole('role', true);
      const reason = interaction.options.getString('reason') || 'Staff promotion';
      const member = await interaction.guild.members.fetch(user.id).catch(() => null);
      if (!member) return interaction.reply({ content: 'Member not found.', ephemeral: true });

      await member.roles.add(role.id, `Promoted by ${interaction.user.tag}: ${reason}`);
      await recordStaffAction(user, interaction.user, 'promote', `Promoted to ${role.name}: ${reason}`);

      await sendAuditLog(interaction.client, 'staffLogs', {
        title: 'Staff Promotion',
        fields: [
          { name: 'Member', value: `<@${user.id}> (${user.tag})`, inline: true },
          { name: 'New Role', value: role.name, inline: true },
          { name: 'By', value: interaction.user.tag, inline: true },
          { name: 'Reason', value: reason, inline: false },
        ],
        color: 0x10b981,
      });

      return interaction.reply(`Promoted **${user.tag}** to **${role.name}**.`);
    },
  },
  {
    category: 'Staff',
    defaultAccess: 'admin',
    data: new SlashCommandBuilder()
      .setName('staff-demote')
      .setDescription('Demote a staff member by removing a role')
      .addUserOption((o) => o.setName('member').setDescription('Staff member').setRequired(true))
      .addRoleOption((o) => o.setName('role').setDescription('Role to remove').setRequired(true))
      .addStringOption((o) => o.setName('reason').setDescription('Demotion reason').setRequired(false)),
    async execute(interaction) {
      const user = interaction.options.getUser('member', true);
      const role = interaction.options.getRole('role', true);
      const reason = interaction.options.getString('reason') || 'Staff demotion';
      const member = await interaction.guild.members.fetch(user.id).catch(() => null);
      if (!member) return interaction.reply({ content: 'Member not found.', ephemeral: true });

      await member.roles.remove(role.id, `Demoted by ${interaction.user.tag}: ${reason}`);
      await recordStaffAction(user, interaction.user, 'demote', `Removed ${role.name}: ${reason}`);

      await sendAuditLog(interaction.client, 'staffLogs', {
        title: 'Staff Demotion',
        fields: [
          { name: 'Member', value: `<@${user.id}> (${user.tag})`, inline: true },
          { name: 'Removed Role', value: role.name, inline: true },
          { name: 'By', value: interaction.user.tag, inline: true },
          { name: 'Reason', value: reason, inline: false },
        ],
        color: 0xd97706,
      });

      return interaction.reply(`Demoted **${user.tag}** (removed **${role.name}**).`);
    },
  },
  {
    category: 'Staff',
    defaultAccess: 'admin',
    data: new SlashCommandBuilder()
      .setName('staff-warn')
      .setDescription('Issue an internal staff warning')
      .addUserOption((o) => o.setName('member').setDescription('Staff member').setRequired(true))
      .addStringOption((o) => o.setName('reason').setDescription('Warning details').setRequired(true)),
    async execute(interaction) {
      const user = interaction.options.getUser('member', true);
      const reason = interaction.options.getString('reason', true);
      await recordStaffAction(user, interaction.user, 'warn', reason);
      await user.send(`You received a staff warning in **${interaction.guild.name}**: ${reason}`).catch(() => {});

      await sendAuditLog(interaction.client, 'staffLogs', {
        title: 'Staff Warning',
        fields: [
          { name: 'Staff Member', value: `${user.tag} (${user.id})`, inline: true },
          { name: 'Issued By', value: interaction.user.tag, inline: true },
          { name: 'Reason', value: reason, inline: false },
        ],
        color: 0xd97706,
      });
      return interaction.reply(`Staff warning recorded for **${user.tag}**.`);
    },
  },
  {
    category: 'Staff',
    defaultAccess: 'staff',
    data: new SlashCommandBuilder()
      .setName('staff-note')
      .setDescription('Add an internal note to a staff member profile')
      .addUserOption((o) => o.setName('member').setDescription('Staff member').setRequired(true))
      .addStringOption((o) => o.setName('note').setDescription('Note text').setRequired(true)),
    async execute(interaction) {
      const user = interaction.options.getUser('member', true);
      const note = interaction.options.getString('note', true);
      await recordStaffAction(user, interaction.user, 'note', note);
      return interaction.reply({ content: `Note saved for **${user.tag}**.`, ephemeral: true });
    },
  },
  {
    category: 'Staff',
    defaultAccess: 'admin',
    data: new SlashCommandBuilder()
      .setName('staff-remove')
      .setDescription('Remove configured staff roles from a member')
      .addUserOption((o) => o.setName('member').setDescription('Staff member to remove').setRequired(true))
      .addStringOption((o) => o.setName('reason').setDescription('Removal reason').setRequired(true)),
    async execute(interaction) {
      const user = interaction.options.getUser('member', true);
      const reason = interaction.options.getString('reason', true);
      const member = await interaction.guild.members.fetch(user.id).catch(() => null);
      if (!member) return interaction.reply({ content: 'Member not found.', ephemeral: true });

      const config = getConfig();
      const toRemove = new Set([
        ...(config.settings?.staff?.hierarchyRoleIds || []),
        config.settings?.roles?.staff,
        config.settings?.roles?.moderator,
      ].filter(Boolean));

      for (const rId of toRemove) {
        if (member.roles.cache.has(rId)) {
          await member.roles.remove(rId, `Staff removal: ${reason}`).catch(() => {});
        }
      }

      await recordStaffAction(user, interaction.user, 'remove', reason);
      await sendAuditLog(interaction.client, 'staffLogs', {
        title: 'Staff Removed',
        fields: [
          { name: 'Member', value: `${user.tag} (${user.id})`, inline: true },
          { name: 'By', value: interaction.user.tag, inline: true },
          { name: 'Reason', value: reason, inline: false },
        ],
        color: 0xb91c1c,
      });

      return interaction.reply(`Removed staff roles from **${user.tag}**.`);
    },
  },
  {
    category: 'Staff',
    defaultAccess: 'everyone',
    data: new SlashCommandBuilder()
      .setName('staff-report')
      .setDescription('Submit a confidential report about a staff member')
      .addUserOption((o) => o.setName('member').setDescription('Staff member being reported').setRequired(true))
      .addStringOption((o) => o.setName('details').setDescription('Explain what happened').setRequired(true)),
    async execute(interaction) {
      const user = interaction.options.getUser('member', true);
      const details = interaction.options.getString('details', true);
      await recordStaffAction(user, interaction.user, 'report', details);

      await sendAuditLog(interaction.client, 'staffReports', {
        title: 'Staff Report Submitted',
        fields: [
          { name: 'Reported Staff', value: `${user.tag} (${user.id})`, inline: true },
          { name: 'Reporter', value: `${interaction.user.tag} (${interaction.user.id})`, inline: true },
          { name: 'Details', value: details, inline: false },
        ],
        color: 0xb91c1c,
      });

      return interaction.reply({
        content: 'Your staff report has been forwarded to high-rank leadership.',
        ephemeral: true,
      });
    },
  },
  {
    category: 'Staff',
    defaultAccess: 'staff',
    data: new SlashCommandBuilder()
      .setName('staff-activity')
      .setDescription('View tracked activity metrics for staff members')
      .addUserOption((o) => o.setName('member').setDescription('Optional specific staff member').setRequired(false)),
    async execute(interaction) {
      if (!isDatabaseConnected()) return interaction.reply({ content: 'Database unavailable.', ephemeral: true });
      const user = interaction.options.getUser('member');

      if (user) {
        const res = await query('SELECT * FROM staff_activity WHERE user_id = $1', [user.id]);
        const row = res.rows[0];
        const embed = new EmbedBuilder()
          .setTitle(`Staff Activity: ${user.tag}`)
          .setColor(getBrandColorInt())
          .setDescription(
            row
              ? `**Messages:** ${row.messages_count}\n**Commands:** ${row.commands_count}\n**Voice Minutes:** ${row.voice_minutes}\n**Last Active:** <t:${Math.floor(new Date(row.last_active_at).getTime() / 1000)}:R>`
              : 'No tracked activity yet.'
          );
        return interaction.reply({ embeds: [embed] });
      }

      const res = await query(
        'SELECT * FROM staff_activity ORDER BY (messages_count + commands_count * 5 + voice_minutes) DESC LIMIT 15'
      );
      const lines = res.rows.map(
        (r, i) =>
          `${i + 1}. <@${r.user_id}> - ${r.messages_count} msgs, ${r.commands_count} cmds, ${r.voice_minutes}m voice (active <t:${Math.floor(new Date(r.last_active_at).getTime() / 1000)}:R>)`
      );
      const embed = new EmbedBuilder()
        .setTitle('Staff Activity Leaderboard')
        .setDescription(lines.join('\n') || 'No staff activity recorded yet.')
        .setColor(getBrandColorInt());
      return interaction.reply({ embeds: [embed] });
    },
  },
  {
    category: 'Staff',
    defaultAccess: 'staff',
    data: new SlashCommandBuilder()
      .setName('loa')
      .setDescription('Submit a leave of absence notice')
      .addStringOption((o) => o.setName('duration').setDescription('Expected length (e.g. 5 days, until May 10)').setRequired(true))
      .addStringOption((o) => o.setName('reason').setDescription('Reason for leave').setRequired(true)),
    async execute(interaction) {
      const duration = interaction.options.getString('duration', true);
      const reason = interaction.options.getString('reason', true);
      await recordStaffAction(interaction.user, interaction.user, 'loa', `Duration: ${duration} | Reason: ${reason}`);

      const loaChannelId = getConfig().settings?.channels?.loaChannel || getConfig().settings?.channels?.staffLogs;
      const targetCh = loaChannelId ? interaction.guild.channels.cache.get(loaChannelId) : null;

      const embed = new EmbedBuilder()
        .setTitle('Leave of Absence Notice')
        .setColor(getBrandColorInt())
        .addFields(
          { name: 'Staff Member', value: `<@${interaction.user.id}> (${interaction.user.tag})`, inline: true },
          { name: 'Duration', value: duration, inline: true },
          { name: 'Reason', value: reason, inline: false }
        )
        .setTimestamp();

      if (targetCh && targetCh.isTextBased()) {
        await targetCh.send({ embeds: [embed] });
        return interaction.reply({ content: `LOA notice posted in <#${targetCh.id}>.`, ephemeral: true });
      }
      return interaction.reply({ embeds: [embed] });
    },
  },
];
