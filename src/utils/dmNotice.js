import { EmbedBuilder } from 'discord.js';
import { getConfig } from '../configStore.js';
import { getBrandColorInt } from './auditLog.js';

export async function sendMemberDm(userOrMember, guild, { title, description = null, fields = [], color = null, footer = null }) {
  try {
    const serverName = getConfig().settings?.serverName || guild?.name || 'Texas State Roleplay';
    const iconURL = guild?.iconURL?.({ size: 128 }) || undefined;

    const embed = new EmbedBuilder()
      .setAuthor({ name: serverName, ...(iconURL ? { iconURL } : {}) })
      .setTitle(title)
      .setColor(color ?? getBrandColorInt())
      .setFooter({ text: footer || serverName })
      .setTimestamp();

    if (description) embed.setDescription(description);
    if (fields.length) embed.addFields(fields);

    await userOrMember.send({ embeds: [embed] });
    return true;
  } catch {
    return false;
  }
}
