import { Events } from 'discord.js';
import { getConfig } from '../configStore.js';
import { isDatabaseConnected, query } from '../db.js';
import { logError, logWarn } from '../utils/logger.js';
import { recordCommandLog } from '../utils/commandLogger.js';
import { checkCommandAccess } from '../utils/permissions.js';
import { STAFF_TEAM_ROLE_ID } from '../utils/staffHierarchy.js';
import { handleComponentInteraction } from '../handlers/buttonHandler.js';

function extractCommandOptions(interaction) {
  const result = {};
  const walk = (options = []) => {
    for (const opt of options) {
      if (opt.options) {
        result._subcommand = result._subcommand ? `${result._subcommand} ${opt.name}` : opt.name;
        walk(opt.options);
      } else if (opt.value !== undefined) {
        result[opt.name] = opt.value;
      }
    }
  };
  walk(interaction.options?.data || []);
  return result;
}

export default {
  name: Events.InteractionCreate,
  async execute(interaction) {
    if (
      interaction.isButton() ||
      interaction.isStringSelectMenu() ||
      interaction.isUserSelectMenu() ||
      interaction.isModalSubmit()
    ) {
      try {
        await handleComponentInteraction(interaction);
      } catch (err) {
        if (err?.code === 10062 || err?.code === 40060) {
          logWarn(`component:${interaction.customId}`, `Skipped expired/duplicate interaction (${err.code}).`);
          return;
        }
        logError(`component:${interaction.customId}`, err, { userId: interaction.user?.id });
        const payload = { content: 'That action failed. The error has been logged.', ephemeral: true };
        if (interaction.replied || interaction.deferred) {
          await interaction.followUp(payload).catch(() => {});
        } else {
          await interaction.reply(payload).catch(() => {});
        }
      }
      return;
    }

    if (interaction.isAutocomplete()) {
      const command = interaction.client.commands?.get(interaction.commandName);
      if (command && typeof command.autocomplete === 'function') {
        try {
          await command.autocomplete(interaction);
        } catch (err) {
          logWarn(`autocomplete:${interaction.commandName}`, err?.message || String(err));
          await interaction.respond([]).catch(() => {});
        }
      } else {
        await interaction.respond([]).catch(() => {});
      }
      return;
    }

    if (!interaction.isChatInputCommand()) return;

    const command = interaction.client.commands?.get(interaction.commandName);
    if (!command) return;

    const access = await checkCommandAccess(interaction, command);
    if (!access.allowed) {
      await interaction.reply({ content: access.reason, ephemeral: true }).catch(() => {});
      return;
    }

    const startedAt = Date.now();
    const options = extractCommandOptions(interaction);
    const baseLog = {
      commandName: `/${interaction.commandName}${options._subcommand ? ` ${options._subcommand}` : ''}`,
      userId: interaction.user?.id || 'unknown',
      userTag: interaction.user?.tag || interaction.user?.username || 'unknown',
      channelId: interaction.channelId || null,
      channelName: interaction.channel?.name || null,
      options,
    };

    try {
      await command.execute(interaction);

      await recordCommandLog({
        ...baseLog,
        status: 'ok',
        durationMs: Date.now() - startedAt,
      });

      const staffRoleId = getConfig().settings?.roles?.staff || STAFF_TEAM_ROLE_ID;
      if (staffRoleId && interaction.member?.roles?.cache?.has(staffRoleId) && isDatabaseConnected()) {
        await query(
          `INSERT INTO staff_activity (user_id, commands_count, last_active_at)
           VALUES ($1, 1, NOW())
           ON CONFLICT (user_id) DO UPDATE
           SET commands_count = staff_activity.commands_count + 1, last_active_at = NOW()`,
          [interaction.user.id]
        ).catch(() => {});
      }
    } catch (err) {
      // 10062 (Unknown interaction) and 40060 (Already acknowledged) happen briefly during Northflank rolling deploys.
      if (err?.code === 10062 || err?.code === 40060) {
        logWarn(`command:${interaction.commandName}`, `Skipped expired/duplicate interaction (${err.code}).`);
        return;
      }

      logError(`command:${interaction.commandName}`, err, {
        userId: interaction.user?.id,
        guildId: interaction.guildId,
      });

      await recordCommandLog({
        ...baseLog,
        status: 'error',
        durationMs: Date.now() - startedAt,
        errorMessage: err?.message || String(err),
      });

      const payload = {
        content: 'An error occurred while running that command. It has been logged to the Bot Admin Panel.',
        ephemeral: true,
      };
      if (interaction.replied || interaction.deferred) {
        await interaction.followUp(payload).catch(() => {});
      } else {
        await interaction.reply(payload).catch(() => {});
      }
    }
  },
};
