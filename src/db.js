import pg from 'pg';
import { logError, logInfo, logWarn } from './utils/logger.js';

const { Pool } = pg;

let pool = null;
let dbConnected = false;

export async function initDatabase() {
  const connectionString = (process.env.DATABASE_URL || process.env.POSTGRES_URI || '').trim();
  if (!connectionString) {
    logWarn('db', 'DATABASE_URL is not set. Falling back to ephemeral local JSON storage.');
    return false;
  }

  try {
    // Remove sslmode query param so our explicit TLS config (rejectUnauthorized: false) is not overridden by pg-connection-string
    const parsedUrl = new URL(connectionString);
    parsedUrl.searchParams.delete('sslmode');

    pool = new Pool({
      connectionString: parsedUrl.toString(),
      ssl: { rejectUnauthorized: false },
      max: 5,
      idleTimeoutMillis: 30_000,
      connectionTimeoutMillis: 10_000,
    });

    pool.on('error', (err) => {
      logError('db:poolError', err);
    });

    await pool.query(`
      CREATE TABLE IF NOT EXISTS bot_config (
        key TEXT PRIMARY KEY,
        value JSONB NOT NULL,
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
    `);

    await pool.query(`
      CREATE TABLE IF NOT EXISTS command_logs (
        id BIGSERIAL PRIMARY KEY,
        command_name TEXT NOT NULL,
        user_id TEXT NOT NULL,
        user_tag TEXT NOT NULL,
        channel_id TEXT,
        channel_name TEXT,
        options JSONB DEFAULT '{}'::jsonb,
        status TEXT NOT NULL DEFAULT 'ok',
        duration_ms INTEGER NOT NULL DEFAULT 0,
        error_message TEXT,
        executed_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
    `);

    dbConnected = true;
    logInfo('db', 'Connected to PostgreSQL database and verified schema.');
    return true;
  } catch (err) {
    logError('db', err, { phase: 'initDatabase' });
    dbConnected = false;
    pool = null;
    return false;
  }
}

export function getPool() {
  return pool;
}

export function isDatabaseConnected() {
  return dbConnected && Boolean(pool);
}
