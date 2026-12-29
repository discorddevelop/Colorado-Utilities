import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  EmbedBuilder,
  MessageFlags,
  ModalBuilder,
  StringSelectMenuBuilder,
  TextInputBuilder,
  TextInputStyle,
} from 'discord.js';
import { getConfig, getGuildId } from '../configStore.js';
import { isDatabaseConnected, query } from '../db.js';
import { getBrandColorInt, sendAuditLog } from '../utils/auditLog.js';
import { sendMemberDm } from '../utils/dmNotice.js';
import { isBotAdmin, hasRoleOrAbove } from '../utils/permissions.js';
import {
  buildStaffReportDraftPayload,
  closeTicketChannel,
  createStaffReportDraft,
  deleteStaffReportDraft,
  getStaffReportDraft,
  isStaffReportCategory,
  openTicketForUser,
  reopenTicketChannel,
} from '../utils/ticketHelper.js';
import {
  APPEAL_COOLDOWN_MS,
  APPEAL_WINDOW_MS,
  NON_APPEALABLE_STAGES,
  buildDraftButtons,
  buildDraftPreviewPayload,
  buildHistoryPagePayload,
  buildInfractionCreateModal,
  buildInfractionEmbed,
  buildInfractionModal,
  canApproveInfraction,
  canManageInfraction,
  deleteInfractionDraft,
  determineNextStage,
  formatStageLabel,
  getActiveInfractionCounts,
  getDraftTargets,
  getInfractionDraft,
  getRowCaseCode,
  isProofExempt,
  issueInfraction,
  parsePunishmentInput,
  resolveInvestigation,
  revokeInfractionById,
  submitInfractionForApproval,
  updatePostedInfractionMessage,
} from '../utils/infractionHelper.js';
import {
  buildActivityCheckComponents,
  buildActivityCheckEmbed,
  buildReviewV2Payload,
  canManageActivityCheck,
  cycleMemberReviewStage,
  deleteReviewSession,
  finalizeActivityCheck,
  getInactiveMemberIds,
  getOrCreateReviewSession,
  getReviewSession,
  isMemberOnLoa,
  setAllReviewStage,
} from '../utils/activityCheckHelper.js';
import { addInviteToDiscordAutomod } from '../utils/automod.js';
import { markSuppressedDelete } from '../utils/dotCommands.js';
import { handleSessionModalSubmit } from '../commands/community/sessionCommand.js';

const pendingCaptchas = new Map();

function isStaffMember(member, guild) {
  if (isBotAdmin(member, guild)) return true;
  const staffRoleId = getConfig().settings?.roles?.staff;
  return Boolean(staffRoleId && hasRoleOrAbove(member, staffRoleId));
}

async function completeVerification(interaction) {
  const config = getConfig();
  const verCfg = config.settings?.verification || {};
  const roleIds = Array.from(
    new Set(
      [
        config.settings?.roles?.verified,
        verCfg.verifiedRoleId,
        ...(Array.isArray(verCfg.extraVerifiedRoleIds) ? verCfg.extraVerifiedRoleIds : []),
      ].filter((id) => id && interaction.guild.roles.cache.has(id))
    )
  );
  const unverifiedRoleId = config.settings?.roles?.unverified || verCfg.unverifiedRoleId || '';

  if (!roleIds.length) {
    return interaction.reply({
      content: 'Verification role is not configured yet. Ask an admin to set it in the Admin Panel.',
      ephemeral: true,
    });
  }

  const botTop = interaction.guild.members.me?.roles?.highest?.position ?? 0;
  const assignable = roleIds.filter((id) => {
    const r = interaction.guild.roles.cache.get(id);
    return r && !r.managed && r.position < botTop;
  });

  const member = interaction.member;
  if (assignable.length) {
    await member.roles.add(assignable, 'Completed server verification').catch(() => {});
  }
  if (unverifiedRoleId && member.roles.cache.has(unverifiedRoleId)) {
    await member.roles.remove(unverifiedRoleId, 'Completed server verification').catch(() => {});
  }

  await sendAuditLog(interaction.client, 'memberLogs', {
    title: 'Member Verified',
    fields: [
      { name: 'Member', value: `${interaction.user.tag} (${interaction.user.id})`, inline: true },
      { name: 'Roles Assigned', value: assignable.map((id) => `<@&${id}>`).join(', ') || 'None', inline: false },
    ],
    color: 0x10b981,
  });

  return interaction.reply({ content: 'You are now verified and have access to the server.', ephemeral: true });
}

