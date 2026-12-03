import { Events } from 'discord.js';
import { logError } from '../utils/logger.js';

export default {
  name: Events.InteractionCreate,
  async execute(interaction) {
    if (!interaction.isChatInputCommand()) return;

    const command = interaction.client.commands?.get(interaction.commandName);
    if (!command) return;

    try {
      await command.execute(interaction);
    } catch (err) {
      logError(`command:${interaction.commandName}`, err, {
        userId: interaction.user?.id,
        guildId: interaction.guildId,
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
