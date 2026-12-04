import fs from 'node:fs/promises';
import path from 'node:path';
import { APP_CONFIG } from './config.js';
import { getPool, initDatabase, isDatabaseConnected } from './db.js';
import { logError, logInfo, logWarn } from './utils/logger.js';

export const DEFAULT_GUILD_ID = APP_CONFIG.guildId;
export const DEFAULT_DEV_USER_ID = APP_CONFIG.devUserId;

const DATA_DIR = path.resolve(APP_CONFIG.dataDir);
const CONFIG_FILE = path.join(DATA_DIR, 'config.json');
const DB_CONFIG_KEY = 'main';

function createDefaultConfig() {
  return {
    guildId: DEFAULT_GUILD_ID,
    devUserId: DEFAULT_DEV_USER_ID,
    adminAccess: {
      allowGuildOwner: true,
      allowedUserIds: [],
      allowedRoleIds: [],
    },
    settings: {
      serverName: 'Texas State Roleplay',
      brandColor: '#1d4ed8',
      prefix: '.',
      channels: {
        logs: '',
        welcome: '',
        announcements: '',
      },
      roles: {
        staff: '',
        moderator: '',
        verified: '',
      },
      modules: {},
    },
  };
}

let state = createDefaultConfig();
let lastSavedAt = null;

function mergeDeep(base, patch) {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
    return base;
  }
  const output = { ...base };
  for (const [key, value] of Object.entries(patch)) {
    if (
      value &&
      typeof value === 'object' &&
      !Array.isArray(value) &&
      typeof output[key] === 'object' &&
      !Array.isArray(output[key])
    ) {
      output[key] = mergeDeep(output[key], value);
    } else if (value !== undefined) {
      output[key] = value;
    }
  }
  return output;
}

function sanitizeIdList(list) {
  if (!Array.isArray(list)) return [];
  const unique = new Set();
  for (const raw of list) {
    const cleaned = String(raw || '').trim();
    if (/^\d{17,22}$/.test(cleaned)) {
      unique.add(cleaned);
    }
  }
  return Array.from(unique);
}

async function persist() {
  if (isDatabaseConnected()) {
    await getPool().query(
      `INSERT INTO bot_config (key, value, updated_at)
       VALUES ($1, $2::jsonb, NOW())
       ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()`,
      [DB_CONFIG_KEY, JSON.stringify(state)]
    );
    lastSavedAt = new Date().toISOString();
    return;
  }

  await fs.mkdir(DATA_DIR, { recursive: true });
  const tempFile = `${CONFIG_FILE}.tmp`;
  await fs.writeFile(tempFile, JSON.stringify(state, null, 2), 'utf8');
  await fs.rename(tempFile, CONFIG_FILE);
  lastSavedAt = new Date().toISOString();
}

export async function loadConfig() {
  const usingDb = await initDatabase();

  if (usingDb) {
    try {
      const res = await getPool().query(
        'SELECT value, updated_at FROM bot_config WHERE key = $1',
        [DB_CONFIG_KEY]
      );
      if (res.rows.length > 0) {
        state = mergeDeep(createDefaultConfig(), res.rows[0].value);
        state.guildId = DEFAULT_GUILD_ID;
        state.devUserId = DEFAULT_DEV_USER_ID;
        lastSavedAt = res.rows[0].updated_at ? new Date(res.rows[0].updated_at).toISOString() : null;
        logInfo('configStore', 'Loaded bot config from PostgreSQL.');
      } else {
        state = createDefaultConfig();
        await persist();
        logInfo('configStore', 'Initialized default bot config in PostgreSQL.');
      }
      return state;
    } catch (err) {
      logError('configStore', err, { phase: 'loadConfigFromDb' });
    }
  }

  try {
    await fs.mkdir(DATA_DIR, { recursive: true });
    const raw = await fs.readFile(CONFIG_FILE, 'utf8');
    const parsed = JSON.parse(raw);
    state = mergeDeep(createDefaultConfig(), parsed);
    state.guildId = DEFAULT_GUILD_ID;
    state.devUserId = DEFAULT_DEV_USER_ID;
    logInfo('configStore', `Loaded local config from ${CONFIG_FILE}`);
  } catch (err) {
    if (err?.code === 'ENOENT') {
      state = createDefaultConfig();
      await persist();
      logInfo('configStore', `Initialized local config file at ${CONFIG_FILE}`);
    } else {
      logWarn('configStore', `Failed to read config file, falling back to defaults: ${err.message}`);
      state = createDefaultConfig();
    }
  }
  return state;
}

