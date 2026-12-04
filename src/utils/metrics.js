import os from 'node:os';
import { getErrorCount, getLogCount } from './logger.js';
import { getCommandLogCount } from './commandLogger.js';
import { getGuildId, getStorageInfo } from '../configStore.js';

let lastCpuUsage = process.cpuUsage();
let lastCpuTime = Date.now();
let cachedCpuPercent = 0;

function sampleCpuPercent() {
  const now = Date.now();
  const elapsedMs = now - lastCpuTime;
  if (elapsedMs < 250) {
    return cachedCpuPercent;
  }
  const diff = process.cpuUsage(lastCpuUsage);
  lastCpuUsage = process.cpuUsage();
  lastCpuTime = now;

  const totalMicros = diff.user + diff.system;
  const percent = (totalMicros / (elapsedMs * 1000)) * 100;
  cachedCpuPercent = Math.round(percent * 10) / 10;
  return cachedCpuPercent;
}

export async function getSystemMetrics(client) {
  const mem = process.memoryUsage();
  const guildId = getGuildId();
  const guild = client?.isReady() ? client.guilds.cache.get(guildId) : null;
  const commandLogCount = await getCommandLogCount();

  return {
    timestamp: new Date().toISOString(),
    process: {
      uptimeSeconds: Math.floor(process.uptime()),
      nodeVersion: process.version,
      platform: `${os.platform()} ${os.arch()}`,
      pid: process.pid,
      cpuPercent: sampleCpuPercent(),
      memory: {
        rssMb: Math.round((mem.rss / 1024 / 1024) * 10) / 10,
        heapUsedMb: Math.round((mem.heapUsed / 1024 / 1024) * 10) / 10,
        heapTotalMb: Math.round((mem.heapTotal / 1024 / 1024) * 10) / 10,
        externalMb: Math.round((mem.external / 1024 / 1024) * 10) / 10,
      },
      hostMemory: {
        totalMb: Math.round(os.totalmem() / 1024 / 1024),
        freeMb: Math.round(os.freemem() / 1024 / 1024),
      },
    },
    discord: {
      ready: Boolean(client?.isReady()),
      userTag: client?.user?.tag || null,
      userId: client?.user?.id || null,
      wsPingMs: client?.isReady() ? Math.round(client.ws.ping) : null,
      guildCount: client?.guilds?.cache?.size || 0,
      commandCount: client?.commands?.size || 0,
      targetGuild: guild
        ? {
            id: guild.id,
            name: guild.name,
            memberCount: guild.memberCount,
            channelCount: guild.channels.cache.size,
            roleCount: guild.roles.cache.size,
            ownerId: guild.ownerId,
          }
        : null,
    },
    telemetry: {
      logCount: getLogCount(),
      errorCount: getErrorCount(),
      commandLogCount,
    },
    storage: getStorageInfo(),
  };
}
