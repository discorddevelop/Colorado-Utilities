import {
  ActionRowBuilder,
  AttachmentBuilder,
  ButtonBuilder,
  ButtonStyle,
  EmbedBuilder,
  SlashCommandBuilder,
  StringSelectMenuBuilder,
} from 'discord.js';
import { APP_CONFIG } from '../../config.js';
import { getConfig, updateCommandPermissions, updateMaintenance } from '../../configStore.js';
import { isDatabaseConnected, query } from '../../db.js';
import { getDevOnlyCommandNames } from '../../handlers/commandHandler.js';
import { getBrandColorInt } from '../../utils/auditLog.js';
import { getLogs } from '../../utils/logger.js';
import { indexRecentGuildMessages } from '../../utils/messageCache.js';
import { getSystemMetrics } from '../../utils/metrics.js';
import { createDatabaseBackup } from '../../utils/scheduler.js';

export const commands = [
  {
    category: 'Admin',
    defaultAccess: 'admin',
    data: new SlashCommandBuilder()
      .setName('post-panel')
      .setDescription('Post an interactive ticket or verification panel')
      .addStringOption((o) =>
        o
          .setName('panel')
          .setDescription('Which panel to post')
          .addChoices(
            { name: 'Ticket Panel', value: 'tickets' },
            { name: 'Verification Panel', value: 'verification' }
          )
          .setRequired(true)
      )
      .addChannelOption((o) => o.setName('channel').setDescription('Optional target channel (defaults to here)').setRequired(false)),
    async execute(interaction) {
      const panel = interaction.options.getString('panel', true);
      const targetChannel = interaction.options.getChannel('channel') || interaction.channel;
      const config = getConfig();

      if (panel === 'tickets') {
        const p = config.settings?.panels?.tickets || {};
        const color = p.color && /^#[0-9a-fA-F]{6}$/.test(p.color) ? parseInt(p.color.slice(1), 16) : getBrandColorInt();
        const embed = new EmbedBuilder()
          .setTitle(p.title || 'Support Tickets')
          .setDescription(p.description || 'Click the button below to choose a category and open a private support ticket with staff.')
          .setColor(color);
        if (p.imageUrl) embed.setImage(p.imageUrl);
        if (p.footerText) embed.setFooter({ text: p.footerText });

        const label = p.buttonLabel || 'Open a Ticket';
        const row = new ActionRowBuilder().addComponents(
          new ButtonBuilder()
            .setCustomId('ticket_open_menu')
            .setLabel(label.slice(0, 80))
            .setStyle(ButtonStyle.Primary)
        );

        await targetChannel.send({ embeds: [embed], components: [row] });
        return interaction.reply({ content: `Ticket panel posted in <#${targetChannel.id}>.`, ephemeral: true });
      }

      if (panel === 'verification') {
        const p = config.settings?.panels?.verification || {};
        const color = p.color && /^#[0-9a-fA-F]{6}$/.test(p.color) ? parseInt(p.color.slice(1), 16) : getBrandColorInt();
        const embed = new EmbedBuilder()
          .setTitle(p.title || 'Verification')
          .setDescription(p.description || 'Click the button below to review the rules and verify your account.')
          .setColor(color);
        if (p.imageUrl) embed.setImage(p.imageUrl);
        if (p.footerText) embed.setFooter({ text: p.footerText });

        const row = new ActionRowBuilder().addComponents(
          new ButtonBuilder()
            .setCustomId('verify_start')
            .setLabel((p.buttonLabel || 'Verify Account').slice(0, 80))
            .setStyle(ButtonStyle.Success)
        );
        await targetChannel.send({ embeds: [embed], components: [row] });
        return interaction.reply({ content: `Verification panel posted in <#${targetChannel.id}>.`, ephemeral: true });
      }
    },
  },
  {
    category: 'Admin',
    defaultAccess: 'admin',
    data: new SlashCommandBuilder()
      .setName('bot-config')
      .setDescription('View current bot configuration summary and Admin Panel link'),
    async execute(interaction) {
      const config = getConfig();
      const adminUrl = APP_CONFIG.adminPagesUrls?.[0] || 'https://texas-operations.pages.dev';
      const embed = new EmbedBuilder()
        .setTitle('Bot Configuration')
        .setDescription(`Edit all channels, roles, automod rules, and command permissions in the [Admin Panel](${adminUrl}).`)
        .setColor(getBrandColorInt())
        .addFields(
          { name: 'Automod', value: config.settings?.automod?.enabled ? 'Enabled' : 'Disabled', inline: true },
          { name: 'Welcome', value: config.settings?.welcome?.enabled ? 'Enabled' : 'Disabled', inline: true },
          { name: 'Tickets', value: config.settings?.tickets?.enabled ? 'Enabled' : 'Disabled', inline: true }
        );
      return interaction.reply({ embeds: [embed], ephemeral: true });
    },
  },
  {
    category: 'Admin',
    defaultAccess: 'staff',
    data: new SlashCommandBuilder()
      .setName('bot-status')
      .setDescription('Check bot uptime, memory, database connection, and latency'),
    async execute(interaction) {
      const m = await getSystemMetrics(interaction.client);
      const mins = Math.floor(m.process.uptimeSeconds / 60);
      const embed = new EmbedBuilder()
        .setTitle('Texas Operations Status')
        .setColor(getBrandColorInt())
        .addFields(
          { name: 'Gateway Ping', value: `${m.discord.wsPingMs ?? '-'} ms`, inline: true },
          { name: 'Uptime', value: `${mins} min`, inline: true },
          { name: 'Memory (RSS)', value: `${m.process.memory.rssMb} MB`, inline: true },
          { name: 'Storage', value: m.storage.backend, inline: true },
          { name: 'Commands Loaded', value: String(m.discord.commandCount), inline: true },
          { name: 'Errors Recorded', value: String(m.telemetry.errorCount), inline: true }
        )
        .setTimestamp();
      return interaction.reply({ embeds: [embed] });
    },
  },
  {
    category: 'Developer',
    devOnly: true,
    defaultAccess: 'admin',
    data: new SlashCommandBuilder()
      .setName('bot-restart')
      .setDescription('Restart the bot container (developer only)'),
    async execute(interaction) {
      await interaction.reply({ content: 'Restarting Texas Operations container now...', ephemeral: true });
      setTimeout(() => process.exit(0), 1000);
    },
  },
  {
    category: 'Developer',
    devOnly: true,
    defaultAccess: 'admin',
    data: new SlashCommandBuilder()
      .setName('bot-maintenance')
      .setDescription('Toggle maintenance mode for non-admin users (developer only)')
      .addBooleanOption((o) => o.setName('enabled').setDescription('Enable or disable maintenance mode').setRequired(true))
      .addStringOption((o) => o.setName('reason').setDescription('Shown to users during maintenance').setRequired(false)),
    async execute(interaction) {
      const enabled = interaction.options.getBoolean('enabled', true);
      const reason = interaction.options.getString('reason');
      const m = await updateMaintenance(enabled, reason);
      return interaction.reply({
        content: m.enabled ? `Maintenance mode enabled: ${m.reason}` : 'Maintenance mode disabled.',
        ephemeral: true,
      });
    },
  },
  {
    category: 'Admin',
    defaultAccess: 'admin',
    data: new SlashCommandBuilder()
      .setName('bot-permissions')
      .setDescription('Set the minimum role (and above) required to run a command')
      .addStringOption((o) => o.setName('command').setDescription('Command name without slash').setRequired(true))
      .addRoleOption((o) => o.setName('min_role').setDescription('Minimum role required (omit for everyone)').setRequired(false)),
    async execute(interaction) {
      const cmdName = interaction.options.getString('command', true).replace(/^\//, '').toLowerCase();
      const minRole = interaction.options.getRole('min_role');
      const blocked = getDevOnlyCommandNames(interaction.client);

      if (blocked.has(cmdName)) {
        return interaction.reply({ content: `Permissions for /${cmdName} cannot be modified.`, ephemeral: true });
      }
      if (!interaction.client.commands?.has(cmdName)) {
        return interaction.reply({ content: `Command /${cmdName} does not exist.`, ephemeral: true });
      }

      await updateCommandPermissions(
        { [cmdName]: { minRoleId: minRole?.id || '', allowEveryone: !minRole } },
        blocked
      );
      return interaction.reply({
        content: minRole
          ? `/${cmdName} now requires **${minRole.name}** or higher.`
          : `/${cmdName} is now open to everyone.`,
        ephemeral: true,
      });
    },
  },
  {
    category: 'Developer',
    devOnly: true,
    defaultAccess: 'admin',
    data: new SlashCommandBuilder()
      .setName('bot-logs')
      .setDescription('View recent runtime logs (developer only)')
      .addIntegerOption((o) => o.setName('count').setDescription('Lines to show (1-20)').setMinValue(1).setMaxValue(20)),
    async execute(interaction) {
      const count = interaction.options.getInteger('count') || 10;
      const rows = getLogs({ limit: count });
      const text = rows.map((r) => `[${r.level.toUpperCase()}] [${r.source}] ${r.message}`).join('\n') || 'No logs.';
      return interaction.reply({ content: `\`\`\`\n${text.slice(0, 1900)}\n\`\`\``, ephemeral: true });
    },
  },
  {
    category: 'Admin',
    defaultAccess: 'admin',
    data: new SlashCommandBuilder()
      .setName('blacklist')
      .setDescription('Prevent a user from running bot commands')
      .addUserOption((o) => o.setName('member').setDescription('User to blacklist').setRequired(true))
      .addStringOption((o) => o.setName('reason').setDescription('Reason').setRequired(false)),
    async execute(interaction) {
      if (!isDatabaseConnected()) return interaction.reply({ content: 'Database unavailable.', ephemeral: true });
      const user = interaction.options.getUser('member', true);
      const reason = interaction.options.getString('reason') || 'Blacklisted by admin';
      await query(
        `INSERT INTO blacklist (user_id, reason, added_by) VALUES ($1, $2, $3)
         ON CONFLICT (user_id) DO UPDATE SET reason = EXCLUDED.reason, added_by = EXCLUDED.added_by`,
        [user.id, reason, interaction.user.id]
      );
      return interaction.reply({ content: `Blacklisted **${user.tag}**. Reason: ${reason}`, ephemeral: true });
    },
  },
  {
    category: 'Admin',
    defaultAccess: 'admin',
    data: new SlashCommandBuilder()
      .setName('whitelist')
      .setDescription('Remove a user from the bot blacklist')
      .addUserOption((o) => o.setName('member').setDescription('User to whitelist').setRequired(true)),
    async execute(interaction) {
      if (!isDatabaseConnected()) return interaction.reply({ content: 'Database unavailable.', ephemeral: true });
      const user = interaction.options.getUser('member', true);
      await query('DELETE FROM blacklist WHERE user_id = $1', [user.id]);
      return interaction.reply({ content: `Removed **${user.tag}** from the blacklist.`, ephemeral: true });
    },
  },
  {
    category: 'Admin',
    defaultAccess: 'admin',
    data: new SlashCommandBuilder()
      .setName('server-backup')
      .setDescription('Create a snapshot backup of server roles, channels, and bot data'),
    async execute(interaction) {
      await interaction.deferReply({ ephemeral: true });
      const g = interaction.guild;
      const backup = {
        exportedAt: new Date().toISOString(),
        guild: { id: g.id, name: g.name },
        roles: g.roles.cache
          .filter((r) => r.id !== g.id && !r.managed)
          .sort((a, b) => b.position - a.position)
          .map((r) => ({ name: r.name, color: r.hexColor, permissions: r.permissions.bitfield.toString() })),
        channels: g.channels.cache.map((c) => ({
          name: c.name,
          type: c.type,
          parentId: c.parentId,
          position: c.rawPosition,
        })),
        botConfig: getConfig(),
      };

      const dbRow = await createDatabaseBackup(interaction.user.tag).catch(() => null);
      const file = new AttachmentBuilder(Buffer.from(JSON.stringify(backup, null, 2), 'utf8'), {
        name: `tsrp-backup-${new Date().toISOString().slice(0, 10)}.json`,
      });

      return interaction.editReply({
        content: `Server backup generated${dbRow ? ` and saved to PostgreSQL (Backup #${dbRow.id})` : ''}.`,
        files: [file],
      });
    },
  },
  {
    category: 'Admin',
    defaultAccess: 'admin',
    data: new SlashCommandBuilder()
      .setName('index-messages')
      .setDescription('Index up to 2000 recent pre-restart messages into the edit/delete log cache'),
    async execute(interaction) {
      await interaction.reply({ content: 'Indexing recent messages... **0 / 2000**', ephemeral: true });
      let lastUpdate = 0;
      const res = await indexRecentGuildMessages(interaction.guild, {
        maxTotal: 2000,
        perChannel: 400,
        async onProgress(p) {
          const now = Date.now();
          if (now - lastUpdate < 900 && p.indexed < p.targetMax && p.channelsScanned < p.totalChannels) return;
          lastUpdate = now;
          await interaction
            .editReply(
              `Indexing recent messages... **${p.indexed} / ${p.targetMax}** indexed (**${p.channelsScanned}/${p.totalChannels}** channels, scanning \`#${p.currentChannel}\` | cache: **${p.cacheSize}/${p.max}**)`
            )
            .catch(() => {});
        },
      });
      if (res.alreadyRunning) {
        return interaction.editReply('Message indexing is already running. Try again in a few seconds.');
      }
      return interaction.editReply(
        `Finished! Indexed **${res.indexed} / 2000** recent message(s) across **${res.channelsScanned}** channel(s). Message cache: **${res.cacheSize}/${res.max}** slots used.`
      );
    },
  },
];
