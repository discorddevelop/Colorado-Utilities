import { EmbedBuilder } from 'discord.js';
import { getConfig } from '../configStore.js';
import { getBrandColorInt } from './auditLog.js';

export async function sendMemberDm(
  userOrMember,
  guild,
  { title, description = null, fields = [], color = null, footer = null, category = null, components = [] }
) {
  try {
    const dmCfg = getConfig().settings?.dmNotifications || {};
    if (dmCfg.enabled === false) return false;
    if (category && dmCfg[category] === false) return false;

    const serverName = getConfig().settings?.serverName || guild?.name || 'Colorado State Roleplay';
    const iconURL = guild?.iconURL?.({ size: 128 }) || undefined;

    const embed = new EmbedBuilder()
      .setAuthor({ name: serverName, ...(iconURL ? { iconURL } : {}) })
      .setTitle(title)
      .setColor(color ?? getBrandColorInt())
      .setFooter({ text: footer || serverName })
      .setTimestamp();

    if (description) embed.setDescription(description);
    if (fields.length) embed.addFields(fields);

    await userOrMember.send({ embeds: [embed], ...(components.length ? { components } : {}) });
    return true;
  } catch {
    return false;
  }
}
