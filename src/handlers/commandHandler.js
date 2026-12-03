import fs from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { Collection, REST, Routes } from 'discord.js';
import { getGuildId } from '../configStore.js';
import { logError, logInfo, logWarn } from '../utils/logger.js';

const COMMANDS_DIR = path.resolve('./src/commands');

async function walkJsFiles(dir) {
  let entries = [];
  try {
    entries = await fs.readdir(dir, { withFileTypes: true });
  } catch (err) {
    if (err?.code === 'ENOENT') return [];
    throw err;
  }

  const files = [];
  for (const entry of entries) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...(await walkJsFiles(fullPath)));
    } else if (entry.isFile() && entry.name.endsWith('.js')) {
      files.push(fullPath);
    }
  }
  return files;
}

export async function loadCommands(client) {
  client.commands = new Collection();
  const files = await walkJsFiles(COMMANDS_DIR);
  const loadedNames = [];

  for (const filePath of files) {
    try {
      const fileUrl = `${pathToFileURL(filePath).href}?t=${Date.now()}`;
      const mod = await import(fileUrl);
      const command = mod?.data ? mod : mod?.default || mod;

      if (!command?.data?.name || typeof command.execute !== 'function') {
        logWarn('commandHandler', `Skipping invalid command file: ${path.relative(COMMANDS_DIR, filePath)}`);
        continue;
      }

      client.commands.set(command.data.name, command);
      loadedNames.push(command.data.name);
    } catch (err) {
      logError('commandHandler', err, { file: path.relative(COMMANDS_DIR, filePath) });
    }
  }

  logInfo('commandHandler', `Loaded ${loadedNames.length} slash command(s).`, loadedNames);
  return loadedNames;
}

export async function registerGuildCommands(client) {
  if (!client?.isReady()) {
    throw new Error('Discord client is not ready yet.');
  }
  const token = process.env.DISCORD_TOKEN;
  if (!token) {
    throw new Error('DISCORD_TOKEN is not set.');
  }

  const guildId = getGuildId();
  const body = Array.from(client.commands.values()).map((cmd) => cmd.data.toJSON());

  const rest = new REST({ version: '10' }).setToken(token);
  await rest.put(Routes.applicationGuildCommands(client.user.id, guildId), { body });
  logInfo('commandHandler', `Registered ${body.length} guild slash command(s) for guild ${guildId}.`);
  return body.length;
}
