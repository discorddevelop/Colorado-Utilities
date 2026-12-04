import { EmbedBuilder } from 'discord.js';
import { getConfig, getGuildId } from '../configStore.js';

export function getBrandColorInt() {
  const hex = getConfig().settings?.brandColor || '#00a1d8';
  return parseInt(hex.replace('#', ''), 16) || 0x00a1d8;
}

export async function sendAuditLog(client, channelKey, { title, description, fields = [], color = null, footer = null }) {
  try {
    const config = getConfig();
    const channels = config.settings?.channels || {};
    const channelId = channels[channelKey] || channels.logs;
    if (!channelId) return;

    const guild = client.guilds.cache.get(getGuildId());
    if (!guild) return;

    const channel = guild.channels.cache.get(channelId) || (await guild.channels.fetch(channelId).catch(() => null));
    if (!channel || !channel.isTextBased()) return;

    const embed = new EmbedBuilder()
      .setTitle(title)
      .setColor(color ?? getBrandColorInt())
      .setTimestamp();

    if (description) embed.setDescription(description);
    if (fields.length) embed.addFields(fields);
    if (footer) embed.setFooter({ text: footer });

    await channel.send({ embeds: [embed] });
  } catch {
    // Non-fatal: audit log failures should never interrupt primary actions.
  }
}
