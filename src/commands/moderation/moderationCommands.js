import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  ChannelType,
  EmbedBuilder,
  PermissionFlagsBits,
  SlashCommandBuilder,
} from 'discord.js';
import { APP_CONFIG } from '../../config.js';
import { isDatabaseConnected, query } from '../../db.js';
import { getBrandColorInt, sendAuditLog } from '../../utils/auditLog.js';
import { sendMemberDm } from '../../utils/dmNotice.js';
import { formatDuration, parseDurationMs } from '../../utils/duration.js';
import {
  buildDraftPreviewPayload,
  createInfractionDraft,
  findSimilarStaffWarning,
  isStaffMemberForWarn,
} from '../../utils/infractionHelper.js';

async function createModCase({ user, moderator, action, reason, durationMs = null }) {
  if (!isDatabaseConnected()) return { id: 0 };
  const expiresAt = durationMs ? new Date(Date.now() + durationMs) : null;
  const res = await query(
    `INSERT INTO mod_cases (user_id, user_tag, mod_id, mod_tag, action, reason, duration_ms, expires_at, active)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, TRUE) RETURNING id`,
    [
      user.id,
      user.tag || user.username || user.id,
      moderator.id,
      moderator.tag || moderator.username,
      action,
      reason,
      durationMs,
      expiresAt,
    ]
  );
  return res.rows[0];
}

function canModerateTarget(interaction, targetMember) {
  if (!targetMember) return { ok: true };
  if (targetMember.id === interaction.user.id) return { ok: false, reason: 'You cannot moderate yourself.' };
  if (targetMember.id === interaction.guild.ownerId) return { ok: false, reason: 'You cannot moderate the server owner.' };
  if (
    interaction.user.id !== interaction.guild.ownerId &&
    targetMember.roles.highest.position >= interaction.member.roles.highest.position
  ) {
    return { ok: false, reason: 'Target holds an equal or higher role than you.' };
  }
  return { ok: true };
}