export async function handleComponentInteraction(interaction) {
  const id = interaction.customId || '';

  if (interaction.isModalSubmit() && id.startsWith('session_modal:')) {
    return handleSessionModalSubmit(interaction);
  }

  // --- Activity Check buttons, select menus, and per-member review V2 panel ---
  if (id.startsWith('ac_vote:')) {
    if (!isDatabaseConnected()) return interaction.reply({ content: 'Database unavailable.', ephemeral: true });
    const checkId = Number(id.split(':')[1]);
    const res = await query('SELECT * FROM activity_checks WHERE id = $1', [checkId]);
    const row = res.rows[0];
    if (!row) return interaction.reply({ content: 'Activity check not found.', ephemeral: true });
    if (row.status !== 'active' || new Date(row.ends_at).getTime() <= Date.now()) {
      await finalizeActivityCheck(interaction.client, row);
      return interaction.reply({ content: 'This activity check has already ended.', ephemeral: true });
    }

    if (await isMemberOnLoa(interaction.guild, interaction.user.id, interaction.member)) {
      return interaction.reply({
        content: 'You cannot respond to this activity check because you are currently on LOA.',
        ephemeral: true,
      });
    }

    const targets = Array.isArray(row.target_member_ids) ? row.target_member_ids : [];
    const voted = Array.isArray(row.voted_member_ids) ? row.voted_member_ids : [];
    const hasRoleNow = interaction.member?.roles?.cache?.has(row.role_id);
    if (!targets.includes(interaction.user.id) && !hasRoleNow) {
      return interaction.reply({
        content: `This activity check is only for members with <@&${row.role_id}>.`,
        ephemeral: true,
      });
    }
    if (voted.includes(interaction.user.id)) {
      return interaction.reply({ content: 'You are already marked as active for this check.', ephemeral: true });
    }

    const nextTargets = targets.includes(interaction.user.id) ? targets : [...targets, interaction.user.id];
    const nextVoted = [...voted, interaction.user.id];
    const upd = await query(
      `UPDATE activity_checks SET target_member_ids = $1::jsonb, voted_member_ids = $2::jsonb WHERE id = $3 RETURNING *`,
      [JSON.stringify(nextTargets), JSON.stringify(nextVoted), checkId]
    );
    const updatedRow = upd.rows[0] || { ...row, target_member_ids: nextTargets, voted_member_ids: nextVoted };

    await interaction.message
      .edit({
        embeds: [buildActivityCheckEmbed(interaction.guild, updatedRow)],
        components: buildActivityCheckComponents(updatedRow),
      })
      .catch(() => {});

    return interaction.reply({ content: `You have been marked as active for **Activity Check #${checkId}**.`, ephemeral: true });
  }

  if (id.startsWith('ac_inactive:')) {
    if (!isDatabaseConnected()) return interaction.reply({ content: 'Database unavailable.', ephemeral: true });
    const checkId = Number(id.split(':')[1]);
    const res = await query('SELECT * FROM activity_checks WHERE id = $1', [checkId]);
    const row = res.rows[0];
    if (!row) return interaction.reply({ content: 'Activity check not found.', ephemeral: true });

    const inactiveIds = getInactiveMemberIds(row);
    const shown = inactiveIds.slice(0, 50).map((uid) => `<@${uid}>`);
    const extra = inactiveIds.length > 50 ? `\n...and ${inactiveIds.length - 50} more.` : '';
    const embed = new EmbedBuilder()
      .setTitle(`Activity Check #${checkId} | Inactive Members (${inactiveIds.length})`)
      .setDescription(shown.length ? `${shown.join(', ')}${extra}` : 'Everyone has responded!')
      .setColor(inactiveIds.length ? 0xd97706 : 0x10b981)
      .setTimestamp();
    return interaction.reply({ embeds: [embed], ephemeral: true });
  }

  if (id.startsWith('ac_end:')) {
    if (!canManageActivityCheck(interaction.member, interaction.guild)) {
      return interaction.reply({ content: 'You do not have permission to end this activity check.', ephemeral: true });
    }
    if (!isDatabaseConnected()) return interaction.reply({ content: 'Database unavailable.', ephemeral: true });
    const checkId = Number(id.split(':')[1]);
    const res = await query('SELECT * FROM activity_checks WHERE id = $1', [checkId]);
    const row = res.rows[0];
    if (!row) return interaction.reply({ content: 'Activity check not found.', ephemeral: true });
    await finalizeActivityCheck(interaction.client, row);
    return interaction.reply({
      content: `Ended **Activity Check #${checkId}**. Click **View Inactive & Infract** on the embed to review and infract inactive members.`,
      ephemeral: true,
    });
  }

  if (id.startsWith('ac_review:')) {
    if (!canManageActivityCheck(interaction.member, interaction.guild)) {
      return interaction.reply({ content: 'You do not have permission to review or infract from this activity check.', ephemeral: true });
    }
    if (!isDatabaseConnected()) return interaction.reply({ content: 'Database unavailable.', ephemeral: true });
    const checkId = Number(id.split(':')[1]);
    const res = await query('SELECT * FROM activity_checks WHERE id = $1', [checkId]);
    const row = res.rows[0];
    if (!row) return interaction.reply({ content: 'Activity check not found.', ephemeral: true });
    const session = await getOrCreateReviewSession(interaction.guild, row, interaction.user.id, true);
    return interaction.reply(buildReviewV2Payload(session));
  }

  if (id.startsWith('ac_rev_all:') && interaction.isStringSelectMenu()) {
    if (!canManageActivityCheck(interaction.member, interaction.guild)) {
      return interaction.reply({ content: 'You do not have permission to review this activity check.', ephemeral: true });
    }
    const checkId = Number(id.split(':')[1]);
    const session = getReviewSession(checkId, interaction.user.id);
    if (!session) {
      return interaction.reply({ content: 'Review session expired. Click **View Inactive & Infract** again.', ephemeral: true });
    }
    setAllReviewStage(session, interaction.values?.[0] || 'termination');
    return interaction.update(buildReviewV2Payload(session));
  }

  if (id.startsWith('ac_rev_cycle:')) {
    if (!canManageActivityCheck(interaction.member, interaction.guild)) {
      return interaction.reply({ content: 'You do not have permission to review this activity check.', ephemeral: true });
    }
    const [, checkIdStr, uid, pageStr] = id.split(':');
    const checkId = Number(checkIdStr);
    const session = getReviewSession(checkId, interaction.user.id);
    if (!session) {
      return interaction.reply({ content: 'Review session expired. Click **View Inactive & Infract** again.', ephemeral: true });
    }
    session.page = Number(pageStr) || 0;
    cycleMemberReviewStage(session, uid);
    return interaction.update(buildReviewV2Payload(session));
  }

  if (id.startsWith('ac_rev_page:')) {
    const [, checkIdStr, pageStr] = id.split(':');
    const checkId = Number(checkIdStr);
    const session = getReviewSession(checkId, interaction.user.id);
    if (!session) {
      return interaction.reply({ content: 'Review session expired. Click **View Inactive & Infract** again.', ephemeral: true });
    }
    session.page = Number(pageStr) || 0;
    return interaction.update(buildReviewV2Payload(session));
  }

  if (id.startsWith('ac_rev_submit:')) {
    if (!canManageActivityCheck(interaction.member, interaction.guild)) {
      return interaction.reply({ content: 'You do not have permission to issue infractions.', ephemeral: true });
    }
    const checkId = Number(id.split(':')[1]);
    const session = getReviewSession(checkId, interaction.user.id);
    if (!session) {
      return interaction.reply({ content: 'Review session expired. Click **View Inactive & Infract** again.', ephemeral: true });
    }

    const modal = new ModalBuilder()
      .setCustomId(`ac_rev_modal:${checkId}`)
      .setTitle(`Submit Activity Check #${checkId}`.slice(0, 45));

    const reasonInput = new TextInputBuilder()
      .setCustomId('ac_infract_reason')
      .setLabel('Infraction Reason')
      .setStyle(TextInputStyle.Paragraph)
      .setValue(`Failed Activity Check #${checkId} (${session.roleName})`)
      .setRequired(true)
      .setMaxLength(1000);

    const notesInput = new TextInputBuilder()
      .setCustomId('ac_infract_notes')
      .setLabel('Optional Notes')
      .setStyle(TextInputStyle.Short)
      .setPlaceholder('Optional additional notes...')
      .setRequired(false)
      .setMaxLength(400);

    modal.addComponents(
      new ActionRowBuilder().addComponents(reasonInput),
      new ActionRowBuilder().addComponents(notesInput)
    );
    return interaction.showModal(modal);
  }

  if (id.startsWith('ac_rev_modal:') && interaction.isModalSubmit()) {
    if (!canManageActivityCheck(interaction.member, interaction.guild)) {
      return interaction.reply({ content: 'You do not have permission to issue infractions.', ephemeral: true });
    }
    const checkId = Number(id.split(':')[1]);
    const session = getReviewSession(checkId, interaction.user.id);
    if (!session) {
      return interaction.reply({ content: 'Review session expired. Click **View Inactive & Infract** again.', ephemeral: true });
    }

    const reason = interaction.fields.getTextInputValue('ac_infract_reason').trim();
    const notes = interaction.fields.getTextInputValue('ac_infract_notes').trim() || null;

    await interaction.deferReply({ ephemeral: true });

    const toProcess = Array.from(session.assignments.entries()).filter(([, stage]) => stage && stage !== 'none');
    if (!toProcess.length) {
      return interaction.editReply({ content: 'No members were selected for an infraction (all set to None).' });
    }

    const issuedLines = [];
    const failedLines = [];
    for (const [uid, stage] of toProcess) {
      try {
        const targetUser = await interaction.client.users.fetch(uid);
        const issued = await issueInfraction(interaction.guild, {
          targetUser,
          issuerUser: interaction.user,
          stageOverride: stage,
          reason,
          notes,
        });
        issuedLines.push(`**${issued.caseCode}** (${issued.label}) -> <@${uid}>`);
      } catch (err) {
        failedLines.push(`<@${uid}>: ${err.message}`);
      }
    }

    deleteReviewSession(checkId, interaction.user.id);

    const summary = [
      `Processed **${issuedLines.length}** infraction(s) from **Activity Check #${checkId}**:`,
      ...issuedLines.slice(0, 25),
      ...(issuedLines.length > 25 ? [`...and ${issuedLines.length - 25} more.`] : []),
      ...(failedLines.length ? ['', `**Failed (${failedLines.length}):**`, ...failedLines.slice(0, 10)] : []),
    ].join('\n');

    return interaction.editReply({ content: summary.slice(0, 2000) });
  }

  // /history pagination buttons (Newer / Older).
  if (id.startsWith('history_page:')) {
    const [, userId, rawPage] = id.split(':');
    const page = Number(rawPage) || 0;
    const targetUser =
      (await interaction.client.users.fetch(userId).catch(() => null)) || { id: userId, tag: userId, username: userId };
    const payload = await buildHistoryPagePayload(interaction.guild, targetUser, page);
    return interaction.update(payload);
  }

  // LOA approval, denial, and early-end buttons.
  if (id.startsWith('loa_approve:') || id.startsWith('loa_deny:') || id.startsWith('loa_end:')) {
    const config = getConfig();
    const staffCfg = config.settings?.staff || {};
    const loaApproverMinRoleId = staffCfg.loaApproverMinRoleId || '';
    const isApprover =
      isBotAdmin(interaction.member, interaction.guild) ||
      Boolean(loaApproverMinRoleId && hasRoleOrAbove(interaction.member, loaApproverMinRoleId));

    const loaId = Number(id.split(':')[1]);
    if (!isDatabaseConnected()) return interaction.reply({ content: 'Database unavailable.', ephemeral: true });
    const res = await query('SELECT * FROM staff_loas WHERE id = $1', [loaId]);
    const loa = res.rows[0];
    if (!loa) return interaction.reply({ content: `LOA #${loaId} not found.`, ephemeral: true });

    if (id.startsWith('loa_end:')) {
      if (!isApprover && interaction.user.id !== loa.user_id) {
        return interaction.reply({ content: 'You do not have permission to end this LOA.', ephemeral: true });
      }
      if (loa.status !== 'approved') {
        return interaction.reply({ content: `LOA #${loaId} is already marked as \`${loa.status}\`.`, ephemeral: true });
      }
      await query(`UPDATE staff_loas SET status = 'ended' WHERE id = $1`, [loaId]);
      const member = await interaction.guild.members.fetch(loa.user_id).catch(() => null);
      if (member && staffCfg.loaRoleId && member.roles.cache.has(staffCfg.loaRoleId)) {
        await member.roles.remove(staffCfg.loaRoleId, `LOA #${loaId} ended by ${interaction.user.tag}`).catch(() => {});
      }
      const endedEmbed = interaction.message?.embeds?.[0]
        ? EmbedBuilder.from(interaction.message.embeds[0])
            .setColor(0x64748b)
            .setFooter({ text: `LOA Ended by ${interaction.user.tag} | #${loaId}` })
        : null;
      await interaction.update({
        content: `LOA #${loaId} ended by <@${interaction.user.id}>.`,
        ...(endedEmbed ? { embeds: [endedEmbed] } : {}),
        components: [],
      });
      await sendAuditLog(interaction.client, 'staffLogs', {
        title: `LOA Ended Early (#${loaId})`,
        color: 0x10b981,
        fields: [
          { name: 'Staff Member', value: `${loa.user_tag} (${loa.user_id})`, inline: true },
          { name: 'Ended By', value: interaction.user.tag, inline: true },
        ],
      });
      return;
    }

    if (!isApprover) {
      return interaction.reply({ content: 'You do not have permission to review LOA requests.', ephemeral: true });
    }
    if (loa.status !== 'pending') {
      return interaction.reply({ content: `LOA #${loaId} is already marked as \`${loa.status}\`.`, ephemeral: true });
    }

    if (id.startsWith('loa_approve:')) {
      await interaction.deferUpdate();
      await query(
        `UPDATE staff_loas SET status = 'approved', reviewed_by = $1, reviewed_at = NOW() WHERE id = $2`,
        [interaction.user.tag, loaId]
      );
      const member = await interaction.guild.members.fetch(loa.user_id).catch(() => null);
      if (member && staffCfg.loaRoleId && interaction.guild.roles.cache.has(staffCfg.loaRoleId)) {
        await member.roles.add(staffCfg.loaRoleId, `LOA #${loaId} approved by ${interaction.user.tag}`).catch(() => {});
      }

      const endRow = new ActionRowBuilder().addComponents(
        new ButtonBuilder().setCustomId(`loa_end:${loaId}`).setLabel('End LOA').setStyle(ButtonStyle.Secondary)
      );

      const approvedEmbed = EmbedBuilder.from(interaction.message.embeds[0])
        .setTitle(`Leave of Absence Approved (#${loaId})`)
        .setColor(0x10b981)
        .setFooter({ text: `Approved by ${interaction.user.tag} | #${loaId}` });

      const loaNoticeChannelId = config.settings?.channels?.loaChannel || '';
      const postedSeparately = loaNoticeChannelId && loaNoticeChannelId !== interaction.channelId;

      await interaction.editReply({
        content: `Approved LOA **#${loaId}** by <@${interaction.user.id}>.`,
        embeds: [approvedEmbed],
        components: postedSeparately ? [] : [endRow],
      });

      if (postedSeparately) {
        const noticeCh =
          interaction.guild.channels.cache.get(loaNoticeChannelId) ||
          (await interaction.guild.channels.fetch(loaNoticeChannelId).catch(() => null));
        if (noticeCh && noticeCh.isTextBased()) {
          await noticeCh.send({ embeds: [approvedEmbed], components: [endRow] }).catch(() => {});
        }
      }

      if (member) {
        await sendMemberDm(member, interaction.guild, {
          title: `LOA Request Approved (#${loaId})`,
          description: `Your Leave of Absence request (${loa.duration}) has been approved by **${interaction.user.tag}**.`,
          fields: [{ name: 'Reason', value: loa.reason, inline: false }],
          color: 0x10b981,
          category: 'loas',
        });
      }

      await sendAuditLog(interaction.client, 'staffLogs', {
        title: `LOA Approved (#${loaId})`,
        color: 0x10b981,
        fields: [
          { name: 'Staff Member', value: `${loa.user_tag} (${loa.user_id})`, inline: true },
          { name: 'Approved By', value: interaction.user.tag, inline: true },
          { name: 'Duration', value: loa.duration, inline: true },
        ],
      });
      return;
    }

    // loa_deny -> modal for optional reason.
    const modal = new ModalBuilder().setCustomId(`loa_deny_modal:${loaId}`).setTitle(`Deny LOA Request #${loaId}`);
    const reasonInput = new TextInputBuilder()
      .setCustomId('loa_deny_reason')
      .setLabel('Reason for Denial (optional)')
      .setStyle(TextInputStyle.Paragraph)
      .setPlaceholder('Explain why this LOA was denied...')
      .setRequired(false)
      .setMaxLength(500);
    modal.addComponents(new ActionRowBuilder().addComponents(reasonInput));
    return interaction.showModal(modal);
  }

  if (id.startsWith('loa_deny_modal:') && interaction.isModalSubmit()) {
    const staffCfg = getConfig().settings?.staff || {};
    const loaApproverMinRoleId = staffCfg.loaApproverMinRoleId || '';
    const isApprover =
      isBotAdmin(interaction.member, interaction.guild) ||
      Boolean(loaApproverMinRoleId && hasRoleOrAbove(interaction.member, loaApproverMinRoleId));
    if (!isApprover) {
      return interaction.reply({ content: 'You do not have permission to deny LOA requests.', ephemeral: true });
    }
    const loaId = Number(id.split(':')[1]);
    const denyReason = interaction.fields.getTextInputValue('loa_deny_reason').trim() || 'No reason provided.';
    const res = await query(
      `UPDATE staff_loas SET status = 'denied', reviewed_by = $1, review_note = $2, reviewed_at = NOW()
       WHERE id = $3 AND status = 'pending' RETURNING *`,
      [interaction.user.tag, denyReason, loaId]
    );
    const loa = res.rows[0];
    if (!loa) return interaction.reply({ content: `LOA #${loaId} is no longer pending.`, ephemeral: true });

    const deniedEmbed = interaction.message?.embeds?.[0]
      ? EmbedBuilder.from(interaction.message.embeds[0])
          .setTitle(`Leave of Absence Denied (#${loaId})`)
          .setColor(0xb91c1c)
          .addFields({ name: 'Denied By', value: `${interaction.user.tag}: ${denyReason}`, inline: false })
      : null;

    if (interaction.isFromMessage() && deniedEmbed) {
      await interaction.update({
        content: `Denied LOA **#${loaId}** by <@${interaction.user.id}>.`,
        embeds: [deniedEmbed],
        components: [],
      });
    } else {
      await interaction.reply({ content: `Denied LOA #${loaId}.`, ephemeral: true });
    }

    const user = await interaction.client.users.fetch(loa.user_id).catch(() => null);
    if (user) {
      await sendMemberDm(user, interaction.guild, {
        title: `LOA Request Denied (#${loaId})`,
        description: `Your Leave of Absence request (${loa.duration}) was denied by **${interaction.user.tag}**.`,
        fields: [{ name: 'Reason', value: denyReason, inline: false }],
        color: 0xb91c1c,
        category: 'loas',
      });
    }

    await sendAuditLog(interaction.client, 'staffLogs', {
      title: `LOA Denied (#${loaId})`,
      color: 0xb91c1c,
      fields: [
        { name: 'Staff Member', value: `${loa.user_tag} (${loa.user_id})`, inline: true },
        { name: 'Denied By', value: interaction.user.tag, inline: true },
        { name: 'Reason', value: denyReason, inline: false },
      ],
    });
    return;
  }

  // Interactive /infract draft modal submit (supports both V2 modal with UserSelect/Stage/FileUpload and legacy modal).
  if (id.startsWith('infract_draft_modal:') && interaction.isModalSubmit()) {
    const draftId = id.split(':')[1];
    const draft = getInfractionDraft(draftId);
    if (!draft) {
      return interaction.reply({ content: 'This infraction draft expired. Run `/infract` again.', ephemeral: true });
    }
    if (draft.issuerId !== interaction.user.id) {
      return interaction.reply({ content: 'Only the staff member who started this draft can edit it.', ephemeral: true });
    }

    // Selected staff members (V2 modal UserSelect).
    try {
      const selectedUsers = interaction.fields.getSelectedUsers('inf_targets');
      if (selectedUsers?.size) {
        const targets = Array.from(selectedUsers.values()).map((u) => ({
          id: u.id,
          tag: u.tag,
          avatarUrl: u.displayAvatarURL({ size: 128 }),
        }));
        draft.targets = targets;
        draft.targetId = targets[0].id;
        draft.targetTag = targets[0].tag;
        draft.targetAvatarUrl = targets[0].avatarUrl;
      }
    } catch {
      // Legacy modal without inf_targets
    }

    // Selected punishment (V2 modal StringSelect).
    try {
      const stageVals = interaction.fields.getStringSelectValues('inf_stage');
      if (stageVals?.[0]) {
        draft.stageOverride = parsePunishmentInput(stageVals[0]);
      }
    } catch {
      // Legacy modal without inf_stage
    }

    draft.reason = interaction.fields.getTextInputValue('inf_reason').trim();

    try {
      draft.duration = interaction.fields.getTextInputValue('inf_duration').trim();
    } catch {
      // V2 modal packs optional duration inside inf_notes
    }

    const rawNotes = interaction.fields.getTextInputValue('inf_notes').trim();
    const extractedUrls = [];
    const remainingLines = [];
    for (const line of rawNotes.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      if (/^https?:\/\/\S+$/i.test(trimmed)) {
        extractedUrls.push(trimmed);
      } else if (/^(?:duration\s*:\s*)?(\d+\s*[smhdw])$/i.test(trimmed) && !draft.duration) {
        const m = trimmed.match(/(\d+\s*[smhdw])$/i);
        if (m) draft.duration = m[1].replace(/\s+/g, '');
      } else {
        const inlineUrls = trimmed.match(/https?:\/\/\S+/gi) || [];
        for (const u of inlineUrls) extractedUrls.push(u);
        const withoutUrls = trimmed.replace(/https?:\/\/\S+/gi, '').trim();
        if (withoutUrls) remainingLines.push(withoutUrls);
      }
    }
    draft.notes = remainingLines.join('\n');
    if (extractedUrls.length) {
      draft.proofUrl = extractedUrls.join('\n');
    }

    // Uploaded proof files (V2 modal FileUpload).
    try {
      const uploaded = interaction.fields.getUploadedFiles('inf_files');
      if (uploaded?.size) {
        const existing = Array.isArray(draft.proofFiles) ? draft.proofFiles : [];
        const added = Array.from(uploaded.values()).map((a) => ({
          url: a.url,
          name: a.name || 'proof',
        }));
        draft.proofFiles = Array.from(new Map([...existing, ...added].map((p) => [p.url, p])).values()).slice(0, 10);
      }
    } catch {
      // Legacy modal without inf_files
    }

    const targets = getDraftTargets(draft);
    if (!targets.length) {
      return interaction.reply({ content: 'Please select at least one staff member to infract.', ephemeral: true });
    }

    const payload = await buildDraftPreviewPayload(interaction.guild, interaction.member, draft);
    if (interaction.isFromMessage()) {
      return interaction.update(payload);
    }
    return interaction.reply({ ...payload, ephemeral: true });
  }

  // Punishment dropdown selector on ephemeral draft preview.
  if (id.startsWith('infract_draft_stage:') && interaction.isStringSelectMenu()) {
    const draftId = id.split(':')[1];
    const draft = getInfractionDraft(draftId);
    if (!draft) {
      return interaction.reply({ content: 'This infraction draft expired. Run `/infract` again.', ephemeral: true });
    }
    if (draft.issuerId !== interaction.user.id) {
      return interaction.reply({ content: 'Only the staff member who started this draft can change the punishment.', ephemeral: true });
    }
    draft.stageOverride = parsePunishmentInput(interaction.values?.[0] || 'auto');
    const payload = await buildDraftPreviewPayload(interaction.guild, interaction.member, draft);
    return interaction.update(payload);
  }

  // Edit draft button -> reopen V2 modal pre-filled.
  if (id.startsWith('infract_draft_edit:')) {
    const draftId = id.split(':')[1];
    const draft = getInfractionDraft(draftId);
    if (!draft) {
      return interaction.reply({ content: 'This infraction draft expired. Run `/infract` again.', ephemeral: true });
    }
    if (draft.issuerId !== interaction.user.id) {
      return interaction.reply({ content: 'Only the staff member who started this draft can edit it.', ephemeral: true });
    }
    const modal = buildInfractionCreateModal({
      customId: `infract_draft_modal:${draft.id}`,
      title: 'Edit Infraction Draft',
      defaultUserIds: getDraftTargets(draft).map((t) => t.id),
      stageOverride: draft.stageOverride || 'auto',
      reason: draft.reason,
      notes: [draft.duration ? `duration: ${draft.duration}` : '', draft.notes].filter(Boolean).join('\n'),
      proofUrl: draft.proofUrl || '',
    });
    return interaction.showModal(modal);
  }

  // Add/Edit proof button -> modal for URL + note.
  if (id.startsWith('infract_draft_proof:')) {
    const draftId = id.split(':')[1];
    const draft = getInfractionDraft(draftId);
    if (!draft) {
      return interaction.reply({ content: 'This infraction draft expired. Run `/infract` again.', ephemeral: true });
    }
    if (draft.issuerId !== interaction.user.id) {
      return interaction.reply({ content: 'Only the staff member who started this draft can attach proof.', ephemeral: true });
    }

    const modal = new ModalBuilder()
      .setCustomId(`infract_draft_proof_modal:${draft.id}`)
      .setTitle('Attach Proof / Evidence');

    const urlInput = new TextInputBuilder()
      .setCustomId('proof_url')
      .setLabel('Proof Image or Evidence Link (https://...)')
      .setStyle(TextInputStyle.Short)
      .setPlaceholder('https://... (leave blank if using description only)')
      .setRequired(false)
      .setMaxLength(1000);
    if (draft.proofUrl) urlInput.setValue(draft.proofUrl.slice(0, 1000));

    const noteInput = new TextInputBuilder()
      .setCustomId('proof_note')
      .setLabel('Proof Context / Evidence Notes')
      .setStyle(TextInputStyle.Paragraph)
      .setPlaceholder('Optional description of the proof or log excerpt...')
      .setRequired(false)
      .setMaxLength(1000);
    if (draft.proofNote) noteInput.setValue(draft.proofNote.slice(0, 1000));

    modal.addComponents(
      new ActionRowBuilder().addComponents(urlInput),
      new ActionRowBuilder().addComponents(noteInput)
    );
    return interaction.showModal(modal);
  }

  if (id.startsWith('infract_draft_proof_modal:') && interaction.isModalSubmit()) {
    const draftId = id.split(':')[1];
    const draft = getInfractionDraft(draftId);
    if (!draft) {
      return interaction.reply({ content: 'This infraction draft expired. Run `/infract` again.', ephemeral: true });
    }
    const rawUrl = interaction.fields.getTextInputValue('proof_url').trim();
    const rawNote = interaction.fields.getTextInputValue('proof_note').trim();
    if (rawUrl && !/^https?:\/\/.+/i.test(rawUrl)) {
      return interaction.reply({ content: 'Proof URL must start with `http://` or `https://`.', ephemeral: true });
    }
    draft.proofUrl = rawUrl || null;
    draft.proofNote = rawNote || '';

    const payload = await buildDraftPreviewPayload(interaction.guild, interaction.member, draft);
    if (interaction.isFromMessage()) {
      return interaction.update(payload);
    }
    return interaction.reply({ ...payload, ephemeral: true });
  }

  // Upload proof image directly in channel (auto-deleted silently).
  if (id.startsWith('infract_draft_upload:')) {
    const draftId = id.split(':')[1];
    const draft = getInfractionDraft(draftId);
    if (!draft) {
      return interaction.reply({ content: 'This infraction draft expired. Run `/infract` again.', ephemeral: true });
    }
    if (draft.issuerId !== interaction.user.id) {
      return interaction.reply({ content: 'Only the staff member who started this draft can upload proof.', ephemeral: true });
    }

    await interaction.reply({
      content: 'Upload your proof file(s) in this channel within **45 seconds**. Your message will be deleted automatically once attached.',
      ephemeral: true,
    });

    try {
      const collected = await interaction.channel.awaitMessages({
        filter: (m) => m.author.id === interaction.user.id && m.attachments.size > 0,
        max: 1,
        time: 45_000,
      });
      const msg = collected.first();
      if (!msg || !msg.attachments.size) {
        return interaction.editReply('Timed out waiting for a file upload. Click **Upload Proof File** again to retry.');
      }

      if (!Array.isArray(draft.proofFiles)) draft.proofFiles = [];
      for (const att of msg.attachments.values()) {
        draft.proofFiles.push({ url: att.url, name: att.name || 'proof.png' });
      }
      markSuppressedDelete(msg.id);
      await msg.delete().catch(() => {});

      const payload = await buildDraftPreviewPayload(interaction.guild, interaction.member, draft);
      return interaction.editReply({
        content: `Attached ${msg.attachments.size} proof file(s). Review your updated draft below:`,
        ...payload,
      });
    } catch {
      return interaction.editReply('Timed out waiting for a file upload.').catch(() => {});
    }
  }

  // Cancel draft.
  if (id.startsWith('infract_draft_cancel:')) {
    const draftId = id.split(':')[1];
    const draft = getInfractionDraft(draftId);
    if (draft && draft.issuerId !== interaction.user.id) {
      return interaction.reply({ content: 'Only the staff member who started this draft can cancel it.', ephemeral: true });
    }
    deleteInfractionDraft(draftId);
    return interaction.update({ content: 'Infraction draft cancelled.', embeds: [], components: [] });
  }

  // Submit draft (for approval or direct publish).
  if (id.startsWith('infract_draft_submit:')) {
    const draftId = id.split(':')[1];
    const draft = getInfractionDraft(draftId);
    if (!draft) {
      return interaction.reply({ content: 'This infraction draft expired. Run `/infract` again.', ephemeral: true });
    }
    if (draft.issuerId !== interaction.user.id) {
      return interaction.reply({ content: 'Only the staff member who started this draft can submit it.', ephemeral: true });
    }

    const exempt = isProofExempt(interaction.member, interaction.guild);
    const hasProof = Boolean(draft.proofUrl || draft.proofNote || (Array.isArray(draft.proofFiles) && draft.proofFiles.length));
    if (!exempt && !hasProof) {
      return interaction.reply({
        content: 'Proof is required before submitting. Click **Add Proof Link** or **Upload Proof File** first.',
        ephemeral: true,
      });
    }

    await interaction.deferUpdate();

    const infCfg = getConfig().settings?.infractions || {};
    const needsApproval = Boolean(infCfg.approvalsChannelId && !canApproveInfraction(interaction.member, interaction.guild));
    const targets = getDraftTargets(draft);

    try {
      if (needsApproval) {
        const submittedLines = [];
        for (const t of targets) {
          const singleDraft = { ...draft, targetId: t.id, targetTag: t.tag, targetAvatarUrl: t.avatarUrl };
          const submitted = await submitInfractionForApproval(interaction.guild, singleDraft, interaction.user);
          submittedLines.push(`**${submitted.caseCode}** (${submitted.label}) -> <@${t.id}>`);
        }
        deleteInfractionDraft(draftId);
        return interaction.editReply({
          content:
            submittedLines.length === 1
              ? `Submitted ${submittedLines[0]} for approval.`
              : `Submitted **${submittedLines.length}** infractions for approval:\n${submittedLines.join('\n')}`,
          embeds: [],
          components: [],
        });
      }

      const issuedLines = [];
      for (const t of targets) {
        const targetUser = await interaction.client.users.fetch(t.id);
        const issued = await issueInfraction(interaction.guild, {
          targetUser,
          issuerUser: interaction.user,
          stageOverride: draft.stageOverride,
          reason: draft.reason,
          duration: draft.duration || null,
          notes: draft.notes || null,
          proofUrl: draft.proofUrl || null,
          proofFiles: draft.proofFiles || [],
          proofNote: draft.proofNote || null,
        });
        const extra = issued.uiResult
          ? ` (suspended ${issued.removedCount} role(s), opened <#${issued.uiResult.uiChannel.id}>)`
          : issued.removedCount
          ? ` (removed ${issued.removedCount} staff role(s))`
          : '';
        issuedLines.push(`**${issued.caseCode}** (${issued.label}) -> **${targetUser.tag}**${extra}`);
      }
      deleteInfractionDraft(draftId);

      return interaction.editReply({
        content:
          issuedLines.length === 1
            ? `Issued ${issuedLines[0]}.`
            : `Issued **${issuedLines.length}** infractions:\n${issuedLines.join('\n').slice(0, 1800)}`,
        embeds: [],
        components: [],
      });
    } catch (err) {
      return interaction.followUp({ content: `Failed to submit infraction: ${err.message}`, ephemeral: true });
    }
  }

  // Approve pending infraction.
  if (id.startsWith('infract_approve:')) {
    if (!canApproveInfraction(interaction.member, interaction.guild)) {
      return interaction.reply({ content: 'You do not have permission to approve infractions.', ephemeral: true });
    }
    const caseId = Number(id.split(':')[1]);
    if (!isDatabaseConnected()) return interaction.reply({ content: 'Database unavailable.', ephemeral: true });

    const res = await query('SELECT * FROM staff_infractions WHERE id = $1', [caseId]);
    const row = res.rows[0];
    if (!row) return interaction.reply({ content: `Case #${caseId} not found.`, ephemeral: true });
    if (row.status !== 'pending') {
      return interaction.reply({ content: `Case #${caseId} is already marked as \`${row.status}\`.`, ephemeral: true });
    }

    await interaction.deferUpdate();
    const targetUser = await interaction.client.users.fetch(row.user_id);
    const issuerUser = await interaction.client.users.fetch(row.issuer_id).catch(() => ({
      id: row.issuer_id,
      tag: row.issuer_tag,
    }));

    const issued = await issueInfraction(interaction.guild, {
      existingId: row.id,
      targetUser,
      issuerUser,
      approverUser: interaction.user,
      stageOverride: row.stage,
      reason: row.reason,
      duration: row.duration,
      notes: row.notes,
      customMessage: row.custom_message,
      proofUrl: row.proof_url,
      proofNote: row.proof_note,
    });

    const approvedEmbed = EmbedBuilder.from(interaction.message.embeds[0])
      .setColor(0x10b981)
      .setFooter({ text: `Approved & Issued by ${interaction.user.tag} | ${issued.caseCode}` });

    await interaction.editReply({
      content: `Approved & Issued **${issued.caseCode} (${issued.label})** by <@${interaction.user.id}>.`,
      embeds: [approvedEmbed],
      components: [],
    });

    if (issuerUser?.send) {
      await sendMemberDm(issuerUser, interaction.guild, {
        title: `Infraction Approved | ${issued.caseCode}`,
        description: `Your submitted infraction for **${targetUser.tag}** (${issued.label}) was approved and issued by **${interaction.user.tag}**.`,
        color: 0x10b981,
        category: 'infractionApprovals',
      });
    }
    return;
  }

  // Deny pending infraction -> modal for reason.
  if (id.startsWith('infract_deny:')) {
    if (!canApproveInfraction(interaction.member, interaction.guild)) {
      return interaction.reply({ content: 'You do not have permission to deny infractions.', ephemeral: true });
    }
    const caseId = Number(id.split(':')[1]);
    const modal = new ModalBuilder()
      .setCustomId(`infract_deny_modal:${caseId}`)
      .setTitle(`Deny Infraction Case #${caseId}`);

    const reasonInput = new TextInputBuilder()
      .setCustomId('deny_reason')
      .setLabel('Reason for Denial')
      .setStyle(TextInputStyle.Paragraph)
      .setPlaceholder('Explain why this infraction was denied...')
      .setRequired(false)
      .setMaxLength(500);

    modal.addComponents(new ActionRowBuilder().addComponents(reasonInput));
    return interaction.showModal(modal);
  }

  if (id.startsWith('infract_deny_modal:') && interaction.isModalSubmit()) {
    if (!canApproveInfraction(interaction.member, interaction.guild)) {
      return interaction.reply({ content: 'You do not have permission to deny infractions.', ephemeral: true });
    }
    const caseId = Number(id.split(':')[1]);
    const denyReason = interaction.fields.getTextInputValue('deny_reason').trim() || 'No reason provided.';
    const res = await query(
      `UPDATE staff_infractions SET active = FALSE, status = 'denied', revoked_by = $1, revoke_reason = $2, updated_at = NOW()
       WHERE id = $3 AND status = 'pending' RETURNING *`,
      [interaction.user.tag, denyReason, caseId]
    );
    const row = res.rows[0];
    if (!row) return interaction.reply({ content: `Case #${caseId} is no longer pending.`, ephemeral: true });
    const caseCode = getRowCaseCode(row);

    const deniedEmbed = interaction.message?.embeds?.[0]
      ? EmbedBuilder.from(interaction.message.embeds[0])
          .setColor(0xb91c1c)
          .addFields({ name: 'Denied By', value: `${interaction.user.tag}: ${denyReason}`, inline: false })
      : null;

    if (interaction.isFromMessage() && deniedEmbed) {
      await interaction.update({
        content: `Denied **${caseCode}** by <@${interaction.user.id}>.`,
        embeds: [deniedEmbed],
        components: [],
      });
    } else {
      await interaction.reply({ content: `Denied ${caseCode}.`, ephemeral: true });
    }

    const issuerUser = await interaction.client.users.fetch(row.issuer_id).catch(() => null);
    if (issuerUser) {
      await sendMemberDm(issuerUser, interaction.guild, {
        title: `Infraction Denied | ${caseCode}`,
        description: `Your submitted infraction for **${row.user_tag}** was denied by **${interaction.user.tag}**.`,
        fields: [{ name: 'Reason', value: denyReason, inline: false }],
        color: 0xb91c1c,
        category: 'infractionApprovals',
      });
    }
    return;
  }

  // Edit posted infraction button -> modal.
  if (id.startsWith('infract_edit:')) {
    const caseId = Number(id.split(':')[1]);
    if (!isDatabaseConnected()) return interaction.reply({ content: 'Database unavailable.', ephemeral: true });
    const res = await query('SELECT * FROM staff_infractions WHERE id = $1', [caseId]);
    const row = res.rows[0];
    if (!row) return interaction.reply({ content: `Case #${caseId} not found.`, ephemeral: true });
    if (!canManageInfraction(interaction.member, interaction.guild, row.issuer_id)) {
      return interaction.reply({ content: 'You do not have permission to edit this infraction.', ephemeral: true });
    }

    const modal = new ModalBuilder()
      .setCustomId(`infract_edit_modal:${caseId}`)
      .setTitle(`Edit ${getRowCaseCode(row)}`.slice(0, 45));

    const reasonInput = new TextInputBuilder()
      .setCustomId('edit_reason')
      .setLabel('Reason')
      .setStyle(TextInputStyle.Paragraph)
      .setRequired(true)
      .setMaxLength(1000)
      .setValue((row.reason || '').slice(0, 1000));

    const durationInput = new TextInputBuilder()
      .setCustomId('edit_duration')
      .setLabel('Duration (optional)')
      .setStyle(TextInputStyle.Short)
      .setRequired(false)
      .setMaxLength(40);
    if (row.duration) durationInput.setValue(row.duration.slice(0, 40));

    const notesInput = new TextInputBuilder()
      .setCustomId('edit_notes')
      .setLabel('Notes (optional)')
      .setStyle(TextInputStyle.Paragraph)
      .setRequired(false)
      .setMaxLength(1000);
    const existingNotes = row.notes || row.custom_message || '';
    if (existingNotes) notesInput.setValue(existingNotes.slice(0, 1000));

    const proofInput = new TextInputBuilder()
      .setCustomId('edit_proof_url')
      .setLabel('Proof URL (optional, https://...)')
      .setStyle(TextInputStyle.Short)
      .setRequired(false)
      .setMaxLength(1000);
    if (row.proof_url) proofInput.setValue(String(row.proof_url).split('\n')[0].slice(0, 1000));

    modal.addComponents(
      new ActionRowBuilder().addComponents(reasonInput),
      new ActionRowBuilder().addComponents(durationInput),
      new ActionRowBuilder().addComponents(notesInput),
      new ActionRowBuilder().addComponents(proofInput)
    );
    return interaction.showModal(modal);
  }

  if (id.startsWith('infract_edit_modal:') && interaction.isModalSubmit()) {
    const caseId = Number(id.split(':')[1]);
    const existing = await query('SELECT * FROM staff_infractions WHERE id = $1', [caseId]);
    const row = existing.rows[0];
    if (!row) return interaction.reply({ content: `Case #${caseId} not found.`, ephemeral: true });
    if (!canManageInfraction(interaction.member, interaction.guild, row.issuer_id)) {
      return interaction.reply({ content: 'You do not have permission to edit this infraction.', ephemeral: true });
    }

    const reason = interaction.fields.getTextInputValue('edit_reason').trim();
    const duration = interaction.fields.getTextInputValue('edit_duration').trim() || null;
    const notes = interaction.fields.getTextInputValue('edit_notes').trim() || null;
    const proofUrl = interaction.fields.getTextInputValue('edit_proof_url').trim() || null;

    if (proofUrl && !/^https?:\/\/.+/i.test(proofUrl)) {
      return interaction.reply({ content: 'Proof URL must start with `http://` or `https://`.', ephemeral: true });
    }

    const updated = await query(
      `UPDATE staff_infractions
       SET reason = $1, duration = $2, custom_message = NULL, notes = $3, proof_url = $4, updated_at = NOW()
       WHERE id = $5 RETURNING *`,
      [reason, duration, notes, proofUrl, caseId]
    );
    const updatedRow = updated.rows[0];
    const caseCode = getRowCaseCode(updatedRow);

    await updatePostedInfractionMessage(interaction.guild, updatedRow);
    await sendAuditLog(interaction.client, 'staffLogs', {
      title: `Staff Infraction Edited | ${caseCode}`,
      subType: 'infraction',
      color: 0x00a1d8,
      fields: [
        { name: 'Staff Member', value: `${updatedRow.user_tag} (${updatedRow.user_id})`, inline: true },
        { name: 'Edited By', value: interaction.user.tag, inline: true },
        { name: 'Updated Reason', value: reason, inline: false },
      ],
    });

    return interaction.reply({ content: `Updated **${caseCode}** and refreshed the infraction embed.`, ephemeral: true });
  }

  // Revoke posted infraction button -> modal.
  if (id.startsWith('infract_revoke:')) {
    const caseId = Number(id.split(':')[1]);
    if (!canApproveInfraction(interaction.member, interaction.guild)) {
      return interaction.reply({ content: 'You do not have permission to revoke infractions.', ephemeral: true });
    }
    const modal = new ModalBuilder()
      .setCustomId(`infract_revoke_modal:${caseId}`)
      .setTitle(`Revoke Infraction Case #${caseId}`);

    const reasonInput = new TextInputBuilder()
      .setCustomId('revoke_reason')
      .setLabel('Reason for Revocation')
      .setStyle(TextInputStyle.Paragraph)
      .setPlaceholder('Why is this infraction being revoked?')
      .setRequired(true)
      .setMaxLength(500);

    modal.addComponents(new ActionRowBuilder().addComponents(reasonInput));
    return interaction.showModal(modal);
  }

  if (id.startsWith('infract_revoke_modal:') && interaction.isModalSubmit()) {
    const caseId = Number(id.split(':')[1]);
    if (!canApproveInfraction(interaction.member, interaction.guild)) {
      return interaction.reply({ content: 'You do not have permission to revoke infractions.', ephemeral: true });
    }
    const revokeReason = interaction.fields.getTextInputValue('revoke_reason').trim();
    try {
      const result = await revokeInfractionById(interaction.guild, caseId, interaction.user, revokeReason);
      return interaction.reply({
        content: `Revoked **Case #${caseId}**.${result.restoredCount ? ` Restored ${result.restoredCount} role(s).` : ''}`,
        ephemeral: true,
      });
    } catch (err) {
      return interaction.reply({ content: err.message, ephemeral: true });
    }
  }

  // Under Investigation (UI) restore roles / terminate buttons.
  if (id.startsWith('ui_restore:') || id.startsWith('ui_terminate:')) {
    const infCfg = getConfig().settings?.infractions || {};
    const canResolve =
      isBotAdmin(interaction.member, interaction.guild) ||
      Boolean(infCfg.investigatorRoleId && hasRoleOrAbove(interaction.member, infCfg.investigatorRoleId));

    if (!canResolve) {
      return interaction.reply({
        content: 'You do not have permission to resolve this investigation.',
        ephemeral: true,
      });
    }

    const restore = id.startsWith('ui_restore:');
    const targetUserId = id.split(':')[1];
    await interaction.deferReply();

    try {
      const result = await resolveInvestigation(interaction.guild, targetUserId, interaction.user, restore);
      const updatedEmbed = EmbedBuilder.from(interaction.message.embeds[0])
        .setColor(restore ? 0x10b981 : 0xb91c1c)
        .addFields({
          name: restore ? 'Investigation Cleared' : 'Staff Terminated',
          value: `Resolved by ${interaction.user.tag}${restore ? ` (${result.restoredCount}/${result.savedCount} roles restored)` : ''}`,
          inline: false,
        });

      await interaction.message.edit({ embeds: [updatedEmbed], components: [] }).catch(() => {});

      const closeRow = new ActionRowBuilder().addComponents(
        new ButtonBuilder()
          .setCustomId(`ticket_delete:${interaction.channelId}`)
          .setLabel('Delete Investigation Channel')
          .setStyle(ButtonStyle.Danger)
      );

      return interaction.editReply({
        content: restore
          ? `Investigation cleared for <@${targetUserId}>. Restored ${result.restoredCount} saved role(s).`
          : `Investigation concluded. <@${targetUserId}> has been terminated and suspended roles were not restored.`,
        components: [closeRow],
      });
    } catch (err) {
      return interaction.editReply(`Could not resolve investigation: ${err.message}`);
    }
  }

  // Media submission approve / deny buttons (Executive Management+ only).
  if (id.startsWith('media_approve:') || id.startsWith('media_deny:')) {
    const mediaCfg = getConfig().settings?.media || {};
    const canReview =
      isBotAdmin(interaction.member, interaction.guild) ||
      Boolean(mediaCfg.approverMinRoleId && hasRoleOrAbove(interaction.member, mediaCfg.approverMinRoleId));

    if (!canReview) {
      return interaction.reply({
        content: 'You do not have permission to approve or deny media submissions.',
        ephemeral: true,
      });
    }

    const approve = id.startsWith('media_approve:');
    const subId = Number(id.split(':')[1]);
    if (!isDatabaseConnected()) {
      return interaction.reply({ content: 'Database is unavailable.', ephemeral: true });
    }

    const res = await query('SELECT * FROM media_submissions WHERE id = $1', [subId]);
    const sub = res.rows[0];
    if (!sub) return interaction.reply({ content: 'Media submission not found.', ephemeral: true });
    if (sub.status !== 'pending') {
      return interaction.reply({ content: `This submission was already ${sub.status}.`, ephemeral: true });
    }

    let showcaseMsgId = null;
    if (approve) {
      const showcaseChannel =
        interaction.guild.channels.cache.get(mediaCfg.showcaseChannelId) ||
        (await interaction.guild.channels.fetch(mediaCfg.showcaseChannelId).catch(() => null));
      if (!showcaseChannel || !showcaseChannel.isTextBased()) {
        return interaction.reply({ content: 'Showcase channel is not configured or cannot be found.', ephemeral: true });
      }

      const uploader = await interaction.client.users.fetch(sub.user_id).catch(() => null);
      const showcaseEmbed = new EmbedBuilder()
        .setDescription(sub.caption)
        .setImage(sub.image_url)
        .setColor(getBrandColorInt())
        .addFields({ name: 'Uploaded By', value: `<@${sub.user_id}>`, inline: true })
        .setTimestamp();

      if (uploader) {
        showcaseEmbed.setAuthor({
          name: uploader.globalName || uploader.username,
          iconURL: uploader.displayAvatarURL({ size: 128 }),
        });
      }

      const posted = await showcaseChannel.send({ embeds: [showcaseEmbed] });
      showcaseMsgId = posted.id;
    }

    await query(
      `UPDATE media_submissions
       SET status = $1, reviewer_id = $2, reviewer_tag = $3, showcase_message_id = $4, reviewed_at = NOW()
       WHERE id = $5`,
      [approve ? 'approved' : 'denied', interaction.user.id, interaction.user.tag, showcaseMsgId, subId]
    );

    const uploaderMember = await interaction.guild.members.fetch(sub.user_id).catch(() => null);
    if (uploaderMember) {
      await sendMemberDm(uploaderMember, interaction.guild, {
        title: approve ? 'Media Submission Approved' : 'Media Submission Denied',
        description: approve
          ? `Your showcase submission (#${subId}) was approved and published to <#${mediaCfg.showcaseChannelId}>.`
          : `Your showcase submission (#${subId}) was not approved.`,
        fields: [{ name: 'Caption', value: sub.caption.slice(0, 500), inline: false }],
        color: approve ? 0x10b981 : 0xb91c1c,
        category: 'media',
      });
    }

    const updatedEmbed = EmbedBuilder.from(interaction.message.embeds[0])
      .setColor(approve ? 0x10b981 : 0xb91c1c)
      .addFields({
        name: approve ? 'Approved By' : 'Denied By',
        value: `${interaction.user.tag} (<@${interaction.user.id}>)`,
        inline: false,
      });

    return interaction.update({ embeds: [updatedEmbed], components: [] });
  }

  // Role request approve / deny buttons.
  if (id.startsWith('rolereq_approve:') || id.startsWith('rolereq_deny:')) {
    if (!isStaffMember(interaction.member, interaction.guild)) {
      return interaction.reply({ content: 'Only staff can review role requests.', ephemeral: true });
    }
    const approve = id.startsWith('rolereq_approve:');
    const reqId = Number(id.split(':')[1]);
    if (!isDatabaseConnected()) {
      return interaction.reply({ content: 'Database is unavailable.', ephemeral: true });
    }

    const res = await query('SELECT * FROM role_requests WHERE id = $1', [reqId]);
    const reqRow = res.rows[0];
    if (!reqRow) {
      return interaction.reply({ content: 'Role request record not found.', ephemeral: true });
    }
    if (reqRow.status !== 'pending') {
      return interaction.reply({ content: `This request was already ${reqRow.status}.`, ephemeral: true });
    }

    const targetMember = await interaction.guild.members.fetch(reqRow.user_id).catch(() => null);
    if (approve && targetMember) {
      await targetMember.roles.add(reqRow.role_id, `Role request #${reqId} approved by ${interaction.user.tag}`).catch(() => {});
    }

    const nextStatus = approve ? 'approved' : 'denied';
    await query(
      `UPDATE role_requests SET status = $1, reviewer_id = $2, reviewer_tag = $3, reviewed_at = NOW() WHERE id = $4`,
      [nextStatus, interaction.user.id, interaction.user.tag, reqId]
    );

    if (targetMember) {
      await sendMemberDm(targetMember, interaction.guild, {
        title: approve ? 'Role Request Approved' : 'Role Request Denied',
        description: approve
          ? `Your request for **${reqRow.role_name}** has been approved and the role has been assigned.`
          : `Your request for **${reqRow.role_name}** was denied.`,
        fields: [
          { name: 'Role', value: reqRow.role_name, inline: true },
          { name: 'Reviewed By', value: interaction.user.tag, inline: true },
        ],
        color: approve ? 0x10b981 : 0xb91c1c,
        category: 'roleRequests',
      });
    }

    const updatedEmbed = EmbedBuilder.from(interaction.message.embeds[0])
      .setColor(approve ? 0x10b981 : 0xb91c1c)
      .addFields({
        name: approve ? 'Approved By' : 'Denied By',
        value: `${interaction.user.tag} (<@${interaction.user.id}>)`,
        inline: false,
      });

    await interaction.update({ embeds: [updatedEmbed], components: [] });

    await sendAuditLog(interaction.client, 'roleRequestLogs', {
      title: `Role Request #${reqId} ${approve ? 'Approved' : 'Denied'}`,
      fields: [
        { name: 'Requester', value: `${reqRow.user_tag} (${reqRow.user_id})`, inline: true },
        { name: 'Role', value: reqRow.role_name, inline: true },
        { name: 'Reviewer', value: interaction.user.tag, inline: true },
      ],
      color: approve ? 0x10b981 : 0xb91c1c,
    });
    return;
  }

  // Ticket panel button -> opens an ephemeral live category dropdown (never gets stuck on 1 selection).
  if (id === 'ticket_open_menu') {
    const categories = getConfig().settings?.tickets?.categories || ['General Support'];
    if (categories.length <= 1) {
      const onlyCat = categories[0] || 'General Support';
      if (isStaffReportCategory(onlyCat)) {
        await interaction.deferReply({ ephemeral: true });
        const draft = createStaffReportDraft({
          guildId: interaction.guildId,
          openerId: interaction.user.id,
          category: onlyCat,
          reportedUserId: null,
          details: '',
          proofLink: '',
          proofFileUrl: '',
          proofFileName: '',
        });
        const payload = await buildStaffReportDraftPayload(interaction.guild, draft);
        return interaction.editReply(payload);
      }
      await interaction.deferReply({ ephemeral: true });
      try {
        const { channel, ticketNumber } = await openTicketForUser(interaction.guild, interaction.user, onlyCat);
        return interaction.editReply(`Created Ticket #${ticketNumber}: <#${channel.id}>`);
      } catch (err) {
        return interaction.editReply(`Could not open ticket: ${err.message}`);
      }
    }

    const selectRow = new ActionRowBuilder().addComponents(
      new StringSelectMenuBuilder()
        .setCustomId('ticket_category_select')
        .setPlaceholder('Choose a ticket category...')
        .addOptions(categories.slice(0, 25).map((c) => ({ label: c, value: c })))
    );

    return interaction.reply({
      content: 'Select the category that best fits your inquiry:',
      components: [selectRow],
      ephemeral: true,
    });
  }

  // Ticket panel open button or category select menu.
  if (id === 'ticket_open_panel' || id === 'ticket_category_select') {
    const category = interaction.isStringSelectMenu() ? interaction.values[0] : 'General Support';
    const isEphemeralSource = Boolean(interaction.message?.flags?.has(MessageFlags.Ephemeral));

    // Reset older public select menus so they never stay stuck on one selection.
    if (interaction.isStringSelectMenu() && !isEphemeralSource) {
      interaction.message.edit({ components: interaction.message.components }).catch(() => {});
    }

    // Staff Report tickets open an interactive setup with a Staff Team dropdown, details, and mandatory proof.
    if (isStaffReportCategory(category)) {
      if (isEphemeralSource) {
        await interaction.deferUpdate();
      } else {
        await interaction.deferReply({ ephemeral: true });
      }
      const draft = createStaffReportDraft({
        guildId: interaction.guildId,
        openerId: interaction.user.id,
        category,
        reportedUserId: null,
        details: '',
        proofLink: '',
        proofFileUrl: '',
        proofFileName: '',
      });
      const payload = await buildStaffReportDraftPayload(interaction.guild, draft);
      return interaction.editReply({ content: '', ...payload });
    }

    if (isEphemeralSource) {
      await interaction.deferUpdate();
    } else {
      await interaction.deferReply({ ephemeral: true });
    }
    try {
      const { channel, ticketNumber } = await openTicketForUser(interaction.guild, interaction.user, category);
      return interaction.editReply({
        content: `Created Ticket #${ticketNumber}: <#${channel.id}>`,
        embeds: [],
        components: [],
      });
    } catch (err) {
      return interaction.editReply({ content: `Could not open ticket: ${err.message}`, embeds: [], components: [] });
    }
  }

  // Staff Report draft: member dropdown (StringSelect for Staff Team or UserSelect fallback).
  if (id.startsWith('sr_draft_member:') && (interaction.isStringSelectMenu() || interaction.isUserSelectMenu())) {
    const draftId = id.split(':')[1];
    const draft = getStaffReportDraft(draftId);
    if (!draft) {
      return interaction.reply({ content: 'This Staff Report setup expired. Select Staff Report again.', ephemeral: true });
    }
    if (draft.openerId !== interaction.user.id) {
      return interaction.reply({ content: 'Only the user who started this report can edit it.', ephemeral: true });
    }
    const selectedId = interaction.values?.[0] || null;
    if (selectedId === interaction.user.id) {
      return interaction.reply({ content: 'You cannot report yourself.', ephemeral: true });
    }
    draft.reportedUserId = selectedId;
    const payload = await buildStaffReportDraftPayload(interaction.guild, draft);
    return interaction.update(payload);
  }

  // Staff Report draft: details & proof link modal.
  if (id.startsWith('sr_draft_details:')) {
    const draftId = id.split(':')[1];
    const draft = getStaffReportDraft(draftId);
    if (!draft) {
      return interaction.reply({ content: 'This Staff Report setup expired. Select Staff Report again.', ephemeral: true });
    }
    if (draft.openerId !== interaction.user.id) {
      return interaction.reply({ content: 'Only the user who started this report can edit it.', ephemeral: true });
    }

    const modal = new ModalBuilder()
      .setCustomId(`sr_draft_details_modal:${draft.id}`)
      .setTitle('Staff Report Details & Proof Link');

    const detailsInput = new TextInputBuilder()
      .setCustomId('sr_details')
      .setLabel('Details of the Misconduct')
      .setStyle(TextInputStyle.Paragraph)
      .setPlaceholder('Describe what happened in detail...')
      .setRequired(true)
      .setMaxLength(1000);
    if (draft.details) detailsInput.setValue(draft.details.slice(0, 1000));

    const linkInput = new TextInputBuilder()
      .setCustomId('sr_proof_link')
      .setLabel('Proof Link (optional if uploading a file)')
      .setStyle(TextInputStyle.Short)
      .setPlaceholder('https://... (screenshot, clip, or message link)')
      .setRequired(false)
      .setMaxLength(1000);
    if (draft.proofLink) linkInput.setValue(draft.proofLink.slice(0, 1000));

    modal.addComponents(
      new ActionRowBuilder().addComponents(detailsInput),
      new ActionRowBuilder().addComponents(linkInput)
    );
    return interaction.showModal(modal);
  }

  if (id.startsWith('sr_draft_details_modal:') && interaction.isModalSubmit()) {
    const draftId = id.split(':')[1];
    const draft = getStaffReportDraft(draftId);
    if (!draft) {
      return interaction.reply({ content: 'This Staff Report setup expired. Select Staff Report again.', ephemeral: true });
    }
    const details = interaction.fields.getTextInputValue('sr_details').trim();
    const proofLink = interaction.fields.getTextInputValue('sr_proof_link').trim();
    if (proofLink && !/^https?:\/\/.+/i.test(proofLink)) {
      return interaction.reply({ content: 'Proof link must start with `http://` or `https://`.', ephemeral: true });
    }
    draft.details = details;
    draft.proofLink = proofLink;

    const payload = await buildStaffReportDraftPayload(interaction.guild, draft);
    if (interaction.isFromMessage()) {
      return interaction.update(payload);
    }
    return interaction.reply({ ...payload, ephemeral: true });
  }

  // Staff Report draft: upload proof file in channel (silently deleted).
  if (id.startsWith('sr_draft_upload:')) {
    const draftId = id.split(':')[1];
    const draft = getStaffReportDraft(draftId);
    if (!draft) {
      return interaction.reply({ content: 'This Staff Report setup expired. Select Staff Report again.', ephemeral: true });
    }
    if (draft.openerId !== interaction.user.id) {
      return interaction.reply({ content: 'Only the user who started this report can upload proof.', ephemeral: true });
    }

    await interaction.reply({
      content: 'Upload your proof file (screenshot, image, or video) in this channel within **45 seconds**. The bot will attach it to your report and delete your message automatically.',
      ephemeral: true,
    });

    try {
      const collected = await interaction.channel.awaitMessages({
        filter: (m) => m.author.id === interaction.user.id && m.attachments.size > 0,
        max: 1,
        time: 45_000,
      });
      const msg = collected.first();
      const att = msg?.attachments?.first();
      if (!msg || !att) {
        return interaction.editReply('Timed out waiting for a file upload. Click **Upload Proof File** again to retry.');
      }

      draft.proofFileUrl = att.url;
      draft.proofFileName = att.name || 'proof-file';
      markSuppressedDelete(msg.id);
      await msg.delete().catch(() => {});

      const payload = await buildStaffReportDraftPayload(interaction.guild, draft);
      return interaction.editReply({
        content: `Attached proof file **${draft.proofFileName}**. Review and click **Submit Staff Report** below:`,
        ...payload,
      });
    } catch {
      return interaction.editReply('Timed out waiting for a file upload.').catch(() => {});
    }
  }

  // Staff Report draft: cancel.
  if (id.startsWith('sr_draft_cancel:')) {
    const draftId = id.split(':')[1];
    deleteStaffReportDraft(draftId);
    return interaction.update({ content: 'Staff Report cancelled.', embeds: [], components: [] });
  }

  // Staff Report draft: submit (enforces reported member, details, AND proof).
  if (id.startsWith('sr_draft_submit:')) {
    const draftId = id.split(':')[1];
    const draft = getStaffReportDraft(draftId);
    if (!draft) {
      return interaction.reply({ content: 'This Staff Report setup expired. Select Staff Report again.', ephemeral: true });
    }
    if (draft.openerId !== interaction.user.id) {
      return interaction.reply({ content: 'Only the user who started this report can submit it.', ephemeral: true });
    }

    const missing = [];
    if (!draft.reportedUserId) missing.push('select the **Reported Staff Member** from the dropdown');
    if (!draft.details) missing.push('enter **Report Details**');
    if (!draft.proofFileUrl && !draft.proofLink) missing.push('attach **Proof** (click **Upload Proof File** or add a **Proof Link**)');

    if (missing.length) {
      return interaction.reply({
        content: `Before submitting, please ${missing.join(', ')}.`,
        ephemeral: true,
      });
    }

    await interaction.deferUpdate();
    try {
      const deniedMember = await interaction.guild.members.fetch(draft.reportedUserId).catch(() => null);
      const { channel, ticketNumber } = await openTicketForUser(
        interaction.guild,
        interaction.user,
        draft.category || 'Staff Report',
        draft.details,
        {
          deniedMember,
          reportedInput: draft.reportedUserId,
          proofLink: draft.proofLink || null,
          proofFileUrl: draft.proofFileUrl || null,
          proofFileName: draft.proofFileName || null,
        }
      );
      deleteStaffReportDraft(draftId);
      const denyNote = deniedMember ? ` Access has been denied to **${deniedMember.user.tag}**.` : '';
      return interaction.editReply({
        content: `Created Staff Report Ticket #${ticketNumber}: <#${channel.id}>.${denyNote}`,
        embeds: [],
        components: [],
      });
    } catch (err) {
      return interaction.followUp({ content: `Could not open ticket: ${err.message}`, ephemeral: true });
    }
  }

  if (id.startsWith('ticket_claim:')) {
    if (!isStaffMember(interaction.member, interaction.guild)) {
      return interaction.reply({ content: 'Only staff can claim tickets.', ephemeral: true });
    }
    if (isDatabaseConnected()) {
      await query('UPDATE tickets SET claimed_by = $1 WHERE channel_id = $2', [
        interaction.user.id,
        interaction.channelId,
      ]);
    }
    return interaction.reply(`Ticket claimed by <@${interaction.user.id}>.`);
  }

  if (id.startsWith('ticket_close:')) {
    await interaction.deferReply({ ephemeral: true });
    await closeTicketChannel(interaction.channel, interaction.user, 'Closed via button');
    return interaction
      .editReply('Ticket transcript and media archived to the logging channel. Deleting this ticket channel...')
      .catch(() => {});
  }

  if (id.startsWith('ticket_reopen:')) {
    if (!isStaffMember(interaction.member, interaction.guild)) {
      return interaction.reply({ content: 'Only staff can reopen tickets.', ephemeral: true });
    }
    await interaction.deferReply({ ephemeral: true });
    await reopenTicketChannel(interaction.channel, interaction.user);
    return interaction.editReply('Ticket reopened.');
  }

  if (id.startsWith('ticket_delete:')) {
    if (!isStaffMember(interaction.member, interaction.guild)) {
      return interaction.reply({ content: 'Only staff can delete ticket channels.', ephemeral: true });
    }
    await interaction.reply('Deleting ticket channel in 3 seconds...');
    setTimeout(() => interaction.channel.delete('Ticket deleted by staff').catch(() => {}), 3000);
    return;
  }

function createRandomMathChallenge() {
  const mode = Math.floor(Math.random() * 3);
  if (mode === 0) {
    const a = Math.floor(Math.random() * 14) + 3;
    const b = Math.floor(Math.random() * 12) + 2;
    return { prompt: `What is ${a} + ${b}?`, answer: String(a + b) };
  }
  if (mode === 1) {
    const b = Math.floor(Math.random() * 9) + 2;
    const a = b + Math.floor(Math.random() * 12) + 2;
    return { prompt: `What is ${a} - ${b}?`, answer: String(a - b) };
  }
  const a = Math.floor(Math.random() * 7) + 2;
  const b = Math.floor(Math.random() * 7) + 2;
  return { prompt: `What is ${a} x ${b}?`, answer: String(a * b) };
}

function showMathVerificationModal(interaction) {
  const challenge = createRandomMathChallenge();
  const nonce = `${Date.now()}_${Math.floor(Math.random() * 10000)}`;
  pendingCaptchas.set(interaction.user.id, { answer: challenge.answer, expiresAt: Date.now() + 180_000 });

  // Unique customId per attempt prevents Discord from caching the previous modal prompt or input.
  const modal = new ModalBuilder().setCustomId(`verify_captcha_modal:${nonce}`).setTitle('Verification Check');
  const input = new TextInputBuilder()
    .setCustomId('captcha_answer')
    .setLabel(challenge.prompt)
    .setStyle(TextInputStyle.Short)
    .setRequired(true)
    .setMaxLength(5);

  modal.addComponents(new ActionRowBuilder().addComponents(input));
  return interaction.showModal(modal);
}

  // Verification flow (rules acceptance + random math challenge).
  if (id === 'verify_start') {
    const verifyCfg = getConfig().settings?.verification || {};
    if (verifyCfg.requireRules) {
      const embed = new EmbedBuilder()
        .setTitle('Server Rules Confirmation')
        .setDescription(verifyCfg.rulesText || 'Please follow Discord Terms of Service and all server rules at all times.')
        .setColor(getBrandColorInt());
      const row = new ActionRowBuilder().addComponents(
        new ButtonBuilder().setCustomId('verify_accept_rules').setLabel('I Accept the Rules').setStyle(ButtonStyle.Success)
      );
      return interaction.reply({ embeds: [embed], components: [row], ephemeral: true });
    }
    if (verifyCfg.antiBotChallenge) {
      return showMathVerificationModal(interaction);
    }
    return completeVerification(interaction);
  }

  if (id === 'verify_accept_rules') {
    const verifyCfg = getConfig().settings?.verification || {};
    if (!verifyCfg.antiBotChallenge) {
      return completeVerification(interaction);
    }
    return showMathVerificationModal(interaction);
  }

  if (id.startsWith('verify_captcha_modal') && interaction.isModalSubmit()) {
    const record = pendingCaptchas.get(interaction.user.id);
    pendingCaptchas.delete(interaction.user.id);

    if (!record || Date.now() > record.expiresAt) {
      return interaction.reply({ content: 'Verification timed out. Click Verify again.', ephemeral: true });
    }

    const supplied = interaction.fields.getTextInputValue('captcha_answer').trim();
    if (supplied !== record.answer) {
      return interaction.reply({ content: 'Incorrect answer. Click Verify to try again.', ephemeral: true });
    }
    return completeVerification(interaction);
  }

  // Suggestion voting buttons.
  if (id.startsWith('suggest_up:') || id.startsWith('suggest_down:')) {
    const isUp = id.startsWith('suggest_up:');
    const sugId = Number(id.split(':')[1]);
    if (!isDatabaseConnected()) return interaction.reply({ content: 'Database unavailable.', ephemeral: true });

    const res = await query('SELECT * FROM suggestions WHERE id = $1', [sugId]);
    const sug = res.rows[0];
    if (!sug) return interaction.reply({ content: 'Suggestion not found.', ephemeral: true });

    const up = new Set(Array.isArray(sug.upvotes) ? sug.upvotes : []);
    const down = new Set(Array.isArray(sug.downvotes) ? sug.downvotes : []);

    if (isUp) {
      down.delete(interaction.user.id);
      if (up.has(interaction.user.id)) up.delete(interaction.user.id);
      else up.add(interaction.user.id);
    } else {
      up.delete(interaction.user.id);
      if (down.has(interaction.user.id)) down.delete(interaction.user.id);
      else down.add(interaction.user.id);
    }

    await query('UPDATE suggestions SET upvotes = $1::jsonb, downvotes = $2::jsonb WHERE id = $3', [
      JSON.stringify(Array.from(up)),
      JSON.stringify(Array.from(down)),
      sugId,
    ]);

    const row = new ActionRowBuilder().addComponents(
      new ButtonBuilder().setCustomId(`suggest_up:${sugId}`).setLabel(`Upvote (${up.size})`).setStyle(ButtonStyle.Success),
      new ButtonBuilder().setCustomId(`suggest_down:${sugId}`).setLabel(`Downvote (${down.size})`).setStyle(ButtonStyle.Danger)
    );
    return interaction.update({ components: [row] });
  }

  // Poll voting buttons.
  if (id.startsWith('poll_vote:')) {
    const [, pollIdRaw, optIdxRaw] = id.split(':');
    const pollId = Number(pollIdRaw);
    const optIdx = Number(optIdxRaw);
    if (!isDatabaseConnected()) return interaction.reply({ content: 'Database unavailable.', ephemeral: true });

    const res = await query('SELECT * FROM polls WHERE id = $1', [pollId]);
    const poll = res.rows[0];
    if (!poll || poll.ended) {
      return interaction.reply({ content: 'This poll has already ended.', ephemeral: true });
    }

    const votes = poll.votes && typeof poll.votes === 'object' ? { ...poll.votes } : {};
    votes[interaction.user.id] = optIdx;
    await query('UPDATE polls SET votes = $1::jsonb WHERE id = $2', [JSON.stringify(votes), pollId]);

    const options = Array.isArray(poll.options) ? poll.options : [];
    const counts = options.map((_, i) => Object.values(votes).filter((v) => v === i).length);
    const total = counts.reduce((a, b) => a + b, 0);

    const lines = options.map((opt, i) => {
      const pct = total ? Math.round((counts[i] / total) * 100) : 0;
      return `**${i + 1}. ${opt}** - ${counts[i]} vote(s) (${pct}%)`;
    });

    const embed = EmbedBuilder.from(interaction.message.embeds[0])
      .setDescription(lines.join('\n'))
      .setFooter({ text: `${total} total vote(s)` });

    return interaction.update({ embeds: [embed] });
  }

  // Giveaway entry toggle button.
  if (id.startsWith('giveaway_enter:')) {
    const gwId = Number(id.split(':')[1]);
    if (!isDatabaseConnected()) return interaction.reply({ content: 'Database unavailable.', ephemeral: true });

    const res = await query('SELECT * FROM giveaways WHERE id = $1', [gwId]);
    const gw = res.rows[0];
    if (!gw || gw.ended) {
      return interaction.reply({ content: 'This giveaway has already ended.', ephemeral: true });
    }

    const entries = new Set(Array.isArray(gw.entries) ? gw.entries : []);
    let joined = false;
    if (entries.has(interaction.user.id)) {
      entries.delete(interaction.user.id);
    } else {
      entries.add(interaction.user.id);
      joined = true;
    }

    await query('UPDATE giveaways SET entries = $1::jsonb WHERE id = $2', [
      JSON.stringify(Array.from(entries)),
      gwId,
    ]);

    const row = new ActionRowBuilder().addComponents(
      new ButtonBuilder()
        .setCustomId(`giveaway_enter:${gwId}`)
        .setLabel(`Enter Giveaway (${entries.size})`)
        .setStyle(ButtonStyle.Primary)
    );
    await interaction.message.edit({ components: [row] }).catch(() => {});
    return interaction.reply({
      content: joined ? `Entered giveaway for **${gw.prize}**.` : `Removed your entry from **${gw.prize}**.`,
      ephemeral: true,
    });
  }

  // Ban Appeal Approve & Unban / Deny buttons.
  if (id.startsWith('appeal_approve:') || id.startsWith('appeal_deny:')) {
    const canReview =
      isBotAdmin(interaction.member, interaction.guild) ||
      isStaffMember(interaction.member, interaction.guild) ||
      Boolean(interaction.member?.permissions?.has('BanMembers'));
    if (!canReview) {
      return interaction.reply({ content: 'You do not have permission to review ban appeals.', ephemeral: true });
    }
    if (!isDatabaseConnected()) {
      return interaction.reply({ content: 'Database is unavailable.', ephemeral: true });
    }

    const appealId = Number(id.split(':')[1]);
    const res = await query('SELECT * FROM ban_appeals WHERE id = $1', [appealId]);
    const appeal = res.rows[0];
    if (!appeal) return interaction.reply({ content: `Ban Appeal #${appealId} not found.`, ephemeral: true });
    if (appeal.status !== 'pending') {
      return interaction.reply({ content: `Ban Appeal #${appealId} is already \`${appeal.status}\`.`, ephemeral: true });
    }

    if (id.startsWith('appeal_approve:')) {
      await interaction.deferUpdate();
      await interaction.guild.members
        .unban(appeal.user_id, `Ban appeal #${appealId} approved by ${interaction.user.tag}`)
        .catch(() => {});

      await query(
        `UPDATE ban_appeals SET status = 'approved', reviewer_id = $1, reviewer_tag = $2, reviewed_at = NOW() WHERE id = $3`,
        [interaction.user.id, interaction.user.tag, appealId]
      );

      let inviteUrl = (getConfig().settings?.inviteUrl || '').trim();
      if (!inviteUrl) {
        const ch =
          interaction.guild.channels.cache.get(getConfig().settings?.channels?.welcome) ||
          interaction.guild.systemChannel ||
          interaction.guild.channels.cache.find((c) => c.isTextBased() && !c.isThread());
        if (ch && typeof ch.createInvite === 'function') {
          const inv = await ch
            .createInvite({ maxAge: 7 * 24 * 60 * 60, maxUses: 1, unique: true, reason: `Ban appeal #${appealId} approved` })
            .catch(() => null);
          if (inv?.url) inviteUrl = inv.url;
        }
      }

      const applicant = await interaction.client.users.fetch(appeal.user_id).catch(() => null);
      let dmSent = false;
      if (applicant) {
        dmSent = await sendMemberDm(applicant, interaction.guild, {
          title: `Ban Appeal Approved (#${appealId})`,
          description: `Your ban appeal has been approved and your ban has been lifted.${inviteUrl ? `\n\nRejoin the server using this invite link:\n${inviteUrl}` : ''}`,
          fields: [
            { name: 'Reviewed By', value: interaction.user.tag, inline: true },
            ...(inviteUrl ? [{ name: 'Server Invite', value: inviteUrl, inline: false }] : []),
          ],
          color: 0x10b981,
          category: 'moderation',
        });
      }

      const updatedEmbed = EmbedBuilder.from(interaction.message.embeds[0])
        .setColor(0x10b981)
        .addFields({
          name: 'Approved & Unbanned',
          value: `By ${interaction.user.tag}${dmSent ? ' (DM + invite sent)' : ' (could not DM user)'}`,
          inline: false,
        });

      await interaction.editReply({ embeds: [updatedEmbed], components: [] });

      await sendAuditLog(interaction.client, 'modLogs', {
        title: `Ban Appeal #${appealId} Approved (Unbanned)`,
        color: 0x10b981,
        fields: [
          { name: 'User', value: `${appeal.user_tag} (${appeal.user_id})`, inline: true },
          { name: 'Approved By', value: interaction.user.tag, inline: true },
        ],
      });
      return;
    }

    // appeal_deny -> modal for optional reason.
    const modal = new ModalBuilder()
      .setCustomId(`appeal_deny_modal:${appealId}`)
      .setTitle(`Deny Ban Appeal #${appealId}`);
    const reasonInput = new TextInputBuilder()
      .setCustomId('appeal_deny_reason')
      .setLabel('Reason for Denial (optional)')
      .setStyle(TextInputStyle.Paragraph)
      .setPlaceholder('Optional note sent to the applicant...')
      .setRequired(false)
      .setMaxLength(500);
    modal.addComponents(new ActionRowBuilder().addComponents(reasonInput));
    return interaction.showModal(modal);
  }

  if (id.startsWith('appeal_deny_modal:') && interaction.isModalSubmit()) {
    const canReview =
      isBotAdmin(interaction.member, interaction.guild) ||
      isStaffMember(interaction.member, interaction.guild) ||
      Boolean(interaction.member?.permissions?.has('BanMembers'));
    if (!canReview) {
      return interaction.reply({ content: 'You do not have permission to review ban appeals.', ephemeral: true });
    }
    const appealId = Number(id.split(':')[1]);
    const denyReason = interaction.fields.getTextInputValue('appeal_deny_reason').trim() || 'No reason provided.';

    const res = await query(
      `UPDATE ban_appeals
       SET status = 'denied', reviewer_id = $1, reviewer_tag = $2, review_note = $3, reviewed_at = NOW()
       WHERE id = $4 AND status = 'pending'
       RETURNING *`,
      [interaction.user.id, interaction.user.tag, denyReason, appealId]
    );
    const appeal = res.rows[0];
    if (!appeal) return interaction.reply({ content: `Ban Appeal #${appealId} is no longer pending.`, ephemeral: true });

    const applicant = await interaction.client.users.fetch(appeal.user_id).catch(() => null);
    if (applicant) {
      await sendMemberDm(applicant, interaction.guild, {
        title: `Ban Appeal Denied (#${appealId})`,
        description: 'Your ban appeal was reviewed and denied.',
        fields: [{ name: 'Reason', value: denyReason, inline: false }],
        color: 0xb91c1c,
        category: 'moderation',
      });
    }

    const updatedEmbed = interaction.message?.embeds?.[0]
      ? EmbedBuilder.from(interaction.message.embeds[0])
          .setColor(0xb91c1c)
          .addFields({ name: 'Denied', value: `By ${interaction.user.tag}: ${denyReason}`, inline: false })
      : null;

    if (interaction.isFromMessage() && updatedEmbed) {
      await interaction.update({ embeds: [updatedEmbed], components: [] });
    } else {
      await interaction.reply({ content: `Denied Ban Appeal #${appealId}.`, ephemeral: true });
    }

    await sendAuditLog(interaction.client, 'modLogs', {
      title: `Ban Appeal #${appealId} Denied`,
      color: 0xb91c1c,
      fields: [
        { name: 'User', value: `${appeal.user_tag} (${appeal.user_id})`, inline: true },
        { name: 'Denied By', value: interaction.user.tag, inline: true },
        { name: 'Reason', value: denyReason, inline: false },
      ],
    });
    return;
  }

  // Invite Review buttons (View Invite / Accept / Deny).
  if (id.startsWith('invite_view:') || id.startsWith('invite_accept:') || id.startsWith('invite_deny:')) {
    const automodCfg = getConfig().settings?.automod || {};
    const reviewerRoleId = automodCfg.inviteReviewerRoleId || '';
    const canReviewInvite =
      isBotAdmin(interaction.member, interaction.guild) ||
      (reviewerRoleId
        ? hasRoleOrAbove(interaction.member, reviewerRoleId)
        : isStaffMember(interaction.member, interaction.guild));

    if (!canReviewInvite) {
      return interaction.reply({ content: 'You do not have permission to review invite links.', ephemeral: true });
    }
    if (!isDatabaseConnected()) {
      return interaction.reply({ content: 'Database is unavailable.', ephemeral: true });
    }

    const reviewId = Number(id.split(':')[1]);
    const res = await query('SELECT * FROM invite_reviews WHERE id = $1', [reviewId]);
    const row = res.rows[0];
    if (!row) {
      return interaction.reply({ content: 'Invite review record not found.', ephemeral: true });
    }

    if (id.startsWith('invite_view:')) {
      // Putting the raw invite URL in message content triggers Discord's native server preview card inside the ephemeral reply.
      const serverLine = row.target_guild_name ? `**Server:** ${row.target_guild_name}\n` : '';
      const msgSnippet = row.original_content ? `\n**Original Message:**\n> ${row.original_content.slice(0, 800)}` : '';
      return interaction.reply({
        content: `**Invite Review #${row.id}**\n**Sent By:** <@${row.author_id}> (${row.author_tag})\n${serverLine}${row.full_url}${msgSnippet}`,
        ephemeral: true,
      });
    }

    if (row.status !== 'pending') {
      return interaction.reply({
        content: `This invite was already marked as \`${row.status}\` by ${row.reviewer_tag || 'staff'}.`,
        ephemeral: true,
      });
    }

    const accept = id.startsWith('invite_accept:');
    const nextStatus = accept ? 'allowed' : 'denied';
    await query(
      `UPDATE invite_reviews
       SET status = $1, reviewer_id = $2, reviewer_tag = $3, reviewed_at = NOW()
       WHERE id = $4`,
      [nextStatus, interaction.user.id, interaction.user.tag, reviewId]
    );

    let automodNote = '';
    if (!accept) {
      const added = await addInviteToDiscordAutomod(interaction.guild, row.code);
      if (added.added) {
        automodNote = ` and added to Discord AutoMod (${added.ruleName})`;
      }
    }

    const label = row.target_guild_name ? `**${row.target_guild_name}**` : `that invite`;
    const updatedEmbed = new EmbedBuilder()
      .setTitle(accept ? 'Invite Approved' : 'Invite Denied')
      .setDescription(
        accept
          ? `Approved by <@${interaction.user.id}>. Future links to ${label} are now allowed.`
          : `Denied by <@${interaction.user.id}>. Future links to ${label} are blocked${automodNote}.`
      )
      .setColor(accept ? 0x10b981 : 0xb91c1c)
      .setTimestamp();

    await interaction.update({ embeds: [updatedEmbed], components: [] });

    await sendAuditLog(interaction.client, 'automodLogs', {
      title: accept ? `Invite Approved (#${row.id})` : `Invite Denied (#${row.id})`,
      color: accept ? 0x10b981 : 0xb91c1c,
      fields: [
        { name: 'Reviewed By', value: interaction.user.tag, inline: true },
        { name: 'Sent By', value: `${row.author_tag} (${row.author_id})`, inline: true },
        {
          name: 'Invite',
          value: `${row.full_url}${row.target_guild_name ? ` (${row.target_guild_name})` : ''}`,
          inline: false,
        },
      ],
    });
    return;
  }

  // Staff Infraction Appeal button (clicked in the member's DM) -> modal.
  if (id.startsWith('infract_appeal:')) {
    if (!isDatabaseConnected()) {
      return interaction.reply({ content: 'Database is currently unavailable.', ephemeral: true });
    }
    const caseId = Number(id.split(':')[1]);
    const res = await query('SELECT * FROM staff_infractions WHERE id = $1', [caseId]);
    const row = res.rows[0];
    if (!row) {
      return interaction.reply({ content: 'This infraction record could not be found.', ephemeral: true });
    }
    if (row.user_id !== interaction.user.id) {
      return interaction.reply({ content: 'Only the infracted member can appeal this infraction.', ephemeral: true });
    }
    if (NON_APPEALABLE_STAGES.has(row.stage)) {
      return interaction.reply({ content: 'This infraction cannot be appealed here.', ephemeral: true });
    }
    const isActive = row.active && (!row.status || row.status === 'active');
    if (!isActive) {
      return interaction.reply({ content: 'This infraction is no longer active and cannot be appealed.', ephemeral: true });
    }

    const createdMs = new Date(row.created_at).getTime();
    if (Number.isFinite(createdMs)) {
      const now = Date.now();
      const appealableAt = createdMs + APPEAL_COOLDOWN_MS;
      const permanentAt = appealableAt + APPEAL_WINDOW_MS;
      if (now < appealableAt) {
        const ts = Math.floor(appealableAt / 1000);
        return interaction.reply({
          content: `Infractions become appealable 12 hours after being issued. You can appeal this infraction <t:${ts}:R> (<t:${ts}:f>).`,
          ephemeral: true,
        });
      }
      if (now > permanentAt) {
        return interaction.reply({
          content:
            'This infraction is now permanent (the 2-day appeal window has closed) and can no longer be appealed here. If you still want to appeal, please open a ticket.',
          ephemeral: true,
        });
      }
    }

    const existing = await query(
      `SELECT id, status FROM infraction_appeals WHERE infraction_id = $1 AND status = 'pending' LIMIT 1`,
      [caseId]
    );
    if (existing.rows.length) {
      return interaction.reply({
        content: `You already have a pending appeal (#${existing.rows[0].id}) for this infraction.`,
        ephemeral: true,
      });
    }

    const caseCode = getRowCaseCode(row);
    const modal = new ModalBuilder()
      .setCustomId(`infract_appeal_modal:${caseId}`)
      .setTitle(`Appeal ${caseCode}`.slice(0, 45));

    const reasonInput = new TextInputBuilder()
      .setCustomId('infract_appeal_reason')
      .setLabel('Why should this infraction be appealed?')
      .setStyle(TextInputStyle.Paragraph)
      .setPlaceholder('Explain clearly why you believe this infraction should be reviewed or revoked...')
      .setRequired(true)
      .setMaxLength(1000);

    const responsibilityInput = new TextInputBuilder()
      .setCustomId('infract_appeal_responsibility')
      .setLabel('How do you take responsibility for actions?')
      .setStyle(TextInputStyle.Paragraph)
      .setPlaceholder('Explain how you take responsibility for your actions and what you will do differently...')
      .setRequired(true)
      .setMaxLength(1000);

    modal.addComponents(
      new ActionRowBuilder().addComponents(reasonInput),
      new ActionRowBuilder().addComponents(responsibilityInput)
    );
    return interaction.showModal(modal);
  }

  if (id.startsWith('infract_appeal_modal:') && interaction.isModalSubmit()) {
    if (!isDatabaseConnected()) {
      return interaction.reply({ content: 'Database is currently unavailable.', ephemeral: true });
    }
    const caseId = Number(id.split(':')[1]);
    const appealReason = interaction.fields.getTextInputValue('infract_appeal_reason').trim();
    const responsibility = interaction.fields.getTextInputValue('infract_appeal_responsibility').trim();

    const res = await query('SELECT * FROM staff_infractions WHERE id = $1', [caseId]);
    const row = res.rows[0];
    if (!row || row.user_id !== interaction.user.id) {
      return interaction.reply({ content: 'Infraction not found.', ephemeral: true });
    }
    if (NON_APPEALABLE_STAGES.has(row.stage)) {
      return interaction.reply({ content: 'This infraction cannot be appealed here.', ephemeral: true });
    }
    const isActive = row.active && (!row.status || row.status === 'active');
    if (!isActive) {
      return interaction.reply({ content: 'This infraction is no longer active.', ephemeral: true });
    }

    const createdMs = new Date(row.created_at).getTime();
    if (Number.isFinite(createdMs)) {
      const now = Date.now();
      const appealableAt = createdMs + APPEAL_COOLDOWN_MS;
      const permanentAt = appealableAt + APPEAL_WINDOW_MS;
      if (now < appealableAt) {
        const ts = Math.floor(appealableAt / 1000);
        return interaction.reply({
          content: `Infractions become appealable 12 hours after being issued. You can appeal this infraction <t:${ts}:R> (<t:${ts}:f>).`,
          ephemeral: true,
        });
      }
      if (now > permanentAt) {
        return interaction.reply({
          content:
            'This infraction is now permanent (the 2-day appeal window has closed) and can no longer be appealed here. If you still want to appeal, please open a ticket.',
          ephemeral: true,
        });
      }
    }

    const existing = await query(
      `SELECT id FROM infraction_appeals WHERE infraction_id = $1 AND status = 'pending' LIMIT 1`,
      [caseId]
    );
    if (existing.rows.length) {
      return interaction.reply({
        content: `You already have a pending appeal (#${existing.rows[0].id}) for this infraction.`,
        ephemeral: true,
      });
    }

    const guild = interaction.guild || interaction.client.guilds.cache.get(getGuildId());
    if (!guild) {
      return interaction.reply({ content: 'Server is currently unavailable. Please try again shortly.', ephemeral: true });
    }

    const config = getConfig();
    const infCfg = config.settings?.infractions || {};
    const targetChId =
      infCfg.approvalsChannelId ||
      config.settings?.channels?.banAppeals ||
      config.settings?.channels?.staffLogs ||
      '';
    if (!targetChId) {
      return interaction.reply({ content: 'Approvals channel is not configured yet.', ephemeral: true });
    }

    const ch = guild.channels.cache.get(targetChId) || (await guild.channels.fetch(targetChId).catch(() => null));
    if (!ch || !ch.isTextBased()) {
      return interaction.reply({ content: 'Configured approvals channel could not be found.', ephemeral: true });
    }

    const caseCode = getRowCaseCode(row);
    const combinedAppealText = `Why it should be appealed:\n${appealReason}\n\nHow they take responsibility:\n${responsibility}`;
    const ins = await query(
      `INSERT INTO infraction_appeals (infraction_id, case_code, user_id, user_tag, appeal_reason, status)
       VALUES ($1, $2, $3, $4, $5, 'pending')
       RETURNING id`,
      [caseId, caseCode, interaction.user.id, interaction.user.tag, combinedAppealText]
    );
    const appealId = ins.rows[0].id;
    const label = formatStageLabel(row.stage, row.stage_number, infCfg, row.duration);

    const embed = new EmbedBuilder()
      .setAuthor({
        name: `${config.settings?.serverName || guild.name} | Infraction Appeal`,
        ...(guild.iconURL() ? { iconURL: guild.iconURL({ size: 128 }) } : {}),
      })
      .setTitle(`Infraction Appeal #${appealId} | ${caseCode}`)
      .setColor(0x00a1d8)
      .setThumbnail(interaction.user.displayAvatarURL({ size: 128 }))
      .addFields(
        { name: 'Staff Member', value: `<@${row.user_id}> (${row.user_tag})`, inline: true },
        { name: 'Punishment', value: label, inline: true },
        { name: 'Issued By', value: `<@${row.issuer_id}>`, inline: true },
        { name: 'Original Reason', value: (row.reason || 'None').slice(0, 1024), inline: false },
        { name: 'Why It Should Be Appealed', value: appealReason.slice(0, 1024), inline: false },
        { name: 'Taking Responsibility', value: responsibility.slice(0, 1024), inline: false }
      )
      .setTimestamp();

    const actionRow = new ActionRowBuilder().addComponents(
      new ButtonBuilder()
        .setCustomId(`infract_appeal_approve:${appealId}`)
        .setLabel('Approve & Revoke')
        .setStyle(ButtonStyle.Success),
      new ButtonBuilder()
        .setCustomId(`infract_appeal_deny:${appealId}`)
        .setLabel('Deny Appeal')
        .setStyle(ButtonStyle.Danger)
    );

    const ping = infCfg.approverMinRoleId ? `<@&${infCfg.approverMinRoleId}> ` : '';
    const sent = await ch.send({
      content: `${ping}New infraction appeal for **${caseCode}**`,
      embeds: [embed],
      components: [actionRow],
    });

    await query('UPDATE infraction_appeals SET channel_id = $1, message_id = $2 WHERE id = $3', [
      ch.id,
      sent.id,
      appealId,
    ]).catch(() => {});

    return interaction.reply({
      content: `Your appeal (**#${appealId}**) for **${caseCode}** has been submitted for review.`,
      ephemeral: true,
    });
  }

  // Review Infraction Appeal buttons in Approvals Needed channel.
  if (id.startsWith('infract_appeal_approve:') || id.startsWith('infract_appeal_deny:')) {
    if (!canApproveInfraction(interaction.member, interaction.guild)) {
      return interaction.reply({ content: 'You do not have permission to review infraction appeals.', ephemeral: true });
    }
    if (!isDatabaseConnected()) {
      return interaction.reply({ content: 'Database is unavailable.', ephemeral: true });
    }

    const appealId = Number(id.split(':')[1]);
    const res = await query('SELECT * FROM infraction_appeals WHERE id = $1', [appealId]);
    const appeal = res.rows[0];
    if (!appeal) return interaction.reply({ content: `Appeal #${appealId} not found.`, ephemeral: true });
    if (appeal.status !== 'pending') {
      return interaction.reply({ content: `Appeal #${appealId} is already \`${appeal.status}\`.`, ephemeral: true });
    }

    if (id.startsWith('infract_appeal_approve:')) {
      await interaction.deferUpdate();
      await query(
        `UPDATE infraction_appeals SET status = 'approved', reviewer_id = $1, reviewer_tag = $2, reviewed_at = NOW() WHERE id = $3`,
        [interaction.user.id, interaction.user.tag, appealId]
      );

      let revokeNote = '';
      try {
        const rev = await revokeInfractionById(
          interaction.guild,
          appeal.infraction_id,
          interaction.user,
          `Appeal #${appealId} approved`
        );
        if (rev.restoredCount) revokeNote = ` (${rev.restoredCount} role(s) restored)`;
      } catch (err) {
        revokeNote = ` (${err.message})`;
      }

      const updatedEmbed = EmbedBuilder.from(interaction.message.embeds[0])
        .setColor(0x10b981)
        .addFields({
          name: 'Approved & Revoked',
          value: `By ${interaction.user.tag}${revokeNote}`,
          inline: false,
        });

      return interaction.editReply({ embeds: [updatedEmbed], components: [] });
    }

    const modal = new ModalBuilder()
      .setCustomId(`infract_appeal_deny_modal:${appealId}`)
      .setTitle(`Deny Appeal #${appealId}`);
    const reasonInput = new TextInputBuilder()
      .setCustomId('infract_appeal_deny_reason')
      .setLabel('Reason for Denial (optional)')
      .setStyle(TextInputStyle.Paragraph)
      .setPlaceholder('Optional note sent to the staff member...')
      .setRequired(false)
      .setMaxLength(500);
    modal.addComponents(new ActionRowBuilder().addComponents(reasonInput));
    return interaction.showModal(modal);
  }

  if (id.startsWith('infract_appeal_deny_modal:') && interaction.isModalSubmit()) {
    if (!canApproveInfraction(interaction.member, interaction.guild)) {
      return interaction.reply({ content: 'You do not have permission to review infraction appeals.', ephemeral: true });
    }
    const appealId = Number(id.split(':')[1]);
    const denyReason = interaction.fields.getTextInputValue('infract_appeal_deny_reason').trim() || 'No reason provided.';

    const res = await query(
      `UPDATE infraction_appeals
       SET status = 'denied', reviewer_id = $1, reviewer_tag = $2, review_note = $3, reviewed_at = NOW()
       WHERE id = $4 AND status = 'pending'
       RETURNING *`,
      [interaction.user.id, interaction.user.tag, denyReason, appealId]
    );
    const appeal = res.rows[0];
    if (!appeal) return interaction.reply({ content: `Appeal #${appealId} is no longer pending.`, ephemeral: true });

    const applicant = await interaction.client.users.fetch(appeal.user_id).catch(() => null);
    if (applicant) {
      await sendMemberDm(applicant, interaction.guild, {
        title: `Infraction Appeal Denied | ${appeal.case_code || `#${appeal.infraction_id}`}`,
        description: `Your appeal (#${appealId}) for ${appeal.case_code || `Case #${appeal.infraction_id}`} was denied.`,
        fields: [{ name: 'Reason', value: denyReason, inline: false }],
        color: 0xb91c1c,
        category: 'infractions',
      });
    }

    const updatedEmbed = interaction.message?.embeds?.[0]
      ? EmbedBuilder.from(interaction.message.embeds[0])
          .setColor(0xb91c1c)
          .addFields({ name: 'Denied', value: `By ${interaction.user.tag}: ${denyReason}`, inline: false })
      : null;

    if (interaction.isFromMessage() && updatedEmbed) {
      await interaction.update({ embeds: [updatedEmbed], components: [] });
    } else {
      await interaction.reply({ content: `Denied Infraction Appeal #${appealId}.`, ephemeral: true });
    }

    await sendAuditLog(interaction.client, 'staffLogs', {
      title: `Infraction Appeal #${appealId} Denied | ${appeal.case_code || `#${appeal.infraction_id}`}`,
      subType: 'infraction',
      color: 0xb91c1c,
      fields: [
        { name: 'Staff Member', value: `${appeal.user_tag} (${appeal.user_id})`, inline: true },
        { name: 'Denied By', value: interaction.user.tag, inline: true },
        { name: 'Reason', value: denyReason, inline: false },
      ],
    });
    return;
  }
}
