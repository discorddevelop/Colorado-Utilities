import { EmbedBuilder, SlashCommandBuilder } from 'discord.js';
import { getConfig } from '../../configStore.js';
import { getBrandColorInt } from '../../utils/auditLog.js';
import { setUserAfk } from '../../utils/afkHelper.js';
import { parseDurationMs } from '../../utils/duration.js';

function safeEvaluateMath(expr) {
  const cleaned = String(expr || '').replace(/\s+/g, '');
  if (!/^[0-9+\-*/().%]+$/.test(cleaned)) {
    return null;
  }
  const result = Function(`"use strict"; return (${cleaned});`)();
  if (typeof result !== 'number' || !Number.isFinite(result)) return null;
  return result;
}

export const commands = [
  {
    category: 'Utility',
    defaultAccess: 'everyone',
    data: new SlashCommandBuilder()
      .setName('help')
      .setDescription('List available bot commands by category')
      .addStringOption((o) => o.setName('category').setDescription('Optional category filter').setRequired(false)),
    async execute(interaction) {
      const filter = (interaction.options.getString('category') || '').trim().toLowerCase();
      const grouped = new Map();

      for (const cmd of interaction.client.commands.values()) {
        if (cmd.devOnly) continue;
        const cat = cmd.category || 'General';
        if (filter && cat.toLowerCase() !== filter) continue;
        if (!grouped.has(cat)) grouped.set(cat, []);
        grouped.get(cat).push(`\`/${cmd.data.name}\` - ${cmd.data.description}`);
      }

      const embed = new EmbedBuilder()
        .setTitle('Texas Operations Commands')
        .setColor(getBrandColorInt());

      if (!grouped.size) {
        embed.setDescription('No matching commands found.');
      } else {
        for (const [cat, items] of grouped.entries()) {
          embed.addFields({ name: cat, value: items.join('\n').slice(0, 1024), inline: false });
        }
      }

      return interaction.reply({ embeds: [embed], ephemeral: true });
    },
  },
  {
    category: 'Utility',
    defaultAccess: 'staff',
    data: new SlashCommandBuilder()
      .setName('say')
      .setDescription('Send a message through the bot with optional subtext ping')
      .addStringOption((o) => o.setName('message').setDescription('Message text').setRequired(true))
      .addRoleOption((o) => o.setName('ping').setDescription('Optional role to ping at the bottom as -# @role').setRequired(false))
      .addStringOption((o) =>
        o
          .setName('ping_global')
          .setDescription('Optional @here or @everyone ping at the bottom')
          .addChoices({ name: '@here', value: '@here' }, { name: '@everyone', value: '@everyone' })
          .setRequired(false)
      ),
    async execute(interaction) {
      const text = interaction.options.getString('message', true);
      const pingRole = interaction.options.getRole('ping');
      const pingGlobal = interaction.options.getString('ping_global');

      const pings = [];
      const allowedMentions = { parse: [] };
      if (pingRole) {
        pings.push(`<@&${pingRole.id}>`);
        allowedMentions.roles = [pingRole.id];
      }
      if (pingGlobal) {
        pings.push(pingGlobal);
        allowedMentions.parse.push('everyone');
      }

      const content = pings.length ? `${text}\n-# ${pings.join(' ')}` : text;
      await interaction.channel.send({ content, allowedMentions });
      return interaction.reply({ content: 'Message sent.', ephemeral: true });
    },
  },
  {
    category: 'Utility',
    defaultAccess: 'everyone',
    data: new SlashCommandBuilder()
      .setName('afk')
      .setDescription('Set yourself as AFK so others are notified in chat if they ping or reply to you')
      .addStringOption((o) => o.setName('reason').setDescription('Optional AFK message').setRequired(false)),
    async execute(interaction) {
      const reason = interaction.options.getString('reason')?.trim() || 'AFK';
      await setUserAfk(interaction.user.id, reason);
      return interaction.reply({
        content: `<@${interaction.user.id}> is now AFK: ${reason}`,
        allowedMentions: { users: [] },
      });
    },
  },
  {
    category: 'Utility',
    defaultAccess: 'everyone',
    data: new SlashCommandBuilder()
      .setName('invite')
      .setDescription('Show the server invite link'),
    async execute(interaction) {
      const configured = getConfig().settings?.inviteUrl;
      if (configured) {
        return interaction.reply(`Server invite: ${configured}`);
      }
      const invite = await interaction.channel.createInvite({ maxAge: 0, maxUses: 0 }).catch(() => null);
      if (!invite) {
        return interaction.reply({ content: 'No invite URL is configured and I could not create one here.', ephemeral: true });
      }
      return interaction.reply(`Server invite: ${invite.url}`);
    },
  },
];
