import fs from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { logError, logInfo, logWarn } from '../utils/logger.js';

const EVENTS_DIR = path.resolve('./src/events');

export async function loadEvents(client) {
  let entries = [];
  try {
    entries = await fs.readdir(EVENTS_DIR, { withFileTypes: true });
  } catch (err) {
    if (err?.code === 'ENOENT') return 0;
    throw err;
  }

  let count = 0;
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith('.js')) continue;
    const filePath = path.join(EVENTS_DIR, entry.name);
    try {
      const mod = await import(pathToFileURL(filePath).href);
      const event = mod?.default || mod;
      if (!event?.name || typeof event.execute !== 'function') {
        logWarn('eventHandler', `Skipping invalid event file: ${entry.name}`);
        continue;
      }

      const handler = async (...args) => {
        try {
          await event.execute(...args, client);
        } catch (err) {
          logError(`event:${event.name}`, err);
        }
      };

      if (event.once) {
        client.once(event.name, handler);
      } else {
        client.on(event.name, handler);
      }
      count++;
    } catch (err) {
      logError('eventHandler', err, { file: entry.name });
    }
  }

  logInfo('eventHandler', `Registered ${count} Discord event listener(s).`);
  return count;
}
