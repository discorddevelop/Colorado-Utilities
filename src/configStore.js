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

export const DEFAULT_DISCORD_AUTOMOD_RULES = [
  {
    key: 'scam_nuker',
    label: 'Scam Nuker',
    enabled: true,
    discordRuleId: '',
    matchKeywords: ['scam'],
    mode: 'kick',
    timeoutMinutes: 1440,
    dmMessage:
      'Your account appears to have been compromised and sent scam content. Please change your password, check your device for malware, and rejoin once your account is secured.',
  },
  {
    key: 'hard_keywords',
    label: 'Hard Custom Keywords',
    enabled: true,
    discordRuleId: '',
    matchKeywords: ['hard'],
    mode: 'ban',
    timeoutMinutes: 1440,
    dmMessage:
      'You were banned for using severe prohibited language. If you believe this was a mistake, you may submit an appeal.',
  },
  {
    key: 'medium_keywords',
    label: 'Medium Custom Keywords (Escalating)',
    enabled: true,
    discordRuleId: '',
    matchKeywords: ['medium'],
    mode: 'escalate_medium',
    timeoutMinutes: 1440,
    dmMessage:
      'Your message was blocked for inappropriate or explicit language. Please follow the server rules; continued violations will result in warnings, timeouts, or a ban.',
  },
  {
    key: 'soft_keywords',
    label: 'Soft Custom Keywords (with Links)',
    enabled: true,
    discordRuleId: '',
    matchKeywords: ['soft'],
    mode: 'dm_only',
    timeoutMinutes: 60,
    dmMessage:
      'Your message was blocked because it contained a restricted word, link, or invite. Please avoid posting restricted content.',
  },
  {
    key: 'markdown_spam',
    label: 'Spoiler, Markdown, Soundmojis & Staff Ping',
    enabled: true,
    discordRuleId: '',
    matchKeywords: ['spoiler', 'markdown', 'soundmoji', 'staff ping'],
    mode: 'log_only',
    timeoutMinutes: 60,
    dmMessage:
      'Your message was blocked for excessive formatting, spoiler spam, soundmoji abuse, or restricted pings.',
  },
  {
    key: 'non_english',
    label: 'Non-English Characters & Regex Overflow',
    enabled: true,
    discordRuleId: '',
    matchKeywords: ['non-english', 'regex overflow'],
    mode: 'log_only',
    timeoutMinutes: 60,
    dmMessage:
      'Your message was blocked because it contained unsupported characters or formatting. Please use standard English characters.',
  },
  {
    key: 'member_profile',
    label: 'Block Words in Member Profiles',
    enabled: true,
    discordRuleId: '',
    matchKeywords: ['profile'],
    mode: 'kick',
    timeoutMinutes: 60,
    dmMessage:
      'Your profile (username, display name, or bio) contains a word that is not allowed in this server. Please update your profile before rejoining.',
  },
];

export const DEFAULT_WARN_ESCALATION = {
  enabled: true,
  windowDays: 30,
  noticeAt: 2,
  finalWarningAt: 4,
  banAt: 5,
};

export const DEFAULT_DOT_COMMAND_TEMPLATES = {
  appealTemplate: [
    'Please answer the following questions for your appeal:',
    '',
    '> Why should this infraction or punishment be appealed?',
    '',
    '> How do you take responsibility for your actions, and what will you do differently moving forward?',
  ].join('\n'),
  fastpassTemplate: [
    '**Fastpass Requirements**',
    'To qualify for a Staff Fastpass, please review and provide the following:',
    '',
    '> A link to the server where you hold or held staff experience.',
    '> Proof of your current or previous staff rank (screenshot of your role/roster).',
    '> Active, good-standing record with no recent severe disciplinary actions.',
    '',
    'Once you have provided the link and proof, a staff member will follow up with the fastpass questions.',
  ].join('\n'),
  fastpassAppTemplate: [
    "Alright besides the link I'd like to ask you a few questions. Please answer these so we can get a understanding about your moderation and staff skills.",
    '',
    '> If you see someone repeatedly ping or talk bad about another member, what would you do, what punishments would you give and how would you handle the situation?',
    '',
    '> If someone is abusing a glitch in-game how would you handle it, and how would you punish them?',
    '',
    '> If your friend is trying to send pornographic media or invites, how would you handle the situation and what punishments would you give?',
    '',
    '> If you see an EMGMT member abusing their power, what would you do?',
  ].join('\n'),
  transferTemplate: [
    '**Staff Transfer Requirements**',
    'To be eligible for a staff transfer from another server, please provide the following:',
    '',
    '> The name and invite link of the server you are transferring from.',
    '> Proof of your current or previous staff rank and activity (screenshots of your role/roster).',
    '> Good standing in both servers with no unresolved disciplinary issues.',
    '',
    'Once verified, a staff member will send you the transfer application questions.',
  ].join('\n'),
  transferAppTemplate: [
    'Please answer the following questions so we can review your staff transfer request:',
    '',
    '> Why do you want to transfer to our staff team from your current or previous server?',
    '',
    '> What rank did you hold there, how long were you on the staff team, and what were your main responsibilities?',
    '',
    '> What makes you a strong fit for our staff team, and how do you handle high-pressure moderation situations?',
    '',
    '> Are you still active as staff in that server, or are you leaving it to focus here?',
  ].join('\n'),
};

export const PANEL_SECTIONS = [
  { id: 'commands', label: 'Command Permissions' },
  { id: 'dotcommands', label: 'Dot Commands' },
  { id: 'infractions', label: 'Infractions & UI' },
  { id: 'embeds', label: 'Embed Studio' },
  { id: 'general', label: 'General, Roles & Channels' },
  { id: 'automod', label: 'Automod' },
  { id: 'tickets', label: 'Tickets & Role Requests' },
  { id: 'transcripts', label: 'Ticket Transcripts' },
  { id: 'community', label: 'Welcome, Verify, Media & Staff' },
  { id: 'applications', label: 'Applications' },
];

