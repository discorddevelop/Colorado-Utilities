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
        .setTitle('South Metro Fire Rescue Commands')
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
      .setName('embed')
      .setDescription('Send a custom formatted embed in this channel')
      .addStringOption((o) => o.setName('title').setDescription('Embed title').setRequired(true))
      .addStringOption((o) => o.setName('description').setDescription('Embed body text').setRequired(true))
      .addStringOption((o) => o.setName('color').setDescription('Optional hex color like #00a1d8').setRequired(false)),
    async execute(interaction) {
      const title = interaction.options.getString('title', true);
      const description = interaction.options.getString('description', true);
      const colorRaw = interaction.options.getString('color');
      const color =
        colorRaw && /^#[0-9a-fA-F]{6}$/.test(colorRaw.trim())
          ? parseInt(colorRaw.trim().slice(1), 16)
          : getBrandColorInt();

      const embed = new EmbedBuilder().setTitle(title).setDescription(description).setColor(color).setTimestamp();
      await interaction.channel.send({ embeds: [embed] });
      return interaction.reply({ content: 'Embed sent.', ephemeral: true });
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
      .setName('calculate')
      .setDescription('Evaluate a math expression')
      .addStringOption((o) => o.setName('expression').setDescription('Example: (12 + 8) * 3').setRequired(true)),
    async execute(interaction) {
      const expr = interaction.options.getString('expression', true);
      const result = safeEvaluateMath(expr);
      if (result === null) {
        return interaction.reply({ content: 'Invalid expression. Use numbers and + - * / ( ) % only.', ephemeral: true });
      }
      return interaction.reply(`\`${expr}\` = **${result}**`);
    },
  },
  {
    category: 'Utility',
    defaultAccess: 'everyone',
    data: new SlashCommandBuilder()
      .setName('translate')
      .setDescription('Translate text to another language')
      .addStringOption((o) => o.setName('to').setDescription('Target language code (e.g. en, es, fr, nl, de)').setRequired(true))
      .addStringOption((o) => o.setName('text').setDescription('Text to translate').setRequired(true))
      .addStringOption((o) => o.setName('from').setDescription('Source language code (default: auto)').setRequired(false)),
    async execute(interaction) {
      const to = interaction.options.getString('to', true).trim().toLowerCase();
      const from = (interaction.options.getString('from') || 'autodetect').trim().toLowerCase();
      const text = interaction.options.getString('text', true).slice(0, 500);

      await interaction.deferReply();
      const url = `https://api.mymemory.translated.net/get?q=${encodeURIComponent(text)}&langpair=${encodeURIComponent(from)}|${encodeURIComponent(to)}`;
      const res = await fetch(url);
      if (!res.ok) {
        return interaction.editReply('Translation service is temporarily unavailable.');
      }
      const data = await res.json();
      const translated = data?.responseData?.translatedText;
      if (!translated) {
        return interaction.editReply('Could not translate that text. Check the target language code (e.g. en, es, fr).');
      }
      return interaction.editReply(`**Translation (${to}):** ${translated}`);
    },
  },
  {
    category: 'Utility',
    defaultAccess: 'everyone',
    data: new SlashCommandBuilder()
      .setName('countdown')
      .setDescription('Post a live Discord countdown timestamp')
      .addStringOption((o) => o.setName('duration').setDescription('Time until event (e.g. 30m, 2h, 1d)').setRequired(true))
      .addStringOption((o) => o.setName('label').setDescription('Event label').setRequired(false)),
    async execute(interaction) {
      const ms = parseDurationMs(interaction.options.getString('duration', true));
      if (!ms) return interaction.reply({ content: 'Invalid duration (use 15m, 2h, 1d).', ephemeral: true });
      const label = interaction.options.getString('label') || 'Countdown';
      const ts = Math.floor((Date.now() + ms) / 1000);
      return interaction.reply(`**${label}:** <t:${ts}:R> (<t:${ts}:F>)`);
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
