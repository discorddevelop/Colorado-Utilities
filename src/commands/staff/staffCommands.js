import { ActionRowBuilder, AttachmentBuilder, ButtonBuilder, ButtonStyle, EmbedBuilder, SlashCommandBuilder } from 'discord.js';
import { getConfig } from '../../configStore.js';
import { isDatabaseConnected, query } from '../../db.js';
import { getBrandColorInt, sendAuditLog } from '../../utils/auditLog.js';
import { sendMemberDm } from '../../utils/dmNotice.js';
import { formatDuration, parseDurationMs } from '../../utils/duration.js';
import { hasRoleOrAbove, isBotAdmin } from '../../utils/permissions.js';
import {
  buildHistoryPagePayload,
  buildInfractionActionButtons,
  buildInfractionEmbed,
  buildInfractionModal,
  collectRemovableStaffRoles,
  createInfractionDraft,
  findInfractionByIdentifier,
  formatStageLabel,
  getActiveInfractionCounts,
  getRowCaseCode,
  getStageColor,
  removeStaffRoles,
  revokeInfractionById,
  searchInfractionsForAutocomplete,
} from '../../utils/infractionHelper.js';
import {
  buildActivityCheckComponents,
  buildActivityCheckEmbed,
} from '../../utils/activityCheckHelper.js';
import {
  STAFF_RANKS,
  STAFF_RANK_IDS,
  STAFF_TEAM_ROLE_ID,
  STAFF_TEAM_ROLE_IDS,
  applyStaffRankChange,
  buildStaffNickname,
  filterRankAutocompleteChoices,
  findStaffRankByInput,
  getCurrentStaffRank,
  getRanksAbove,
  getRanksBelow,
  syncMemberStaffNickname,
} from '../../utils/staffHierarchy.js';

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
      const staffRoleId = config.settings?.roles?.staff || STAFF_TEAM_ROLE_ID;

      await interaction.deferReply();
      await interaction.guild.members.fetch().catch(() => {});

      const sections = [];
      for (const rank of [...STAFF_RANKS].reverse()) {
        const role = interaction.guild.roles.cache.get(rank.id);
        if (!role || role.members.size === 0) continue;
        const members = role.members.filter((m) => !m.user.bot).map((m) => `<@${m.id}>`).slice(0, 25);
        if (!members.length) continue;
        sections.push(`**${role.name}** (${members.length})\n${members.join(', ')}`);
      }

      if (!sections.length && staffRoleId) {
        const role = interaction.guild.roles.cache.get(staffRoleId);
        if (role) {
          const members = role.members.filter((m) => !m.user.bot).map((m) => `<@${m.id}>`).slice(0, 25);
          sections.push(`**${role.name}** (${members.length})\n${members.join(', ') || 'None'}`);
        }
      }

      const embed = new EmbedBuilder()
        .setTitle(`${config.settings?.serverName || interaction.guild.name} Staff Roster`)
        .setDescription(sections.join('\n\n').slice(0, 4000) || 'No staff members found.')
        .setColor(getBrandColorInt());
      return interaction.editReply({ embeds: [embed] });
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
      .setName('promote')
      .setDescription('Promote a member to a higher staff rank (auto-removes their old rank)')
      .addUserOption((o) => o.setName('member').setDescription('Member to promote').setRequired(true))
      .addStringOption((o) =>
        o
          .setName('rank')
          .setDescription('New staff rank (only shows ranks above their current rank)')
          .setAutocomplete(true)
          .setRequired(true)
      )
      .addStringOption((o) => o.setName('reason').setDescription('Reason for promotion').setRequired(false)),
    async autocomplete(interaction) {
      const focused = interaction.options.getFocused(true);
      if (focused.name !== 'rank') return interaction.respond([]);
      const memberId = interaction.options.get('member')?.value || null;
      const member = memberId
        ? interaction.guild.members.cache.get(memberId) || (await interaction.guild.members.fetch(memberId).catch(() => null))
        : null;
      const current = member ? getCurrentStaffRank(member) : null;
      const candidates = getRanksAbove(current ? current.index : null);
      return interaction.respond(filterRankAutocompleteChoices(candidates, focused.value));
    },
    async execute(interaction) {
      const user = interaction.options.getUser('member', true);
      const rankInput = interaction.options.getString('rank', true);
      const reason = interaction.options.getString('reason')?.trim() || 'Staff promotion';
      const member = await interaction.guild.members.fetch(user.id).catch(() => null);
      if (!member) return interaction.reply({ content: 'Member not found in this server.', ephemeral: true });

      const target = findStaffRankByInput(rankInput);
      if (!target) {
        return interaction.reply({ content: 'Select a valid staff rank from the list.', ephemeral: true });
      }

      const current = getCurrentStaffRank(member);
      if (current && target.index <= current.index) {
        return interaction.reply({
          content: `**${target.rank.name}** is not above **${user.tag}**'s current rank (**${current.rank.name}**). Use \`/demote\` to lower a rank.`,
          ephemeral: true,
        });
      }

      let result;
      try {
        result = await applyStaffRankChange(interaction.guild, member, target.rank, interaction.user, reason, 'promote');
      } catch (err) {
        return interaction.reply({ content: err.message, ephemeral: true });
      }

      await recordStaffAction(
        user,
        interaction.user,
        'promote',
        `Promoted ${result.previousRank ? `from ${result.previousRank.name} ` : ''}to ${target.rank.name}: ${reason}`
      );

      await sendAuditLog(interaction.client, 'staffLogs', {
        title: 'Staff Promotion',
        subType: 'roster',
        fields: [
          { name: 'Member', value: `<@${user.id}> (${user.tag})`, inline: true },
          ...(result.previousRank ? [{ name: 'Previous Rank', value: `<@&${result.previousRank.id}>`, inline: true }] : []),
          { name: 'New Rank', value: `<@&${target.rank.id}>`, inline: true },
          { name: 'Promoted By', value: interaction.user.tag, inline: true },
          { name: 'Reason', value: reason, inline: false },
        ],
        color: 0x10b981,
      });

      const serverName = getConfig().settings?.serverName || interaction.guild.name;
      const lines = [
        `**Member:** <@${user.id}>`,
        ...(result.previousRank ? [`**Previous Rank:** <@&${result.previousRank.id}>`] : []),
        `**New Rank:** <@&${target.rank.id}>`,
        `**Team:** ${target.rank.teamName}`,
        `**Reason:** ${reason}`,
        `**Promoted By:** <@${interaction.user.id}>`,
      ];

      const embed = new EmbedBuilder()
        .setAuthor({
          name: `${serverName} | Staff Promotion`,
          ...(interaction.guild.iconURL() ? { iconURL: interaction.guild.iconURL({ size: 128 }) } : {}),
        })
        .setTitle('Staff Promotion')
        .setDescription(lines.join('\n'))
        .setThumbnail(user.displayAvatarURL({ size: 128 }))
        .setColor(0x10b981)
        .setTimestamp();

      const promoChId = getConfig().settings?.channels?.promotions || '';
      if (promoChId) {
        const promoCh =
          interaction.guild.channels.cache.get(promoChId) ||
          (await interaction.guild.channels.fetch(promoChId).catch(() => null));
        if (promoCh && promoCh.isTextBased()) {
          await promoCh.send({ content: `<@${user.id}>`, embeds: [embed] });
          return interaction.reply({
            content: `Promoted **${user.tag}** to **${target.rank.name}** and posted in <#${promoCh.id}>.`,
            ephemeral: true,
          });
        }
      }

      return interaction.reply({ content: `<@${user.id}>`, embeds: [embed] });
    },
  },
  {
    category: 'Staff',
    defaultAccess: 'admin',
    data: new SlashCommandBuilder()
      .setName('demote')
      .setDescription('Demote a staff member to a lower staff rank (auto-removes their higher rank)')
      .addUserOption((o) => o.setName('member').setDescription('Staff member to demote').setRequired(true))
      .addStringOption((o) =>
        o
          .setName('new_rank')
          .setDescription('Their new lower staff rank (only shows ranks below their current rank)')
          .setAutocomplete(true)
          .setRequired(true)
      )
      .addStringOption((o) => o.setName('reason').setDescription('Reason for demotion').setRequired(false)),
    async autocomplete(interaction) {
      const focused = interaction.options.getFocused(true);
      if (focused.name !== 'new_rank') return interaction.respond([]);
      const memberId = interaction.options.get('member')?.value || null;
      const member = memberId
        ? interaction.guild.members.cache.get(memberId) || (await interaction.guild.members.fetch(memberId).catch(() => null))
        : null;
      const current = member ? getCurrentStaffRank(member) : null;
      const candidates = getRanksBelow(current ? current.index : null);
      return interaction.respond(filterRankAutocompleteChoices(candidates, focused.value));
    },
    async execute(interaction) {
      const user = interaction.options.getUser('member', true);
      const rankInput = interaction.options.getString('new_rank', true);
      const reason = interaction.options.getString('reason')?.trim() || 'Staff demotion';
      const member = await interaction.guild.members.fetch(user.id).catch(() => null);
      if (!member) return interaction.reply({ content: 'Member not found in this server.', ephemeral: true });

      const current = getCurrentStaffRank(member);
      if (!current) {
        return interaction.reply({
          content: `**${user.tag}** does not currently hold a staff rank on the ladder.`,
          ephemeral: true,
        });
      }

      const target = findStaffRankByInput(rankInput);
      if (!target) {
        return interaction.reply({ content: 'Select a valid staff rank from the list.', ephemeral: true });
      }
      if (target.index >= current.index) {
        return interaction.reply({
          content: `**${target.rank.name}** is not below **${user.tag}**'s current rank (**${current.rank.name}**). Use \`/promote\` to raise a rank.`,
          ephemeral: true,
        });
      }

      let result;
      try {
        result = await applyStaffRankChange(interaction.guild, member, target.rank, interaction.user, reason, 'demote');
      } catch (err) {
        return interaction.reply({ content: err.message, ephemeral: true });
      }

      await recordStaffAction(
        user,
        interaction.user,
        'demote',
        `Demoted from ${current.rank.name} to ${target.rank.name}: ${reason}`
      );

      await sendAuditLog(interaction.client, 'staffLogs', {
        title: 'Staff Demotion',
        subType: 'roster',
        fields: [
          { name: 'Member', value: `<@${user.id}> (${user.tag})`, inline: true },
          { name: 'Previous Rank', value: `<@&${current.rank.id}>`, inline: true },
          { name: 'New Rank', value: `<@&${target.rank.id}>`, inline: true },
          { name: 'Demoted By', value: interaction.user.tag, inline: true },
          { name: 'Reason', value: reason, inline: false },
        ],
        color: 0xd97706,
      });

      const config = getConfig();
      const serverName = config.settings?.serverName || interaction.guild.name;
      const lines = [
        `**Staff Member:** <@${user.id}>`,
        `**Punishment:** Demotion`,
        `**Previous Rank:** <@&${current.rank.id}>`,
        `**New Rank:** <@&${target.rank.id}>`,
        `**Team:** ${target.rank.teamName}`,
        `**Reason:** ${reason}`,
        `**Issued By:** <@${interaction.user.id}>`,
      ];

      const embed = new EmbedBuilder()
        .setAuthor({
          name: `${serverName} | Staff Demotion`,
          ...(interaction.guild.iconURL() ? { iconURL: interaction.guild.iconURL({ size: 128 }) } : {}),
        })
        .setTitle('Staff Demotion')
        .setDescription(lines.join('\n'))
        .setThumbnail(user.displayAvatarURL({ size: 128 }))
        .setColor(0xd97706)
        .setFooter({ text: 'Status: Active' })
        .setTimestamp();

      await sendMemberDm(user, interaction.guild, {
        title: 'Staff Demotion',
        description: `You have been demoted from **${current.rank.name}** to **${target.rank.name}**.`,
        fields: [
          { name: 'Previous Rank', value: current.rank.name, inline: true },
          { name: 'New Rank', value: target.rank.name, inline: true },
          { name: 'Issued By', value: interaction.user.tag, inline: true },
          { name: 'Reason', value: reason, inline: false },
        ],
        color: 0xd97706,
        category: 'infractions',
      });

      const infChId = config.settings?.infractions?.channelId || '';
      if (infChId) {
        const infCh =
          interaction.guild.channels.cache.get(infChId) ||
          (await interaction.guild.channels.fetch(infChId).catch(() => null));
        if (infCh && infCh.isTextBased()) {
          await infCh.send({ content: `<@${user.id}>`, embeds: [embed] });
          return interaction.reply({
            content: `Demoted **${user.tag}** from **${current.rank.name}** to **${target.rank.name}** and posted in <#${infCh.id}>.`,
            ephemeral: true,
          });
        }
      }

      return interaction.reply({ content: `<@${user.id}>`, embeds: [embed] });
    },
  },
  {
    category: 'Staff',
    defaultAccess: 'admin',
    data: new SlashCommandBuilder()
      .setName('retire')
      .setDescription('Retire a staff member: remove all staff roles and assign the Retired Staff role')
      .addUserOption((o) => o.setName('member').setDescription('Staff member to retire').setRequired(true))
      .addStringOption((o) => o.setName('reason').setDescription('Optional note or reason for retirement').setRequired(false)),
    async execute(interaction) {
      const user = interaction.options.getUser('member', true);
      const reason = interaction.options.getString('reason')?.trim() || '';
      const member = await interaction.guild.members.fetch(user.id).catch(() => null);
      if (!member) {
        return interaction.reply({ content: 'Member not found in this server.', ephemeral: true });
      }

      const config = getConfig();
      const botHighest = interaction.guild.members.me?.roles?.highest?.position ?? 0;
      const previousRank = getCurrentStaffRank(member);

      const configuredRetiredId = config.settings?.staff?.retiredRoleId || '';
      const retiredRole =
        (configuredRetiredId ? interaction.guild.roles.cache.get(configuredRetiredId) : null) ||
        interaction.guild.roles.cache.find((r) => /^retired\s*staff$/i.test(r.name.trim())) ||
        interaction.guild.roles.cache.find((r) => /retired.*staff/i.test(r.name));

      const candidateIds = new Set([
        ...collectRemovableStaffRoles(interaction.guild, member),
        ...STAFF_RANK_IDS,
        ...STAFF_TEAM_ROLE_IDS,
        STAFF_TEAM_ROLE_ID,
        '1559369209979478100',
        '1559369211413794816',
        config.settings?.roles?.staff,
        config.settings?.roles?.moderator,
        config.settings?.staff?.loaRoleId,
        config.settings?.tickets?.staffRoleId,
        ...(config.settings?.staff?.hierarchyRoleIds || []),
      ].filter(Boolean));

      if (retiredRole) candidateIds.delete(retiredRole.id);

      const rolesToRemove = [];
      const skippedHighRoles = [];
      for (const rId of candidateIds) {
        if (!member.roles.cache.has(rId)) continue;
        const role = interaction.guild.roles.cache.get(rId);
        if (!role || role.managed) continue;
        if (role.position >= botHighest) {
          skippedHighRoles.push(role.name);
          continue;
        }
        rolesToRemove.push(role.id);
      }

      const auditReason = `Retired by ${interaction.user.tag}${reason ? `: ${reason}` : ''}`;
      if (rolesToRemove.length) {
        try {
          await member.roles.remove(rolesToRemove, auditReason);
        } catch (err) {
          return interaction.reply({
            content: `Failed to remove staff roles: ${err.message}`,
            ephemeral: true,
          });
        }
      }

      let retiredRoleStatus = '';
      if (!retiredRole) {
        retiredRoleStatus = 'Not configured (set Retired Staff Role in the Admin Panel)';
      } else if (retiredRole.managed || retiredRole.position >= botHighest) {
        retiredRoleStatus = `Could not assign <@&${retiredRole.id}> (role is managed or above the bot's highest role)`;
      } else if (member.roles.cache.has(retiredRole.id)) {
        retiredRoleStatus = `<@&${retiredRole.id}> (already assigned)`;
      } else {
        try {
          await member.roles.add(retiredRole.id, auditReason);
          retiredRoleStatus = `<@&${retiredRole.id}>`;
        } catch (err) {
          retiredRoleStatus = `Failed to assign <@&${retiredRole.id}>: ${err.message}`;
        }
      }

      if (isDatabaseConnected()) {
        await query('DELETE FROM staff_activity WHERE user_id = $1', [user.id]).catch(() => {});
      }

      await syncMemberStaffNickname(interaction.guild, member, null, auditReason).catch(() => {});

      const recordDetail = [
        previousRank ? `Retired from ${previousRank.rank.name}` : 'Retired from staff',
        `(${rolesToRemove.length} staff role${rolesToRemove.length === 1 ? '' : 's'} removed)`,
        reason ? `: ${reason}` : '',
      ].join(' ').replace(/\s+:/, ':');

      await recordStaffAction(user, interaction.user, 'retire', recordDetail);

      await sendAuditLog(interaction.client, 'staffLogs', {
        title: 'Staff Retirement',
        subType: 'roster',
        fields: [
          { name: 'Member', value: `<@${user.id}> (${user.tag})`, inline: true },
          ...(previousRank ? [{ name: 'Previous Rank', value: `<@&${previousRank.rank.id}>`, inline: true }] : []),
          { name: 'Staff Roles Removed', value: String(rolesToRemove.length), inline: true },
          { name: 'Retired Role', value: retiredRoleStatus, inline: true },
          { name: 'Processed By', value: interaction.user.tag, inline: true },
          ...(reason ? [{ name: 'Reason', value: reason, inline: false }] : []),
        ],
        color: 0x64748b,
      });

      const serverName = config.settings?.serverName || interaction.guild.name;
      const lines = [
        `**Member:** <@${user.id}>`,
        ...(previousRank ? [`**Previous Rank:** <@&${previousRank.rank.id}>`] : []),
        `**Staff Roles Removed:** ${rolesToRemove.length}`,
        `**Retired Role:** ${retiredRoleStatus}`,
        ...(reason ? [`**Reason:** ${reason}`] : []),
        `**Processed By:** <@${interaction.user.id}>`,
      ];
      if (skippedHighRoles.length) {
        lines.push(`**Skipped (above bot role):** ${skippedHighRoles.join(', ')}`);
      }

      const embed = new EmbedBuilder()
        .setAuthor({
          name: `${serverName} | Staff Retirement`,
          ...(interaction.guild.iconURL() ? { iconURL: interaction.guild.iconURL({ size: 128 }) } : {}),
        })
        .setTitle('Staff Retirement')
        .setDescription(lines.join('\n'))
        .setThumbnail(user.displayAvatarURL({ size: 128 }))
        .setColor(0x64748b)
        .setTimestamp();

      return interaction.reply({ content: `<@${user.id}>`, embeds: [embed] });
    },
  },
  {
    category: 'Staff',
    defaultAccess: 'admin',
    data: new SlashCommandBuilder()
      .setName('nicknames')
      .setDescription('Check all staff nicknames and update their rank prefixes to match their current rank')
      .addBooleanOption((o) =>
        o
          .setName('dry_run')
          .setDescription('Preview nickname changes without applying them')
          .setRequired(false)
      ),
    async execute(interaction) {
      const dryRun = interaction.options.getBoolean('dry_run') || false;
      await interaction.deferReply({ ephemeral: true });
      await interaction.guild.members.fetch().catch(() => {});

      const updated = [];
      const skipped = [];
      let alreadyCorrect = 0;

      for (const member of interaction.guild.members.cache.values()) {
        if (member.user.bot) continue;
        const current = getCurrentStaffRank(member);
        if (!current) continue;

        const currentName = member.nickname || member.user.globalName || member.user.username;
        const nextNick = buildStaffNickname(currentName, current.rank.prefix);
        if (currentName.trim() === nextNick) {
          alreadyCorrect += 1;
          continue;
        }

        if (member.id === interaction.guild.ownerId || !member.manageable) {
          skipped.push(
            `<@${member.id}>: \`${nextNick}\` (${member.id === interaction.guild.ownerId ? 'Server owner' : 'Role above bot'})`
          );
          continue;
        }

        if (dryRun) {
          updated.push(`<@${member.id}>: \`${currentName}\` -> \`${nextNick}\``);
          continue;
        }

        try {
          await member.setNickname(nextNick, `/nicknames sync by ${interaction.user.tag}`);
          updated.push(`<@${member.id}>: \`${currentName}\` -> \`${nextNick}\``);
        } catch (err) {
          skipped.push(`<@${member.id}> (${err?.message || 'Permission error'})`);
        }
      }

      if (!dryRun && updated.length) {
        await sendAuditLog(interaction.client, 'staffLogs', {
          title: 'Staff Nicknames Synced',
          subType: 'roster',
          fields: [
            { name: 'Triggered By', value: interaction.user.tag, inline: true },
            { name: 'Updated', value: String(updated.length), inline: true },
            { name: 'Already Correct', value: String(alreadyCorrect), inline: true },
            { name: 'Skipped', value: String(skipped.length), inline: true },
          ],
          color: getBrandColorInt(),
        });
      }

      const sections = [
        `**${dryRun ? 'Would Update' : 'Updated'}:** ${updated.length} | **Already Correct:** ${alreadyCorrect} | **Skipped:** ${skipped.length}`,
      ];
      if (updated.length) {
        const preview = updated.slice(0, 20).join('\n');
        const extra = updated.length > 20 ? `\n...and ${updated.length - 20} more.` : '';
        sections.push(`\n**${dryRun ? 'Planned Changes' : 'Changes Applied'}**\n${preview}${extra}`);
      }
      if (skipped.length) {
        const skipPreview = skipped.slice(0, 10).join('\n');
        const extra = skipped.length > 10 ? `\n...and ${skipped.length - 10} more.` : '';
        sections.push(`\n**Skipped**\n${skipPreview}${extra}`);
      }

      const embed = new EmbedBuilder()
        .setTitle(dryRun ? 'Staff Nickname Sync (Preview)' : 'Staff Nickname Sync Complete')
        .setDescription(sections.join('\n').slice(0, 4000))
        .setColor(getBrandColorInt())
        .setTimestamp();

      return interaction.editReply({ embeds: [embed] });
    },
  },
  {
    category: 'Staff',
    defaultAccess: 'admin',
    data: new SlashCommandBuilder()
      .setName('role-ids')
      .setDescription('Privately display a copyable list of all server role names and IDs'),
    async execute(interaction) {
      await interaction.deferReply({ ephemeral: true });
      const roles = interaction.guild.roles.cache
        .filter((r) => r.id !== interaction.guild.id)
        .sort((a, b) => b.position - a.position);

      const lines = roles.map((r) => `${r.name}: ${r.id}`);
      const fullText = lines.join('\n') || 'No roles found.';

      const chunks = [];
      let current = '';
      for (const line of lines) {
        if (current.length + line.length + 1 > 1850) {
          chunks.push(current);
          current = line;
        } else {
          current = current ? `${current}\n${line}` : line;
        }
      }
      if (current) chunks.push(current);

      const attachment = new AttachmentBuilder(Buffer.from(fullText, 'utf8'), { name: 'role-ids.txt' });
      await interaction.editReply({
        content: `**Server Roles (${roles.size})**\n\`\`\`text\n${chunks[0] || 'No roles found.'}\n\`\`\``,
        files: chunks.length > 1 ? [attachment] : [],
      });

      for (let i = 1; i < chunks.length; i++) {
        await interaction.followUp({
          content: `\`\`\`text\n${chunks[i]}\n\`\`\``,
          ephemeral: true,
        });
      }
    },
  },
  {
    category: 'Staff',
    defaultAccess: 'admin',
    data: new SlashCommandBuilder()
      .setName('infract')
      .setDescription('Open the staff infraction form for one or more staff members')
      .addUserOption((o) => o.setName('member').setDescription('Staff member to infract').setRequired(true))
      .addUserOption((o) => o.setName('member2').setDescription('Optional 2nd staff member').setRequired(false))
      .addUserOption((o) => o.setName('member3').setDescription('Optional 3rd staff member').setRequired(false))
      .addUserOption((o) => o.setName('member4').setDescription('Optional 4th staff member').setRequired(false))
      .addUserOption((o) => o.setName('member5').setDescription('Optional 5th staff member').setRequired(false)),
    async execute(interaction) {
      if (!isDatabaseConnected()) return interaction.reply({ content: 'Database unavailable.', ephemeral: true });
      const infCfg = getConfig().settings?.infractions || {};
      if (infCfg.enabled === false) {
        return interaction.reply({ content: 'Staff infractions are currently disabled.', ephemeral: true });
      }

      const rawUsers = [
        interaction.options.getUser('member', true),
        interaction.options.getUser('member2', false),
        interaction.options.getUser('member3', false),
        interaction.options.getUser('member4', false),
        interaction.options.getUser('member5', false),
      ].filter(Boolean);

      const seenIds = new Set();
      const targets = [];
      for (const u of rawUsers) {
        if (seenIds.has(u.id)) continue;
        seenIds.add(u.id);
        targets.push({
          id: u.id,
          tag: u.tag,
          avatarUrl: u.displayAvatarURL({ size: 128 }),
        });
      }

      const primary = targets[0];
      const draft = createInfractionDraft({
        guildId: interaction.guildId,
        channelId: interaction.channelId,
        issuerId: interaction.user.id,
        issuerTag: interaction.user.tag,
        targetId: primary.id,
        targetTag: primary.tag,
        targetAvatarUrl: primary.avatarUrl,
        targets,
        stageOverride: 'auto',
        reason: '',
        duration: '',
        notes: '',
        proofUrl: null,
        proofFiles: [],
        proofNote: '',
      });

      const modalTitle =
        targets.length > 1
          ? `Infract ${targets.length} Staff Members`
          : `Infract ${rawUsers[0].username}`.slice(0, 45);

      const modal = buildInfractionModal({
        customId: `infract_draft_modal:${draft.id}`,
        title: modalTitle,
      });

      return interaction.showModal(modal);
    },
  },
  {
    category: 'Staff',
    defaultAccess: 'admin',
    data: new SlashCommandBuilder()
      .setName('activity-check')
      .setDescription('Start a timed activity check for a role with inactive viewer and mass-infract controls')
      .addRoleOption((o) => o.setName('role').setDescription('Role to run the activity check on').setRequired(true))
      .addStringOption((o) =>
        o.setName('duration').setDescription('Duration (default: 24h, e.g. 12h, 24h, 2d)').setRequired(false)
      )
      .addStringOption((o) => o.setName('note').setDescription('Optional note or instructions').setRequired(false)),
    async execute(interaction) {
      if (!isDatabaseConnected()) return interaction.reply({ content: 'Database unavailable.', ephemeral: true });

      const role = interaction.options.getRole('role', true);
      const durationRaw = interaction.options.getString('duration')?.trim() || '24h';
      const note = interaction.options.getString('note')?.trim() || '';
      const durationMs = parseDurationMs(durationRaw);
      if (!durationMs || durationMs < 60_000 || durationMs > 14 * 24 * 60 * 60 * 1000) {
        return interaction.reply({
          content: 'Invalid duration. Use a value between `1m` and `14d` (default `24h`).',
          ephemeral: true,
        });
      }

      await interaction.deferReply({ ephemeral: true });
      await interaction.guild.members.fetch().catch(() => {});

      const targetMembers = interaction.guild.members.cache.filter(
        (m) => !m.user.bot && m.roles.cache.has(role.id)
      );
      if (!targetMembers.size) {
        return interaction.editReply({ content: `No non-bot members currently hold <@&${role.id}>.` });
      }

      const targetIds = Array.from(targetMembers.keys());
      const endsAt = new Date(Date.now() + durationMs);

      const ins = await query(
        `INSERT INTO activity_checks
           (guild_id, channel_id, role_id, role_name, created_by, created_by_tag, note, target_member_ids, voted_member_ids, ends_at, status)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, '[]'::jsonb, $9, 'active')
         RETURNING *`,
        [
          interaction.guildId,
          interaction.channelId,
          role.id,
          role.name,
          interaction.user.id,
          interaction.user.tag,
          note || null,
          JSON.stringify(targetIds),
          endsAt,
        ]
      );
      const row = ins.rows[0];

      const sent = await interaction.channel.send({
        content: `<@&${role.id}>`,
        embeds: [buildActivityCheckEmbed(interaction.guild, row)],
        components: buildActivityCheckComponents(row),
        allowedMentions: { roles: [role.id] },
      });

      await query('UPDATE activity_checks SET message_id = $1 WHERE id = $2', [sent.id, row.id]).catch(() => {});

      await sendAuditLog(interaction.client, 'staffLogs', {
        title: `Activity Check #${row.id} Started`,
        subType: 'roster',
        fields: [
          { name: 'Role', value: `<@&${role.id}> (${targetIds.length} members)`, inline: true },
          { name: 'Duration', value: formatDuration(durationMs), inline: true },
          { name: 'Started By', value: interaction.user.tag, inline: true },
          ...(note ? [{ name: 'Note', value: note, inline: false }] : []),
        ],
        color: getBrandColorInt(),
      });

      return interaction.editReply({
        content: `Started **Activity Check #${row.id}** for <@&${role.id}> (**${targetIds.length}** members, ends <t:${Math.floor(endsAt.getTime() / 1000)}:R>).`,
      });
    },
  },
  {
    category: 'Staff',
    defaultAccess: 'staff',
    data: new SlashCommandBuilder()
      .setName('history')
      .setDescription('View paginated staff infraction history or inspect a specific case')
      .addUserOption((o) => o.setName('member').setDescription('Staff member to inspect').setRequired(false))
      .addStringOption((o) =>
        o
          .setName('case')
          .setDescription('Search by Case ID, username, infraction type, or date')
          .setAutocomplete(true)
          .setRequired(false)
      ),
    async autocomplete(interaction) {
      const focused = interaction.options.getFocused(true);
      if (focused.name !== 'case') return interaction.respond([]);
      const memberOpt = interaction.options.get('member')?.value || null;
      const choices = await searchInfractionsForAutocomplete({
        queryText: focused.value,
        userId: memberOpt,
        activeOnly: false,
        limit: 25,
      });
      return interaction.respond(choices);
    },
    async execute(interaction) {
      if (!isDatabaseConnected()) return interaction.reply({ content: 'Database unavailable.', ephemeral: true });
      const infCfg = getConfig().settings?.infractions || {};
      const caseInput = interaction.options.getString('case');

      if (caseInput) {
        const row = await findInfractionByIdentifier(caseInput);
        if (!row) return interaction.reply({ content: `Infraction \`${caseInput}\` not found.`, ephemeral: true });

        const counts = await getActiveInfractionCounts(row.user_id);
        const label = formatStageLabel(row.stage, row.stage_number, infCfg, row.duration);
        const targetUser = await interaction.client.users.fetch(row.user_id).catch(() => null);
        const status = !row.active && (!row.status || row.status === 'active') ? 'ended' : row.status || (row.active ? 'active' : 'ended');

        const embed = buildInfractionEmbed(interaction.guild, {
          caseId: getRowCaseCode(row),
          targetId: row.user_id,
          targetTag: row.user_tag,
          targetAvatarUrl: targetUser?.displayAvatarURL?.({ size: 128 }) || null,
          issuerId: row.issuer_id,
          issuerTag: row.issuer_tag,
          approvedBy: row.approved_by || null,
          label,
          color: getStageColor(row.stage),
          status,
          reason: row.reason,
          duration: row.duration,
          customMessage: row.custom_message,
          notes: row.notes,
          proofUrl: row.proof_url,
          proofNote: row.proof_note,
          counts,
          revokedBy: row.revoked_by,
          revokeReason: row.revoke_reason,
          createdAt: row.created_at,
        });

        const components = buildInfractionActionButtons(row.id, status);
        return interaction.reply({ embeds: [embed], components });
      }

      const user = interaction.options.getUser('member') || interaction.user;
      const payload = await buildHistoryPagePayload(interaction.guild, user, 0);
      return interaction.reply(payload);
    },
  },
  {
    category: 'Staff',
    defaultAccess: 'admin',
    data: new SlashCommandBuilder()
      .setName('infract-clear')
      .setDescription('Revoke a specific staff infraction or clear all active infractions for a member')
      .addUserOption((o) => o.setName('member').setDescription('Staff member').setRequired(true))
      .addStringOption((o) =>
        o
          .setName('case')
          .setDescription('Optional case to revoke (search by Case ID, name, type, or date; omit to clear all)')
          .setAutocomplete(true)
          .setRequired(false)
      ),
    async autocomplete(interaction) {
      const focused = interaction.options.getFocused(true);
      if (focused.name !== 'case') return interaction.respond([]);
      const memberOpt = interaction.options.get('member')?.value || null;
      const choices = await searchInfractionsForAutocomplete({
        queryText: focused.value,
        userId: memberOpt,
        activeOnly: true,
        fallbackToAll: true,
        limit: 25,
      });
      return interaction.respond(choices);
    },
    async execute(interaction) {
      if (!isDatabaseConnected()) return interaction.reply({ content: 'Database unavailable.', ephemeral: true });
      const user = interaction.options.getUser('member', true);
      const caseInput = interaction.options.getString('case');

      if (caseInput) {
        const row = await findInfractionByIdentifier(caseInput);
        if (!row) return interaction.reply({ content: `Infraction \`${caseInput}\` not found.`, ephemeral: true });
        try {
          const result = await revokeInfractionById(interaction.guild, row.id, interaction.user, 'Cleared via /infract-clear');
          return interaction.reply({
            content: `Revoked infraction **${getRowCaseCode(row)}** for **${user.tag}**.${result.restoredCount ? ` Restored ${result.restoredCount} role(s).` : ''}`,
            ephemeral: true,
          });
        } catch (err) {
          return interaction.reply({ content: err.message, ephemeral: true });
        }
      }
      await query(
        `UPDATE staff_infractions SET active = FALSE, status = 'revoked', revoked_by = $1, revoke_reason = 'Bulk cleared via /infract-clear', revoked_at = NOW(), updated_at = NOW()
         WHERE user_id = $2 AND active = TRUE`,
        [interaction.user.tag, user.id]
      );
      return interaction.reply({ content: `Revoked all active infractions for **${user.tag}**.`, ephemeral: true });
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

      const removed = await removeStaffRoles(interaction.guild, member, `Staff removal by ${interaction.user.tag}: ${reason}`);
      await syncMemberStaffNickname(interaction.guild, member, null, `Staff removal by ${interaction.user.tag}`).catch(() => {});
      if (isDatabaseConnected()) {
        await query('DELETE FROM staff_activity WHERE user_id = $1', [user.id]).catch(() => {});
      }

      await recordStaffAction(user, interaction.user, 'remove', reason);
      await sendAuditLog(interaction.client, 'staffLogs', {
        title: 'Staff Removed',
        subType: 'roster',
        fields: [
          { name: 'Member', value: `${user.tag} (${user.id})`, inline: true },
          { name: 'Roles Removed', value: String(removed.length), inline: true },
          { name: 'By', value: interaction.user.tag, inline: true },
          { name: 'Reason', value: reason, inline: false },
        ],
        color: 0xb91c1c,
      });

      return interaction.reply({
        content: `Removed **${removed.length}** staff role(s) from **${user.tag}**.`,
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
      .setDescription('Submit a leave of absence request (or create one for another staff member)')
      .addStringOption((o) => o.setName('duration').setDescription('Expected length (e.g. 5d, 2w, or until May 10)').setRequired(true))
      .addStringOption((o) => o.setName('reason').setDescription('Reason for leave').setRequired(true))
      .addUserOption((o) => o.setName('member').setDescription('Optional staff member to place on LOA (LOA Approver+ only)').setRequired(false)),
    async execute(interaction) {
      if (!isDatabaseConnected()) return interaction.reply({ content: 'Database unavailable.', ephemeral: true });
      const duration = interaction.options.getString('duration', true).trim();
      const reason = interaction.options.getString('reason', true).trim();
      const requestedTarget = interaction.options.getUser('member');

      const config = getConfig();
      const staffCfg = config.settings?.staff || {};
      const loaRoleId = staffCfg.loaRoleId || '';
      const loaApproverMinRoleId = staffCfg.loaApproverMinRoleId || '';
      const loaChannelId = config.settings?.channels?.loaChannel || '';
      const loaApprovalsChannelId = staffCfg.loaApprovalsChannelId || loaChannelId;

      const isApprover =
        isBotAdmin(interaction.member, interaction.guild) ||
        Boolean(loaApproverMinRoleId && hasRoleOrAbove(interaction.member, loaApproverMinRoleId));

      const isForOther = Boolean(requestedTarget && requestedTarget.id !== interaction.user.id);
      if (isForOther && !isApprover) {
        return interaction.reply({
          content: 'Only LOA Approvers and Bot Admins can create an LOA for another user.',
          ephemeral: true,
        });
      }

      const targetUser = requestedTarget || interaction.user;
      const targetMember =
        targetUser.id === interaction.user.id
          ? interaction.member
          : await interaction.guild.members.fetch(targetUser.id).catch(() => null);
      if (!targetMember) {
        return interaction.reply({ content: 'Target member not found in this server.', ephemeral: true });
      }

      const durationMs = parseDurationMs(duration);
      const endsAt = durationMs ? new Date(Date.now() + durationMs) : null;

      await recordStaffAction(targetUser, interaction.user, 'loa', `Duration: ${duration} | Reason: ${reason}`);

      if (isApprover) {
        const approverLabel = isForOther ? interaction.user.tag : 'System';
        const inserted = await query(
          `INSERT INTO staff_loas (user_id, user_tag, duration, reason, status, ends_at, reviewed_by, reviewed_at)
           VALUES ($1, $2, $3, $4, 'approved', $5, $6, NOW()) RETURNING id`,
          [targetUser.id, targetUser.tag, duration, reason, endsAt, approverLabel]
        );
        const loaId = inserted.rows[0].id;

        if (loaRoleId && interaction.guild.roles.cache.has(loaRoleId)) {
          await targetMember.roles.add(loaRoleId, `LOA #${loaId} approved`).catch(() => {});
        }

        const embed = new EmbedBuilder()
          .setTitle(`Leave of Absence Approved (#${loaId})`)
          .setColor(0x10b981)
          .addFields(
            { name: 'Staff Member', value: `<@${targetUser.id}> (${targetUser.tag})`, inline: true },
            { name: 'Duration', value: duration, inline: true },
            { name: 'Approved By', value: approverLabel, inline: true },
            { name: 'Reason', value: reason, inline: false }
          )
          .setTimestamp();
        if (endsAt) {
          embed.addFields({ name: 'Ends', value: `<t:${Math.floor(endsAt.getTime() / 1000)}:F>`, inline: true });
        }

        const endRow = new ActionRowBuilder().addComponents(
          new ButtonBuilder().setCustomId(`loa_end:${loaId}`).setLabel('End LOA').setStyle(ButtonStyle.Secondary)
        );

        if (isForOther) {
          await sendMemberDm(targetUser, interaction.guild, {
            title: `Leave of Absence Created (#${loaId})`,
            description: `An approved Leave of Absence (${duration}) has been created for you by **${interaction.user.tag}**.`,
            fields: [{ name: 'Reason', value: reason, inline: false }],
            color: 0x10b981,
            category: 'loas',
          });
        }

        const targetCh = loaChannelId
          ? interaction.guild.channels.cache.get(loaChannelId) || (await interaction.guild.channels.fetch(loaChannelId).catch(() => null))
          : null;
        if (targetCh && targetCh.isTextBased()) {
          const sent = await targetCh.send({ embeds: [embed], components: [endRow] });
          await query('UPDATE staff_loas SET channel_id = $1, message_id = $2 WHERE id = $3', [targetCh.id, sent.id, loaId]).catch(() => {});
          return interaction.reply({
            content: `LOA #${loaId} for **${targetUser.tag}** approved by ${approverLabel} and posted in <#${targetCh.id}>.`,
            ephemeral: true,
          });
        }
        return interaction.reply({ embeds: [embed], components: [endRow] });
      }

      // Lower rank -> submit for approval.
      const inserted = await query(
        `INSERT INTO staff_loas (user_id, user_tag, duration, reason, status, ends_at)
         VALUES ($1, $2, $3, $4, 'pending', $5) RETURNING id`,
        [interaction.user.id, interaction.user.tag, duration, reason, endsAt]
      );
      const loaId = inserted.rows[0].id;

      const embed = new EmbedBuilder()
        .setTitle(`Leave of Absence Request (#${loaId})`)
        .setColor(getBrandColorInt())
        .addFields(
          { name: 'Staff Member', value: `<@${interaction.user.id}> (${interaction.user.tag})`, inline: true },
          { name: 'Duration', value: duration, inline: true },
          { name: 'Status', value: 'Pending Approval', inline: true },
          { name: 'Reason', value: reason, inline: false }
        )
        .setTimestamp();
      if (endsAt) {
        embed.addFields({ name: 'Auto-Ends At', value: `<t:${Math.floor(endsAt.getTime() / 1000)}:F>`, inline: true });
      }

      const row = new ActionRowBuilder().addComponents(
        new ButtonBuilder().setCustomId(`loa_approve:${loaId}`).setLabel('Approve LOA').setStyle(ButtonStyle.Success),
        new ButtonBuilder().setCustomId(`loa_deny:${loaId}`).setLabel('Deny LOA').setStyle(ButtonStyle.Danger)
      );

      const approvalCh = loaApprovalsChannelId
        ? interaction.guild.channels.cache.get(loaApprovalsChannelId) ||
          (await interaction.guild.channels.fetch(loaApprovalsChannelId).catch(() => null))
        : null;

      if (!approvalCh || !approvalCh.isTextBased()) {
        return interaction.reply({
          content: 'LOA Approvals / Notices channel is not configured yet. Ask an admin to set it in the Admin Panel.',
          ephemeral: true,
        });
      }

      const ping = loaApproverMinRoleId ? `<@&${loaApproverMinRoleId}> ` : '';
      const sent = await approvalCh.send({ content: `${ping}New LOA request from <@${interaction.user.id}>`, embeds: [embed], components: [row] });
      await query('UPDATE staff_loas SET channel_id = $1, message_id = $2 WHERE id = $3', [approvalCh.id, sent.id, loaId]).catch(() => {});

      return interaction.reply({
        content: `Your LOA request (**#${loaId}**) has been submitted for approval.`,
        ephemeral: true,
      });
    },
  },
];
