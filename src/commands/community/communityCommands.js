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
import { formatDuration, parseDurationMs } from '../../utils/duration.js';

export const commands = [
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
  {
    category: 'Community',
    defaultAccess: 'staff',
    data: new SlashCommandBuilder()
      .setName('verify')
      .setDescription('Manually verify a member (assigns Verified role and removes Unverified role)')
      .addUserOption((o) => o.setName('member').setDescription('Member to verify').setRequired(true)),
    async execute(interaction) {
      const user = interaction.options.getUser('member', true);
      const member = await interaction.guild.members.fetch(user.id).catch(() => null);
      if (!member) {
        return interaction.reply({ content: 'Member not found in this server.', ephemeral: true });
      }

      const cfg = getConfig();
      const roles = cfg.settings?.roles || {};
      const verCfg = cfg.settings?.verification || {};
      const roleIds = Array.from(
        new Set(
          [
            roles.verified,
            verCfg.verifiedRoleId,
            ...(Array.isArray(verCfg.extraVerifiedRoleIds) ? verCfg.extraVerifiedRoleIds : []),
          ].filter((id) => id && interaction.guild.roles.cache.has(id))
        )
      );
      const unverifiedRoleId = roles.unverified || verCfg.unverifiedRoleId || '';
      if (!roleIds.length) {
        return interaction.reply({
          content: 'Verified role is not configured yet. Set it in the Admin Panel under General & Channels.',
          ephemeral: true,
        });
      }

      const botTop = interaction.guild.members.me?.roles?.highest?.position ?? 0;
      const assignable = roleIds.filter((id) => {
        const r = interaction.guild.roles.cache.get(id);
        return r && !r.managed && r.position < botTop;
      });
      if (!assignable.length) {
        return interaction.reply({
          content: 'Cannot assign the configured Verified role(s) because they are managed or above the bot role.',
          ephemeral: true,
        });
      }

      const auditReason = `Manually verified by ${interaction.user.tag}`;
      const toAdd = assignable.filter((id) => !member.roles.cache.has(id));
      if (toAdd.length) {
        await member.roles.add(toAdd, auditReason);
      }
      if (unverifiedRoleId && member.roles.cache.has(unverifiedRoleId)) {
        const unvRole = interaction.guild.roles.cache.get(unverifiedRoleId);
        if (unvRole && !unvRole.managed && unvRole.position < botTop) {
          await member.roles.remove(unverifiedRoleId, auditReason).catch(() => {});
        }
      }

      await sendAuditLog(interaction.client, 'memberLogs', {
        title: 'Member Manually Verified',
        subType: 'role',
        fields: [
          { name: 'Member', value: `<@${user.id}> (${user.tag})`, inline: true },
          { name: 'Verified By', value: `<@${interaction.user.id}> (${interaction.user.tag})`, inline: true },
          { name: 'Roles Assigned', value: assignable.map((id) => `<@&${id}>`).join(', '), inline: false },
        ],
        color: 0x10b981,
      });

      return interaction.reply({
        content: `Verified <@${user.id}> (${user.tag}) and assigned ${assignable.map((id) => `<@&${id}>`).join(', ')}.`,
        ephemeral: true,
      });
    },
  },
];
