import { Events } from 'discord.js';
import { registerGuildCommands } from '../handlers/commandHandler.js';
import { getGuildId } from '../configStore.js';
import { startScheduler, syncStaffActivityRoster } from '../utils/scheduler.js';
import { logError, logInfo, logWarn } from '../utils/logger.js';

export default {
  name: Events.ClientReady,
  once: true,
  async execute(readyClient) {
    logInfo('discord', `Logged in as ${readyClient.user.tag} (${readyClient.user.id})`);

    const guildId = getGuildId();
    const guild = readyClient.guilds.cache.get(guildId);
    if (guild) {
      logInfo('discord', `Connected to ${guild.name} (${guild.id}), members: ${guild.memberCount}`);
    } else {
      logWarn('discord', `Target guild ${guildId} not found in client cache.`);
    }

    startScheduler(readyClient);
    await syncStaffActivityRoster(readyClient).catch((err) =>
      logError('ready:syncStaffActivityRoster', err)
    );

    try {
      await registerGuildCommands(readyClient);
    } catch (err) {
      logError('discord', err, { phase: 'registerGuildCommands' });
    }
  },
};
