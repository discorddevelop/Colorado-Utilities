import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  EmbedBuilder,
  ModalBuilder,
  TextInputBuilder,
  TextInputStyle,
} from 'discord.js';
import { getConfig } from '../configStore.js';
import { isDatabaseConnected, query } from '../db.js';
import { getBrandColorInt, sendAuditLog } from '../utils/auditLog.js';
import { sendMemberDm } from '../utils/dmNotice.js';
import { isBotAdmin, hasRoleOrAbove } from '../utils/permissions.js';
import {
  closeTicketChannel,
  openTicketForUser,
  reopenTicketChannel,
} from '../utils/ticketHelper.js';
import { resolveInvestigation } from '../utils/infractionHelper.js';

const pendingCaptchas = new Map();

function isStaffMember(member, guild) {
  if (isBotAdmin(member, guild)) return true;
  const staffRoleId = getConfig().settings?.roles?.staff;
  return Boolean(staffRoleId && hasRoleOrAbove(member, staffRoleId));
}

async function completeVerification(interaction) {
  const config = getConfig();
  const verifiedRoleId = config.settings?.roles?.verified;
  const unverifiedRoleId = config.settings?.roles?.unverified;

  if (!verifiedRoleId) {
    return interaction.reply({
      content: 'Verification role is not configured yet. Ask an admin to set it in the Admin Panel.',
      ephemeral: true,
    });
  }

  const member = interaction.member;
  await member.roles.add(verifiedRoleId, 'Completed server verification').catch(() => {});
  if (unverifiedRoleId && member.roles.cache.has(unverifiedRoleId)) {
    await member.roles.remove(unverifiedRoleId, 'Completed server verification').catch(() => {});
  }

  await sendAuditLog(interaction.client, 'memberLogs', {
    title: 'Member Verified',
    fields: [{ name: 'Member', value: `${interaction.user.tag} (${interaction.user.id})`, inline: true }],
    color: 0x10b981,
  });

  return interaction.reply({ content: 'You are now verified and have access to the server.', ephemeral: true });
}

export async function handleComponentInteraction(interaction) {
  const id = interaction.customId || '';

  // Under Investigation (UI) restore roles / terminate buttons.
  if (id.startsWith('ui_restore:') || id.startsWith('ui_terminate:')) {
    const infCfg = getConfig().settings?.infractions || {};
    const canResolve =
      isBotAdmin(interaction.member, interaction.guild) ||
      Boolean(infCfg.investigatorRoleId && hasRoleOrAbove(interaction.member, infCfg.investigatorRoleId));

    if (!canResolve) {
      return interaction.reply({
        content: 'Only Investigators / HR+ can resolve an Under Investigation case.',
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
        content: 'Only Executive Management+ can approve or deny media submissions.',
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
          : `Your showcase submission (#${subId}) was not approved by Executive Management.`,
        fields: [{ name: 'Caption', value: sub.caption.slice(0, 500), inline: false }],
        color: approve ? 0x10b981 : 0xb91c1c,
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
          : `Your request for **${reqRow.role_name}** was denied by staff.`,
        fields: [
          { name: 'Role', value: reqRow.role_name, inline: true },
          { name: 'Reviewed By', value: interaction.user.tag, inline: true },
        ],
        color: approve ? 0x10b981 : 0xb91c1c,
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

  // Ticket panel open button or category select menu.
  if (id === 'ticket_open_panel' || id === 'ticket_category_select') {
    const category = interaction.isStringSelectMenu() ? interaction.values[0] : 'General Support';
    await interaction.deferReply({ ephemeral: true });
    try {
      const { channel, ticketNumber } = await openTicketForUser(interaction.guild, interaction.user, category);
      return interaction.editReply(`Created Ticket #${ticketNumber}: <#${channel.id}>`);
    } catch (err) {
      return interaction.editReply(`Could not open ticket: ${err.message}`);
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
    return interaction.editReply('Ticket closed and transcript attached.');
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
}
