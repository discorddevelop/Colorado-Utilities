import pg from 'pg';
import { logError, logInfo, logWarn } from './utils/logger.js';

const { Pool } = pg;

let pool = null;
let dbConnected = false;

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS bot_config (
  key TEXT PRIMARY KEY,
  value JSONB NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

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

CREATE TABLE IF NOT EXISTS mod_cases (
  id BIGSERIAL PRIMARY KEY,
  user_id TEXT NOT NULL,
  user_tag TEXT NOT NULL,
  mod_id TEXT NOT NULL,
  mod_tag TEXT NOT NULL,
  action TEXT NOT NULL,
  reason TEXT NOT NULL DEFAULT 'No reason provided',
  duration_ms BIGINT,
  expires_at TIMESTAMPTZ,
  active BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS role_requests (
  id BIGSERIAL PRIMARY KEY,
  user_id TEXT NOT NULL,
  user_tag TEXT NOT NULL,
  role_id TEXT NOT NULL,
  role_name TEXT NOT NULL,
  reason TEXT,
  status TEXT NOT NULL DEFAULT 'pending',
  reviewer_id TEXT,
  reviewer_tag TEXT,
  message_id TEXT,
  channel_id TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  reviewed_at TIMESTAMPTZ
);

CREATE TABLE IF NOT EXISTS tickets (
  ticket_number BIGSERIAL PRIMARY KEY,
  channel_id TEXT UNIQUE NOT NULL,
  opener_id TEXT NOT NULL,
  opener_tag TEXT NOT NULL,
  category TEXT NOT NULL DEFAULT 'General Support',
  claimed_by TEXT,
  status TEXT NOT NULL DEFAULT 'open',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  closed_at TIMESTAMPTZ
);

ALTER TABLE tickets ADD COLUMN IF NOT EXISTS media_thread_id TEXT;
ALTER TABLE tickets ADD COLUMN IF NOT EXISTS media_sticky_message_id TEXT;
ALTER TABLE tickets ADD COLUMN IF NOT EXISTS media_count INTEGER NOT NULL DEFAULT 0;
ALTER TABLE tickets ADD COLUMN IF NOT EXISTS channel_name TEXT;
ALTER TABLE tickets ADD COLUMN IF NOT EXISTS closed_by TEXT;
ALTER TABLE tickets ADD COLUMN IF NOT EXISTS close_reason TEXT;

CREATE TABLE IF NOT EXISTS ticket_messages (
  id BIGSERIAL PRIMARY KEY,
  channel_id TEXT NOT NULL,
  author_id TEXT NOT NULL,
  author_tag TEXT NOT NULL,
  content TEXT NOT NULL DEFAULT '',
  attachments JSONB DEFAULT '[]'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE ticket_messages ADD COLUMN IF NOT EXISTS author_avatar TEXT;
ALTER TABLE ticket_messages ADD COLUMN IF NOT EXISTS message_id TEXT;
ALTER TABLE ticket_messages ADD COLUMN IF NOT EXISTS deleted BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE ticket_messages ADD COLUMN IF NOT EXISTS deleted_at TIMESTAMPTZ;
ALTER TABLE ticket_messages ADD COLUMN IF NOT EXISTS deleted_by TEXT;
ALTER TABLE ticket_messages ADD COLUMN IF NOT EXISTS edited BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE ticket_messages ADD COLUMN IF NOT EXISTS edited_at TIMESTAMPTZ;
ALTER TABLE ticket_messages ADD COLUMN IF NOT EXISTS original_content TEXT;

CREATE TABLE IF NOT EXISTS suggestions (
  id BIGSERIAL PRIMARY KEY,
  user_id TEXT NOT NULL,
  user_tag TEXT NOT NULL,
  content TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'open',
  message_id TEXT,
  channel_id TEXT,
  upvotes JSONB NOT NULL DEFAULT '[]'::jsonb,
  downvotes JSONB NOT NULL DEFAULT '[]'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS polls (
  id BIGSERIAL PRIMARY KEY,
  channel_id TEXT NOT NULL,
  message_id TEXT,
  creator_id TEXT NOT NULL,
  question TEXT NOT NULL,
  options JSONB NOT NULL,
  votes JSONB NOT NULL DEFAULT '{}'::jsonb,
  ends_at TIMESTAMPTZ,
  ended BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS giveaways (
  id BIGSERIAL PRIMARY KEY,
  channel_id TEXT NOT NULL,
  message_id TEXT,
  host_id TEXT NOT NULL,
  prize TEXT NOT NULL,
  winners_count INTEGER NOT NULL DEFAULT 1,
  entries JSONB NOT NULL DEFAULT '[]'::jsonb,
  ends_at TIMESTAMPTZ NOT NULL,
  ended BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS reminders (
  id BIGSERIAL PRIMARY KEY,
  user_id TEXT NOT NULL,
  channel_id TEXT NOT NULL,
  message TEXT NOT NULL,
  remind_at TIMESTAMPTZ NOT NULL,
  sent BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS scheduled_announcements (
  id BIGSERIAL PRIMARY KEY,
  channel_id TEXT NOT NULL,
  creator_id TEXT NOT NULL,
  title TEXT,
  content TEXT NOT NULL,
  ping_role_id TEXT,
  send_at TIMESTAMPTZ NOT NULL,
  sent BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS staff_records (
  id BIGSERIAL PRIMARY KEY,
  user_id TEXT NOT NULL,
  user_tag TEXT NOT NULL,
  actor_id TEXT NOT NULL,
  actor_tag TEXT NOT NULL,
  type TEXT NOT NULL,
  details TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS staff_activity (
  user_id TEXT PRIMARY KEY,
  messages_count INTEGER NOT NULL DEFAULT 0,
  commands_count INTEGER NOT NULL DEFAULT 0,
  voice_minutes INTEGER NOT NULL DEFAULT 0,
  last_active_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE staff_activity ADD COLUMN IF NOT EXISTS last_inactivity_warn_at TIMESTAMPTZ;

CREATE TABLE IF NOT EXISTS member_history (
  id BIGSERIAL PRIMARY KEY,
  user_id TEXT NOT NULL,
  event_type TEXT NOT NULL,
  details TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS blacklist (
  user_id TEXT PRIMARY KEY,
  reason TEXT NOT NULL DEFAULT 'No reason provided',
  added_by TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS db_backups (
  id BIGSERIAL PRIMARY KEY,
  created_by TEXT NOT NULL,
  snapshot JSONB NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS media_submissions (
  id BIGSERIAL PRIMARY KEY,
  user_id TEXT NOT NULL,
  user_tag TEXT NOT NULL,
  caption TEXT NOT NULL,
  image_url TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  reviewer_id TEXT,
  reviewer_tag TEXT,
  approval_message_id TEXT,
  showcase_message_id TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  reviewed_at TIMESTAMPTZ
);

CREATE TABLE IF NOT EXISTS staff_infractions (
  id BIGSERIAL PRIMARY KEY,
  user_id TEXT NOT NULL,
  user_tag TEXT NOT NULL,
  issuer_id TEXT NOT NULL,
  issuer_tag TEXT NOT NULL,
  stage TEXT NOT NULL,
  stage_number INTEGER NOT NULL DEFAULT 1,
  reason TEXT NOT NULL,
  active BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE staff_infractions ADD COLUMN IF NOT EXISTS notes TEXT;
ALTER TABLE staff_infractions ADD COLUMN IF NOT EXISTS duration TEXT;
ALTER TABLE staff_infractions ADD COLUMN IF NOT EXISTS custom_message TEXT;
ALTER TABLE staff_infractions ADD COLUMN IF NOT EXISTS proof_url TEXT;
ALTER TABLE staff_infractions ADD COLUMN IF NOT EXISTS proof_note TEXT;
ALTER TABLE staff_infractions ADD COLUMN IF NOT EXISTS status TEXT NOT NULL DEFAULT 'active';
ALTER TABLE staff_infractions ADD COLUMN IF NOT EXISTS channel_id TEXT;
ALTER TABLE staff_infractions ADD COLUMN IF NOT EXISTS message_id TEXT;
ALTER TABLE staff_infractions ADD COLUMN IF NOT EXISTS approval_channel_id TEXT;
ALTER TABLE staff_infractions ADD COLUMN IF NOT EXISTS approval_message_id TEXT;
ALTER TABLE staff_infractions ADD COLUMN IF NOT EXISTS approved_by TEXT;
ALTER TABLE staff_infractions ADD COLUMN IF NOT EXISTS revoked_by TEXT;
ALTER TABLE staff_infractions ADD COLUMN IF NOT EXISTS revoke_reason TEXT;
ALTER TABLE staff_infractions ADD COLUMN IF NOT EXISTS revoked_at TIMESTAMPTZ;
ALTER TABLE staff_infractions ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ;
ALTER TABLE staff_infractions ADD COLUMN IF NOT EXISTS case_code TEXT;
UPDATE staff_infractions SET status = 'ended' WHERE active = FALSE AND status = 'active';
UPDATE staff_infractions
SET case_code = 'INF-' || to_char(created_at AT TIME ZONE 'UTC', 'YYYYMMDD') || '-' || lpad(id::text, 3, '0')
WHERE case_code IS NULL;

CREATE TABLE IF NOT EXISTS invite_reviews (
  id BIGSERIAL PRIMARY KEY,
  code TEXT NOT NULL,
  full_url TEXT NOT NULL,
  target_guild_id TEXT,
  target_guild_name TEXT,
  author_id TEXT NOT NULL,
  author_tag TEXT NOT NULL,
  channel_id TEXT,
  original_content TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'pending',
  reviewer_id TEXT,
  reviewer_tag TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  reviewed_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_invite_reviews_code ON invite_reviews (LOWER(code));
CREATE INDEX IF NOT EXISTS idx_invite_reviews_target_guild ON invite_reviews (target_guild_id);

CREATE TABLE IF NOT EXISTS infraction_appeals (
  id BIGSERIAL PRIMARY KEY,
  infraction_id BIGINT NOT NULL,
  case_code TEXT,
  user_id TEXT NOT NULL,
  user_tag TEXT NOT NULL,
  appeal_reason TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  reviewer_id TEXT,
  reviewer_tag TEXT,
  review_note TEXT,
  channel_id TEXT,
  message_id TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  reviewed_at TIMESTAMPTZ
);

CREATE TABLE IF NOT EXISTS activity_checks (
  id BIGSERIAL PRIMARY KEY,
  guild_id TEXT NOT NULL,
  channel_id TEXT NOT NULL,
  message_id TEXT,
  role_id TEXT NOT NULL,
  role_name TEXT NOT NULL,
  created_by TEXT NOT NULL,
  created_by_tag TEXT NOT NULL,
  note TEXT,
  target_member_ids JSONB NOT NULL DEFAULT '[]'::jsonb,
  voted_member_ids JSONB NOT NULL DEFAULT '[]'::jsonb,
  ends_at TIMESTAMPTZ NOT NULL,
  status TEXT NOT NULL DEFAULT 'active',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_infraction_appeals_inf_id ON infraction_appeals (infraction_id);

CREATE TABLE IF NOT EXISTS ban_appeals (
  id BIGSERIAL PRIMARY KEY,
  user_id TEXT NOT NULL,
  user_tag TEXT NOT NULL,
  ban_reason TEXT,
  why_banned TEXT NOT NULL,
  why_unban TEXT NOT NULL,
  how_prevent TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  reviewer_id TEXT,
  reviewer_tag TEXT,
  review_note TEXT,
  channel_id TEXT,
  message_id TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  reviewed_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_ban_appeals_user_id ON ban_appeals (user_id);

CREATE TABLE IF NOT EXISTS automod_logs (
  id BIGSERIAL PRIMARY KEY,
  user_id TEXT NOT NULL,
  user_tag TEXT NOT NULL,
  channel_id TEXT,
  channel_name TEXT,
  rule_type TEXT NOT NULL,
  trigger_reason TEXT NOT NULL,
  matched_detail TEXT,
  action_taken TEXT NOT NULL,
  message_content TEXT NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_automod_logs_created_at ON automod_logs (created_at DESC);
CREATE INDEX IF NOT EXISTS idx_automod_logs_user_id ON automod_logs (user_id);

CREATE TABLE IF NOT EXISTS cached_messages (
  message_id TEXT PRIMARY KEY,
  channel_id TEXT NOT NULL,
  author_id TEXT,
  author_tag TEXT,
  content TEXT NOT NULL DEFAULT '',
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_cached_messages_updated_at ON cached_messages (updated_at DESC);

CREATE TABLE IF NOT EXISTS investigations (
  id BIGSERIAL PRIMARY KEY,
  user_id TEXT UNIQUE NOT NULL,
  user_tag TEXT NOT NULL,
  channel_id TEXT,
  saved_role_ids JSONB NOT NULL DEFAULT '[]'::jsonb,
  status TEXT NOT NULL DEFAULT 'active',
  started_by TEXT NOT NULL,
  reason TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  resolved_at TIMESTAMPTZ
);

CREATE TABLE IF NOT EXISTS saved_embeds (
  id BIGSERIAL PRIMARY KEY,
  name TEXT NOT NULL,
  channel_id TEXT NOT NULL,
  message_id TEXT,
  content TEXT NOT NULL DEFAULT '',
  embed_data JSONB NOT NULL,
  updated_by TEXT,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS staff_suspensions (
  id BIGSERIAL PRIMARY KEY,
  user_id TEXT NOT NULL,
  user_tag TEXT NOT NULL,
  saved_role_ids JSONB NOT NULL DEFAULT '[]'::jsonb,
  ends_at TIMESTAMPTZ NOT NULL,
  restored BOOLEAN NOT NULL DEFAULT FALSE,
  issued_by TEXT NOT NULL,
  reason TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS staff_loas (
  id BIGSERIAL PRIMARY KEY,
  user_id TEXT NOT NULL,
  user_tag TEXT NOT NULL,
  duration TEXT NOT NULL,
  reason TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  ends_at TIMESTAMPTZ,
  reviewed_by TEXT,
  review_note TEXT,
  channel_id TEXT,
  message_id TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  reviewed_at TIMESTAMPTZ
);

CREATE TABLE IF NOT EXISTS afk_status (
  user_id TEXT PRIMARY KEY,
  reason TEXT NOT NULL DEFAULT 'AFK',
  since TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  notice_messages JSONB NOT NULL DEFAULT '[]'::jsonb
);

CREATE TABLE IF NOT EXISTS applications (
  id BIGSERIAL PRIMARY KEY,
  slug TEXT UNIQUE NOT NULL,
  title TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  open BOOLEAN NOT NULL DEFAULT TRUE,
  questions JSONB NOT NULL DEFAULT '[]'::jsonb,
  agreements JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_by TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
ALTER TABLE applications ADD COLUMN IF NOT EXISTS agreements JSONB NOT NULL DEFAULT '{}'::jsonb;

CREATE TABLE IF NOT EXISTS application_submissions (
  id BIGSERIAL PRIMARY KEY,
  application_id BIGINT NOT NULL REFERENCES applications(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL,
  user_tag TEXT NOT NULL,
  user_avatar TEXT,
  answers JSONB NOT NULL DEFAULT '{}'::jsonb,
  telemetry JSONB NOT NULL DEFAULT '{}'::jsonb,
  keystrokes JSONB NOT NULL DEFAULT '[]'::jsonb,
  status TEXT NOT NULL DEFAULT 'pending',
  reviewer_id TEXT,
  reviewer_tag TEXT,
  review_note TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  reviewed_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_app_subs_app_id ON application_submissions (application_id, created_at DESC);
`;

export async function initDatabase() {
  const connectionString = (process.env.DATABASE_URL || process.env.POSTGRES_URI || '').trim();
  if (!connectionString) {
    logWarn('db', 'DATABASE_URL is not set. Running with local JSON fallback.');
    return false;
  }

  try {
    const parsedUrl = new URL(connectionString);
    const sslMode = (parsedUrl.searchParams.get('sslmode') || '').toLowerCase();
    const isLocalHost = ['localhost', '127.0.0.1', '::1', 'postgres', 'db'].includes(parsedUrl.hostname.toLowerCase());
    const useSsl = sslMode === 'disable' ? false : sslMode === 'require' || !isLocalHost ? { rejectUnauthorized: false } : false;
    parsedUrl.searchParams.delete('sslmode');

    pool = new Pool({
      connectionString: parsedUrl.toString(),
      ssl: useSsl,
      max: 8,
      idleTimeoutMillis: 30_000,
      connectionTimeoutMillis: 10_000,
    });

    pool.on('error', (err) => {
      logError('db:poolError', err);
    });

    await pool.query(SCHEMA_SQL);
    dbConnected = true;
    logInfo('db', 'Connected to PostgreSQL and verified all tables.');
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

export async function query(text, params = []) {
  if (!isDatabaseConnected()) {
    throw new Error('PostgreSQL database is not connected.');
  }
  return pool.query(text, params);
}
