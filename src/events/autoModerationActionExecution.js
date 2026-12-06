import { Events } from 'discord.js';
import { handleDiscordAutoModExecution } from '../utils/discordAutomod.js';
import { logError } from '../utils/logger.js';

export default {
  name: Events.AutoModerationActionExecution,
  async execute(execution) {
    try {
      await handleDiscordAutoModExecution(execution);
    } catch (err) {
      logError('event:autoModerationActionExecution', err, {
        ruleId: execution?.ruleId,
        userId: execution?.userId,
      });
    }
  },
};
