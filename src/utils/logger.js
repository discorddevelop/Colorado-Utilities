const MAX_LOGS = 500;
const MAX_ERRORS = 200;

const logs = [];
const errors = [];
let nextId = 1;

function formatMeta(meta) {
  if (!meta) return '';
  if (typeof meta === 'string') return meta;
  try {
    return JSON.stringify(meta);
  } catch {
    return String(meta);
  }
}

function pushLog(level, source, message, meta = null, stack = null) {
  const entry = {
    id: nextId++,
    timestamp: new Date().toISOString(),
    level,
    source: source || 'system',
    message: String(message ?? ''),
    meta: meta ? formatMeta(meta) : null,
    stack: stack || null,
  };

  logs.push(entry);
  if (logs.length > MAX_LOGS) {
    logs.splice(0, logs.length - MAX_LOGS);
  }

  if (level === 'error') {
    errors.push(entry);
    if (errors.length > MAX_ERRORS) {
      errors.splice(0, errors.length - MAX_ERRORS);
    }
  }

  const prefix = `[${entry.timestamp}] [${level.toUpperCase()}] [${entry.source}]`;
  if (level === 'error') {
    console.error(`${prefix} ${entry.message}${entry.meta ? ` | ${entry.meta}` : ''}`);
    if (stack) console.error(stack);
  } else if (level === 'warn') {
    console.warn(`${prefix} ${entry.message}${entry.meta ? ` | ${entry.meta}` : ''}`);
  } else {
    console.log(`${prefix} ${entry.message}${entry.meta ? ` | ${entry.meta}` : ''}`);
  }

  return entry;
}

export function logInfo(source, message, meta = null) {
  return pushLog('info', source, message, meta);
}

export function logWarn(source, message, meta = null) {
  return pushLog('warn', source, message, meta);
}

export function logError(source, errOrMessage, meta = null) {
  if (errOrMessage instanceof Error) {
    return pushLog('error', source, errOrMessage.message || 'Unhandled error', meta, errOrMessage.stack || null);
  }
  return pushLog('error', source, String(errOrMessage), meta);
}

export function getLogs({ level = 'all', search = '', limit = 200 } = {}) {
  const safeLimit = Math.min(Math.max(Number(limit) || 200, 1), MAX_LOGS);
  const query = String(search || '').trim().toLowerCase();

  let filtered = logs;
  if (level && level !== 'all') {
    filtered = filtered.filter((item) => item.level === level);
  }
  if (query) {
    filtered = filtered.filter(
      (item) =>
        item.message.toLowerCase().includes(query) ||
        item.source.toLowerCase().includes(query) ||
        (item.meta && item.meta.toLowerCase().includes(query))
    );
  }

  return filtered.slice(-safeLimit).reverse();
}

export function getErrors({ limit = 100 } = {}) {
  const safeLimit = Math.min(Math.max(Number(limit) || 100, 1), MAX_ERRORS);
  return errors.slice(-safeLimit).reverse();
}

export function getErrorCount() {
  return errors.length;
}

export function getLogCount() {
  return logs.length;
}

export function clearLogs() {
  logs.length = 0;
  logInfo('logger', 'Log buffer cleared by developer.');
}

export function clearErrors() {
  errors.length = 0;
  logInfo('logger', 'Error buffer cleared by developer.');
}
