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
