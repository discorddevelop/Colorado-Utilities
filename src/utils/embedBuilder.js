import { EmbedBuilder } from 'discord.js';
import { getBrandColorInt } from './auditLog.js';

function isHttpUrl(value) {
  if (!value || typeof value !== 'string') return false;
  return /^https?:\/\/.+/i.test(value.trim());
}

export function sanitizeEmbedData(raw = {}) {
  const fields = Array.isArray(raw.fields)
    ? raw.fields
        .map((f) => ({
          name: String(f?.name || '').trim().slice(0, 256),
          value: String(f?.value || '').trim().slice(0, 1024),
          inline: Boolean(f?.inline),
        }))
        .filter((f) => f.name && f.value)
        .slice(0, 25)
    : [];

  const colorRaw = String(raw.color || '').trim();
  const color = /^#[0-9a-fA-F]{6}$/.test(colorRaw) ? colorRaw : '#1d3557';

  const attachments = Array.isArray(raw.attachments)
    ? raw.attachments
        .map((a) => (typeof a === 'string' ? a.trim() : String(a?.url || '').trim()))
        .filter((u) => isHttpUrl(u))
        .slice(0, 10)
    : [];

  return {
    title: String(raw.title || '').trim().slice(0, 256),
    description: String(raw.description || '').trim().slice(0, 4096),
    color,
    authorName: String(raw.authorName || '').trim().slice(0, 256),
    authorIcon: isHttpUrl(raw.authorIcon) ? raw.authorIcon.trim() : '',
    thumbnailUrl: isHttpUrl(raw.thumbnailUrl) ? raw.thumbnailUrl.trim() : '',
    imageUrl: isHttpUrl(raw.imageUrl) ? raw.imageUrl.trim() : '',
    footerText: String(raw.footerText || '').trim().slice(0, 2048),
    footerIcon: isHttpUrl(raw.footerIcon) ? raw.footerIcon.trim() : '',
    timestamp: Boolean(raw.timestamp),
    fields,
    attachments,
  };
}

export function hasEmbedContent(data) {
  const clean = sanitizeEmbedData(data);
  return Boolean(
    clean.title ||
      clean.description ||
      clean.authorName ||
      clean.footerText ||
      clean.thumbnailUrl ||
      clean.imageUrl ||
      clean.fields.length
  );
}

export function buildDiscordEmbed(data) {
  const clean = sanitizeEmbedData(data);
  const embed = new EmbedBuilder().setColor(
    parseInt(clean.color.replace('#', ''), 16) || getBrandColorInt()
  );

  if (clean.title) embed.setTitle(clean.title);
  if (clean.description) embed.setDescription(clean.description);
  if (clean.authorName) {
    embed.setAuthor({
      name: clean.authorName,
      ...(clean.authorIcon ? { iconURL: clean.authorIcon } : {}),
    });
  }
  if (clean.thumbnailUrl) embed.setThumbnail(clean.thumbnailUrl);
  if (clean.imageUrl) embed.setImage(clean.imageUrl);
  if (clean.footerText) {
    embed.setFooter({
      text: clean.footerText,
      ...(clean.footerIcon ? { iconURL: clean.footerIcon } : {}),
    });
  }
  if (clean.timestamp) embed.setTimestamp();
  if (clean.fields.length) embed.addFields(clean.fields);

  // Discord rejects completely empty embeds.
  if (!clean.title && !clean.description && !clean.fields.length && !clean.imageUrl) {
    embed.setDescription('\u200B');
  }

  return embed;
}

export function extractEmbedDataFromDiscord(discordEmbed, attachmentUrls = []) {
  const hex =
    typeof discordEmbed?.color === 'number'
      ? `#${discordEmbed.color.toString(16).padStart(6, '0')}`
      : '#1d3557';

  return {
    title: discordEmbed?.title || '',
    description: discordEmbed?.description || '',
    color: hex,
    authorName: discordEmbed?.author?.name || '',
    authorIcon: discordEmbed?.author?.iconURL || discordEmbed?.author?.proxyIconURL || '',
    thumbnailUrl: discordEmbed?.thumbnail?.url || discordEmbed?.thumbnail?.proxyURL || '',
    imageUrl: discordEmbed?.image?.url || discordEmbed?.image?.proxyURL || '',
    footerText: discordEmbed?.footer?.text || '',
    footerIcon: discordEmbed?.footer?.iconURL || discordEmbed?.footer?.proxyIconURL || '',
    timestamp: Boolean(discordEmbed?.timestamp),
    fields: (discordEmbed?.fields || []).map((f) => ({
      name: f.name || '',
      value: f.value || '',
      inline: Boolean(f.inline),
    })),
    attachments: Array.isArray(attachmentUrls) ? attachmentUrls : [],
  };
}
