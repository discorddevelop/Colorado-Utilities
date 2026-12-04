import { getPool, isDatabaseConnected } from '../db.js';
import { logError, logInfo } from './logger.js';

const MAX_MEMORY_LOGS = 500;
const memoryLogs = [];
let nextMemId = 1;

export async function recordCommandLog({
  commandName,
  userId,
  userTag,
  channelId = null,
  channelName = null,
  options = {},
  status = 'ok',
  durationMs = 0,
  errorMessage = null,
}) {
  const entry = {
    id: nextMemId++,
    commandName: String(commandName || 'unknown'),
    userId: String(userId || ''),
    userTag: String(userTag || 'unknown'),
    channelId: channelId ? String(channelId) : null,
    channelName: channelName ? String(channelName) : null,
    options: options && typeof options === 'object' ? options : {},
    status: status === 'error' ? 'error' : 'ok',
    durationMs: Math.max(0, Math.round(Number(durationMs) || 0)),
    errorMessage: errorMessage ? String(errorMessage).slice(0, 500) : null,
    executedAt: new Date().toISOString(),
  };

  memoryLogs.push(entry);
  if (memoryLogs.length > MAX_MEMORY_LOGS) {
    memoryLogs.splice(0, memoryLogs.length - MAX_MEMORY_LOGS);
  }

  if (isDatabaseConnected()) {
    try {
      await getPool().query(
        `INSERT INTO command_logs
          (command_name, user_id, user_tag, channel_id, channel_name, options, status, duration_ms, error_message)
         VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7, $8, $9)`,
        [
          entry.commandName,
          entry.userId,
          entry.userTag,
          entry.channelId,
          entry.channelName,
          JSON.stringify(entry.options),
          entry.status,
          entry.durationMs,
          entry.errorMessage,
        ]
      );
    } catch (err) {
      logError('commandLogger', err, { action: 'insert' });
    }
  }

  return entry;
}

export async function getCommandLogs({ status = 'all', search = '', limit = 150 } = {}) {
  const safeLimit = Math.min(Math.max(Number(limit) || 150, 1), 500);
  const query = String(search || '').trim();

  if (isDatabaseConnected()) {
    try {
      const clauses = [];
      const params = [];

      if (status && status !== 'all') {
        params.push(status);
        clauses.push(`status = $${params.length}`);
      }
      if (query) {
        params.push(`%${query}%`);
        const idx = params.length;
        clauses.push(
          `(command_name ILIKE $${idx} OR user_tag ILIKE $${idx} OR user_id ILIKE $${idx} OR COALESCE(channel_name, '') ILIKE $${idx})`
        );
      }

      params.push(safeLimit);
      const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
      const res = await getPool().query(
        `SELECT id, command_name, user_id, user_tag, channel_id, channel_name, options, status, duration_ms, error_message, executed_at
         FROM command_logs
         ${where}
         ORDER BY id DESC
         LIMIT $${params.length}`,
        params
      );

      return res.rows.map((r) => ({
        id: Number(r.id),
        commandName: r.command_name,
        userId: r.user_id,
        userTag: r.user_tag,
        channelId: r.channel_id,
        channelName: r.channel_name,
        options: r.options || {},
        status: r.status,
        durationMs: r.duration_ms,
        errorMessage: r.error_message,
        executedAt: new Date(r.executed_at).toISOString(),
      }));
    } catch (err) {
      logError('commandLogger', err, { action: 'query' });
    }
  }

  const qLower = query.toLowerCase();
  let list = memoryLogs;
  if (status && status !== 'all') {
    list = list.filter((item) => item.status === status);
  }
  if (qLower) {
    list = list.filter(
      (item) =>
        item.commandName.toLowerCase().includes(qLower) ||
        item.userTag.toLowerCase().includes(qLower) ||
        item.userId.includes(qLower) ||
        (item.channelName && item.channelName.toLowerCase().includes(qLower))
    );
  }
  return list.slice(-safeLimit).reverse();
}

export async function getCommandLogCount() {
  if (isDatabaseConnected()) {
    try {
      const res = await getPool().query('SELECT COUNT(*)::int AS count FROM command_logs');
      return res.rows[0]?.count || 0;
    } catch {
      return memoryLogs.length;
    }
  }
  return memoryLogs.length;
}

export async function clearCommandLogs() {
  memoryLogs.length = 0;
  if (isDatabaseConnected()) {
    await getPool().query('TRUNCATE TABLE command_logs RESTART IDENTITY');
  }
  logInfo('commandLogger', 'Command logs cleared by developer.');
}
