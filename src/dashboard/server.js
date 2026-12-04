import path from 'node:path';
import { fileURLToPath } from 'node:url';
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
import { evaluateAdminAccess, evaluatePanelSectionPermissions, getGuildSnapshot } from './discordData.js';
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
  app.use(express.json({ limit: '1mb' }));

  const adminCors = cors({
    origin(origin, callback) {
      if (!origin) return callback(null, true);
      const allowed = getAllowedAdminOrigins();
      if (!allowed.length) return callback(null, false);
      return callback(null, allowed.includes(origin.replace(/\/+$/, '')));
    },
    methods: ['GET', 'POST', 'PATCH', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'Authorization'],
  });

  app.get('/health', (_req, res) => {
    res.json({
      ok: true,
      service: 'texas-operations',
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

      if (!access.allowed) {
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
    return next();
  }

  app.get('/api/admin/me', requireAdmin, async (req, res) => {
    const guild = getGuildSnapshot(client);
    const sectionPermissions = await evaluatePanelSectionPermissions(client, req.adminUser.id);
    res.json({
      authenticated: true,
      user: req.adminUser,
      accessReason: req.adminAccessReason,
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
      storage: getStorageInfo(),
    });
  });

  app.patch('/api/admin/config', requireAdmin, async (req, res) => {
    try {
      const perms = await evaluatePanelSectionPermissions(client, req.adminUser.id);
      const raw = req.body?.settings || req.body || {};
      const filtered = {};

      if (perms.general?.edit) {
        if (raw.serverName !== undefined) filtered.serverName = raw.serverName;
        if (raw.prefix !== undefined) filtered.prefix = raw.prefix;
        if (raw.inviteUrl !== undefined) filtered.inviteUrl = raw.inviteUrl;
        if (raw.brandColor !== undefined) filtered.brandColor = raw.brandColor;
        if (raw.channels !== undefined) filtered.channels = raw.channels;
        if (raw.roles !== undefined) filtered.roles = raw.roles;
      }
      if (perms.dotcommands?.edit && raw.dotCommands !== undefined) filtered.dotCommands = raw.dotCommands;
      if (perms.infractions?.edit && raw.infractions !== undefined) filtered.infractions = raw.infractions;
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

  app.patch('/api/admin/commands', requireAdmin, async (req, res) => {
    try {
      const perms = await evaluatePanelSectionPermissions(client, req.adminUser.id);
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