function createDefaultPanelPermissions() {
  const map = {};
  for (const sec of PANEL_SECTIONS) {
    map[sec.id] = {
      restricted: false,
      viewMinRoleId: '',
      editMinRoleId: '',
      viewRoleIds: [],
      viewUserIds: [],
      editRoleIds: [],
      editUserIds: [],
    };
  }
  return map;
}

const ROLE_FIRE_CADET = '1582520197191835841';
const ROLE_LIEUTENANT = '1582520152946114570';
const ROLE_BATTALION_CHIEF = '1582520147975995563';
const ROLE_FIRE_CHIEF = '1582520140468330536';

export const DEFAULT_COMMAND_PERMISSIONS = {
  // Firefighter Personnel (Fire Cadet & above)
  loa: { minRoleId: ROLE_FIRE_CADET, includeAbove: true, allowEveryone: false },
  'staff-activity': { minRoleId: ROLE_FIRE_CADET, includeAbove: true, allowEveryone: false },
  'staff-info': { minRoleId: ROLE_FIRE_CADET, includeAbove: true, allowEveryone: false },
  history: { minRoleId: ROLE_FIRE_CADET, includeAbove: true, allowEveryone: false },
  'staff-note': { minRoleId: ROLE_FIRE_CADET, includeAbove: true, allowEveryone: false },
  'bot-status': { minRoleId: ROLE_FIRE_CADET, includeAbove: true, allowEveryone: false },

  // Company Officers (Lieutenant & above)
  'ticket-add': { minRoleId: ROLE_LIEUTENANT, includeAbove: true, allowEveryone: false },
  'ticket-remove': { minRoleId: ROLE_LIEUTENANT, includeAbove: true, allowEveryone: false },
  verify: { minRoleId: ROLE_LIEUTENANT, includeAbove: true, allowEveryone: false },
  warn: { minRoleId: ROLE_LIEUTENANT, includeAbove: true, allowEveryone: false },
  warnings: { minRoleId: ROLE_LIEUTENANT, includeAbove: true, allowEveryone: false },
  timeout: { minRoleId: ROLE_LIEUTENANT, includeAbove: true, allowEveryone: false },
  untimeout: { minRoleId: ROLE_LIEUTENANT, includeAbove: true, allowEveryone: false },
  kick: { minRoleId: ROLE_LIEUTENANT, includeAbove: true, allowEveryone: false },
  purge: { minRoleId: ROLE_LIEUTENANT, includeAbove: true, allowEveryone: false },
  slowmode: { minRoleId: ROLE_LIEUTENANT, includeAbove: true, allowEveryone: false },
  lock: { minRoleId: ROLE_LIEUTENANT, includeAbove: true, allowEveryone: false },
  unlock: { minRoleId: ROLE_LIEUTENANT, includeAbove: true, allowEveryone: false },
  modlogs: { minRoleId: ROLE_LIEUTENANT, includeAbove: true, allowEveryone: false },
  case: { minRoleId: ROLE_LIEUTENANT, includeAbove: true, allowEveryone: false },
  poll: { minRoleId: ROLE_LIEUTENANT, includeAbove: true, allowEveryone: false },
  session: { minRoleId: ROLE_LIEUTENANT, includeAbove: true, allowEveryone: false },
  say: { minRoleId: ROLE_LIEUTENANT, includeAbove: true, allowEveryone: false },
  embed: { minRoleId: ROLE_LIEUTENANT, includeAbove: true, allowEveryone: false },

  // Department Command (Battalion Chief & above)
  ban: { minRoleId: ROLE_BATTALION_CHIEF, includeAbove: true, allowEveryone: false },
  unban: { minRoleId: ROLE_BATTALION_CHIEF, includeAbove: true, allowEveryone: false },
  announce: { minRoleId: ROLE_BATTALION_CHIEF, includeAbove: true, allowEveryone: false },
  giveaway: { minRoleId: ROLE_BATTALION_CHIEF, includeAbove: true, allowEveryone: false },
  promote: { minRoleId: ROLE_BATTALION_CHIEF, includeAbove: true, allowEveryone: false },
  demote: { minRoleId: ROLE_BATTALION_CHIEF, includeAbove: true, allowEveryone: false },
  retire: { minRoleId: ROLE_BATTALION_CHIEF, includeAbove: true, allowEveryone: false },
  infract: { minRoleId: ROLE_BATTALION_CHIEF, includeAbove: true, allowEveryone: false },
  'activity-check': { minRoleId: ROLE_BATTALION_CHIEF, includeAbove: true, allowEveryone: false },
  nicknames: { minRoleId: ROLE_BATTALION_CHIEF, includeAbove: true, allowEveryone: false },

  // Senior Command (Fire Chief & above)
  'infract-clear': { minRoleId: ROLE_FIRE_CHIEF, includeAbove: true, allowEveryone: false },
  'staff-remove': { minRoleId: ROLE_FIRE_CHIEF, includeAbove: true, allowEveryone: false },
  'post-panel': { minRoleId: ROLE_FIRE_CHIEF, includeAbove: true, allowEveryone: false },
  blacklist: { minRoleId: ROLE_FIRE_CHIEF, includeAbove: true, allowEveryone: false },
  whitelist: { minRoleId: ROLE_FIRE_CHIEF, includeAbove: true, allowEveryone: false },
  'role-ids': { minRoleId: ROLE_FIRE_CHIEF, includeAbove: true, allowEveryone: false },
  nuke: { minRoleId: ROLE_FIRE_CHIEF, includeAbove: true, allowEveryone: false },
  'server-backup': { minRoleId: ROLE_FIRE_CHIEF, includeAbove: true, allowEveryone: false },
  'index-messages': { minRoleId: ROLE_FIRE_CHIEF, includeAbove: true, allowEveryone: false },
};

