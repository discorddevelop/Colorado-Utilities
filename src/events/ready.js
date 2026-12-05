import { Events } from 'discord.js';
import { registerGuildCommands } from '../handlers/commandHandler.js';
import { getGuildId } from '../configStore.js';
import { startScheduler } from '../utils/scheduler.js';
import { indexRecentGuildMessages } from '../utils/messageCache.js';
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

    try {
      await registerGuildCommands(readyClient);
    } catch (err) {
      logError('discord', err, { phase: 'registerGuildCommands' });
    }

    // Warm up the message cache gently after startup so recent pre-restart messages have edit/delete context.
    if (guild) {
      setTimeout(async () => {
        try {
          const res = await indexRecentGuildMessages(guild, { maxTotal: 1500, perChannel: 40 });
          logInfo('cache', `Startup warm-up indexed ${res.indexed} messages across ${res.channelsScanned} channels (${res.cacheSize}/${res.max} slots).`);
        } catch (err) {
          logError('cache', err, { phase: 'startupMessageIndex' });
        }
      }, 10_000);
    }
  },
};