export const commands = [
  {
    category: 'Moderation',
    defaultAccess: 'mod',
    data: new SlashCommandBuilder()
      .setName('warn')
      .setDescription('Issue a formal warning to a member')
      .addUserOption((o) => o.setName('member').setDescription('Member to warn').setRequired(true))
      .addStringOption((o) => o.setName('reason').setDescription('Reason for warning').setRequired(true)),
    async execute(interaction) {
      const user = interaction.options.getUser('member', true);
      const reason = interaction.options.getString('reason', true);
      const member = await interaction.guild.members.fetch(user.id).catch(() => null);
      const check = canModerateTarget(interaction, member);
      if (!check.ok) return interaction.reply({ content: check.reason, ephemeral: true });

      if (member && isStaffMemberForWarn(member, interaction.guild)) {
        const matched = await findSimilarStaffWarning(user.id, reason);
        if (matched) {
          const draft = createInfractionDraft({
            guildId: interaction.guildId,
            channelId: interaction.channelId,
            issuerId: interaction.user.id,
            issuerTag: interaction.user.tag,
            targetId: user.id,
            targetTag: user.tag,
            targetAvatarUrl: user.displayAvatarURL({ size: 128 }),
            targets: [{ id: user.id, tag: user.tag, avatarUrl: user.displayAvatarURL({ size: 128 }) }],
            stageOverride: 'strike',
            reason,
            duration: '',
            notes: `Auto-escalated from repeat warning (matched ${matched.label}: "${matched.reason.slice(0, 120)}")`,
            proofUrl: null,
            proofFiles: [],
            proofNote: '',
          });
          const payload = await buildDraftPreviewPayload(interaction.guild, interaction.member, draft);
          return interaction.reply({
            content: `Repeat staff warning detected (matches ${matched.label}). Escalated to a **Strike** infraction draft:`,
            ...payload,
            ephemeral: true,
          });
        }
      }

      const modCase = await createModCase({ user, moderator: interaction.user, action: 'warn', reason });
      await sendMemberDm(user, interaction.guild, {
        title: 'Warning Issued',
        description: 'You have received a warning. Please review the server rules to avoid further action.',
        fields: [
          { name: 'Case ID', value: `#${modCase.id}`, inline: true },
          { name: 'Reason', value: reason, inline: false },
        ],
        color: 0xd97706,
        category: 'moderation',
      });

      await sendAuditLog(interaction.client, 'modLogs', {
        title: `Case #${modCase.id} | Warning`,
        fields: [
          { name: 'Member', value: `${user.tag} (${user.id})`, inline: true },
          { name: 'Moderator', value: interaction.user.tag, inline: true },
          { name: 'Reason', value: reason, inline: false },
        ],
        color: 0xd97706,
      });

      return interaction.reply(`Warned **${user.tag}** (Case #${modCase.id}). Reason: ${reason}`);
    },
  },
  {
    category: 'Moderation',
    defaultAccess: 'staff',
    data: new SlashCommandBuilder()
      .setName('warnings')
      .setDescription('List warnings for a member')
      .addUserOption((o) => o.setName('member').setDescription('Member to check').setRequired(true)),
    async execute(interaction) {
      const user = interaction.options.getUser('member', true);
      if (!isDatabaseConnected()) return interaction.reply({ content: 'Database unavailable.', ephemeral: true });

      const res = await query(
        `SELECT id, mod_tag, reason, created_at FROM mod_cases
         WHERE user_id = $1 AND action = 'warn' ORDER BY id DESC LIMIT 15`,
        [user.id]
      );

      const lines = res.rows.map(
        (r) => `**#${r.id}** (<t:${Math.floor(new Date(r.created_at).getTime() / 1000)}:d>) by ${r.mod_tag}: ${r.reason}`
      );
      const embed = new EmbedBuilder()
        .setTitle(`Warnings for ${user.tag}`)
        .setDescription(lines.join('\n') || 'No warnings on record.')
        .setColor(getBrandColorInt());
      return interaction.reply({ embeds: [embed] });
    },
  },
  {
    category: 'Moderation',
    defaultAccess: 'mod',
    data: new SlashCommandBuilder()
      .setName('timeout')
      .setDescription('Timeout a member for a set duration')
      .addUserOption((o) => o.setName('member').setDescription('Member to timeout').setRequired(true))
      .addStringOption((o) => o.setName('duration').setDescription('Duration like 10m, 1h, 1d').setRequired(true))
      .addStringOption((o) => o.setName('reason').setDescription('Reason for timeout').setRequired(false)),
    async execute(interaction) {
      const user = interaction.options.getUser('member', true);
      const durRaw = interaction.options.getString('duration', true);
      const reason = interaction.options.getString('reason') || 'No reason provided';
      const ms = parseDurationMs(durRaw);
      if (!ms || ms > 28 * 24 * 60 * 60 * 1000) {
        return interaction.reply({ content: 'Provide a valid duration up to 28d (example: 15m, 2h, 1d).', ephemeral: true });
      }

      const member = await interaction.guild.members.fetch(user.id).catch(() => null);
      if (!member) return interaction.reply({ content: 'Member not found in this server.', ephemeral: true });
      const check = canModerateTarget(interaction, member);
      if (!check.ok) return interaction.reply({ content: check.reason, ephemeral: true });

      await member.timeout(ms, reason);
      const modCase = await createModCase({ user, moderator: interaction.user, action: 'timeout', reason, durationMs: ms });
      await sendMemberDm(user, interaction.guild, {
        title: 'Timeout Issued',
        description: 'You have been temporarily timed out from chatting and voice channels.',
        fields: [
          { name: 'Case ID', value: `#${modCase.id}`, inline: true },
          { name: 'Duration', value: formatDuration(ms), inline: true },
          { name: 'Reason', value: reason, inline: false },
        ],
        color: 0xd97706,
        category: 'moderation',
      });

      await sendAuditLog(interaction.client, 'modLogs', {
        title: `Case #${modCase.id} | Timeout (${formatDuration(ms)})`,
        fields: [
          { name: 'Member', value: `${user.tag} (${user.id})`, inline: true },
          { name: 'Moderator', value: interaction.user.tag, inline: true },
          { name: 'Reason', value: reason, inline: false },
        ],
        color: 0xd97706,
      });

      return interaction.reply(`Timed out **${user.tag}** for ${formatDuration(ms)} (Case #${modCase.id}).`);
    },
  },
  {
    category: 'Moderation',
    defaultAccess: 'mod',
    data: new SlashCommandBuilder()
      .setName('untimeout')
      .setDescription('Remove an active timeout from a member')
      .addUserOption((o) => o.setName('member').setDescription('Member to untimeout').setRequired(true))
      .addStringOption((o) => o.setName('reason').setDescription('Reason').setRequired(false)),
    async execute(interaction) {
      const user = interaction.options.getUser('member', true);
      const reason = interaction.options.getString('reason') || 'Timeout removed';
      const member = await interaction.guild.members.fetch(user.id).catch(() => null);
      if (!member) return interaction.reply({ content: 'Member not found.', ephemeral: true });

      await member.timeout(null, reason);
      const modCase = await createModCase({ user, moderator: interaction.user, action: 'untimeout', reason });
      await sendAuditLog(interaction.client, 'modLogs', {
        title: `Case #${modCase.id} | Timeout Removed`,
        fields: [
          { name: 'Member', value: `${user.tag} (${user.id})`, inline: true },
          { name: 'Moderator', value: interaction.user.tag, inline: true },
          { name: 'Reason', value: reason, inline: false },
        ],
        color: 0x10b981,
      });
      return interaction.reply(`Removed timeout for **${user.tag}** (Case #${modCase.id}).`);
    },
  },
  {
    category: 'Moderation',
    defaultAccess: 'mod',
    data: new SlashCommandBuilder()
      .setName('kick')
      .setDescription('Kick a member from the server')
      .addUserOption((o) => o.setName('member').setDescription('Member to kick').setRequired(true))
      .addStringOption((o) => o.setName('reason').setDescription('Reason for kick').setRequired(false)),
    async execute(interaction) {
      const user = interaction.options.getUser('member', true);
      const reason = interaction.options.getString('reason') || 'No reason provided';
      const member = await interaction.guild.members.fetch(user.id).catch(() => null);
      if (!member) return interaction.reply({ content: 'Member not found.', ephemeral: true });
      const check = canModerateTarget(interaction, member);
      if (!check.ok) return interaction.reply({ content: check.reason, ephemeral: true });

      await sendMemberDm(user, interaction.guild, {
        title: 'Removed From Server (Kick)',
        description: 'You have been kicked from the server.',
        fields: [{ name: 'Reason', value: reason, inline: false }],
        color: 0xb91c1c,
        category: 'moderation',
      });
      await member.kick(reason);
      const modCase = await createModCase({ user, moderator: interaction.user, action: 'kick', reason });

      await sendAuditLog(interaction.client, 'modLogs', {
        title: `Case #${modCase.id} | Kick`,
        fields: [
          { name: 'Member', value: `${user.tag} (${user.id})`, inline: true },
          { name: 'Moderator', value: interaction.user.tag, inline: true },
          { name: 'Reason', value: reason, inline: false },
        ],
        color: 0xb91c1c,
      });

      return interaction.reply(`Kicked **${user.tag}** (Case #${modCase.id}).`);
    },
  },
  {
    category: 'Moderation',
    defaultAccess: 'mod',
    data: new SlashCommandBuilder()
      .setName('ban')
      .setDescription('Ban a member permanently or temporarily')
      .addUserOption((o) => o.setName('member').setDescription('Member to ban').setRequired(true))
      .addStringOption((o) => o.setName('reason').setDescription('Reason for ban').setRequired(false))
      .addStringOption((o) => o.setName('duration').setDescription('Optional temp ban duration (e.g. 7d)').setRequired(false)),
    async execute(interaction) {
      const user = interaction.options.getUser('member', true);
      const reason = interaction.options.getString('reason') || 'No reason provided';
      const durRaw = interaction.options.getString('duration');
      const durationMs = durRaw ? parseDurationMs(durRaw) : null;
      if (durRaw && !durationMs) {
        return interaction.reply({ content: 'Invalid duration format. Use values like 1d, 7d, 12h.', ephemeral: true });
      }

      const member = await interaction.guild.members.fetch(user.id).catch(() => null);
      const check = canModerateTarget(interaction, member);
      if (!check.ok) return interaction.reply({ content: check.reason, ephemeral: true });

      const appealBase = (APP_CONFIG.adminPagesUrls?.[0] || 'https://colorado-utilities.pages.dev').replace(/\/+$/, '');
      const appealUrl = `${appealBase}/appeal`;

      await sendMemberDm(user, interaction.guild, {
        title: durationMs ? 'Temporary Ban Issued' : 'Permanent Ban Issued',
        description: `You have been banned from the server.\n\nIf you believe this ban was unfair or would like to appeal, submit a ban appeal here:\n${appealUrl}`,
        fields: [
          ...(durationMs ? [{ name: 'Duration', value: formatDuration(durationMs), inline: true }] : []),
          { name: 'Reason', value: reason, inline: false },
          { name: 'Ban Appeal Portal', value: `[Submit Ban Appeal](${appealUrl})`, inline: false },
        ],
        color: 0xb91c1c,
        category: 'moderation',
      });
      await interaction.guild.members.ban(user.id, { reason });
      const modCase = await createModCase({ user, moderator: interaction.user, action: 'ban', reason, durationMs });

      await sendAuditLog(interaction.client, 'modLogs', {
        title: `Case #${modCase.id} | Ban${durationMs ? ` (${formatDuration(durationMs)})` : ''}`,
        fields: [
          { name: 'Member', value: `${user.tag} (${user.id})`, inline: true },
          { name: 'Moderator', value: interaction.user.tag, inline: true },
          { name: 'Reason', value: reason, inline: false },
        ],
        color: 0xb91c1c,
      });

      return interaction.reply(
        `Banned **${user.tag}**${durationMs ? ` for ${formatDuration(durationMs)}` : ''} (Case #${modCase.id}).`
      );
    },
  },
  {
    category: 'Moderation',
    defaultAccess: 'mod',
    data: new SlashCommandBuilder()
      .setName('unban')
      .setDescription('Unban a user by Discord ID')
      .addStringOption((o) => o.setName('userid').setDescription('Discord User ID to unban').setRequired(true))
      .addStringOption((o) => o.setName('reason').setDescription('Reason for unban').setRequired(false)),
    async execute(interaction) {
      const userId = interaction.options.getString('userid', true).trim();
      const reason = interaction.options.getString('reason') || 'Unbanned by moderator';
      await interaction.guild.members.unban(userId, reason);
      const modCase = await createModCase({
        user: { id: userId, tag: userId },
        moderator: interaction.user,
        action: 'unban',
        reason,
      });
      await sendAuditLog(interaction.client, 'modLogs', {
        title: `Case #${modCase.id} | Unban`,
        fields: [
          { name: 'User ID', value: userId, inline: true },
          { name: 'Moderator', value: interaction.user.tag, inline: true },
          { name: 'Reason', value: reason, inline: false },
        ],
        color: 0x10b981,
      });
      return interaction.reply(`Unbanned \`${userId}\` (Case #${modCase.id}).`);
    },
  },
  {
    category: 'Moderation',
    defaultAccess: 'mod',
    data: new SlashCommandBuilder()
      .setName('purge')
      .setDescription('Bulk-delete recent messages in this channel')
      .addIntegerOption((o) =>
        o.setName('amount').setDescription('Number of messages to delete (1-100)').setMinValue(1).setMaxValue(100).setRequired(true)
      ),
    async execute(interaction) {
      const amount = interaction.options.getInteger('amount', true);
      const deleted = await interaction.channel.bulkDelete(amount, true);
      await sendAuditLog(interaction.client, 'modLogs', {
        title: 'Channel Purge',
        fields: [
          { name: 'Moderator', value: interaction.user.tag, inline: true },
          { name: 'Channel', value: `<#${interaction.channelId}>`, inline: true },
          { name: 'Deleted', value: String(deleted.size), inline: true },
        ],
      });
      return interaction.reply({ content: `Deleted ${deleted.size} message(s).`, ephemeral: true });
    },
  },
  {
    category: 'Moderation',
    defaultAccess: 'mod',
    data: new SlashCommandBuilder()
      .setName('slowmode')
      .setDescription('Set slowmode delay in seconds for this channel')
      .addIntegerOption((o) =>
        o.setName('seconds').setDescription('Delay in seconds (0 to disable)').setMinValue(0).setMaxValue(21600).setRequired(true)
      ),
    async execute(interaction) {
      const seconds = interaction.options.getInteger('seconds', true);
      await interaction.channel.setRateLimitPerUser(seconds);
      return interaction.reply(seconds === 0 ? 'Slowmode disabled in this channel.' : `Slowmode set to ${seconds} second(s).`);
    },
  },
  {
    category: 'Moderation',
    defaultAccess: 'mod',
    data: new SlashCommandBuilder()
      .setName('lock')
      .setDescription('Lock this channel so members cannot send messages')
      .addStringOption((o) => o.setName('reason').setDescription('Optional reason').setRequired(false)),
    async execute(interaction) {
      const reason = interaction.options.getString('reason') || 'Channel locked by staff';
      await interaction.channel.permissionOverwrites.edit(interaction.guild.roles.everyone, {
        [PermissionFlagsBits.SendMessages]: false,
      });
      return interaction.reply(`Channel locked. Reason: ${reason}`);
    },
  },
  {
    category: 'Moderation',
    defaultAccess: 'mod',
    data: new SlashCommandBuilder()
      .setName('unlock')
      .setDescription('Unlock this channel so members can send messages again'),
    async execute(interaction) {
      await interaction.channel.permissionOverwrites.edit(interaction.guild.roles.everyone, {
        [PermissionFlagsBits.SendMessages]: null,
      });
      return interaction.reply('Channel unlocked.');
    },
  },
  {
    category: 'Moderation',
    defaultAccess: 'admin',
    data: new SlashCommandBuilder()
      .setName('nuke')
      .setDescription('Clone a channel with all settings and permissions, then delete the old one to wipe it')
      .addChannelOption((o) =>
        o
          .setName('channel')
          .setDescription('Channel to wipe (defaults to current channel)')
          .addChannelTypes(
            ChannelType.GuildText,
            ChannelType.GuildAnnouncement,
            ChannelType.GuildForum,
            ChannelType.GuildVoice,
            ChannelType.GuildStageVoice
          )
          .setRequired(false)
      )
      .addStringOption((o) => o.setName('reason').setDescription('Optional reason for wiping this channel').setRequired(false)),
    async execute(interaction) {
      const target = interaction.options.getChannel('channel') || interaction.channel;
      const reason = interaction.options.getString('reason') || 'Channel wiped via /nuke';

      if (!target || typeof target.clone !== 'function' || target.isThread?.()) {
        return interaction.reply({ content: 'This channel type cannot be nuked.', ephemeral: true });
      }

      const nonce = `${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
      const confirmId = `nuke_confirm:${nonce}`;
      const cancelId = `nuke_cancel:${nonce}`;

      const row = new ActionRowBuilder().addComponents(
        new ButtonBuilder().setCustomId(confirmId).setLabel('Confirm Nuke').setStyle(ButtonStyle.Danger),
        new ButtonBuilder().setCustomId(cancelId).setLabel('Cancel').setStyle(ButtonStyle.Secondary)
      );

      const promptMsg = await interaction.reply({
        content: `Are you sure you want to wipe <#${target.id}>? This will clone its name, category, roles, permissions, topic, and slowmode, then permanently delete the old channel and all its messages.`,
        components: [row],
        ephemeral: true,
        fetchReply: true,
      });

      let btn;
      try {
        btn = await promptMsg.awaitMessageComponent({
          filter: (i) => i.user.id === interaction.user.id && (i.customId === confirmId || i.customId === cancelId),
          time: 30_000,
        });
      } catch {
        await interaction.editReply({ content: 'Nuke cancelled (timed out).', components: [] }).catch(() => {});
        return;
      }

      if (btn.customId === cancelId) {
        return btn.update({ content: 'Nuke cancelled.', components: [] });
      }

      await btn.update({ content: `Wiping **#${target.name}**...`, components: [] }).catch(() => {});

      const originalPosition = target.rawPosition;
      const originalName = target.name;
      const originalId = target.id;
      const isSameChannel = originalId === interaction.channelId;

      const cloned = await target.clone({
        reason: `Nuked by ${interaction.user.tag}: ${reason}`,
      });
      await cloned.setPosition(originalPosition).catch(() => {});
      await target.delete(`Nuked by ${interaction.user.tag}: ${reason}`);

      if (cloned.isTextBased()) {
        const embed = new EmbedBuilder()
          .setTitle('Channel Nuked')
          .setDescription(`This channel was wiped by <@${interaction.user.id}>.`)
          .setColor(getBrandColorInt())
          .setTimestamp();
        if (interaction.options.getString('reason')) {
          embed.addFields({ name: 'Reason', value: reason });
        }
        await cloned.send({ embeds: [embed] }).catch(() => {});
      }

      await sendAuditLog(interaction.client, 'modLogs', {
        title: 'Channel Nuked',
        color: 0xb91c1c,
        fields: [
          { name: 'Channel', value: `#${originalName} (Old ID: ${originalId} -> New: <#${cloned.id}>)`, inline: false },
          { name: 'Moderator', value: `${interaction.user.tag} (${interaction.user.id})`, inline: true },
          { name: 'Reason', value: reason, inline: true },
        ],
      });

      if (!isSameChannel) {
        await interaction.editReply({ content: `Wiped **#${originalName}** -> <#${cloned.id}>.`, components: [] }).catch(() => {});
      }
    },
  },
  {
    category: 'Moderation',
    defaultAccess: 'staff',
    data: new SlashCommandBuilder()
      .setName('modlogs')
      .setDescription('View moderation history for a member')
      .addUserOption((o) => o.setName('member').setDescription('Member to look up').setRequired(true)),
    async execute(interaction) {
      const user = interaction.options.getUser('member', true);
      if (!isDatabaseConnected()) return interaction.reply({ content: 'Database unavailable.', ephemeral: true });

      const res = await query(
        `SELECT id, action, mod_tag, reason, created_at FROM mod_cases WHERE user_id = $1 ORDER BY id DESC LIMIT 15`,
        [user.id]
      );
      const lines = res.rows.map(
        (r) => `**#${r.id} [${r.action.toUpperCase()}]** (<t:${Math.floor(new Date(r.created_at).getTime() / 1000)}:d>) by ${r.mod_tag}: ${r.reason}`
      );
      const embed = new EmbedBuilder()
        .setTitle(`Moderation History: ${user.tag}`)
        .setDescription(lines.join('\n') || 'No moderation cases found.')
        .setColor(getBrandColorInt());
      return interaction.reply({ embeds: [embed] });
    },
  },
  {
    category: 'Moderation',
    defaultAccess: 'staff',
    data: new SlashCommandBuilder()
      .setName('case')
      .setDescription('Inspect a specific moderation case by ID')
      .addIntegerOption((o) => o.setName('id').setDescription('Case number').setRequired(true)),
    async execute(interaction) {
      const caseId = interaction.options.getInteger('id', true);
      if (!isDatabaseConnected()) return interaction.reply({ content: 'Database unavailable.', ephemeral: true });

      const res = await query('SELECT * FROM mod_cases WHERE id = $1', [caseId]);
      const c = res.rows[0];
      if (!c) return interaction.reply({ content: `Case #${caseId} not found.`, ephemeral: true });

      const embed = new EmbedBuilder()
        .setTitle(`Case #${c.id} | ${c.action.toUpperCase()}`)
        .setColor(getBrandColorInt())
        .addFields(
          { name: 'Member', value: `${c.user_tag} (${c.user_id})`, inline: true },
          { name: 'Moderator', value: `${c.mod_tag} (${c.mod_id})`, inline: true },
          { name: 'Status', value: c.active ? 'Active' : 'Closed/Expired', inline: true },
          { name: 'Reason', value: c.reason, inline: false },
          { name: 'Created', value: `<t:${Math.floor(new Date(c.created_at).getTime() / 1000)}:F>`, inline: true }
        );
      return interaction.reply({ embeds: [embed] });
    },
  },
];
