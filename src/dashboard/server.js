import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ActionRowBuilder, ButtonBuilder, ButtonStyle, ChannelType, EmbedBuilder } from 'discord.js';
import express from 'express';
import cors from 'cors';
import { APP_CONFIG } from '../config.js';
import {
  buildDiscordAuthorizeUrl,
  clearDevSessionCookie,
  consumeOAuthState,
  createOAuthState,
  DEV_COOKIE_NAME,
  exchangeCodeForDiscordUser,
  parseCookies,
  setDevSessionCookie,
  signSession,
  verifySession,
} from './auth.js';
import {
  evaluateAdminAccess,
  evaluateAdminAccessForRole,
  evaluatePanelSectionPermissions,
  evaluatePanelSectionPermissionsForRole,
  evaluateTranscriptAccess,
  evaluateTranscriptAccessForRole,
  getGuildSnapshot,
  getTargetGuild,
  isConfiguredBotAdmin,
} from './discordData.js';
import {
  buildDiscordEmbed,
  extractEmbedDataFromDiscord,
  hasEmbedContent,
  sanitizeEmbedData,
} from '../utils/embedBuilder.js';
import { BUILTIN_DOT_COMMAND_LIST } from '../utils/dotCommands.js';
import { syncDiscordAutoModRules } from '../utils/discordAutomod.js';
import { getCurrentStaffRank, isDepartmentPersonnel } from '../utils/staffHierarchy.js';
import { clearRamMessageCache, getMessageCacheStats, getPersistedMessageCacheStats } from '../utils/messageCache.js';
import { syncStaffActivityRoster } from '../utils/scheduler.js';
import {
  getConfig,
  getDevUserId,
  getStorageInfo,
  PANEL_SECTIONS,
  updateAdminAccess,
  updateBotAdmins,
  updateCommandPermissions,
  updateMaintenance,
  updatePanelPermissions,
  updateSettings,
} from '../configStore.js';
import { isDatabaseConnected, query } from '../db.js';
import {
  clearErrors,
  clearLogs,
  getErrors,
  getLogs,
  logError,
  logInfo,
  logWarn,
} from '../utils/logger.js';
import { getSystemMetrics } from '../utils/metrics.js';
import { clearCommandLogs, getCommandLogs } from '../utils/commandLogger.js';
import { createDatabaseBackup } from '../utils/scheduler.js';
import {
  getDevOnlyCommandNames,
  getEditableCommandsList,
  loadCommands,
  registerGuildCommands,
} from '../handlers/commandHandler.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.join(__dirname, 'public');

function getAllowedAdminOrigins() {
  return (APP_CONFIG.adminPagesUrls || [])
    .map((s) => s.trim().replace(/\/+$/, ''))
    .filter(Boolean);
}

function getPrimaryAdminUrl() {
  return getAllowedAdminOrigins()[0] || '';
}

function getDevSessionFromReq(req) {
  const cookies = parseCookies(req);
  const token = cookies[DEV_COOKIE_NAME];
  const session = verifySession(token);
  if (!session || session.scope !== 'dev') return null;
  if (session.user?.id !== getDevUserId()) return null;
  return session;
}

function getAdminBearerFromReq(req) {
  const auth = req.headers.authorization || '';
  if (!auth.startsWith('Bearer ')) return null;
  const token = auth.slice(7).trim();
  const session = verifySession(token);
  if (!session || session.scope !== 'admin') return null;
  return session;
}

