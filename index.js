import 'dotenv/config';
import { Client, GatewayIntentBits, Partials } from 'discord.js';
import { loadConfig } from './src/configStore.js';
import { loadCommands } from './src/handlers/commandHandler.js';
import { loadEvents } from './src/handlers/eventHandler.js';
import { startDashboardServer } from './src/dashboard/server.js';
import { logError, logInfo, logWarn } from './src/utils/logger.js';

process.on('unhandledRejection', (reason) => {
  logError('process:unhandledRejection', reason instanceof Error ? reason : new Error(String(reason)));
});

process.on('uncaughtException', (err) => {
  logError('process:uncaughtException', err);
});

const client = new Client({
  intents: [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildMembers,
    GatewayIntentBits.GuildMessages,
    GatewayIntentBits.MessageContent,
    GatewayIntentBits.GuildModeration,
    GatewayIntentBits.GuildVoiceStates,
    GatewayIntentBits.GuildMessageReactions,
    GatewayIntentBits.AutoModerationConfiguration,
    GatewayIntentBits.AutoModerationExecution,
  ],
  partials: [
    Partials.Message,
    Partials.Channel,
    Partials.Reaction,
    Partials.User,
    Partials.GuildMember,
  ],
});

client.on('error', (err) => {
  logError('discord:clientError', err);
});

client.on('warn', (info) => {
  logWarn('discord:clientWarn', info);
});

async function bootstrap() {
  logInfo('bootstrap', 'Starting South Metro Fire Rescue...');
  await loadConfig();

  // Start HTTP server immediately so Northflank health checks pass right away
  startDashboardServer(client);

  await loadCommands(client);
  await loadEvents(client);

  const token = process.env.DISCORD_TOKEN;
  if (!token) {
    logWarn(
      'bootstrap',
      'DISCORD_TOKEN is not set. Web console is online, but Discord bot login is skipped until DISCORD_TOKEN is added in Northflank.'
    );
    return;
  }

  try {
    await client.login(token);
  } catch (err) {
    logError('bootstrap', err, { phase: 'discordLogin' });
  }
}

bootstrap();
