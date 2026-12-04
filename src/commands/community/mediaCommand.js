import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  EmbedBuilder,
  SlashCommandBuilder,
} from 'discord.js';
import { getConfig } from '../../configStore.js';
import { isDatabaseConnected, query } from '../../db.js';
import { getBrandColorInt } from '../../utils/auditLog.js';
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

  if (!mediaCfg.approvalsChannelId || !mediaCfg.showcaseChannelId) {
    return interaction.reply({
      content: 'Approvals Needed and Showcase channels are not configured yet. Set them in the Admin Panel.',
      ephemeral: true,
    });
  }

  const approvalsChannel =
    interaction.guild.channels.cache.get(mediaCfg.approvalsChannelId) ||
    (await interaction.guild.channels.fetch(mediaCfg.approvalsChannelId).catch(() => null));
  if (!approvalsChannel || !approvalsChannel.isTextBased()) {
    return interaction.reply({ content: 'Configured Approvals Needed channel could not be found.', ephemeral: true });
  }

  if (!isDatabaseConnected()) {
    return interaction.reply({ content: 'Database is currently unavailable.', ephemeral: true });
  }

  await interaction.deferReply({ ephemeral: true });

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