export function getConfig() {
  return state;
}

export function getGuildId() {
  return state.guildId || DEFAULT_GUILD_ID;
}

export function getDevUserId() {
  return state.devUserId || DEFAULT_DEV_USER_ID;
}

export function getStorageInfo() {
  const connected = isDatabaseConnected();
  return {
    backend: connected ? 'PostgreSQL' : 'Local JSON (ephemeral)',
    persistent: connected,
    dataDir: connected ? 'Northflank PostgreSQL (bot_config)' : DATA_DIR,
    configFile: connected ? 'table: bot_config' : CONFIG_FILE,
    isMountedVolumeHint: connected,
    lastSavedAt,
  };
}

export async function updateAdminAccess(patch) {
  const next = {
    allowGuildOwner:
      typeof patch.allowGuildOwner === 'boolean' ? patch.allowGuildOwner : state.adminAccess.allowGuildOwner,
    allowedUserIds:
      patch.allowedUserIds !== undefined ? sanitizeIdList(patch.allowedUserIds) : state.adminAccess.allowedUserIds,
    allowedRoleIds:
      patch.allowedRoleIds !== undefined ? sanitizeIdList(patch.allowedRoleIds) : state.adminAccess.allowedRoleIds,
  };

  state = { ...state, adminAccess: next };
  try {
    await persist();
    logInfo('configStore', 'Updated Admin Portal access rules.', {
      allowGuildOwner: next.allowGuildOwner,
      users: next.allowedUserIds.length,
      roles: next.allowedRoleIds.length,
    });
  } catch (err) {
    logError('configStore', err, { action: 'updateAdminAccess' });
    throw err;
  }
  return state.adminAccess;
}

export async function updateSettings(patch, actorLabel = 'admin') {
  if (!patch || typeof patch !== 'object') {
    return state.settings;
  }

  const sanitized = {};
  if (typeof patch.serverName === 'string') {
    sanitized.serverName = patch.serverName.trim().slice(0, 80) || 'Texas State Roleplay';
  }
  if (typeof patch.brandColor === 'string' && /^#[0-9a-fA-F]{6}$/.test(patch.brandColor.trim())) {
    sanitized.brandColor = patch.brandColor.trim();
  }
  if (typeof patch.prefix === 'string') {
    sanitized.prefix = patch.prefix.trim().slice(0, 4) || '.';
  }
  if (patch.channels && typeof patch.channels === 'object') {
    sanitized.channels = {};
    for (const [k, v] of Object.entries(patch.channels)) {
      const val = String(v || '').trim();
      sanitized.channels[k] = /^\d{17,22}$/.test(val) ? val : '';
    }
  }
  if (patch.roles && typeof patch.roles === 'object') {
    sanitized.roles = {};
    for (const [k, v] of Object.entries(patch.roles)) {
      const val = String(v || '').trim();
      sanitized.roles[k] = /^\d{17,22}$/.test(val) ? val : '';
    }
  }
  if (patch.modules && typeof patch.modules === 'object') {
    sanitized.modules = {};
    for (const [k, v] of Object.entries(patch.modules)) {
      sanitized.modules[k] = Boolean(v);
    }
  }

  state = {
    ...state,
    settings: mergeDeep(state.settings, sanitized),
  };

  try {
    await persist();
    logInfo('configStore', `Bot settings updated by ${actorLabel}.`);
  } catch (err) {
    logError('configStore', err, { action: 'updateSettings' });
    throw err;
  }

  return state.settings;
}
