import { Events } from 'discord.js';
import { logError } from '../utils/logger.js';
import { recordCommandLog } from '../utils/commandLogger.js';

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
    if (!interaction.isChatInputCommand()) return;

    const command = interaction.client.commands?.get(interaction.commandName);
    if (!command) return;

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
    } catch (err) {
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
        content: 'An error occurred while running that command. It has been logged to the developer console.',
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