export function createDashboardApp(client) {
  const app = express();
  app.set('trust proxy', 1);
  app.use(express.json({ limit: '5mb' }));

  const adminCors = cors({
    origin(origin, callback) {
      if (!origin) return callback(null, true);
      const allowed = getAllowedAdminOrigins();
      if (!allowed.length) return callback(null, false);
      return callback(null, allowed.includes(origin.replace(/\/+$/, '')));
    },
    methods: ['GET', 'POST', 'PATCH', 'DELETE', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'Authorization', 'X-Preview-Role-Id'],
  });

  app.use('/auth/admin', adminCors);
  app.use('/api/appeal', adminCors);

  app.get('/health', (_req, res) => {
    res.json({
      ok: true,
      service: 'south-metro-fire-rescue',
      botReady: Boolean(client?.isReady()),
      uptimeSeconds: Math.floor(process.uptime()),
    });
  });

  app.get('/auth/dev/login', (req, res) => {
    try {
      const state = createOAuthState('dev', '/');
      res.redirect(buildDiscordAuthorizeUrl(req, state));
    } catch (err) {
      logError('auth', err, { route: '/auth/dev/login' });
      res.status(500).send(`OAuth2 configuration error: ${err.message}`);
    }
  });

  app.get('/auth/admin/login', (req, res) => {
    try {
      const primaryUrl = getPrimaryAdminUrl();
      const requestedReturn = typeof req.query.returnTo === 'string' ? req.query.returnTo.trim() : '';
      const allowedOrigins = getAllowedAdminOrigins();
      let safeReturn = primaryUrl;

      if (requestedReturn) {
        try {
          const parsed = new URL(requestedReturn);
          if (allowedOrigins.includes(parsed.origin)) {
            safeReturn = requestedReturn;
          }
        } catch {
          // Ignore malformed returnTo.
        }
      }

      if (!safeReturn) {
        return res.status(500).send('Admin Panel URL is not configured on the bot server.');
      }

      const state = createOAuthState('admin', safeReturn);
      res.redirect(buildDiscordAuthorizeUrl(req, state));
    } catch (err) {
      logError('auth', err, { route: '/auth/admin/login' });
      res.status(500).send(`OAuth2 configuration error: ${err.message}`);
    }
  });

  // Returns Discord OAuth URL using the Admin Panel's own callback URL so the Bot Admin Panel URL is never shown.
  app.get('/auth/admin/start', (req, res) => {
    try {
      const primaryUrl = getPrimaryAdminUrl();
      const allowedOrigins = getAllowedAdminOrigins();
      const requestedReturn = typeof req.query.returnTo === 'string' ? req.query.returnTo.trim() : '';
      const requestedRedirect = typeof req.query.redirectUri === 'string' ? req.query.redirectUri.trim() : '';

      let safeReturn = primaryUrl;
      if (requestedReturn) {
        try {
          const parsed = new URL(requestedReturn);
          if (allowedOrigins.includes(parsed.origin)) safeReturn = requestedReturn;
        } catch {}
      }

      let safeRedirect = `${primaryUrl.replace(/\/+$/, '')}/auth/callback`;
      if (requestedRedirect) {
        try {
          const parsed = new URL(requestedRedirect);
          if (allowedOrigins.includes(parsed.origin)) safeRedirect = requestedRedirect;
        } catch {}
      }

      const state = createOAuthState('admin', safeReturn, safeRedirect);
      const authorizeUrl = buildDiscordAuthorizeUrl(req, state, safeRedirect);
      return res.json({ authorizeUrl });
    } catch (err) {
      logError('auth', err, { route: '/auth/admin/start' });
      return res.status(500).json({ error: `OAuth2 configuration error: ${err.message}` });
    }
  });

  // Exchanges OAuth code received at https://texas-operations.pages.dev/auth/callback for a signed session token.
  app.post('/auth/admin/exchange', async (req, res) => {
    const code = typeof req.body?.code === 'string' ? req.body.code.trim() : '';
    const state = typeof req.body?.state === 'string' ? req.body.state.trim() : '';
    const stateData = consumeOAuthState(state);

    if (!code || !stateData || stateData.target !== 'admin') {
      return res.status(400).json({ error: 'Invalid or expired sign-in session. Please try again.' });
    }

    try {
      const user = await exchangeCodeForDiscordUser(req, code, stateData.redirectUri || null);
      const returnTo = stateData.returnTo || getPrimaryAdminUrl();
      const isAppealReturn = /\/appeal(\/|\?|$)/i.test(returnTo);
      if (isAppealReturn) {
        const token = signSession({ scope: 'appeal', user });
        logInfo('auth', `User signed into Ban Appeal Portal: ${user.username} (${user.id})`);
        return res.json({ token, returnTo });
      }

      const isApplyReturn = /\/apply(\/|\?|$)/i.test(returnTo);
      if (isApplyReturn) {
        const token = signSession({ scope: 'apply', user });
        logInfo('auth', `User signed into Applications Portal: ${user.username} (${user.id})`);
        return res.json({ token, returnTo });
      }

      const isTranscriptReturn = /\/transcripts(\/|\?|$)/i.test(returnTo);
      const access = await evaluateAdminAccess(client, user.id);

      if (!access.allowed) {
        if (isTranscriptReturn) {
          const tAccess = await evaluateTranscriptAccess(client, user.id);
          if (tAccess.allowed) {
            const token = signSession({ scope: 'transcripts', user });
            logInfo('auth', `User signed into Transcripts Viewer: ${user.username} (${user.id}) via ${tAccess.reason}`);
            return res.json({ token, returnTo });
          }
        }
        logWarn('auth', `Denied Admin Panel login for ${user.username} (${user.id}): ${access.reason}`);
        return res.status(403).json({ error: access.reason, returnTo });
      }

      const token = signSession({ scope: 'admin', user });
      logInfo('auth', `Admin signed into Admin Panel: ${user.username} (${user.id}) via ${access.reason}`);
      return res.json({ token, returnTo });
    } catch (err) {
      logError('auth', err, { route: '/auth/admin/exchange' });
      return res.status(500).json({ error: 'Discord sign-in failed. Make sure the callback URL is added in Discord Developer Portal.' });
    }
  });

  app.get('/auth/discord/callback', async (req, res) => {
    const code = typeof req.query.code === 'string' ? req.query.code : '';
    const state = typeof req.query.state === 'string' ? req.query.state : '';

    const stateData = consumeOAuthState(state);
    if (!code || !stateData) {
      return res.status(400).send('Invalid or expired OAuth2 session. Go back and sign in again.');
    }

    try {
      const user = await exchangeCodeForDiscordUser(req, code);

      if (stateData.target === 'dev') {
        if (user.id !== getDevUserId()) {
          logWarn('auth', `Blocked unauthorized Bot Admin Panel login by ${user.username} (${user.id})`);
          return res.redirect('/?authError=forbidden');
        }
        const token = signSession({ scope: 'dev', user });
        setDevSessionCookie(res, req, token);
        logInfo('auth', `Developer signed into Bot Admin Panel: ${user.username} (${user.id})`);
        return res.redirect('/');
      }

      const access = await evaluateAdminAccess(client, user.id);
      const returnUrl = stateData.returnTo || getPrimaryAdminUrl();
      const isTranscriptReturn = /\/transcripts(\/|\?|$)/i.test(returnUrl);

      if (!access.allowed) {
        if (isTranscriptReturn) {
          const tAccess = await evaluateTranscriptAccess(client, user.id);
          if (tAccess.allowed) {
            const token = signSession({ scope: 'transcripts', user });
            logInfo('auth', `User signed into Transcripts Viewer: ${user.username} (${user.id}) via ${tAccess.reason}`);
            const sep = returnUrl.includes('#') ? '&' : '#';
            return res.redirect(`${returnUrl}${sep}token=${encodeURIComponent(token)}`);
          }
        }
        logWarn('auth', `Denied Admin Panel login for ${user.username} (${user.id}): ${access.reason}`);
        const sep = returnUrl.includes('#') ? '&' : '#';
        return res.redirect(`${returnUrl}${sep}authError=${encodeURIComponent(access.reason)}`);
      }

      const token = signSession({ scope: 'admin', user });
      logInfo('auth', `Admin signed into Admin Panel: ${user.username} (${user.id}) via ${access.reason}`);
      const sep = returnUrl.includes('#') ? '&' : '#';
      return res.redirect(`${returnUrl}${sep}token=${encodeURIComponent(token)}`);
    } catch (err) {
      logError('auth', err, { route: '/auth/discord/callback' });
      if (stateData.target === 'admin' && stateData.returnTo) {
        const sep = stateData.returnTo.includes('#') ? '&' : '#';
        return res.redirect(`${stateData.returnTo}${sep}authError=${encodeURIComponent('Discord sign-in failed.')}`);
      }
      return res.redirect('/?authError=oauth_failed');
    }
  });

  app.post('/auth/dev/logout', (req, res) => {
    clearDevSessionCookie(res, req);
    res.json({ ok: true });
  });

  function requireDev(req, res, next) {
    const session = getDevSessionFromReq(req);
    if (!session) return res.status(401).json({ error: 'Developer authentication required.' });
    req.devUser = session.user;
    return next();
  }

  app.get('/api/dev/me', (req, res) => {
    const session = getDevSessionFromReq(req);
    if (!session) {
      return res.json({
        authenticated: false,
        devUserId: getDevUserId(),
        oauthConfigured: Boolean(process.env.DISCORD_CLIENT_ID && process.env.DISCORD_CLIENT_SECRET),
      });
    }
    const config = getConfig();
    return res.json({
      authenticated: true,
      user: session.user,
      adminPagesUrl: getPrimaryAdminUrl() || null,
      maintenance: config.maintenance,
    });
  });

  app.get('/api/dev/metrics', requireDev, async (_req, res) => {
    try {
      res.json(await getSystemMetrics(client));
    } catch (err) {
      logError('devApi', err, { route: '/api/dev/metrics' });
      res.status(500).json({ error: err.message });
    }
  });

  const TABLE_LABELS = {
    ban_appeals: 'Ban Appeals',
    automod_logs: 'Automod Flagged Messages',
    cached_messages: 'Message Cache (Edit/Delete Logs)',
    command_logs: 'Command Logs',
    ticket_messages: 'Ticket Transcripts (Messages)',
    tickets: 'Tickets',
    db_backups: 'Database Backups',
    staff_infractions: 'Staff Infractions',
    staff_records: 'Staff Action Records',
    staff_activity: 'Staff Activity Metrics',
    staff_loas: 'Staff LOAs',
    staff_suspensions: 'Staff Suspensions',
    mod_cases: 'Moderation Cases',
    role_requests: 'Role Requests',
    saved_embeds: 'Saved Embeds',
    media_submissions: 'Media Submissions',
    bot_config: 'Bot Configuration',
    afk_status: 'AFK Status',
    member_history: 'Member History',
    investigations: 'Investigations (UI)',
    suggestions: 'Suggestions',
    polls: 'Polls',
    giveaways: 'Giveaways',
    reminders: 'Reminders',
    scheduled_announcements: 'Scheduled Announcements',
    blacklist: 'Blacklist',
  };

  app.get('/api/dev/db-usage', requireDev, async (_req, res) => {
    try {
      const messageCache = await getPersistedMessageCacheStats();
      if (!isDatabaseConnected()) {
        return res.json({
          connected: false,
          totalBytes: 0,
          dataBytes: 0,
          tables: [],
          messageCache,
        });
      }

      const [dbSizeRes, tablesRes] = await Promise.all([
        query(`SELECT pg_database_size(current_database())::bigint AS total_bytes`),
        query(
          `SELECT
             relname AS table_name,
             n_live_tup::bigint AS row_count,
             pg_total_relation_size(relid)::bigint AS total_bytes,
             pg_relation_size(relid)::bigint AS table_bytes,
             pg_indexes_size(relid)::bigint AS index_bytes
           FROM pg_stat_user_tables
           ORDER BY pg_total_relation_size(relid) DESC`
        ),
      ]);

      const totalBytes = Number(dbSizeRes.rows[0]?.total_bytes || 0);
      const tables = tablesRes.rows.map((r) => ({
        name: r.table_name,
        label: TABLE_LABELS[r.table_name] || r.table_name,
        rowCount: Number(r.row_count || 0),
        totalBytes: Number(r.total_bytes || 0),
        tableBytes: Number(r.table_bytes || 0),
        indexBytes: Number(r.index_bytes || 0),
      }));
      const dataBytes = tables.reduce((sum, t) => sum + t.totalBytes, 0);

      res.json({
        connected: true,
        totalBytes,
        dataBytes,
        tables,
        messageCache,
      });
    } catch (err) {
      logError('devApi', err, { route: '/api/dev/db-usage' });
      res.status(500).json({ error: err.message });
    }
  });

  app.get('/api/dev/command-logs', requireDev, async (req, res) => {
    try {
      const status = typeof req.query.status === 'string' ? req.query.status : 'all';
      const search = typeof req.query.search === 'string' ? req.query.search : '';
      const limit = Number(req.query.limit) || 150;
      const commandLogs = await getCommandLogs({ status, search, limit });
      res.json({ commandLogs });
    } catch (err) {
      logError('devApi', err, { route: '/api/dev/command-logs' });
      res.status(500).json({ error: err.message });
    }
  });

  app.post('/api/dev/command-logs/clear', requireDev, async (_req, res) => {
    try {
      await clearCommandLogs();
      res.json({ ok: true });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  // --- Developer Database Cleanup / Record Deletion ---
  const CLEANUP_TABLES = {
    staff_infractions: {
      table: 'staff_infractions',
      pk: 'id',
      pkType: 'bigint',
      userCol: 'user_id',
      orderCol: 'id DESC',
      selectSql: `id::text AS pk, user_id, user_tag, COALESCE(case_code, '#' || id::text) || ' [' || COALESCE(status, CASE WHEN active THEN 'active' ELSE 'ended' END) || '] ' || stage AS type_label, reason AS summary, created_at`,
      subFilterSql(sf) {
        if (!sf || sf === 'all') return null;
        if (sf === 'revoked_ended') return `(active = FALSE OR status IN ('revoked', 'ended'))`;
        if (sf === 'pending') return `status = 'pending'`;
        const stages = new Set(['warn', 'strike', 'suspension', 'under_investigation', 'demotion', 'termination', 'staff_blacklist']);
        if (stages.has(sf)) return { clause: `stage = $`, param: sf };
        return null;
      },
    },
    staff_records: {
      table: 'staff_records',
      pk: 'id',
      pkType: 'bigint',
      userCol: 'user_id',
      orderCol: 'id DESC',
      selectSql: `id::text AS pk, user_id, user_tag, type AS type_label, details AS summary, created_at`,
      subFilterSql(sf) {
        if (!sf || sf === 'all') return null;
        if (sf === 'infract') return `type LIKE 'infract:%'`;
        const types = new Set(['promote', 'demote', 'note', 'remove']);
        if (types.has(sf)) return { clause: `type = $`, param: sf };
        return null;
      },
    },
    mod_cases: {
      table: 'mod_cases',
      pk: 'id',
      pkType: 'bigint',
      userCol: 'user_id',
      orderCol: 'id DESC',
      selectSql: `id::text AS pk, user_id, user_tag, action AS type_label, COALESCE(reason, '') AS summary, created_at`,
      subFilterSql(sf) {
        if (!sf || sf === 'all') return null;
        const actions = new Set(['warn', 'timeout', 'untimeout', 'kick', 'ban', 'unban']);
        if (actions.has(sf)) return { clause: `action = $`, param: sf };
        return null;
      },
    },
    staff_loas: {
      table: 'staff_loas',
      pk: 'id',
      pkType: 'bigint',
      userCol: 'user_id',
      orderCol: 'id DESC',
      selectSql: `id::text AS pk, user_id, user_tag, status || ' (' || duration || ')' AS type_label, reason AS summary, created_at`,
      subFilterSql(sf) {
        if (!sf || sf === 'all') return null;
        const statuses = new Set(['pending', 'approved', 'denied', 'ended']);
        if (statuses.has(sf)) return { clause: `status = $`, param: sf };
        return null;
      },
    },
    staff_suspensions: {
      table: 'staff_suspensions',
      pk: 'id',
      pkType: 'bigint',
      userCol: 'user_id',
      orderCol: 'id DESC',
      selectSql: `id::text AS pk, user_id, user_tag, CASE WHEN restored THEN 'restored' ELSE 'active' END AS type_label, COALESCE(reason, '') AS summary, created_at`,
      subFilterSql(sf) {
        if (sf === 'active') return `restored = FALSE`;
        if (sf === 'restored') return `restored = TRUE`;
        return null;
      },
    },
    investigations: {
      table: 'investigations',
      pk: 'id',
      pkType: 'bigint',
      userCol: 'user_id',
      orderCol: 'id DESC',
      selectSql: `id::text AS pk, user_id, user_tag, status AS type_label, COALESCE(reason, '') AS summary, created_at`,
      subFilterSql(sf) {
        if (!sf || sf === 'all') return null;
        const statuses = new Set(['open', 'cleared', 'terminated']);
        if (statuses.has(sf)) return { clause: `status = $`, param: sf };
        return null;
      },
    },
    role_requests: {
      table: 'role_requests',
      pk: 'id',
      pkType: 'bigint',
      userCol: 'user_id',
      orderCol: 'id DESC',
      selectSql: `id::text AS pk, user_id, user_tag, status AS type_label, role_name || COALESCE(' - ' || reason, '') AS summary, created_at`,
      subFilterSql(sf) {
        if (!sf || sf === 'all') return null;
        const statuses = new Set(['pending', 'approved', 'denied']);
        if (statuses.has(sf)) return { clause: `status = $`, param: sf };
        return null;
      },
    },
    media_submissions: {
      table: 'media_submissions',
      pk: 'id',
      pkType: 'bigint',
      userCol: 'user_id',
      orderCol: 'id DESC',
      selectSql: `id::text AS pk, user_id, user_tag, status AS type_label, caption AS summary, created_at`,
      subFilterSql(sf) {
        if (!sf || sf === 'all') return null;
        const statuses = new Set(['pending', 'approved', 'denied']);
        if (statuses.has(sf)) return { clause: `status = $`, param: sf };
        return null;
      },
    },
    command_logs: {
      table: 'command_logs',
      pk: 'id',
      pkType: 'bigint',
      userCol: 'user_id',
      orderCol: 'id DESC',
      selectSql: `id::text AS pk, user_id, user_tag, status || ' | ' || command_name AS type_label, COALESCE(error_message, '') AS summary, executed_at AS created_at`,
      subFilterSql(sf) {
        if (sf === 'ok' || sf === 'error') return { clause: `status = $`, param: sf };
        return null;
      },
    },
    automod_logs: {
      table: 'automod_logs',
      pk: 'id',
      pkType: 'bigint',
      userCol: 'user_id',
      orderCol: 'id DESC',
      selectSql: `id::text AS pk, user_id, user_tag, rule_type || ' (' || action_taken || ')' AS type_label, COALESCE(matched_detail || ' | ', '') || LEFT(message_content, 160) AS summary, created_at`,
      subFilterSql(sf) {
        if (!sf || sf === 'all') return null;
        const rules = new Set(['word_filter', 'invite', 'spam', 'duplicate', 'mass_mention', 'anti_raid']);
        if (rules.has(sf)) return { clause: `rule_type = $`, param: sf };
        return null;
      },
    },
    cached_messages: {
      table: 'cached_messages',
      pk: 'message_id',
      pkType: 'text',
      userCol: 'author_id',
      orderCol: 'updated_at DESC',
      selectSql: `message_id AS pk, COALESCE(author_id, '') AS user_id, COALESCE(author_tag, '') AS user_tag, 'msg #' || channel_id AS type_label, LEFT(content, 180) AS summary, updated_at AS created_at`,
      subFilterSql() {
        return null;
      },
    },
    staff_activity: {
      table: 'staff_activity',
      pk: 'user_id',
      pkType: 'text',
      userCol: 'user_id',
      orderCol: 'last_active_at DESC',
      selectSql: `user_id AS pk, user_id, user_id AS user_tag, 'activity' AS type_label, messages_count || ' msgs | ' || commands_count || ' cmds | ' || voice_minutes || 'm voice' AS summary, last_active_at AS created_at`,
      subFilterSql() {
        return null;
      },
    },
  };

  function buildCleanupWhere(spec, { userId = '', subFilter = 'all' }) {
    const clauses = [];
    const params = [];
    const cleanUser = String(userId || '').trim();
    if (cleanUser) {
      params.push(cleanUser);
      clauses.push(`${spec.userCol} = $${params.length}`);
    }
    const sf = spec.subFilterSql(String(subFilter || 'all').trim());
    if (typeof sf === 'string') {
      clauses.push(sf);
    } else if (sf && typeof sf === 'object') {
      params.push(sf.param);
      clauses.push(`${sf.clause}${params.length}`);
    }
    return {
      whereSql: clauses.length ? `WHERE ${clauses.join(' AND ')}` : '',
      params,
    };
  }

  app.get('/api/dev/records', requireDev, async (req, res) => {
    if (!isDatabaseConnected()) return res.status(503).json({ error: 'Database unavailable.' });
    const category = String(req.query.category || 'staff_infractions').trim();
    const spec = CLEANUP_TABLES[category];
    if (!spec) return res.status(400).json({ error: 'Invalid category.' });

    const userId = String(req.query.userId || '').trim();
    const subFilter = String(req.query.subFilter || 'all').trim();
    const limit = Math.min(Math.max(Number(req.query.limit) || 100, 1), 200);

    try {
      const { whereSql, params } = buildCleanupWhere(spec, { userId, subFilter });
      const countRes = await query(`SELECT COUNT(*)::int AS c FROM ${spec.table} ${whereSql}`, params);
      const rowsRes = await query(
        `SELECT ${spec.selectSql} FROM ${spec.table} ${whereSql} ORDER BY ${spec.orderCol} LIMIT $${params.length + 1}`,
        [...params, limit]
      );
      res.json({
        category,
        totalCount: Number(countRes.rows[0]?.c || 0),
        rows: rowsRes.rows,
      });
    } catch (err) {
      logError('devApi', err, { route: '/api/dev/records', category });
      res.status(500).json({ error: err.message });
    }
  });

  app.post('/api/dev/records/delete', requireDev, async (req, res) => {
    if (!isDatabaseConnected()) return res.status(503).json({ error: 'Database unavailable.' });
    const category = String(req.body?.category || '').trim();
    const spec = CLEANUP_TABLES[category];
    if (!spec) return res.status(400).json({ error: 'Invalid category.' });

    const userId = String(req.body?.userId || '').trim();
    const subFilter = String(req.body?.subFilter || 'all').trim();
    const ids = Array.isArray(req.body?.ids) ? req.body.ids.map((x) => String(x).trim()).filter(Boolean) : [];
    const deleteAllMatching = Boolean(req.body?.deleteAllMatching);

    if (!ids.length && !deleteAllMatching) {
      return res.status(400).json({ error: 'Select at least one record or choose Delete All Matching.' });
    }

    try {
      let deletedCount = 0;
      if (ids.length) {
        const cast = spec.pkType === 'bigint' ? 'bigint[]' : 'text[]';
        const castIds = spec.pkType === 'bigint' ? ids.filter((x) => /^\d+$/.test(x)) : ids;
        if (!castIds.length) return res.status(400).json({ error: 'No valid record IDs provided.' });
        const del = await query(
          `DELETE FROM ${spec.table} WHERE ${spec.pk} = ANY($1::${cast})`,
          [castIds]
        );
        deletedCount = del.rowCount || 0;
        if (category === 'cached_messages') clearRamMessageCache(null, castIds);
      } else {
        const { whereSql, params } = buildCleanupWhere(spec, { userId, subFilter });
        const del = await query(`DELETE FROM ${spec.table} ${whereSql}`, params);
        deletedCount = del.rowCount || 0;
        if (category === 'cached_messages') clearRamMessageCache(userId || null, null);
      }

      logInfo(
        'devCleanup',
        `Developer deleted ${deletedCount} row(s) from ${category}${userId ? ` for user ${userId}` : ''}${subFilter !== 'all' ? ` (${subFilter})` : ''}.`
      );
      res.json({ ok: true, deletedCount });
    } catch (err) {
      logError('devApi', err, { route: '/api/dev/records/delete', category });
      res.status(500).json({ error: err.message });
    }
  });

  app.post('/api/dev/reset-server-data', requireDev, async (req, res) => {
    if (!isDatabaseConnected()) {
      return res.status(503).json({ error: 'Database is not connected.' });
    }
    const tablesToReset = [
      'command_logs',
      'mod_cases',
      'role_requests',
      'tickets',
      'ticket_messages',
      'suggestions',
      'polls',
      'giveaways',
      'reminders',
      'scheduled_announcements',
      'staff_records',
      'staff_activity',
      'member_history',
      'blacklist',
      'db_backups',
      'media_submissions',
      'staff_infractions',
      'invite_reviews',
      'infraction_appeals',
      'activity_checks',
      'ban_appeals',
      'automod_logs',
      'cached_messages',
      'investigations',
      'staff_suspensions',
      'staff_loas',
      'afk_status',
    ];

    try {
      await query(`TRUNCATE TABLE ${tablesToReset.join(', ')} RESTART IDENTITY`);
      clearRamMessageCache();
      const enrolled = await syncStaffActivityRoster(client).catch(() => 0);
      logInfo(
        'devApi',
        `Fresh Server Reset executed by ${req.devUser.username}: cleared ${tablesToReset.length} tables (kept bot_config & saved_embeds), re-enrolled ${enrolled} staff.`
      );
      res.json({ ok: true, tablesCleared: tablesToReset.length, staffEnrolled: enrolled });
    } catch (err) {
      logError('devApi', err, { route: '/api/dev/reset-server-data' });
      res.status(500).json({ error: err.message });
    }
  });

  app.get('/api/dev/logs', requireDev, (req, res) => {
    const level = typeof req.query.level === 'string' ? req.query.level : 'all';
    const search = typeof req.query.search === 'string' ? req.query.search : '';
    const limit = Number(req.query.limit) || 200;
    res.json({ logs: getLogs({ level, search, limit }) });
  });

  app.post('/api/dev/logs/clear', requireDev, (_req, res) => {
    clearLogs();
    res.json({ ok: true });
  });

  app.get('/api/dev/errors', requireDev, (req, res) => {
    const limit = Number(req.query.limit) || 100;
    res.json({ errors: getErrors({ limit }) });
  });

  app.post('/api/dev/errors/clear', requireDev, (_req, res) => {
    clearErrors();
    res.json({ ok: true });
  });

  app.post('/api/dev/commands/reload', requireDev, async (_req, res) => {
    try {
      const loaded = await loadCommands(client);
      let registered = 0;
      if (client.isReady()) {
        registered = await registerGuildCommands(client);
      }
      res.json({ ok: true, loaded, registered });
    } catch (err) {
      logError('devApi', err, { action: 'reloadCommands' });
      res.status(500).json({ error: err.message });
    }
  });

  app.post('/api/dev/maintenance', requireDev, async (req, res) => {
    try {
      const m = await updateMaintenance(req.body?.enabled, req.body?.reason);
      res.json({ ok: true, maintenance: m });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  app.post('/api/dev/restart', requireDev, (_req, res) => {
    logWarn('devApi', 'Developer requested container restart.');
    res.json({ ok: true, message: 'Restarting container...' });
    setTimeout(() => process.exit(0), 600);
  });

  app.get('/api/dev/backups', requireDev, async (_req, res) => {
    if (!isDatabaseConnected()) return res.json({ backups: [] });
    try {
      const rows = await query('SELECT id, created_by, created_at FROM db_backups ORDER BY id DESC LIMIT 14');
      res.json({ backups: rows.rows });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  app.post('/api/dev/backups', requireDev, async (req, res) => {
    try {
      const row = await createDatabaseBackup(req.devUser.username);
      res.json({ ok: true, backup: row });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  app.get('/api/dev/access', requireDev, (_req, res) => {
    const config = getConfig();
    const guild = getGuildSnapshot(client);
    res.json({
      adminAccess: config.adminAccess,
      botAdmins: config.botAdmins || { roleIds: [], userIds: [] },
      panelPermissions: config.panelPermissions || {},
      panelSections: PANEL_SECTIONS,
      guildRoles: guild.roles,
      guildConnected: guild.connected,
      guildName: guild.name,
      guildOwnerId: guild.ownerId,
      adminPagesUrl: getPrimaryAdminUrl() || null,
    });
  });

  app.patch('/api/dev/access', requireDev, async (req, res) => {
    try {
      const updated = await updateAdminAccess(req.body || {});
      res.json({ ok: true, adminAccess: updated });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  app.patch('/api/dev/bot-admins', requireDev, async (req, res) => {
    try {
      const updated = await updateBotAdmins(req.body || {});
      res.json({ ok: true, botAdmins: updated });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  app.patch('/api/dev/panel-permissions', requireDev, async (req, res) => {
    try {
      const updated = await updatePanelPermissions(req.body?.panelPermissions || req.body || {});
      res.json({ ok: true, panelPermissions: updated });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  app.use('/api/admin', adminCors);

  async function requireAdmin(req, res, next) {
    const session = getAdminBearerFromReq(req);
    if (!session) return res.status(401).json({ error: 'Authentication required.' });
    const access = await evaluateAdminAccess(client, session.user.id);
    if (!access.allowed) return res.status(403).json({ error: access.reason });
    req.adminUser = session.user;
    req.adminAccessReason = access.reason;

    req.canImpersonate = session.user.id === getDevUserId();

    const rawPreviewRole = String(req.headers['x-preview-role-id'] || '').trim();
    if (req.canImpersonate && /^\d{17,22}$/.test(rawPreviewRole)) {
      const previewAccess = evaluateAdminAccessForRole(client, rawPreviewRole);
      if (previewAccess.roleName) {
        req.previewRoleId = rawPreviewRole;
        req.previewAccess = previewAccess;
        // Enforce real backend denial on all endpoints except /me and /guild when previewing a role without panel access.
        const isBootstrapRoute = req.path === '/api/admin/me' || req.path === '/api/admin/guild';
        if (!previewAccess.allowed && !isBootstrapRoute) {
          return res.status(403).json({ error: previewAccess.reason });
        }
      }
    }
    return next();
  }

  async function getEffectivePerms(req) {
    if (req.previewRoleId) {
      if (!req.previewAccess?.allowed) {
        const denied = {};
        for (const sec of PANEL_SECTIONS) denied[sec.id] = { view: false, edit: false };
        return denied;
      }
      return evaluatePanelSectionPermissionsForRole(client, req.previewRoleId);
    }
    return evaluatePanelSectionPermissions(client, req.adminUser.id);
  }

  app.get('/api/admin/me', requireAdmin, async (req, res) => {
    const guild = getGuildSnapshot(client);
    const sectionPermissions = await getEffectivePerms(req);
    res.json({
      authenticated: true,
      user: req.adminUser,
      accessReason: req.previewRoleId ? req.previewAccess.reason : req.adminAccessReason,
      canImpersonate: req.canImpersonate,
      previewRole: req.previewRoleId
        ? {
            id: req.previewRoleId,
            name: req.previewAccess.roleName,
            allowed: req.previewAccess.allowed,
            reason: req.previewAccess.reason,
          }
        : null,
      sectionPermissions,
      guild: {
        id: guild.guildId,
        name: guild.name,
        iconUrl: guild.iconUrl,
        connected: guild.connected,
        memberCount: guild.memberCount,
      },
    });
  });

  app.get('/api/admin/guild', requireAdmin, (_req, res) => {
    res.json(getGuildSnapshot(client));
  });

  app.get('/api/admin/config', requireAdmin, (_req, res) => {
    const config = getConfig();
    res.json({
      settings: config.settings,
      builtinDotCommands: BUILTIN_DOT_COMMAND_LIST,
      storage: getStorageInfo(),
    });
  });

  app.patch('/api/admin/config', requireAdmin, async (req, res) => {
    try {
      const perms = await getEffectivePerms(req);
      const raw = req.body?.settings || req.body || {};
      const filtered = {};

      if (perms.general?.edit) {
        if (raw.serverName !== undefined) filtered.serverName = raw.serverName;
        if (raw.prefix !== undefined) filtered.prefix = raw.prefix;
        if (raw.inviteUrl !== undefined) filtered.inviteUrl = raw.inviteUrl;
        if (raw.brandColor !== undefined) filtered.brandColor = raw.brandColor;
        if (raw.channels !== undefined) filtered.channels = raw.channels;
        if (raw.roles !== undefined) filtered.roles = raw.roles;
        if (raw.logging !== undefined) filtered.logging = raw.logging;
        if (raw.dmNotifications !== undefined) filtered.dmNotifications = raw.dmNotifications;
      }
      if (perms.dotcommands?.edit && raw.dotCommands !== undefined) filtered.dotCommands = raw.dotCommands;
      if (perms.infractions?.edit && raw.infractions !== undefined) filtered.infractions = raw.infractions;
      if (perms.embeds?.edit && raw.panels !== undefined) filtered.panels = raw.panels;
      if (perms.automod?.edit && raw.automod !== undefined) filtered.automod = raw.automod;
      if (perms.tickets?.edit) {
        if (raw.tickets !== undefined) filtered.tickets = raw.tickets;
        if (raw.roleRequests !== undefined) filtered.roleRequests = raw.roleRequests;
      }
      if (perms.community?.edit) {
        if (raw.welcome !== undefined) filtered.welcome = raw.welcome;
        if (raw.verification !== undefined) filtered.verification = raw.verification;
        if (raw.staff !== undefined) filtered.staff = raw.staff;
        if (raw.media !== undefined) filtered.media = raw.media;
        if (raw.backups !== undefined) filtered.backups = raw.backups;
      }

      if (!Object.keys(filtered).length) {
        return res.status(403).json({ error: 'You only have view-only permission for these sections.' });
      }

      const actor = `${req.adminUser.username} (${req.adminUser.id})`;
      const settings = await updateSettings(filtered, actor);
      res.json({ ok: true, settings, storage: getStorageInfo() });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  app.get('/api/admin/commands', requireAdmin, (_req, res) => {
    const config = getConfig();
    res.json({
      commands: getEditableCommandsList(client),
      permissions: config.commandPermissions || {},
    });
  });

  app.get('/api/admin/staff-activity', requireAdmin, async (req, res) => {
    const perms = await getEffectivePerms(req);
    if (!perms.community?.view) {
      return res.status(403).json({ error: 'No view permission for Staff settings.' });
    }
    const guild = getTargetGuild(client);
    if (!guild) {
      return res.json({ inactivityDays: 7, totalStaff: 0, items: [] });
    }

    try {
      const config = getConfig();
      const staffCfg = config.settings?.staff || {};
      const infCfg = config.settings?.infractions || {};
      const staffRoleId = config.settings?.roles?.staff || '';
      const inactivityDays = Math.max(1, Number(staffCfg.inactivityDays) || 7);
      const thresholdMs = inactivityDays * 24 * 60 * 60 * 1000;

      if (guild.members.cache.size < guild.memberCount) {
        await guild.members.fetch().catch(() => {});
      }

      const staffMembers = Array.from(guild.members.cache.values()).filter(
        (m) => !m.user.bot && isDepartmentPersonnel(m, staffRoleId)
      );

      const activityMap = new Map();
      const onLoaSet = new Set();
      if (isDatabaseConnected()) {
        const [actRes, loaRes] = await Promise.all([
          query(
            `SELECT user_id, messages_count, commands_count, voice_minutes, last_active_at, last_inactivity_warn_at
             FROM staff_activity`
          ).catch(() => ({ rows: [] })),
          query(`SELECT DISTINCT user_id FROM staff_loas WHERE status = 'approved'`).catch(() => ({ rows: [] })),
        ]);
        for (const r of actRes.rows) activityMap.set(r.user_id, r);
        for (const r of loaRes.rows) onLoaSet.add(r.user_id);
      }

      const now = Date.now();
      const items = staffMembers.map((member) => {
        const act = activityMap.get(member.id) || null;
        const rankInfo = getCurrentStaffRank(member);

        let exemptReason = null;
        if (onLoaSet.has(member.id) || (staffCfg.loaRoleId && member.roles.cache.has(staffCfg.loaRoleId))) {
          exemptReason = 'LOA';
        } else if (infCfg.suspensionRoleId && member.roles.cache.has(infCfg.suspensionRoleId)) {
          exemptReason = 'Suspended';
        } else if (infCfg.uiRoleId && member.roles.cache.has(infCfg.uiRoleId)) {
          exemptReason = 'Under Investigation';
        }

        const lastActiveAt = act?.last_active_at ? new Date(act.last_active_at).toISOString() : null;
        const lastWarnAt = act?.last_inactivity_warn_at ? new Date(act.last_inactivity_warn_at).toISOString() : null;

        let msRemaining = null;
        let noticeAt = null;
        let status = 'not_tracked';

        if (exemptReason) {
          status = 'exempt';
        } else if (lastActiveAt) {
          const lastActiveMs = new Date(lastActiveAt).getTime();
          const lastWarnMs = lastWarnAt ? new Date(lastWarnAt).getTime() : 0;
          const anchorMs = Math.max(lastActiveMs, lastWarnMs);
          const noticeMs = anchorMs + thresholdMs;
          noticeAt = new Date(noticeMs).toISOString();
          msRemaining = noticeMs - now;
          if (msRemaining <= 0) status = 'due';
          else if (msRemaining <= 2 * 24 * 60 * 60 * 1000) status = 'warning';
          else status = 'active';
        }

        return {
          userId: member.id,
          displayName: member.displayName || member.user.username,
          username: member.user.username,
          avatarUrl: member.user.displayAvatarURL({ size: 64 }),
          rankName: rankInfo?.rank?.name || 'Staff Team',
          rankIndex: rankInfo ? rankInfo.index : -1,
          messagesCount: Number(act?.messages_count || 0),
          commandsCount: Number(act?.commands_count || 0),
          voiceMinutes: Number(act?.voice_minutes || 0),
          lastActiveAt,
          lastWarnAt,
          noticeAt,
          msRemaining,
          exemptReason,
          status,
        };
      });

      // Sort: due first, then warning, then active (fewest msRemaining first), then not_tracked, then exempt.
      const orderRank = { due: 0, warning: 1, active: 2, not_tracked: 3, exempt: 4 };
      items.sort((a, b) => {
        const oa = orderRank[a.status] ?? 5;
        const ob = orderRank[b.status] ?? 5;
        if (oa !== ob) return oa - ob;
        if (a.msRemaining !== null && b.msRemaining !== null) return a.msRemaining - b.msRemaining;
        return b.rankIndex - a.rankIndex || a.displayName.localeCompare(b.displayName);
      });

      res.json({
        inactivityDays,
        totalStaff: items.length,
        items,
      });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  app.get('/api/admin/automod-logs', requireAdmin, async (req, res) => {
    const perms = await getEffectivePerms(req);
    if (!perms.automod?.view) {
      return res.status(403).json({ error: 'No view permission for Automod.' });
    }
    if (!isDatabaseConnected()) return res.json({ logs: [] });

    try {
      const ruleType = String(req.query.ruleType || 'all').trim();
      const search = String(req.query.search || '').trim();
      const limit = Math.min(Math.max(Number(req.query.limit) || 100, 1), 250);

      const where = [];
      const params = [];
      if (ruleType && ruleType !== 'all') {
        params.push(ruleType);
        where.push(`rule_type = $${params.length}`);
      }
      if (search) {
        params.push(`%${search}%`);
        const p = `$${params.length}`;
        where.push(
          `(user_tag ILIKE ${p} OR user_id ILIKE ${p} OR COALESCE(channel_name, '') ILIKE ${p} OR trigger_reason ILIKE ${p} OR COALESCE(matched_detail, '') ILIKE ${p} OR message_content ILIKE ${p})`
        );
      }

      const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';
      const result = await query(
        `SELECT id, user_id, user_tag, channel_id, channel_name, rule_type, trigger_reason, matched_detail, action_taken, message_content, created_at
         FROM automod_logs
         ${whereSql}
         ORDER BY id DESC
         LIMIT $${params.length + 1}`,
        [...params, limit]
      );
      res.json({ logs: result.rows });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  app.get('/api/admin/discord-automod-rules', requireAdmin, async (req, res) => {
    const perms = await getEffectivePerms(req);
    if (!perms.automod?.view) {
      return res.status(403).json({ error: 'No view permission for Automod.' });
    }
    const guild = getTargetGuild(client);
    if (!guild) return res.json({ rules: [] });
    try {
      const fetched = await guild.autoModerationRules.fetch();
      const rules = Array.from(fetched.values()).map((r) => ({
        id: r.id,
        name: r.name,
        enabled: Boolean(r.enabled),
        triggerType: r.triggerType,
      }));
      res.json({ rules });
    } catch (err) {
      res.json({ rules: [], error: err.message });
    }
  });

  app.post('/api/admin/discord-automod-sync', requireAdmin, async (req, res) => {
    const perms = await getEffectivePerms(req);
    if (!perms.automod?.edit) {
      return res.status(403).json({ error: 'No edit permission for Automod.' });
    }
    const guild = getTargetGuild(client);
    if (!guild) return res.status(404).json({ error: 'Target guild not found.' });
    try {
      const results = await syncDiscordAutoModRules(guild);
      res.json({ ok: true, results });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  app.patch('/api/admin/commands', requireAdmin, async (req, res) => {
    try {
      const perms = await getEffectivePerms(req);
      if (!perms.commands?.edit) {
        return res.status(403).json({ error: 'You do not have permission to edit Command Permissions.' });
      }
      const blocked = getDevOnlyCommandNames(client);
      const updated = await updateCommandPermissions(req.body?.permissions || req.body || {}, blocked);
      res.json({ ok: true, permissions: updated });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  // --- Embed Studio API ---

  async function publishSavedEmbed(row, forceRepost = false) {
    const guild = getTargetGuild(client);
    if (!guild) throw new Error('Bot is not connected to the server.');
    const ch = guild.channels.cache.get(row.channel_id) || (await guild.channels.fetch(row.channel_id).catch(() => null));
    if (!ch || !ch.isTextBased()) throw new Error('Target channel not found.');

    const cleanData = sanitizeEmbedData(row.embed_data || {});
    const files = [];
    for (const url of cleanData.attachments || []) {
      try {
        const res = await fetch(url);
        if (!res.ok) continue;
        const buf = Buffer.from(await res.arrayBuffer());
        const pathname = new URL(url).pathname;
        const filename = pathname.split('/').pop() || 'file.png';
        files.push({ attachment: buf, name: filename });
      } catch {
        // Fallback to URL if direct download fails.
        files.push(url);
      }
    }

    const embeds = hasEmbedContent(cleanData) ? [buildDiscordEmbed(cleanData)] : [];
    const payload = {
      content: row.content || undefined,
      embeds,
      ...(files.length ? { files } : {}),
    };

    if (!payload.content && !payload.embeds.length && !files.length) {
      payload.embeds = [buildDiscordEmbed(cleanData)];
    }

    if (row.message_id && !forceRepost) {
      const existing = await ch.messages.fetch(row.message_id).catch(() => null);
      if (existing && existing.author?.id === client.user?.id) {
        await existing.edit({
          content: payload.content ?? '',
          embeds: payload.embeds,
        });
        return existing.id;
      }
    }

    if (row.message_id && forceRepost) {
      const oldMsg = await ch.messages.fetch(row.message_id).catch(() => null);
      if (oldMsg && oldMsg.author?.id === client.user?.id) {
        await oldMsg.delete().catch(() => {});
      }
    }

    const sent = await ch.send(payload);
    // Refresh stored attachment URLs with the bot's newly uploaded Discord CDN URLs.
    if (sent.attachments?.size) {
      const refreshedUrls = Array.from(sent.attachments.values()).map((a) => a.url);
      cleanData.attachments = refreshedUrls;
      await query(
        'UPDATE saved_embeds SET message_id = $1, embed_data = $2::jsonb, updated_at = NOW() WHERE id = $3',
        [sent.id, JSON.stringify(cleanData), row.id]
      );
    } else {
      await query('UPDATE saved_embeds SET message_id = $1, updated_at = NOW() WHERE id = $2', [sent.id, row.id]);
    }
    return sent.id;
  }

  app.get('/api/admin/embeds', requireAdmin, async (req, res) => {
    const perms = await getEffectivePerms(req);
    if (!perms.embeds?.view) return res.status(403).json({ error: 'No view permission for Embed Studio.' });
    if (!isDatabaseConnected()) return res.json({ embeds: [] });
    const rows = await query('SELECT * FROM saved_embeds ORDER BY id DESC');
    res.json({ embeds: rows.rows });
  });

  app.post('/api/admin/embeds', requireAdmin, async (req, res) => {
    const perms = await getEffectivePerms(req);
    if (!perms.embeds?.edit) return res.status(403).json({ error: 'No edit permission for Embed Studio.' });
    if (!isDatabaseConnected()) return res.status(503).json({ error: 'Database unavailable.' });

    try {
      const id = req.body?.id ? Number(req.body.id) : null;
      const name = String(req.body?.name || 'Untitled Embed').trim().slice(0, 80) || 'Untitled Embed';
      const channelId = String(req.body?.channel_id || req.body?.channelId || '').trim();
      if (!/^\d{17,22}$/.test(channelId)) {
        return res.status(400).json({ error: 'Select a valid Discord channel.' });
      }
      const content = String(req.body?.content || '').slice(0, 1800);
      const embedData = sanitizeEmbedData(req.body?.embed_data || req.body?.embedData || {});
      const actor = req.adminUser.username;

      let row;
      if (id) {
        const prev = await query('SELECT channel_id FROM saved_embeds WHERE id = $1', [id]);
        const channelChanged = prev.rows[0] && prev.rows[0].channel_id !== channelId;
        const updated = await query(
          channelChanged
            ? `UPDATE saved_embeds
               SET name = $1, channel_id = $2, message_id = NULL, content = $3, embed_data = $4::jsonb, updated_by = $5, updated_at = NOW()
               WHERE id = $6 RETURNING *`
            : `UPDATE saved_embeds
               SET name = $1, channel_id = $2, content = $3, embed_data = $4::jsonb, updated_by = $5, updated_at = NOW()
               WHERE id = $6 RETURNING *`,
          [name, channelId, content, JSON.stringify(embedData), actor, id]
        );
        row = updated.rows[0];
      } else {
        const inserted = await query(
          `INSERT INTO saved_embeds (name, channel_id, content, embed_data, updated_by)
           VALUES ($1, $2, $3, $4::jsonb, $5) RETURNING *`,
          [name, channelId, content, JSON.stringify(embedData), actor]
        );
        row = inserted.rows[0];
      }

      const shouldSyncLive = Boolean(req.body?.postNow) || Boolean(id && row?.message_id);
      if (shouldSyncLive && row) {
        const msgId = await publishSavedEmbed(row, Boolean(req.body?.repost));
        row.message_id = msgId;
      }

      res.json({ ok: true, embed: row });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  app.post('/api/admin/embeds/repost-all', requireAdmin, async (req, res) => {
    const perms = await getEffectivePerms(req);
    if (!perms.embeds?.edit) return res.status(403).json({ error: 'No edit permission for Embed Studio.' });
    if (!isDatabaseConnected()) return res.status(503).json({ error: 'Database unavailable.' });

    try {
      const rows = await query('SELECT * FROM saved_embeds ORDER BY id ASC');
      let posted = 0;
      const failed = [];
      for (const row of rows.rows) {
        try {
          await publishSavedEmbed(row, true);
          posted++;
        } catch (err) {
          failed.push({ id: row.id, name: row.name, error: err.message });
        }
      }
      res.json({ ok: true, posted, total: rows.rows.length, failed });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  app.patch('/api/admin/embeds/:id/channel', requireAdmin, async (req, res) => {
    const perms = await getEffectivePerms(req);
    if (!perms.embeds?.edit) return res.status(403).json({ error: 'No edit permission for Embed Studio.' });
    if (!isDatabaseConnected()) return res.status(503).json({ error: 'Database unavailable.' });

    try {
      const id = Number(req.params.id);
      const channelId = String(req.body?.channelId || req.body?.channel_id || '').trim();
      if (!/^\d{17,22}$/.test(channelId)) {
        return res.status(400).json({ error: 'Select a valid Discord channel.' });
      }
      const updated = await query(
        `UPDATE saved_embeds
         SET channel_id = $1, message_id = NULL, updated_by = $2, updated_at = NOW()
         WHERE id = $3 RETURNING *`,
        [channelId, req.adminUser.username, id]
      );
      if (!updated.rows[0]) return res.status(404).json({ error: 'Saved embed not found.' });
      res.json({ ok: true, embed: updated.rows[0] });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  app.post('/api/admin/embeds/channel/:channelId/post-all', requireAdmin, async (req, res) => {
    const perms = await getEffectivePerms(req);
    if (!perms.embeds?.edit) return res.status(403).json({ error: 'No edit permission for Embed Studio.' });
    if (!isDatabaseConnected()) return res.status(503).json({ error: 'Database unavailable.' });

    try {
      const channelId = String(req.params.channelId || '').trim();
      const rows = await query('SELECT * FROM saved_embeds WHERE channel_id = $1 ORDER BY id ASC', [channelId]);
      let posted = 0;
      const failed = [];
      for (const row of rows.rows) {
        try {
          await publishSavedEmbed(row, Boolean(req.body?.repost));
          posted++;
        } catch (err) {
          failed.push({ id: row.id, name: row.name, error: err.message });
        }
      }
      res.json({ ok: true, posted, total: rows.rows.length, failed });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  app.post('/api/admin/embeds/:id/post', requireAdmin, async (req, res) => {
    const perms = await getEffectivePerms(req);
    if (!perms.embeds?.edit) return res.status(403).json({ error: 'No edit permission for Embed Studio.' });
    if (!isDatabaseConnected()) return res.status(503).json({ error: 'Database unavailable.' });

    try {
      const rows = await query('SELECT * FROM saved_embeds WHERE id = $1', [Number(req.params.id)]);
      const row = rows.rows[0];
      if (!row) return res.status(404).json({ error: 'Saved embed not found.' });
      const messageId = await publishSavedEmbed(row, Boolean(req.body?.repost));
      res.json({ ok: true, messageId });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  app.delete('/api/admin/embeds/:id', requireAdmin, async (req, res) => {
    const perms = await getEffectivePerms(req);
    if (!perms.embeds?.edit) return res.status(403).json({ error: 'No edit permission for Embed Studio.' });
    if (!isDatabaseConnected()) return res.status(503).json({ error: 'Database unavailable.' });

    await query('DELETE FROM saved_embeds WHERE id = $1', [Number(req.params.id)]);
    res.json({ ok: true });
  });

  app.get('/api/admin/embeds/channel/:channelId', requireAdmin, async (req, res) => {
    const perms = await getEffectivePerms(req);
    if (!perms.embeds?.view) return res.status(403).json({ error: 'No view permission for Embed Studio.' });

    try {
      const guild = getTargetGuild(client);
      if (!guild) return res.status(503).json({ error: 'Bot is not connected.' });
      const ch =
        guild.channels.cache.get(req.params.channelId) ||
        (await guild.channels.fetch(req.params.channelId).catch(() => null));
      if (!ch || !ch.isTextBased()) return res.status(404).json({ error: 'Channel not found.' });

      const messages = await ch.messages.fetch({ limit: 50 });
      const found = [];
      for (const msg of messages.values()) {
        const attachmentUrls = Array.from(msg.attachments.values()).map((a) => a.url);
        if (!msg.embeds?.length && !attachmentUrls.length) continue;

        if (msg.embeds?.length) {
          msg.embeds.forEach((em, idx) => {
            found.push({
              sourceMessageId: msg.id,
              embedIndex: idx,
              authorTag: msg.author?.tag || 'Webhook / Bot',
              content: idx === 0 ? msg.content || '' : '',
              attachmentCount: idx === 0 ? attachmentUrls.length : 0,
              createdAt: msg.createdAt.toISOString(),
              embedData: extractEmbedDataFromDiscord(em, idx === 0 ? attachmentUrls : []),
            });
          });
        } else {
          found.push({
            sourceMessageId: msg.id,
            embedIndex: 0,
            authorTag: msg.author?.tag || 'Webhook / Bot',
            content: msg.content || '',
            attachmentCount: attachmentUrls.length,
            createdAt: msg.createdAt.toISOString(),
            embedData: extractEmbedDataFromDiscord(null, attachmentUrls),
          });
        }
      }
      res.json({ found });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  // --- Ban Appeal Portal API (/appeal) ---
  function requireAppealUser(req, res, next) {
    const auth = req.headers.authorization || '';
    const token = auth.startsWith('Bearer ') ? auth.slice(7).trim() : '';
    const session = verifySession(token);
    if (!session || !['appeal', 'admin', 'transcripts'].includes(session.scope) || !session.user?.id) {
      return res.status(401).json({ error: 'Discord sign-in required.' });
    }
    req.appealUser = session.user;
    return next();
  }

  app.get('/api/appeal/status', requireAppealUser, async (req, res) => {
    const guild = getTargetGuild(client);
    const config = getConfig();
    const serverName = config.settings?.serverName || guild?.name || 'South Metro Fire Rescue';
    const guildIcon = guild?.iconURL({ size: 128 }) || null;

    let isBanned = false;
    let banReason = null;
    if (guild) {
      const ban = await guild.bans.fetch(req.appealUser.id).catch(() => null);
      if (ban) {
        isBanned = true;
        banReason = ban.reason || null;
      }
    }

    let latestAppeal = null;
    if (isDatabaseConnected()) {
      const r = await query(
        `SELECT id, status, ban_reason, why_banned, why_unban, how_prevent, review_note, created_at, reviewed_at
         FROM ban_appeals
         WHERE user_id = $1
         ORDER BY id DESC
         LIMIT 1`,
        [req.appealUser.id]
      ).catch(() => ({ rows: [] }));
      latestAppeal = r.rows[0] || null;
    }

    res.json({
      user: req.appealUser,
      serverName,
      guildIcon,
      isBanned,
      banReason,
      latestAppeal,
    });
  });

  app.post('/api/appeal/submit', requireAppealUser, async (req, res) => {
    if (!isDatabaseConnected()) return res.status(503).json({ error: 'Database is currently unavailable.' });
    const guild = getTargetGuild(client);
    if (!guild) return res.status(503).json({ error: 'Bot is currently offline.' });

    const ban = await guild.bans.fetch(req.appealUser.id).catch(() => null);
    if (!ban) {
      return res.status(403).json({ error: 'Your account is not currently banned from this server.' });
    }

    const existing = await query(
      `SELECT id FROM ban_appeals WHERE user_id = $1 AND status = 'pending' LIMIT 1`,
      [req.appealUser.id]
    );
    if (existing.rows.length) {
      return res.status(409).json({ error: `You already have a pending appeal (#${existing.rows[0].id}). Please wait for staff to review it.` });
    }

    const whyBanned = String(req.body?.whyBanned || '').trim().slice(0, 1500);
    const whyUnban = String(req.body?.whyUnban || '').trim().slice(0, 1500);
    const howPrevent = String(req.body?.howPrevent || '').trim().slice(0, 1500);
    if (!whyBanned || !whyUnban || !howPrevent) {
      return res.status(400).json({ error: 'Please answer all three questions before submitting.' });
    }

    const userTag = req.appealUser.globalName || req.appealUser.username || req.appealUser.id;
    const inserted = await query(
      `INSERT INTO ban_appeals (user_id, user_tag, ban_reason, why_banned, why_unban, how_prevent, status)
       VALUES ($1, $2, $3, $4, $5, $6, 'pending')
       RETURNING *`,
      [req.appealUser.id, userTag, ban.reason || null, whyBanned, whyUnban, howPrevent]
    );
    const appeal = inserted.rows[0];

    const config = getConfig();
    const targetChId =
      config.settings?.channels?.banAppeals ||
      config.settings?.infractions?.approvalsChannelId ||
      config.settings?.channels?.staffLogs ||
      '';

    if (targetChId) {
      const ch = guild.channels.cache.get(targetChId) || (await guild.channels.fetch(targetChId).catch(() => null));
      if (ch && ch.isTextBased()) {
        const embed = new EmbedBuilder()
          .setAuthor({
            name: `${config.settings?.serverName || guild.name} | Ban Appeal`,
            ...(guild.iconURL() ? { iconURL: guild.iconURL({ size: 128 }) } : {}),
          })
          .setTitle(`Ban Appeal #${appeal.id}`)
          .setColor(0x00a1d8)
          .setThumbnail(req.appealUser.avatarUrl || null)
          .addFields(
            { name: 'Applicant', value: `<@${req.appealUser.id}> (${userTag})\n\`${req.appealUser.id}\``, inline: true },
            { name: 'Original Ban Reason', value: ban.reason || 'No reason recorded', inline: true },
            { name: 'Why were you banned?', value: whyBanned.slice(0, 1024), inline: false },
            { name: 'Why should your ban be removed?', value: whyUnban.slice(0, 1024), inline: false },
            { name: 'How will you prevent this in the future?', value: howPrevent.slice(0, 1024), inline: false }
          )
          .setTimestamp();

        const row = new ActionRowBuilder().addComponents(
          new ButtonBuilder()
            .setCustomId(`appeal_approve:${appeal.id}`)
            .setLabel('Approve & Unban')
            .setStyle(ButtonStyle.Success),
          new ButtonBuilder()
            .setCustomId(`appeal_deny:${appeal.id}`)
            .setLabel('Deny Appeal')
            .setStyle(ButtonStyle.Danger)
        );

        const sent = await ch.send({ embeds: [embed], components: [row] }).catch(() => null);
        if (sent) {
          await query('UPDATE ban_appeals SET channel_id = $1, message_id = $2 WHERE id = $3', [
            ch.id,
            sent.id,
            appeal.id,
          ]).catch(() => {});
        }
      }
    }

    logInfo('appeals', `New ban appeal #${appeal.id} submitted by ${userTag} (${req.appealUser.id})`);
    res.json({ ok: true, appeal });
  });

  // Ticket Transcripts Viewer API (accessible to Admin Panel admins with transcripts.view OR Transcript Viewer role+).
  async function requireTranscriptAccess(req, res, next) {
    const auth = req.headers.authorization || '';
    const token = auth.startsWith('Bearer ') ? auth.slice(7).trim() : '';
    const session = verifySession(token);
    if (!session || (session.scope !== 'admin' && session.scope !== 'transcripts') || !session.user?.id) {
      return res.status(401).json({ error: 'Discord sign-in required.' });
    }
    const access = await evaluateTranscriptAccess(client, session.user.id);
    if (!access.allowed) {
      return res.status(403).json({ error: access.reason });
    }
    req.transcriptUser = session.user;
    req.transcriptAccessReason = access.reason;

    const rawPreviewRole = String(req.headers['x-preview-role-id'] || '').trim();
    if (/^\d{17,22}$/.test(rawPreviewRole) && session.user.id === getDevUserId()) {
      const previewAccess = evaluateTranscriptAccessForRole(client, rawPreviewRole);
      if (!previewAccess.allowed) {
        return res.status(403).json({ error: previewAccess.reason });
      }
      req.transcriptAccessReason = previewAccess.reason;
    }
    return next();
  }

  app.get('/api/admin/transcripts/me', requireTranscriptAccess, async (req, res) => {
    const guild = getTargetGuild(client);
    const config = getConfig();
    res.json({
      user: req.transcriptUser,
      accessReason: req.transcriptAccessReason,
      serverName: config.settings?.serverName || guild?.name || 'South Metro Fire Rescue',
      guildIcon: guild?.iconURL({ size: 128 }) || null,
    });
  });

  app.get('/api/admin/transcripts', requireTranscriptAccess, async (req, res) => {
    if (!isDatabaseConnected()) return res.status(503).json({ error: 'Database unavailable.' });
    try {
      const q = String(req.query.q || '').trim().toLowerCase();
      const status = String(req.query.status || 'all').trim().toLowerCase();

      const result = await query(
        `SELECT t.ticket_number, t.channel_id, t.channel_name, t.opener_id, t.opener_tag,
                t.category, t.claimed_by, t.status, t.created_at, t.closed_at,
                t.closed_by, t.close_reason, t.media_thread_id, t.media_count,
                (SELECT COUNT(*)::int FROM ticket_messages tm WHERE tm.channel_id = t.channel_id) AS message_count
         FROM tickets t
         ORDER BY t.ticket_number DESC
         LIMIT 250`
      );

      let rows = result.rows;
      if (status === 'open' || status === 'closed') {
        rows = rows.filter((r) => String(r.status || '').toLowerCase() === status);
      }
      if (q) {
        rows = rows.filter((r) => {
          const hay = [
            `#${r.ticket_number}`,
            String(r.ticket_number).padStart(4, '0'),
            r.channel_name,
            r.opener_tag,
            r.opener_id,
            r.category,
            r.closed_by,
            r.close_reason,
          ]
            .filter(Boolean)
            .join(' ')
            .toLowerCase();
          return hay.includes(q);
        });
      }

      res.json({ transcripts: rows });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  app.get('/api/admin/transcripts/:ticketNumber', requireTranscriptAccess, async (req, res) => {
    if (!isDatabaseConnected()) return res.status(503).json({ error: 'Database unavailable.' });
    try {
      const num = Number(req.params.ticketNumber);
      if (!Number.isInteger(num) || num <= 0) {
        return res.status(400).json({ error: 'Invalid ticket number.' });
      }

      const tktRes = await query('SELECT * FROM tickets WHERE ticket_number = $1', [num]);
      const ticket = tktRes.rows[0];
      if (!ticket) return res.status(404).json({ error: `Ticket #${num} not found.` });

      const msgRes = await query(
        `SELECT id, message_id, author_id, author_tag, author_avatar, content, original_content,
                attachments, deleted, deleted_at, deleted_by, edited, edited_at, created_at
         FROM ticket_messages WHERE channel_id = $1 ORDER BY id ASC`,
        [ticket.channel_id]
      );

      const guild = getTargetGuild(client);
      const avatarCache = new Map();
      const nameCache = new Map();
      const roleColorCache = new Map();

      const resolveAuthorMeta = async (authorId, fallbackTag, savedAvatar) => {
        if (avatarCache.has(authorId)) {
          return {
            avatar: avatarCache.get(authorId),
            displayName: nameCache.get(authorId),
            roleColor: roleColorCache.get(authorId),
          };
        }
        let avatar = savedAvatar || null;
        let displayName = fallbackTag || authorId;
        let roleColor = '#f2f3f5';

        if (guild && authorId) {
          const member = guild.members.cache.get(authorId) || (await guild.members.fetch(authorId).catch(() => null));
          if (member) {
            avatar = member.displayAvatarURL({ size: 128 });
            displayName = member.displayName || member.user.globalName || member.user.username;
            if (member.displayHexColor && member.displayHexColor !== '#000000') {
              roleColor = member.displayHexColor;
            }
          }
        }
        avatarCache.set(authorId, avatar);
        nameCache.set(authorId, displayName);
        roleColorCache.set(authorId, roleColor);
        return { avatar, displayName, roleColor };
      };

      // Fetch live, non-expired media URLs from the ticket's #ticket-media Forum post (if available).
      const liveMedia = [];
      const liveByFilename = new Map();
      const mediaChannelId = getConfig().settings?.tickets?.mediaChannelId || '';
      if (guild && ticket.media_thread_id && mediaChannelId) {
        const mediaCh =
          guild.channels.cache.get(mediaChannelId) || (await guild.channels.fetch(mediaChannelId).catch(() => null));
        if (mediaCh?.type === ChannelType.GuildForum) {
          const thread =
            mediaCh.threads.cache.get(ticket.media_thread_id) ||
            (await mediaCh.threads.fetch(ticket.media_thread_id).catch(() => null));
          if (thread) {
            const threadMsgs = await thread.messages.fetch({ limit: 100 }).catch(() => null);
            if (threadMsgs) {
              for (const tm of Array.from(threadMsgs.values()).reverse()) {
                for (const att of tm.attachments.values()) {
                  const item = {
                    url: att.url,
                    name: att.name || 'attachment',
                    contentType: att.contentType || '',
                    size: att.size || 0,
                    createdAt: tm.createdAt,
                  };
                  liveMedia.push(item);
                  const normName = String(att.name || '').toLowerCase();
                  if (normName && !liveByFilename.has(normName)) {
                    liveByFilename.set(normName, item);
                  }
                }
              }
            }
          }
        }
      }

      const messages = [];
      for (const m of msgRes.rows) {
        const meta = await resolveAuthorMeta(m.author_id, m.author_tag, m.author_avatar);
        const rawAtts = Array.isArray(m.attachments) ? m.attachments : [];
        const resolvedAtts = rawAtts.map((rawUrl) => {
          let filename = 'attachment';
          try {
            const p = new URL(rawUrl).pathname;
            filename = decodeURIComponent(p.split('/').pop() || 'attachment');
          } catch {}
          const fresh = liveByFilename.get(filename.toLowerCase());
          if (fresh) return fresh;
          return { url: rawUrl, name: filename, contentType: '' };
        });

        messages.push({
          id: m.id,
          messageId: m.message_id || null,
          authorId: m.author_id,
          authorTag: m.author_tag,
          displayName: meta.displayName,
          avatar: meta.avatar,
          roleColor: meta.roleColor,
          content: m.content || '',
          originalContent: m.original_content || null,
          deleted: Boolean(m.deleted),
          deletedAt: m.deleted_at || null,
          deletedBy: m.deleted_by || null,
          edited: Boolean(m.edited),
          editedAt: m.edited_at || null,
          attachments: resolvedAtts,
          createdAt: m.created_at,
        });
      }

      res.json({
        ticket: {
          ticketNumber: ticket.ticket_number,
          channelId: ticket.channel_id,
          channelName: ticket.channel_name || `ticket-${String(ticket.ticket_number).padStart(4, '0')}`,
          openerId: ticket.opener_id,
          openerTag: ticket.opener_tag,
          category: ticket.category,
          claimedBy: ticket.claimed_by,
          status: ticket.status,
          closedBy: ticket.closed_by,
          closeReason: ticket.close_reason,
          mediaThreadId: ticket.media_thread_id,
          mediaCount: liveMedia.length || ticket.media_count || 0,
          createdAt: ticket.created_at,
          closedAt: ticket.closed_at,
        },
        messages,
        media: liveMedia,
      });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  // --- Applications Portal (public/applicant via Discord OAuth) & Admin Review API ---
  function getApplySession(req) {
    const auth = String(req.headers.authorization || '');
    if (!auth.startsWith('Bearer ')) return null;
    const session = verifySession(auth.slice(7).trim());
    if (!session || !['apply', 'admin'].includes(session.scope) || !session.user?.id) return null;
    return session;
  }

  function sanitizeApplicationQuestions(raw) {
    const list = Array.isArray(raw) ? raw : [];
    return list
      .map((q, idx) => {
        if (typeof q === 'string') {
          const label = q.trim().slice(0, 300);
          return label ? { id: `q_${idx + 1}`, label, type: 'paragraph', required: true, options: [] } : null;
        }
        const label = String(q?.label || q?.question || q?.title || '').trim().slice(0, 300);
        if (!label) return null;
        const type = ['short', 'paragraph', 'select'].includes(q?.type) ? q.type : 'paragraph';
        const options = Array.isArray(q?.options)
          ? q.options.map((o) => String(o || '').trim()).filter(Boolean).slice(0, 25)
          : [];
        return {
          id: String(q?.id || `q_${idx + 1}`).replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 32) || `q_${idx + 1}`,
          label,
          type,
          required: q?.required !== false,
          options,
        };
      })
      .filter(Boolean)
      .slice(0, 40);
  }

  function makeAppSlug(title) {
    const base = String(title || 'application')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 48) || 'application';
    return `${base}-${Math.random().toString(36).slice(2, 6)}`;
  }

  function sanitizeAgreements(raw) {
    const fallback = getConfig().settings?.applications?.defaultAgreements || {
      title: 'I agree...',
      includeMathCheck: true,
      autoDenyOnFail: true,
      options: [],
    };
    const obj = raw && typeof raw === 'object' ? raw : fallback;
    const rawOpts = Array.isArray(obj.options) ? obj.options : [];
    const options = rawOpts
      .map((o) => {
        const text = String(o?.text || '').trim().slice(0, 260);
        if (!text) return null;
        return { text, mustCheck: o?.mustCheck !== false };
      })
      .filter(Boolean)
      .slice(0, 25);
    return {
      title: String(obj.title || 'I agree...').trim().slice(0, 120) || 'I agree...',
      includeMathCheck: Boolean(obj.includeMathCheck),
      autoDenyOnFail: obj.autoDenyOnFail !== false,
      options,
    };
  }

  app.get('/api/admin/applications-defaults', requireAdmin, async (req, res) => {
    const perms = await getEffectivePerms(req);
    if (perms.applications && !perms.applications.view) {
      return res.status(403).json({ error: 'No view permission for Applications.' });
    }
    res.json({ defaultAgreements: sanitizeAgreements(getConfig().settings?.applications?.defaultAgreements) });
  });

  app.put('/api/admin/applications-defaults', requireAdmin, async (req, res) => {
    const perms = await getEffectivePerms(req);
    if (perms.applications && !perms.applications.edit) {
      return res.status(403).json({ error: 'No edit permission for Applications.' });
    }
    const clean = sanitizeAgreements(req.body?.defaultAgreements || req.body);
    await updateSettings({ applications: { defaultAgreements: clean } });
    res.json({ ok: true, defaultAgreements: clean });
  });

  app.get('/api/apply/me', (req, res) => {
    const session = getApplySession(req);
    const config = getConfig();
    const guild = getTargetGuild(client);
    res.json({
      authenticated: Boolean(session),
      user: session?.user || null,
      serverName: config.settings?.serverName || guild?.name || 'South Metro Fire Rescue',
    });
  });

  app.get('/api/apply/forms', async (req, res) => {
    if (!isDatabaseConnected()) return res.json({ forms: [] });
    try {
      const result = await query(
        `SELECT id, slug, title, description, open, jsonb_array_length(questions) AS question_count, created_at
         FROM applications
         WHERE open = TRUE
         ORDER BY created_at DESC`
      );
      res.json({ forms: result.rows });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  app.get('/api/apply/forms/:idOrSlug', async (req, res) => {
    if (!isDatabaseConnected()) return res.status(503).json({ error: 'Database unavailable.' });
    const raw = String(req.params.idOrSlug || '').trim();
    try {
      const result = /^\d+$/.test(raw)
        ? await query('SELECT * FROM applications WHERE id = $1 LIMIT 1', [Number(raw)])
        : await query('SELECT * FROM applications WHERE slug = $1 LIMIT 1', [raw]);
      const form = result.rows[0];
      if (!form) return res.status(404).json({ error: 'Application form not found.' });
      if (!form.open) return res.status(403).json({ error: 'This application is currently closed.' });
      res.json({ form });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  app.post('/api/apply/forms/:idOrSlug/submit', async (req, res) => {
    const session = getApplySession(req);
    if (!session) return res.status(401).json({ error: 'Please sign in with Discord first.' });
    if (!isDatabaseConnected()) return res.status(503).json({ error: 'Database unavailable.' });

    const raw = String(req.params.idOrSlug || '').trim();
    try {
      const fRes = /^\d+$/.test(raw)
        ? await query('SELECT * FROM applications WHERE id = $1 LIMIT 1', [Number(raw)])
        : await query('SELECT * FROM applications WHERE slug = $1 LIMIT 1', [raw]);
      const form = fRes.rows[0];
      if (!form) return res.status(404).json({ error: 'Application form not found.' });
      if (!form.open) return res.status(403).json({ error: 'This application is currently closed.' });

      const answers = req.body?.answers && typeof req.body.answers === 'object' ? req.body.answers : {};
      const telemetry = req.body?.telemetry && typeof req.body.telemetry === 'object' ? req.body.telemetry : {};
      const keystrokes = Array.isArray(req.body?.keystrokes) ? req.body.keystrokes.slice(0, 15000) : [];

      for (const q of form.questions || []) {
        if (q.required !== false && !String(answers[q.id] || '').trim()) {
          return res.status(400).json({ error: `Missing required answer for: ${q.label}` });
        }
      }

      // Grade the "I agree..." attention & math check
      const agrCfg = sanitizeAgreements(form.agreements && Object.keys(form.agreements).length ? form.agreements : null);
      const submittedAgr = req.body?.agreementResponse && typeof req.body.agreementResponse === 'object' ? req.body.agreementResponse : null;
      let autoDenied = false;
      let autoDenyReason = null;

      if (agrCfg.options.length || agrCfg.includeMathCheck) {
        const checkedIndexes = new Set(Array.isArray(submittedAgr?.checkedIndexes) ? submittedAgr.checkedIndexes.map(Number) : []);
        const failedTraps = [];
        const missedRequired = [];

        agrCfg.options.forEach((opt, idx) => {
          const isChecked = checkedIndexes.has(idx);
          if (!opt.mustCheck && isChecked) failedTraps.push(opt.text);
          if (opt.mustCheck && !isChecked) missedRequired.push(opt.text);
        });

        let mathCheck = null;
        if (agrCfg.includeMathCheck && submittedAgr?.math) {
          const m = submittedAgr.math;
          const a = Number(m.a);
          const b = Number(m.b);
          const shown = Number(m.shown);
          const checked = Boolean(m.checked);
          const actualCorrect = Number.isFinite(a) && Number.isFinite(b) && a + b === shown;
          const passedMath = checked === actualCorrect;
          mathCheck = {
            statement: `that ${a} + ${b} = ${shown}`,
            actualCorrect,
            checked,
            passed: passedMath,
          };
        }

        const passed = failedTraps.length === 0 && missedRequired.length === 0 && (!mathCheck || mathCheck.passed);
        telemetry.agreementCheck = { passed, failedTraps, missedRequired, mathCheck };

        if (!passed && agrCfg.autoDenyOnFail !== false) {
          autoDenied = true;
          const reasons = [];
          if (failedTraps.length) reasons.push(`checked trap option(s): ${failedTraps.join('; ')}`);
          if (missedRequired.length) reasons.push(`missed required agreement(s)`);
          if (mathCheck && !mathCheck.passed) reasons.push(`failed math check (${mathCheck.statement})`);
          autoDenyReason = `Auto-denied: ${reasons.join(' | ')}`;
        }
      }

      const ins = await query(
        `INSERT INTO application_submissions
           (application_id, user_id, user_tag, user_avatar, answers, telemetry, keystrokes, status, reviewer_tag, review_note, reviewed_at)
         VALUES ($1, $2, $3, $4, $5::jsonb, $6::jsonb, $7::jsonb, $8, $9, $10, $11)
         RETURNING id, created_at`,
        [
          form.id,
          session.user.id,
          session.user.username || session.user.global_name || session.user.id,
          session.user.avatar || null,
          JSON.stringify(answers),
          JSON.stringify(telemetry),
          JSON.stringify(keystrokes),
          autoDenied ? 'denied' : 'pending',
          autoDenied ? 'Auto-Check' : null,
          autoDenyReason,
          autoDenied ? new Date() : null,
        ]
      );

      const subId = ins.rows[0].id;
      const guild = getTargetGuild(client);
      if (autoDenied && guild) {
        const userObj = await client.users.fetch(session.user.id).catch(() => null);
        if (userObj) {
          await sendMemberDm(userObj, guild, {
            title: `Application Denied: ${form.title}`,
            description: `Your application for **${form.title}** was automatically denied because the agreement / attention check at the end of the form was not completed accurately.`,
            color: 0xdc2626,
            category: 'staff',
          }).catch(() => {});
        }
      }
      const approvalsChId =
        getConfig().settings?.infractions?.approvalsChannelId ||
        getConfig().settings?.staff?.loaApprovalsChannelId ||
        getConfig().settings?.channels?.logs ||
        '';
      if (guild && approvalsChId) {
        const ch = guild.channels.cache.get(approvalsChId);
        if (ch?.isTextBased()) {
          const pastes = Array.isArray(telemetry.pasteEvents) ? telemetry.pasteEvents.length : 0;
          const spikes = Array.isArray(telemetry.wpmSpikes) ? telemetry.wpmSpikes.length : 0;
          const tabs = Array.isArray(telemetry.blurEvents) ? telemetry.blurEvents.length : 0;
          const flags = [];
          if (pastes) flags.push(`${pastes} paste(s)`);
          if (spikes) flags.push(`${spikes} WPM spike(s)`);
          if (tabs) flags.push(`${tabs} tab-out(s)`);
          const adminUrl = `${getPrimaryAdminUrl()}/`;
          await ch
            .send({
              embeds: [
                {
                  title: `New Application: ${form.title} (#${subId})`,
                  description: `Applicant: <@${session.user.id}> (${session.user.username})\nReview & Typing Replay: ${adminUrl}`,
                  color: flags.length ? 0xd97706 : 0x2563eb,
                  fields: [
                    { name: 'Max WPM', value: String(Math.round(Number(telemetry.maxWpm) || 0)), inline: true },
                    { name: 'Avg WPM', value: String(Math.round(Number(telemetry.avgWpm) || 0)), inline: true },
                    { name: 'Anti-Cheat Flags', value: flags.length ? flags.join(', ') : 'None', inline: true },
                  ],
                  timestamp: new Date().toISOString(),
                },
              ],
            })
            .catch(() => {});
        }
      }

      res.json({ ok: true, id: subId });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  app.get('/api/admin/applications', requireAdmin, async (req, res) => {
    const perms = await getEffectivePerms(req);
    if (perms.applications && !perms.applications.view) {
      return res.status(403).json({ error: 'No view permission for Applications.' });
    }
    if (!isDatabaseConnected()) return res.json({ forms: [] });
    try {
      const result = await query(
        `SELECT a.*,
                (SELECT COUNT(*)::int FROM application_submissions s WHERE s.application_id = a.id) AS total_submissions,
                (SELECT COUNT(*)::int FROM application_submissions s WHERE s.application_id = a.id AND s.status = 'pending') AS pending_submissions
         FROM applications a
         ORDER BY a.created_at DESC`
      );
      res.json({ forms: result.rows });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  app.post('/api/admin/applications', requireAdmin, async (req, res) => {
    const perms = await getEffectivePerms(req);
    if (perms.applications && !perms.applications.edit) {
      return res.status(403).json({ error: 'No edit permission for Applications.' });
    }
    if (!isDatabaseConnected()) return res.status(503).json({ error: 'Database unavailable.' });
    try {
      const title = String(req.body?.title || '').trim().slice(0, 120);
      if (!title) return res.status(400).json({ error: 'Application title is required.' });
      const description = String(req.body?.description || '').trim().slice(0, 2000);
      const open = req.body?.open !== false;
      const questions = sanitizeApplicationQuestions(req.body?.questions);
      if (!questions.length) return res.status(400).json({ error: 'At least one question is required.' });
      const agreements = sanitizeAgreements(req.body?.agreements);
      const slug = makeAppSlug(title);
      const ins = await query(
        `INSERT INTO applications (slug, title, description, open, questions, agreements, created_by)
         VALUES ($1, $2, $3, $4, $5::jsonb, $6::jsonb, $7)
         RETURNING *`,
        [
          slug,
          title,
          description,
          open,
          JSON.stringify(questions),
          JSON.stringify(agreements),
          req.adminUser?.username || req.adminUser?.id || 'admin',
        ]
      );
      res.json({ ok: true, form: ins.rows[0] });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  app.patch('/api/admin/applications/:id', requireAdmin, async (req, res) => {
    const perms = await getEffectivePerms(req);
    if (perms.applications && !perms.applications.edit) {
      return res.status(403).json({ error: 'No edit permission for Applications.' });
    }
    if (!isDatabaseConnected()) return res.status(503).json({ error: 'Database unavailable.' });
    const id = Number(req.params.id);
    if (!Number.isFinite(id)) return res.status(400).json({ error: 'Invalid ID.' });
    try {
      const cur = await query('SELECT * FROM applications WHERE id = $1', [id]);
      const existing = cur.rows[0];
      if (!existing) return res.status(404).json({ error: 'Application not found.' });

      const title = req.body?.title !== undefined ? String(req.body.title).trim().slice(0, 120) : existing.title;
      const description = req.body?.description !== undefined ? String(req.body.description).trim().slice(0, 2000) : existing.description;
      const open = req.body?.open !== undefined ? Boolean(req.body.open) : existing.open;
      const questions = req.body?.questions !== undefined ? sanitizeApplicationQuestions(req.body.questions) : existing.questions;
      const agreements = req.body?.agreements !== undefined ? sanitizeAgreements(req.body.agreements) : existing.agreements || {};
      const upd = await query(
        `UPDATE applications
         SET title = $1, description = $2, open = $3, questions = $4::jsonb, agreements = $5::jsonb, updated_at = NOW()
         WHERE id = $6
         RETURNING *`,
        [title, description, open, JSON.stringify(questions), JSON.stringify(agreements), id]
      );
      res.json({ ok: true, form: upd.rows[0] });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  app.delete('/api/admin/applications/:id', requireAdmin, async (req, res) => {
    const perms = await getEffectivePerms(req);
    if (perms.applications && !perms.applications.edit) {
      return res.status(403).json({ error: 'No edit permission for Applications.' });
    }
    if (!isDatabaseConnected()) return res.status(503).json({ error: 'Database unavailable.' });
    const id = Number(req.params.id);
    try {
      await query('DELETE FROM applications WHERE id = $1', [id]);
      res.json({ ok: true });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  app.get('/api/admin/applications/:id/submissions', requireAdmin, async (req, res) => {
    const perms = await getEffectivePerms(req);
    if (perms.applications && !perms.applications.view) {
      return res.status(403).json({ error: 'No view permission for Applications.' });
    }
    if (!isDatabaseConnected()) return res.json({ submissions: [] });
    const id = Number(req.params.id);
    try {
      const result = await query(
        `SELECT id, application_id, user_id, user_tag, user_avatar, status, telemetry, reviewer_tag, review_note, created_at, reviewed_at
         FROM application_submissions
         WHERE application_id = $1
         ORDER BY created_at DESC
         LIMIT 200`,
        [id]
      );
      res.json({ submissions: result.rows });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  app.get('/api/admin/application-submissions/:subId', requireAdmin, async (req, res) => {
    const perms = await getEffectivePerms(req);
    if (perms.applications && !perms.applications.view) {
      return res.status(403).json({ error: 'No view permission for Applications.' });
    }
    if (!isDatabaseConnected()) return res.status(503).json({ error: 'Database unavailable.' });
    const subId = Number(req.params.subId);
    try {
      const sRes = await query(
        `SELECT s.*, a.title AS form_title, a.questions AS form_questions
         FROM application_submissions s
         JOIN applications a ON a.id = s.application_id
         WHERE s.id = $1
         LIMIT 1`,
        [subId]
      );
      if (!sRes.rows[0]) return res.status(404).json({ error: 'Submission not found.' });
      res.json({ submission: sRes.rows[0] });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  app.patch('/api/admin/application-submissions/:subId', requireAdmin, async (req, res) => {
    const perms = await getEffectivePerms(req);
    if (perms.applications && !perms.applications.edit) {
      return res.status(403).json({ error: 'No edit permission for Applications.' });
    }
    if (!isDatabaseConnected()) return res.status(503).json({ error: 'Database unavailable.' });
    const subId = Number(req.params.subId);
    const status = String(req.body?.status || '').toLowerCase();
    const note = String(req.body?.note || '').trim().slice(0, 1000);
    if (!['accepted', 'denied', 'pending'].includes(status)) {
      return res.status(400).json({ error: 'Status must be accepted, denied, or pending.' });
    }
    try {
      const upd = await query(
        `UPDATE application_submissions
         SET status = $1, reviewer_id = $2, reviewer_tag = $3, review_note = $4, reviewed_at = NOW()
         WHERE id = $5
         RETURNING *`,
        [status, req.adminUser?.id || '', req.adminUser?.username || 'Admin', note || null, subId]
      );
      const sub = upd.rows[0];
      if (!sub) return res.status(404).json({ error: 'Submission not found.' });

      const fRes = await query('SELECT title FROM applications WHERE id = $1', [sub.application_id]);
      const formTitle = fRes.rows[0]?.title || 'Application';
      const guild = getTargetGuild(client);
      if (guild && (status === 'accepted' || status === 'denied')) {
        const user = await client.users.fetch(sub.user_id).catch(() => null);
        if (user) {
          await sendMemberDm(user, guild, {
            title: `Application ${status === 'accepted' ? 'Accepted' : 'Denied'}: ${formTitle}`,
            description:
              status === 'accepted'
                ? `Congratulations! Your application for **${formTitle}** has been **accepted**.${note ? `\n\n**Reviewer Note:** ${note}` : ''}`
                : `Your application for **${formTitle}** was **denied**.${note ? `\n\n**Reviewer Note:** ${note}` : ''}`,
            color: status === 'accepted' ? 0x10b981 : 0xdc2626,
            category: 'staff',
          }).catch(() => {});
        }
      }
      res.json({ ok: true, submission: sub });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  app.use(express.static(PUBLIC_DIR));

  app.get('/{*splat}', (req, res, next) => {
    if (req.path.startsWith('/api/') || req.path.startsWith('/auth/')) {
      return next();
    }
    return res.sendFile(path.join(PUBLIC_DIR, 'index.html'));
  });

  return app;
}

export function startDashboardServer(client) {
  const app = createDashboardApp(client);
  const port = Number(process.env.PORT) || APP_CONFIG.port;
  return app.listen(port, '0.0.0.0', () => {
    logInfo('dashboard', `Bot Admin Panel & Admin API listening on port ${port}`);
  });
}