export function createDefaultConfig() {
  return {
    guildId: DEFAULT_GUILD_ID,
    devUserId: DEFAULT_DEV_USER_ID,
    adminAccess: {
      allowGuildOwner: false,
      minRoleId: '',
      allowedUserIds: [],
      allowedRoleIds: [],
    },
    botAdmins: {
      minRoleId: '',
      roleIds: [],
      userIds: [],
    },
    panelPermissions: createDefaultPanelPermissions(),
    commandPermissions: { ...DEFAULT_COMMAND_PERMISSIONS },
    maintenance: {
      enabled: false,
      reason: 'Scheduled bot maintenance.',
    },
    settings: {
      serverName: 'South Metro Fire Rescue',
      brandColor: '#00a1d8',
      prefix: '.',
      inviteUrl: '',
      channels: {
        logs: '',
        modLogs: '',
        memberLogs: '',
        messageLogs: '',
        mediaLogs: '',
        dotCommandLogs: '',
        roleLogs: '',
        voiceLogs: '',
        ticketLogs: '',
        roleRequestChannel: '',
        roleRequestLogs: '',
        staffLogs: '',
        promotions: '',
        banAppeals: '',
        loaChannel: '',
        welcome: '',
        goodbye: '',
        verification: '',
        suggestions: '',
        announcements: '',
        sessions: '',
        honeypot: '1582544930335625217',
      },
      roles: {
        staff: '',
        moderator: '',
        verified: '',
        unverified: '',
      },
      welcome: {
        enabled: false,
        title: 'Welcome to South Metro Fire Rescue',
        message: 'Welcome {user} to {server}. Read the rules and verify to get started.',
        goodbyeEnabled: false,
        goodbyeMessage: '{user} has left {server}.',
      },
      verification: {
        enabled: false,
        requireRules: true,
        antiBotChallenge: true,
        rulesText: 'Please follow Discord Terms of Service and all server rules at all times.',
        extraVerifiedRoleIds: [],
      },
      automod: {
        enabled: false,
        action: 'delete_warn',
        timeoutMinutes: 5,
        bypassRoleId: '',
        antiSpam: false,
        antiDuplicate: false,
        spamLimit: 6,
        spamWindowSec: 5,
        antiRaid: false,
        raidThreshold: 8,
        raidWindowSec: 15,
        antiMassMention: false,
        maxMentions: 5,
        antiInvite: false,
        allowInvitesInTickets: true,
        inviteReviewerRoleId: '',
        wordFilter: false,
        filteredWords: [],
        discordAutomodEnabled: true,
        discordRules: DEFAULT_DISCORD_AUTOMOD_RULES.map((r) => ({ ...r, matchKeywords: [...r.matchKeywords] })),
        warnEscalation: { ...DEFAULT_WARN_ESCALATION },
      },
      logging: {
        enabled: true,
        channelId: '',
        ignoredChannelIds: [],
        modules: {
          moderation: { enabled: true, logPunishments: true, logChannelActions: true },
          automod: { enabled: true },
          staff: {
            enabled: true,
            logInfractions: true,
            logInvestigations: true,
            logLoas: true,
            logRosterChanges: true,
            logMedia: true,
          },
          messages: { enabled: true, logEdits: true, logDeletes: true, useAuditLog: true },
          members: { enabled: true, logJoins: true, logLeaves: true, logRoleChanges: true, logNickChanges: true, useAuditLog: true },
          voice: { enabled: true, logJoinLeave: true, logMoves: true, useAuditLog: true },
          tickets: { enabled: true, logTickets: true, logRoleRequests: true, useAuditLog: true },
          server: {
            enabled: true,
            logChannels: true,
            logThreads: true,
            logRoles: true,
            logManualBans: true,
            useAuditLog: true,
          },
          dotCommands: { enabled: true },
        },
      },
      dmNotifications: {
        enabled: true,
        moderation: true,
        automod: true,
        infractions: true,
        infractionApprovals: true,
        suspensions: true,
        loas: true,
        tickets: true,
        roleRequests: true,
        media: true,
      },
      roleRequests: {
        enabled: true,
        cooldownSeconds: 300,
        requestableRoleIds: [],
      },
      tickets: {
        enabled: true,
        categoryId: '',
        transcriptChannelId: '',
        mediaChannelId: '',
        transcriptViewerRoleId: '',
        staffRoleId: '',
        categories: ['General Support', 'Staff Report', 'Ban Appeal'],
        categoryRoles: {},
      },
      staff: {
        hierarchyRoleIds: [],
        inactivityDays: 7,
        inactivityChannelId: '',
        loaRoleId: '1582528749759635597',
        loaApproverMinRoleId: '',
        loaApprovalsChannelId: '',
        activityCheckChannelId: '',
        activityCheckApproverMinRoleId: '',
        retiredRoleId: '1582523214184058903',
      },
      backups: {
        autoDaily: true,
      },
      panels: {
        verification: {
          title: 'Verification',
          description: 'Click the button below to review the rules and verify your account.',
          buttonLabel: 'Verify Account',
          color: '',
          imageUrl: '',
          footerText: '',
        },
        tickets: {
          title: 'Support Tickets',
          description: 'Select a category below to open a private support ticket with staff.',
          buttonLabel: 'Choose a ticket category',
          color: '',
          imageUrl: '',
          footerText: '',
        },
      },
      dotCommands: {
        enabled: true,
        topicTemplate: '{rank} has initiated a topic change. Please move on to a new conversation.',
        topicWithSubjectTemplate: '{rank} has initiated a topic change. New topic: {args}',
        appealTemplate: DEFAULT_DOT_COMMAND_TEMPLATES.appealTemplate,
        fastpassTemplate: DEFAULT_DOT_COMMAND_TEMPLATES.fastpassTemplate,
        fastpassAppTemplate: DEFAULT_DOT_COMMAND_TEMPLATES.fastpassAppTemplate,
        transferTemplate: DEFAULT_DOT_COMMAND_TEMPLATES.transferTemplate,
        transferAppTemplate: DEFAULT_DOT_COMMAND_TEMPLATES.transferAppTemplate,
        builtinPermissions: {},
        custom: [],
      },
      media: {
        enabled: true,
        mediaTeamRoleId: '',
        managementMinRoleId: '',
        approverMinRoleId: '',
        approvalsChannelId: '',
        showcaseChannelId: '',
      },
      infractions: {
        enabled: true,
        channelId: '',
        approvalsChannelId: '',
        approverMinRoleId: '',
        proofExemptMinRoleId: '',
        uiCategoryId: '',
        investigatorRoleId: '',
        removeAboveRoleId: '',
        uiRoleId: '1582527899548917922',
        suspensionRoleId: '1582527737107714069',
        terminationRoleId: '1582527803159744623',
        blacklistRoleId: '1582527842162446396',
        maxWarnings: 3,
        maxStrikes: 3,
        uiTitle: 'Under Investigation',
        uiMessage: 'You have been placed under investigation. Your staff roles have been temporarily removed while this case is reviewed.',
      },
      applications: {
        defaultAgreements: {
          title: 'I agree...',
          includeMathCheck: true,
          autoDenyOnFail: true,
          options: [
            { text: 'that all answers are written in my own words without AI.', mustCheck: true },
            { text: 'that using AI will get me blacklisted.', mustCheck: true },
            { text: 'that I did not read this and my application will be denied.', mustCheck: false },
          ],
        },
      },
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

export function sanitizeIdList(list) {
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

function sanitizeId(value) {
  const cleaned = String(value || '').trim();
  return /^\d{17,22}$/.test(cleaned) ? cleaned : '';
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
        let dirty = false;
        if (state.guildId !== DEFAULT_GUILD_ID) {
          state.guildId = DEFAULT_GUILD_ID;
          dirty = true;
        }
        if (state.settings?.serverName === 'Texas State Roleplay' || state.settings?.serverName === 'Colorado State Roleplay') {
          state.settings.serverName = 'South Metro Fire Rescue';
          dirty = true;
        }
        if (
          state.settings?.welcome?.title === 'Welcome to Texas State Roleplay' ||
          state.settings?.welcome?.title === 'Welcome to Colorado State Roleplay'
        ) {
          state.settings.welcome.title = 'Welcome to South Metro Fire Rescue';
          dirty = true;
        }
        const roleMigrations = [
          ['staff', 'loaRoleId', '1580025927578947736', '1582528749759635597'],
          ['staff', 'retiredRoleId', '1580025927549853791', '1582523214184058903'],
          ['infractions', 'uiRoleId', '1580025927549853794', '1582527899548917922'],
          ['infractions', 'suspensionRoleId', '1580025927549853793', '1582527737107714069'],
          ['infractions', 'terminationRoleId', '1580025927549853795', '1582527803159744623'],
          ['infractions', 'blacklistRoleId', '1580025927578947734', '1582527842162446396'],
        ];
        for (const [sec, key, oldId, newId] of roleMigrations) {
          if (state.settings?.[sec]?.[key] === oldId || !state.settings?.[sec]?.[key]) {
            state.settings[sec][key] = newId;
            dirty = true;
          }
        }
        if (state.settings?.roles?.staff === '1580025927578947738') {
          state.settings.roles.staff = '';
          dirty = true;
        }
        if (!state.settings?.verification?.verifiedRoleId || state.settings.verification.verifiedRoleId === '1580025927377879155') {
          state.settings.verification.verifiedRoleId = '1582523207863377950';
          dirty = true;
        }
        if (!state.settings?.verification?.unverifiedRoleId || state.settings.verification.unverifiedRoleId === '1580025927377879154') {
          state.settings.verification.unverifiedRoleId = '1582528657556119583';
          dirty = true;
        }
        state.commandPermissions = state.commandPermissions || {};
        for (const [cmdName, rule] of Object.entries(DEFAULT_COMMAND_PERMISSIONS)) {
          const cur = state.commandPermissions[cmdName];
          const hasStaleOldRole = cur?.minRoleId && String(cur.minRoleId).startsWith('158002592');
          if (!cur || hasStaleOldRole) {
            state.commandPermissions[cmdName] = { ...rule };
            dirty = true;
          }
        }
        if (!state.settings?.channels?.honeypot) {
          state.settings.channels = { ...(state.settings.channels || {}), honeypot: '1582544930335625217' };
          dirty = true;
        }
        if (!state.settings._smfrChannelsLinked) {
          state.settings.channels = {
            ...(state.settings.channels || {}),
            logs: '1582543553916182609',
            modLogs: '1582543555958677558',
            deletedMediaLogs: '1582543560203309196',
            announcements: '1582543459154395309',
            suggestions: '1582543475356999832',
            promotions: '1582543501659218073',
          };
          state.settings.welcome = { ...(state.settings.welcome || {}), channelId: '1582543448962109562' };
          state.settings.tickets = {
            ...(state.settings.tickets || {}),
            categoryId: '1582543548392284412',
            transcriptChannelId: '1582543561566724358',
            staffRoleId: ROLE_LIEUTENANT,
            transcriptViewerRoleId: ROLE_BATTALION_CHIEF,
          };
          state.settings.staff = {
            ...(state.settings.staff || {}),
            inactivityChannelId: '1582543541664489512',
            loaApproverMinRoleId: ROLE_BATTALION_CHIEF,
            loaApprovalsChannelId: '1582543541664489512',
            activityCheckChannelId: '1582543506834989116',
            activityCheckApproverMinRoleId: ROLE_BATTALION_CHIEF,
          };
          state.settings.media = {
            ...(state.settings.media || {}),
            mediaTeamRoleId: '1582523035699912734',
            managementMinRoleId: ROLE_BATTALION_CHIEF,
            approverMinRoleId: ROLE_BATTALION_CHIEF,
            approvalsChannelId: '1582543541664489512',
            showcaseChannelId: '1582543472127123476',
          };
          state.settings.infractions = {
            ...(state.settings.infractions || {}),
            channelId: '1582543504956071999',
            approvalsChannelId: '1582543541664489512',
            approverMinRoleId: ROLE_BATTALION_CHIEF,
            uiCategoryId: '1582543550032121976',
            investigatorRoleId: '1582520235116859502',
          };
          state.settings.roleRequests = {
            ...(state.settings.roleRequests || {}),
            channelId: '1582543541664489512',
            approverMinRoleId: ROLE_BATTALION_CHIEF,
          };
          state.settings._smfrChannelsLinked = true;
          dirty = true;
        }
        if (dirty) {
          await persist().catch(() => {});
        }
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
    minRoleId: patch.minRoleId !== undefined ? sanitizeId(patch.minRoleId) : state.adminAccess.minRoleId || '',
    allowedUserIds:
      patch.allowedUserIds !== undefined ? sanitizeIdList(patch.allowedUserIds) : state.adminAccess.allowedUserIds,
    allowedRoleIds:
      patch.allowedRoleIds !== undefined ? sanitizeIdList(patch.allowedRoleIds) : state.adminAccess.allowedRoleIds,
  };

  state = { ...state, adminAccess: next };
  await persist();
  logInfo('configStore', 'Updated Admin Panel access rules.');
  return state.adminAccess;
}

export async function updateBotAdmins(patch) {
  const next = {
    minRoleId: patch.minRoleId !== undefined ? sanitizeId(patch.minRoleId) : state.botAdmins.minRoleId || '',
    roleIds: patch.roleIds !== undefined ? sanitizeIdList(patch.roleIds) : state.botAdmins.roleIds,
    userIds: patch.userIds !== undefined ? sanitizeIdList(patch.userIds) : state.botAdmins.userIds,
  };

  state = { ...state, botAdmins: next };
  await persist();
  logInfo('configStore', 'Updated global Bot Admins.');
  return state.botAdmins;
}

export async function updatePanelPermissions(patch) {
  const current = state.panelPermissions || createDefaultPanelPermissions();
  const next = { ...current };

  for (const sec of PANEL_SECTIONS) {
    const incoming = patch?.[sec.id];
    if (!incoming || typeof incoming !== 'object') continue;
    next[sec.id] = {
      restricted: Boolean(incoming.restricted),
      viewMinRoleId: sanitizeId(incoming.viewMinRoleId),
      editMinRoleId: sanitizeId(incoming.editMinRoleId),
      viewRoleIds: sanitizeIdList(incoming.viewRoleIds),
      viewUserIds: sanitizeIdList(incoming.viewUserIds),
      editRoleIds: sanitizeIdList(incoming.editRoleIds),
      editUserIds: sanitizeIdList(incoming.editUserIds),
    };
  }

  state = { ...state, panelPermissions: next };
  await persist();
  logInfo('configStore', 'Updated Admin Panel section permissions.');
  return state.panelPermissions;
}

export async function updateMaintenance(enabled, reason = null) {
  state = {
    ...state,
    maintenance: {
      enabled: Boolean(enabled),
      reason: typeof reason === 'string' && reason.trim() ? reason.trim().slice(0, 200) : state.maintenance.reason,
    },
  };
  await persist();
  logInfo('configStore', `Maintenance mode ${state.maintenance.enabled ? 'enabled' : 'disabled'}.`);
  return state.maintenance;
}

export async function updateCommandPermissions(patch, blockedNames = new Set()) {
  if (!patch || typeof patch !== 'object') return state.commandPermissions;

  const next = { ...state.commandPermissions };
  for (const [cmdName, rule] of Object.entries(patch)) {
    if (blockedNames.has(cmdName)) continue;
    if (!rule || typeof rule !== 'object') continue;
    next[cmdName] = {
      minRoleId: sanitizeId(rule.minRoleId),
      allowEveryone: Boolean(rule.allowEveryone),
      includeAbove: rule.includeAbove !== false,
    };
  }

  state = { ...state, commandPermissions: next };
  await persist();
  logInfo('configStore', 'Updated command permissions.');
  return state.commandPermissions;
}

export async function updateSettings(patch, actorLabel = 'admin') {
  if (!patch || typeof patch !== 'object') return state.settings;

  const sanitized = {};

  if (typeof patch.serverName === 'string') {
    sanitized.serverName = patch.serverName.trim().slice(0, 80) || 'South Metro Fire Rescue';
  }
  if (typeof patch.brandColor === 'string' && /^#[0-9a-fA-F]{6}$/.test(patch.brandColor.trim())) {
    sanitized.brandColor = patch.brandColor.trim();
  }
  if (typeof patch.prefix === 'string') {
    sanitized.prefix = patch.prefix.trim().slice(0, 4) || '.';
  }
  if (typeof patch.inviteUrl === 'string') {
    sanitized.inviteUrl = patch.inviteUrl.trim().slice(0, 200);
  }

  if (patch.channels && typeof patch.channels === 'object') {
    sanitized.channels = {};
    for (const [k, v] of Object.entries(patch.channels)) {
      sanitized.channels[k] = sanitizeId(v);
    }
  }

  if (patch.roles && typeof patch.roles === 'object') {
    sanitized.roles = {};
    for (const [k, v] of Object.entries(patch.roles)) {
      sanitized.roles[k] = sanitizeId(v);
    }
  }

  if (patch.welcome && typeof patch.welcome === 'object') {
    sanitized.welcome = {
      enabled: Boolean(patch.welcome.enabled),
      title: String(patch.welcome.title || 'Welcome to South Metro Fire Rescue').slice(0, 120),
      message: String(patch.welcome.message || '').slice(0, 1500),
      goodbyeEnabled: Boolean(patch.welcome.goodbyeEnabled),
      goodbyeMessage: String(patch.welcome.goodbyeMessage || '').slice(0, 1000),
    };
  }

  if (patch.verification && typeof patch.verification === 'object') {
    sanitized.verification = {
      enabled: Boolean(patch.verification.enabled),
      requireRules: Boolean(patch.verification.requireRules),
      antiBotChallenge: Boolean(patch.verification.antiBotChallenge),
      rulesText: String(patch.verification.rulesText || '').slice(0, 2000),
      extraVerifiedRoleIds: sanitizeIdList(patch.verification.extraVerifiedRoleIds).slice(0, 15),
    };
  }

  if (patch.automod && typeof patch.automod === 'object') {
    const words = Array.isArray(patch.automod.filteredWords)
      ? patch.automod.filteredWords
      : String(patch.automod.filteredWords || '')
          .split(/[\n,]+/)
          .map((w) => w.trim().toLowerCase())
          .filter(Boolean);

    const validActions = new Set(['delete_only', 'delete_warn', 'delete_timeout']);
    const validModes = new Set(['log_only', 'dm_only', 'warn', 'timeout', 'kick', 'ban', 'escalate_medium']);
    const incomingRules = Array.isArray(patch.automod.discordRules) ? patch.automod.discordRules : null;
    const sanitizedDiscordRules = incomingRules
      ? incomingRules.slice(0, 20).map((r, idx) => {
          const fallback = DEFAULT_DISCORD_AUTOMOD_RULES[idx] || {};
          const rawKws = Array.isArray(r?.matchKeywords)
            ? r.matchKeywords
            : String(r?.matchKeywords || '')
                .split(',')
                .map((s) => s.trim())
                .filter(Boolean);
          const parseWordList = (val, maxLen) =>
            (Array.isArray(val) ? val : String(val || '').split(/[\n,]+/))
              .map((s) => String(s || '').trim())
              .filter(Boolean)
              .slice(0, maxLen);
          const parseRegexList = (val) =>
            (Array.isArray(val) ? val : String(val || '').split(/\r?\n/))
              .map((s) => String(s || '').trim())
              .filter(Boolean)
              .slice(0, 10);
          return {
            key: String(r?.key || fallback.key || `rule_${idx + 1}`).trim().slice(0, 48),
            label: String(r?.label || fallback.label || `Rule ${idx + 1}`).trim().slice(0, 80),
            enabled: r?.enabled !== false,
            discordRuleId: sanitizeId(r?.discordRuleId),
            matchKeywords: rawKws.slice(0, 12),
            mode: validModes.has(r?.mode) ? r.mode : fallback.mode || 'log_only',
            timeoutMinutes: Math.min(Math.max(Number(r?.timeoutMinutes) || 60, 1), 40320),
            dmMessage: String(r?.dmMessage ?? fallback.dmMessage ?? '').trim().slice(0, 1000),
            blockedWords: parseWordList(r?.blockedWords ?? fallback.blockedWords, 1000),
            regexPatterns: parseRegexList(r?.regexPatterns ?? fallback.regexPatterns),
            allowedWords: parseWordList(r?.allowedWords ?? fallback.allowedWords, 100),
          };
        })
      : state.settings?.automod?.discordRules || DEFAULT_DISCORD_AUTOMOD_RULES;

    const rawEsc = patch.automod.warnEscalation && typeof patch.automod.warnEscalation === 'object'
      ? patch.automod.warnEscalation
      : state.settings?.automod?.warnEscalation || DEFAULT_WARN_ESCALATION;

    sanitized.automod = {
      enabled: Boolean(patch.automod.enabled),
      action: validActions.has(patch.automod.action) ? patch.automod.action : 'delete_warn',
      timeoutMinutes: Math.min(Math.max(Number(patch.automod.timeoutMinutes) || 5, 1), 1440),
      bypassRoleId: sanitizeId(patch.automod.bypassRoleId),
      antiSpam: Boolean(patch.automod.antiSpam),
      antiDuplicate: Boolean(patch.automod.antiDuplicate),
      spamLimit: Math.min(Math.max(Number(patch.automod.spamLimit) || 6, 3), 25),
      spamWindowSec: Math.min(Math.max(Number(patch.automod.spamWindowSec) || 5, 2), 60),
      antiRaid: Boolean(patch.automod.antiRaid),
      raidThreshold: Math.min(Math.max(Number(patch.automod.raidThreshold) || 8, 3), 50),
      raidWindowSec: Math.min(Math.max(Number(patch.automod.raidWindowSec) || 15, 5), 120),
      antiMassMention: Boolean(patch.automod.antiMassMention),
      maxMentions: Math.min(Math.max(Number(patch.automod.maxMentions) || 5, 2), 30),
      antiInvite: Boolean(patch.automod.antiInvite),
      allowInvitesInTickets: patch.automod.allowInvitesInTickets !== false,
      inviteReviewerRoleId: sanitizeId(patch.automod.inviteReviewerRoleId),
      wordFilter: Boolean(patch.automod.wordFilter),
      filteredWords: Array.from(new Set(words)).slice(0, 200),
      discordAutomodEnabled: patch.automod.discordAutomodEnabled !== false,
      discordRules: sanitizedDiscordRules,
      warnEscalation: {
        enabled: rawEsc.enabled !== false,
        windowDays: Math.min(Math.max(Number(rawEsc.windowDays) || 30, 1), 365),
        noticeAt: Math.min(Math.max(Number(rawEsc.noticeAt) || 2, 1), 20),
        finalWarningAt: Math.min(Math.max(Number(rawEsc.finalWarningAt) || 4, 1), 25),
        banAt: Math.min(Math.max(Number(rawEsc.banAt) || 5, 2), 30),
      },
    };
  }

  if (patch.logging && typeof patch.logging === 'object') {
    const m = patch.logging.modules && typeof patch.logging.modules === 'object' ? patch.logging.modules : {};
    sanitized.logging = {
      enabled: patch.logging.enabled !== false,
      channelId: sanitizeId(patch.logging.channelId),
      ignoredChannelIds: sanitizeIdList(patch.logging.ignoredChannelIds),
      modules: {
        moderation: {
          enabled: m.moderation?.enabled !== false,
          logPunishments: m.moderation?.logPunishments !== false,
          logChannelActions: m.moderation?.logChannelActions !== false,
        },
        automod: { enabled: m.automod?.enabled !== false },
        staff: {
          enabled: m.staff?.enabled !== false,
          logInfractions: m.staff?.logInfractions !== false,
          logInvestigations: m.staff?.logInvestigations !== false,
          logLoas: m.staff?.logLoas !== false,
          logRosterChanges: m.staff?.logRosterChanges !== false,
          logMedia: m.staff?.logMedia !== false,
        },
        messages: {
          enabled: m.messages?.enabled !== false,
          logEdits: m.messages?.logEdits !== false,
          logDeletes: m.messages?.logDeletes !== false,
          useAuditLog: m.messages?.useAuditLog !== false,
        },
        members: {
          enabled: m.members?.enabled !== false,
          logJoins: m.members?.logJoins !== false,
          logLeaves: m.members?.logLeaves !== false,
          logRoleChanges: m.members?.logRoleChanges !== false,
          logNickChanges: m.members?.logNickChanges !== false,
          useAuditLog: m.members?.useAuditLog !== false,
        },
        voice: {
          enabled: m.voice?.enabled !== false,
          logJoinLeave: m.voice?.logJoinLeave !== false,
          logMoves: m.voice?.logMoves !== false,
          useAuditLog: m.voice?.useAuditLog !== false,
        },
        tickets: {
          enabled: m.tickets?.enabled !== false,
          logTickets: m.tickets?.logTickets !== false,
          logRoleRequests: m.tickets?.logRoleRequests !== false,
          useAuditLog: m.tickets?.useAuditLog !== false,
        },
        server: {
          enabled: m.server?.enabled !== false,
          logChannels: m.server?.logChannels !== false,
          logThreads: m.server?.logThreads !== false,
          logRoles: m.server?.logRoles !== false,
          logManualBans: m.server?.logManualBans !== false,
          useAuditLog: m.server?.useAuditLog !== false,
        },
        dotCommands: { enabled: m.dotCommands?.enabled !== false },
      },
    };
  }

  if (patch.roleRequests && typeof patch.roleRequests === 'object') {
    sanitized.roleRequests = {
      enabled: Boolean(patch.roleRequests.enabled),
      cooldownSeconds: Math.min(Math.max(Number(patch.roleRequests.cooldownSeconds) || 300, 10), 86400),
      requestableRoleIds: sanitizeIdList(patch.roleRequests.requestableRoleIds),
    };
  }

  if (patch.tickets && typeof patch.tickets === 'object') {
    const rawCats = Array.isArray(patch.tickets.categories)
      ? patch.tickets.categories
      : String(patch.tickets.categories || '')
          .split(/[\n,]+/)
          .map((c) => c.trim())
          .filter(Boolean);
    const categories = rawCats.length ? rawCats.slice(0, 15) : ['General Support'];
    const categoryRoles = {};
    if (patch.tickets.categoryRoles && typeof patch.tickets.categoryRoles === 'object') {
      for (const cat of categories) {
        const roleId = sanitizeId(patch.tickets.categoryRoles[cat]);
        if (roleId) categoryRoles[cat] = roleId;
      }
    }
    sanitized.tickets = {
      enabled: Boolean(patch.tickets.enabled),
      categoryId: sanitizeId(patch.tickets.categoryId),
      transcriptChannelId: sanitizeId(patch.tickets.transcriptChannelId),
      mediaChannelId: sanitizeId(patch.tickets.mediaChannelId),
      transcriptViewerRoleId: sanitizeId(patch.tickets.transcriptViewerRoleId),
      staffRoleId: sanitizeId(patch.tickets.staffRoleId),
      categories,
      categoryRoles,
    };
  }

  if (patch.staff && typeof patch.staff === 'object') {
    sanitized.staff = {
      hierarchyRoleIds: sanitizeIdList(patch.staff.hierarchyRoleIds),
      inactivityDays: Math.min(Math.max(Number(patch.staff.inactivityDays) || 7, 1), 90),
      inactivityChannelId: sanitizeId(patch.staff.inactivityChannelId),
      loaRoleId: sanitizeId(patch.staff.loaRoleId),
      loaApproverMinRoleId: sanitizeId(patch.staff.loaApproverMinRoleId),
      loaApprovalsChannelId: sanitizeId(patch.staff.loaApprovalsChannelId),
      activityCheckChannelId: sanitizeId(patch.staff.activityCheckChannelId),
      activityCheckApproverMinRoleId: sanitizeId(patch.staff.activityCheckApproverMinRoleId),
      retiredRoleId: sanitizeId(patch.staff.retiredRoleId),
    };
  }

  if (patch.backups && typeof patch.backups === 'object') {
    sanitized.backups = {
      autoDaily: Boolean(patch.backups.autoDaily),
    };
  }

  if (patch.panels && typeof patch.panels === 'object') {
    sanitized.panels = {};
    for (const [key, rawPanel] of Object.entries(patch.panels)) {
      if (!/^[a-z0-9_-]{1,32}$/i.test(key) || !rawPanel || typeof rawPanel !== 'object') continue;
      const colorRaw = String(rawPanel.color || '').trim();
      const imgRaw = String(rawPanel.imageUrl || '').trim();
      sanitized.panels[key] = {
        title: String(rawPanel.title || '').trim().slice(0, 256),
        description: String(rawPanel.description || '').trim().slice(0, 4000),
        buttonLabel: String(rawPanel.buttonLabel || '').trim().slice(0, 80),
        color: /^#[0-9a-fA-F]{6}$/.test(colorRaw) ? colorRaw : '',
        imageUrl: /^https?:\/\/.+/i.test(imgRaw) ? imgRaw.slice(0, 500) : '',
        footerText: String(rawPanel.footerText || '').trim().slice(0, 256),
      };
    }
  }

  if (patch.dotCommands && typeof patch.dotCommands === 'object') {
    const rawCustom = Array.isArray(patch.dotCommands.custom) ? patch.dotCommands.custom : [];
    const custom = [];
    const seen = new Set();
    for (const item of rawCustom) {
      const name = String(item?.name || '').trim().replace(/^\./, '').toLowerCase();
      const response = String(item?.response || '').trim().slice(0, 1800);
      if (!/^[a-z0-9_-]{1,32}$/.test(name) || !response || seen.has(name)) continue;
      seen.add(name);
      custom.push({
        name,
        response,
        minRoleId: sanitizeId(item?.minRoleId),
      });
    }
    const rawBuiltinPerms =
      patch.dotCommands.builtinPermissions && typeof patch.dotCommands.builtinPermissions === 'object'
        ? patch.dotCommands.builtinPermissions
        : {};
    const builtinPermissions = {};
    for (const [k, v] of Object.entries(rawBuiltinPerms)) {
      const cmdKey = String(k || '').trim().toLowerCase().replace(/^\.+/, '').slice(0, 32);
      const roleId = sanitizeId(v);
      if (cmdKey && /^[a-z0-9_-]+$/.test(cmdKey) && roleId) {
        builtinPermissions[cmdKey] = roleId;
      }
    }
    sanitized.dotCommands = {
      enabled: Boolean(patch.dotCommands.enabled),
      topicTemplate:
        String(patch.dotCommands.topicTemplate || '').trim().slice(0, 500) ||
        '{rank} has initiated a topic change. Please move on to a new conversation.',
      topicWithSubjectTemplate:
        String(patch.dotCommands.topicWithSubjectTemplate || '').trim().slice(0, 500) ||
        '{rank} has initiated a topic change. New topic: {args}',
      appealTemplate:
        String(patch.dotCommands.appealTemplate || '').trim().slice(0, 1900) ||
        DEFAULT_DOT_COMMAND_TEMPLATES.appealTemplate,
      fastpassTemplate:
        String(patch.dotCommands.fastpassTemplate || '').trim().slice(0, 1900) ||
        DEFAULT_DOT_COMMAND_TEMPLATES.fastpassTemplate,
      fastpassAppTemplate:
        String(patch.dotCommands.fastpassAppTemplate || '').trim().slice(0, 1900) ||
        DEFAULT_DOT_COMMAND_TEMPLATES.fastpassAppTemplate,
      transferTemplate:
        String(patch.dotCommands.transferTemplate || '').trim().slice(0, 1900) ||
        DEFAULT_DOT_COMMAND_TEMPLATES.transferTemplate,
      transferAppTemplate:
        String(patch.dotCommands.transferAppTemplate || '').trim().slice(0, 1900) ||
        DEFAULT_DOT_COMMAND_TEMPLATES.transferAppTemplate,
      builtinPermissions,
      custom: custom.slice(0, 50),
    };
  }

  if (patch.media && typeof patch.media === 'object') {
    sanitized.media = {
      enabled: Boolean(patch.media.enabled),
      mediaTeamRoleId: sanitizeId(patch.media.mediaTeamRoleId),
      managementMinRoleId: sanitizeId(patch.media.managementMinRoleId),
      approverMinRoleId: sanitizeId(patch.media.approverMinRoleId),
      approvalsChannelId: sanitizeId(patch.media.approvalsChannelId),
      showcaseChannelId: sanitizeId(patch.media.showcaseChannelId),
    };
  }

  if (patch.dmNotifications && typeof patch.dmNotifications === 'object') {
    const d = patch.dmNotifications;
    sanitized.dmNotifications = {
      enabled: d.enabled !== false,
      moderation: d.moderation !== false,
      automod: d.automod !== false,
      infractions: d.infractions !== false,
      infractionApprovals: d.infractionApprovals !== false,
      suspensions: d.suspensions !== false,
      loas: d.loas !== false,
      tickets: d.tickets !== false,
      roleRequests: d.roleRequests !== false,
      media: d.media !== false,
    };
  }

  if (patch.infractions && typeof patch.infractions === 'object') {
    sanitized.infractions = {
      enabled: Boolean(patch.infractions.enabled),
      channelId: sanitizeId(patch.infractions.channelId),
      approvalsChannelId: sanitizeId(patch.infractions.approvalsChannelId),
      approverMinRoleId: sanitizeId(patch.infractions.approverMinRoleId),
      proofExemptMinRoleId: sanitizeId(patch.infractions.proofExemptMinRoleId),
      uiCategoryId: sanitizeId(patch.infractions.uiCategoryId),
      investigatorRoleId: sanitizeId(patch.infractions.investigatorRoleId),
      removeAboveRoleId: sanitizeId(patch.infractions.removeAboveRoleId),
      uiRoleId: sanitizeId(patch.infractions.uiRoleId),
      suspensionRoleId: sanitizeId(patch.infractions.suspensionRoleId),
      terminationRoleId: sanitizeId(patch.infractions.terminationRoleId),
      blacklistRoleId: sanitizeId(patch.infractions.blacklistRoleId),
      maxWarnings: Math.min(Math.max(Number(patch.infractions.maxWarnings) || 3, 1), 10),
      maxStrikes: Math.min(Math.max(Number(patch.infractions.maxStrikes) || 3, 1), 10),
      uiTitle: String(patch.infractions.uiTitle || 'Under Investigation').trim().slice(0, 120),
      uiMessage: String(patch.infractions.uiMessage || '').trim().slice(0, 1500),
    };
  }

  if (patch.applications && typeof patch.applications === 'object') {
    const da = patch.applications.defaultAgreements || {};
    sanitized.applications = {
      defaultAgreements: {
        title: String(da.title || 'I agree...').trim().slice(0, 120) || 'I agree...',
        includeMathCheck: Boolean(da.includeMathCheck),
        autoDenyOnFail: da.autoDenyOnFail !== false,
        options: (Array.isArray(da.options) ? da.options : [])
          .map((o) => ({ text: String(o?.text || '').trim().slice(0, 260), mustCheck: o?.mustCheck !== false }))
          .filter((o) => o.text)
          .slice(0, 25),
      },
    };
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
