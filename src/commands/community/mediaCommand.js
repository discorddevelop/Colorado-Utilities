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
import { hasRoleOrAbove, isBotAdmin } from '../../utils/permissions.js';

export const category = 'Community';
export const defaultAccess = 'everyone';

export const data = new SlashCommandBuilder()
  .setName('media')
  .setDescription('Submit a photo and caption to the showcase approval queue')
  .addAttachmentOption((o) =>
    o.setName('photo').setDescription('Image to submit for the showcase').setRequired(true)
  )
  .addStringOption((o) =>
    o.setName('caption').setDescription('Caption for the photo').setRequired(true).setMaxLength(1000)
  );

function canSubmitMedia(member, guild, mediaCfg) {
  if (isBotAdmin(member, guild)) return true;
  if (mediaCfg.mediaTeamRoleId && member.roles.cache.has(mediaCfg.mediaTeamRoleId)) return true;
  if (mediaCfg.managementMinRoleId && hasRoleOrAbove(member, mediaCfg.managementMinRoleId)) return true;
  return false;
}

function canApproveMedia(member, guild, mediaCfg) {
  if (isBotAdmin(member, guild)) return true;
  if (mediaCfg.approverMinRoleId && hasRoleOrAbove(member, mediaCfg.approverMinRoleId)) return true;
  return false;
}

export async function execute(interaction) {
  const mediaCfg = getConfig().settings?.media || {};
  if (mediaCfg.enabled === false) {
    return interaction.reply({ content: 'Media submissions are currently disabled.', ephemeral: true });
  }

  if (!canSubmitMedia(interaction.member, interaction.guild, mediaCfg)) {
    return interaction.reply({
      content: 'Only Media Team members and Management+ can use /media.',
      ephemeral: true,
    });
  }

  const photo = interaction.options.getAttachment('photo', true);
  const caption = interaction.options.getString('caption', true).trim();

  const isImage =
    (photo.contentType && photo.contentType.startsWith('image/')) ||
    /\.(png|jpe?g|gif|webp)$/i.test(photo.name || '');
  if (!isImage) {
    return interaction.reply({ content: 'Please attach a valid image file (PNG, JPG, GIF, or WEBP).', ephemeral: true });
  }

  if (!mediaCfg.showcaseChannelId) {
    return interaction.reply({
      content: 'Showcase channel is not configured yet. Set it in the Admin Panel.',
      ephemeral: true,
    });
  }

  if (!isDatabaseConnected()) {
    return interaction.reply({ content: 'Database is currently unavailable.', ephemeral: true });
  }

  await interaction.deferReply({ ephemeral: true });

  // Bot Admins and Media Approvers bypass approval and post straight to the showcase channel.
  if (canApproveMedia(interaction.member, interaction.guild, mediaCfg)) {
    const showcaseChannel =
      interaction.guild.channels.cache.get(mediaCfg.showcaseChannelId) ||
      (await interaction.guild.channels.fetch(mediaCfg.showcaseChannelId).catch(() => null));
    if (!showcaseChannel || !showcaseChannel.isTextBased()) {
      return interaction.editReply('Configured Showcase channel could not be found.');
    }

    const showcaseEmbed = new EmbedBuilder()
      .setAuthor({
        name: interaction.user.globalName || interaction.user.username,
        iconURL: interaction.user.displayAvatarURL({ size: 128 }),
      })
      .setDescription(caption)
      .setImage(photo.url)
      .setColor(getBrandColorInt())
      .addFields({ name: 'Uploaded By', value: `<@${interaction.user.id}>`, inline: true })
      .setTimestamp();

    const posted = await showcaseChannel.send({ embeds: [showcaseEmbed] });

    const inserted = await query(
      `INSERT INTO media_submissions (user_id, user_tag, caption, image_url, status, showcase_message_id, reviewer_id, reviewer_tag, reviewed_at)
       VALUES ($1, $2, $3, $4, 'approved', $5, $6, $7, NOW()) RETURNING id`,
      [interaction.user.id, interaction.user.tag, caption, photo.url, posted.id, interaction.client.user.id, 'System']
    );

    await sendAuditLog(interaction.client, 'staffLogs', {
      title: `Media Submission #${inserted.rows[0].id} Approved`,
      color: 0x10b981,
      fields: [
        { name: 'Uploaded By', value: `${interaction.user.tag} (${interaction.user.id})`, inline: true },
        { name: 'Approved By', value: 'System', inline: true },
        { name: 'Channel', value: `<#${showcaseChannel.id}>`, inline: true },
      ],
    });

    return interaction.editReply(`Submission #${inserted.rows[0].id} posted directly to <#${showcaseChannel.id}>.`);
  }

  if (!mediaCfg.approvalsChannelId) {
    return interaction.editReply('Approvals Needed channel is not configured yet. Set it in the Admin Panel.');
  }

  const approvalsChannel =
    interaction.guild.channels.cache.get(mediaCfg.approvalsChannelId) ||
    (await interaction.guild.channels.fetch(mediaCfg.approvalsChannelId).catch(() => null));
  if (!approvalsChannel || !approvalsChannel.isTextBased()) {
    return interaction.editReply('Configured Approvals Needed channel could not be found.');
  }

  const inserted = await query(
    `INSERT INTO media_submissions (user_id, user_tag, caption, image_url, status)
     VALUES ($1, $2, $3, $4, 'pending') RETURNING id`,
    [interaction.user.id, interaction.user.tag, caption, photo.url]
  );
  const submissionId = inserted.rows[0].id;

  const reviewEmbed = new EmbedBuilder()
    .setTitle(`Media Submission #${submissionId}`)
    .setDescription(caption)
    .setImage(photo.url)
    .addFields(
      { name: 'Uploaded By', value: `<@${interaction.user.id}> (${interaction.user.tag})`, inline: true },
      { name: 'Destination', value: `<#${mediaCfg.showcaseChannelId}>`, inline: true }
    )
    .setColor(getBrandColorInt())
    .setTimestamp();

  const row = new ActionRowBuilder().addComponents(
    new ButtonBuilder()
      .setCustomId(`media_approve:${submissionId}`)
      .setLabel('Approve & Post')
      .setStyle(ButtonStyle.Success),
    new ButtonBuilder()
      .setCustomId(`media_deny:${submissionId}`)
      .setLabel('Deny')
      .setStyle(ButtonStyle.Danger)
  );

  const sent = await approvalsChannel.send({ embeds: [reviewEmbed], components: [row] });
  await query('UPDATE media_submissions SET approval_message_id = $1 WHERE id = $2', [sent.id, submissionId]);

  return interaction.editReply(
    `Submission #${submissionId} sent to <#${approvalsChannel.id}> for Executive Management+ approval.`
  );
}
