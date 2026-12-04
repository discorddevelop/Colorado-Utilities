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
import { formatDuration, parseDurationMs } from '../../utils/duration.js';

export const commands = [
  {
    category: 'Community',
    defaultAccess: 'everyone',
    data: new SlashCommandBuilder()
      .setName('suggest')
      .setDescription('Submit a suggestion for community voting')
      .addStringOption((o) => o.setName('idea').setDescription('Describe your suggestion').setRequired(true)),
    async execute(interaction) {
      const idea = interaction.options.getString('idea', true);
      const chId = getConfig().settings?.channels?.suggestions || interaction.channelId;
      const targetCh = interaction.guild.channels.cache.get(chId) || interaction.channel;

      let sugId = Math.floor(Date.now() / 1000) % 10000;
      if (isDatabaseConnected()) {
        const res = await query(
          `INSERT INTO suggestions (user_id, user_tag, content, channel_id) VALUES ($1, $2, $3, $4) RETURNING id`,
          [interaction.user.id, interaction.user.tag, idea, targetCh.id]
        );
        sugId = res.rows[0].id;
      }

      const embed = new EmbedBuilder()
        .setTitle(`Suggestion #${sugId}`)
        .setDescription(idea)
        .setFooter({ text: `Submitted by ${interaction.user.tag}` })
        .setColor(getBrandColorInt())
        .setTimestamp();

      const row = new ActionRowBuilder().addComponents(
        new ButtonBuilder().setCustomId(`suggest_up:${sugId}`).setLabel('Upvote (0)').setStyle(ButtonStyle.Success),
        new ButtonBuilder().setCustomId(`suggest_down:${sugId}`).setLabel('Downvote (0)').setStyle(ButtonStyle.Danger)
      );

      const sent = await targetCh.send({ embeds: [embed], components: [row] });
      if (isDatabaseConnected()) {
        await query('UPDATE suggestions SET message_id = $1 WHERE id = $2', [sent.id, sugId]);
      }

      return interaction.reply({ content: `Suggestion #${sugId} posted in <#${targetCh.id}>.`, ephemeral: true });
    },
  },
  {
    category: 'Community',
    defaultAccess: 'everyone',
    data: new SlashCommandBuilder()
      .setName('suggestions')
      .setDescription('List recent community suggestions'),
    async execute(interaction) {
      if (!isDatabaseConnected()) return interaction.reply({ content: 'Database unavailable.', ephemeral: true });
      const res = await query(
        'SELECT id, user_tag, content, status, upvotes, downvotes FROM suggestions ORDER BY id DESC LIMIT 10'
      );
      const lines = res.rows.map((r) => {
        const up = Array.isArray(r.upvotes) ? r.upvotes.length : 0;
        const down = Array.isArray(r.downvotes) ? r.downvotes.length : 0;
        return `**#${r.id}** (${up} up / ${down} down) [${r.status}] - ${r.content.slice(0, 90)}`;
      });
      const embed = new EmbedBuilder()
        .setTitle('Recent Suggestions')
        .setDescription(lines.join('\n') || 'No suggestions yet.')
        .setColor(getBrandColorInt());
      return interaction.reply({ embeds: [embed] });
    },
  },
  {
    category: 'Community',
    defaultAccess: 'staff',
    data: new SlashCommandBuilder()
      .setName('poll')
      .setDescription('Create an interactive button poll')
      .addStringOption((o) => o.setName('question').setDescription('Poll question').setRequired(true))
      .addStringOption((o) => o.setName('options').setDescription('Comma-separated choices (2 to 5)').setRequired(true))
      .addStringOption((o) => o.setName('duration').setDescription('Optional duration like 1h, 1d').setRequired(false)),
    async execute(interaction) {
      const question = interaction.options.getString('question', true);
      const options = interaction.options
        .getString('options', true)
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean)
        .slice(0, 5);

      if (options.length < 2) {
        return interaction.reply({ content: 'Provide at least 2 comma-separated choices.', ephemeral: true });
      }

      const durRaw = interaction.options.getString('duration');
      const durMs = durRaw ? parseDurationMs(durRaw) : null;
      const endsAt = durMs ? new Date(Date.now() + durMs) : null;

      if (!isDatabaseConnected()) return interaction.reply({ content: 'Database unavailable.', ephemeral: true });

      const inserted = await query(
        `INSERT INTO polls (channel_id, creator_id, question, options, ends_at) VALUES ($1, $2, $3, $4::jsonb, $5) RETURNING id`,
        [interaction.channelId, interaction.user.id, question, JSON.stringify(options), endsAt]
      );
      const pollId = inserted.rows[0].id;

      const lines = options.map((opt, i) => `**${i + 1}. ${opt}** - 0 vote(s) (0%)`);
      const embed = new EmbedBuilder()
        .setTitle(question)
        .setDescription(lines.join('\n'))
        .setFooter({ text: endsAt ? `Ends at ${endsAt.toUTCString()}` : '0 total vote(s)' })
        .setColor(getBrandColorInt());

      const row = new ActionRowBuilder().addComponents(
        options.map((opt, i) =>
          new ButtonBuilder()
            .setCustomId(`poll_vote:${pollId}:${i}`)
            .setLabel(`${i + 1}. ${opt.slice(0, 35)}`)
            .setStyle(ButtonStyle.Secondary)
        )
      );

      const sent = await interaction.channel.send({ embeds: [embed], components: [row] });
      await query('UPDATE polls SET message_id = $1 WHERE id = $2', [sent.id, pollId]);
      return interaction.reply({ content: 'Poll created.', ephemeral: true });
    },
  },
  {
    category: 'Community',
    defaultAccess: 'staff',
    data: new SlashCommandBuilder()
      .setName('announce')
      .setDescription('Publish an announcement immediately or schedule it for later')
      .addStringOption((o) => o.setName('title').setDescription('Announcement title').setRequired(true))
      .addStringOption((o) => o.setName('message').setDescription('Announcement body').setRequired(true))
      .addChannelOption((o) => o.setName('channel').setDescription('Target channel').setRequired(false))
      .addRoleOption((o) => o.setName('ping').setDescription('Optional role to ping').setRequired(false))
      .addStringOption((o) => o.setName('delay').setDescription('Optional schedule delay (e.g. 30m, 2h)').setRequired(false)),
    async execute(interaction) {
      const title = interaction.options.getString('title', true);
      const message = interaction.options.getString('message', true);
      const chOpt = interaction.options.getChannel('channel');
      const pingRole = interaction.options.getRole('ping');
      const delayRaw = interaction.options.getString('delay');

      const fallbackId = getConfig().settings?.channels?.announcements || interaction.channelId;
      const targetChannel = chOpt || interaction.guild.channels.cache.get(fallbackId) || interaction.channel;

      if (delayRaw) {
        const ms = parseDurationMs(delayRaw);
        if (!ms) return interaction.reply({ content: 'Invalid delay format (use 10m, 2h, 1d).', ephemeral: true });
        if (!isDatabaseConnected()) return interaction.reply({ content: 'Database unavailable.', ephemeral: true });

        const sendAt = new Date(Date.now() + ms);
        await query(
          `INSERT INTO scheduled_announcements (channel_id, creator_id, title, content, ping_role_id, send_at)
           VALUES ($1, $2, $3, $4, $5, $6)`,
          [targetChannel.id, interaction.user.id, title, message, pingRole?.id || null, sendAt]
        );
        return interaction.reply({
          content: `Announcement scheduled for <#${targetChannel.id}> in ${formatDuration(ms)} (<t:${Math.floor(sendAt.getTime() / 1000)}:F>).`,
          ephemeral: true,
        });
      }

      const embed = new EmbedBuilder()
        .setTitle(title)
        .setDescription(message)
        .setColor(getBrandColorInt())
        .setTimestamp();
      await targetChannel.send({ content: pingRole ? `<@&${pingRole.id}>` : undefined, embeds: [embed] });
      return interaction.reply({ content: `Announcement posted in <#${targetChannel.id}>.`, ephemeral: true });
    },
  },
  {
    category: 'Community',
    defaultAccess: 'staff',
    data: new SlashCommandBuilder()
      .setName('giveaway')
      .setDescription('Start a timed giveaway with automatic winner selection')
      .addStringOption((o) => o.setName('prize').setDescription('Prize description').setRequired(true))
      .addStringOption((o) => o.setName('duration').setDescription('Duration like 1h, 1d, 3d').setRequired(true))
      .addIntegerOption((o) =>
        o.setName('winners').setDescription('Number of winners').setMinValue(1).setMaxValue(10).setRequired(false)
      ),
    async execute(interaction) {
      const prize = interaction.options.getString('prize', true);
      const durMs = parseDurationMs(interaction.options.getString('duration', true));
      const winners = interaction.options.getInteger('winners') || 1;
      if (!durMs) return interaction.reply({ content: 'Invalid duration (example: 30m, 2h, 1d).', ephemeral: true });
      if (!isDatabaseConnected()) return interaction.reply({ content: 'Database unavailable.', ephemeral: true });

      const endsAt = new Date(Date.now() + durMs);
      const res = await query(
        `INSERT INTO giveaways (channel_id, host_id, prize, winners_count, ends_at)
         VALUES ($1, $2, $3, $4, $5) RETURNING id`,
        [interaction.channelId, interaction.user.id, prize, winners, endsAt]
      );
      const gwId = res.rows[0].id;

      const embed = new EmbedBuilder()
        .setTitle(`Giveaway: ${prize}`)
        .setDescription(
          `Hosted by <@${interaction.user.id}>\n**Winners:** ${winners}\n**Ends:** <t:${Math.floor(endsAt.getTime() / 1000)}:R>`
        )
        .setColor(getBrandColorInt())
        .setTimestamp(endsAt);

      const row = new ActionRowBuilder().addComponents(
        new ButtonBuilder().setCustomId(`giveaway_enter:${gwId}`).setLabel('Enter Giveaway (0)').setStyle(ButtonStyle.Primary)
      );

      const sent = await interaction.channel.send({ embeds: [embed], components: [row] });
      await query('UPDATE giveaways SET message_id = $1 WHERE id = $2', [sent.id, gwId]);
      return interaction.reply({ content: 'Giveaway started.', ephemeral: true });
    },
  },
  {
    category: 'Community',
    defaultAccess: 'everyone',
    data: new SlashCommandBuilder()
      .setName('remind')
      .setDescription('Set a personal reminder in this channel')
      .addStringOption((o) => o.setName('in').setDescription('Time from now (e.g. 15m, 2h, 1d)').setRequired(true))
      .addStringOption((o) => o.setName('message').setDescription('What to remind you about').setRequired(true)),
    async execute(interaction) {
      const durMs = parseDurationMs(interaction.options.getString('in', true));
      const msg = interaction.options.getString('message', true);
      if (!durMs) return interaction.reply({ content: 'Invalid duration (example: 10m, 2h, 1d).', ephemeral: true });
      if (!isDatabaseConnected()) return interaction.reply({ content: 'Database unavailable.', ephemeral: true });

      const remindAt = new Date(Date.now() + durMs);
      await query(
        `INSERT INTO reminders (user_id, channel_id, message, remind_at) VALUES ($1, $2, $3, $4)`,
        [interaction.user.id, interaction.channelId, msg, remindAt]
      );
      return interaction.reply({
        content: `Reminder set for <t:${Math.floor(remindAt.getTime() / 1000)}:R>: "${msg}"`,
        ephemeral: true,
      });
    },
  },
];
