import { EmbedBuilder, PermissionFlagsBits } from 'discord.js';
import { getConfig, getGuildId } from '../configStore.js';

export function getBrandColorInt() {
  const hex = getConfig().settings?.brandColor || '#00a1d8';
  return parseInt(hex.replace('#', ''), 16) || 0x00a1d8;
}

export function shouldUseAuditLog(moduleKey) {
  const logging = getConfig().settings?.logging || {};
  if (logging.enabled === false) return false;
  const mod = logging.modules?.[moduleKey];
  if (!mod) return true;
  if (mod.enabled === false) return false;
  return mod.useAuditLog !== false;
}

export async function fetchRecentAuditExecutor(
  guild,
  auditLogType,
  { targetId = null, channelId = null, maxAgeMs = 8000, delayMs = 350 } = {}
) {
  try {
    if (!guild || !guild.members?.me?.permissions?.has(PermissionFlagsBits.ViewAuditLog)) return null;
    if (delayMs > 0) {
      await new Promise((r) => setTimeout(r, delayMs));
    }
    const logs = await guild.fetchAuditLogs({ type: auditLogType, limit: 6 }).catch(() => null);
    if (!logs?.entries?.size) return null;

    const now = Date.now();
    for (const entry of logs.entries.values()) {
      if (now - entry.createdTimestamp > maxAgeMs) continue;
      if (targetId && entry.target?.id && entry.target.id !== targetId) continue;
      if (channelId && entry.extra?.channel?.id && entry.extra.channel.id !== channelId) continue;
      if (entry.executor) {
        return {
          executor: entry.executor,
          reason: entry.reason || null,
        };
      }
    }
  } catch {
    // Non-fatal: audit log lookup should never block event logging.
  }
  return null;
}

const MODULE_LABELS = {
  moderation: 'Moderation',
  automod: 'Automod',
  staff: 'Staff & Infractions',
  messages: 'Messages',
  members: 'Members',
  voice: 'Voice',
  tickets: 'Tickets & Roles',
  server: 'Server & Channels',
  dotCommands: 'Dot Commands',
};

function resolveLogDecision(channelKey, title, subType, logging) {
  const m = logging?.modules || {};
  const t = String(title || '').toLowerCase();
  const st = String(subType || '').toLowerCase();

  if (channelKey === 'modLogs') {
    if (m.moderation?.enabled === false) return { allowed: false, module: 'moderation' };
    if (
      st === 'channel' ||
      t.includes('lock') ||
      t.includes('unlock') ||
      t.includes('purge') ||
      t.includes('nuke') ||
      t.includes('slowmode')
    ) {
      return { allowed: m.moderation?.logChannelActions !== false, module: 'moderation' };
    }
    return { allowed: m.moderation?.logPunishments !== false, module: 'moderation' };
  }
  if (channelKey === 'automodLogs') {
    return { allowed: m.automod?.enabled !== false, module: 'automod' };
  }
  if (channelKey === 'staffLogs') {
    if (m.staff?.enabled === false) return { allowed: false, module: 'staff' };
    if (st === 'infraction' || t.includes('infraction')) {
      return { allowed: m.staff?.logInfractions !== false, module: 'staff' };
    }
    if (st === 'investigation' || t.includes('investigation') || t.includes('suspension')) {
      return { allowed: m.staff?.logInvestigations !== false, module: 'staff' };
    }
    if (st === 'loa' || t.includes('loa')) {
      return { allowed: m.staff?.logLoas !== false, module: 'staff' };
    }
    if (st === 'media' || t.includes('media') || t.includes('showcase')) {
      return { allowed: m.staff?.logMedia !== false, module: 'staff' };
    }
    if (
      st === 'roster' ||
      t.includes('promotion') ||
      t.includes('demotion') ||
      t.includes('staff removed') ||
      t.includes('inactivity')
    ) {
      return { allowed: m.staff?.logRosterChanges !== false, module: 'staff' };
    }
    return { allowed: true, module: 'staff' };
  }
  if (channelKey === 'dotCommandLogs') {
    return { allowed: m.dotCommands?.enabled !== false, module: 'dotCommands' };
  }
  if (channelKey === 'ticketLogs') {
    const allowed = m.tickets?.enabled !== false && m.tickets?.logTickets !== false;
    return { allowed, module: 'tickets' };
  }
  if (channelKey === 'roleRequestLogs') {
    const allowed = m.tickets?.enabled !== false && m.tickets?.logRoleRequests !== false;
    return { allowed, module: 'tickets' };
  }
  if (channelKey === 'messageLogs' || channelKey === 'mediaLogs') {
    if (m.messages?.enabled === false) return { allowed: false, module: 'messages' };
    if (channelKey === 'mediaLogs') {
      return { allowed: m.messages?.logDeletes !== false, module: 'messages' };
    }
    if (st === 'edit' || t.includes('edited')) {
      return { allowed: m.messages?.logEdits !== false, module: 'messages' };
    }
    if (st === 'delete' || t.includes('deleted')) {
      return { allowed: m.messages?.logDeletes !== false, module: 'messages' };
    }
    return { allowed: true, module: 'messages' };
  }
  if (channelKey === 'memberLogs' || channelKey === 'roleLogs') {
    if (m.members?.enabled === false) return { allowed: false, module: 'members' };
    if (channelKey === 'roleLogs' || st === 'role' || t.includes('role')) {
      return { allowed: m.members?.logRoleChanges !== false, module: 'members' };
    }
    if (st === 'nick' || t.includes('nickname')) {
      return { allowed: m.members?.logNickChanges !== false, module: 'members' };
    }
    if (st === 'join' || t.includes('joined')) {
      return { allowed: m.members?.logJoins !== false, module: 'members' };
    }
    if (st === 'leave' || t.includes('left')) {
      return { allowed: m.members?.logLeaves !== false, module: 'members' };
    }
    return { allowed: true, module: 'members' };
  }
  if (channelKey === 'voiceLogs') {
    if (m.voice?.enabled === false) return { allowed: false, module: 'voice' };
    if (st === 'move' || t.includes('moved')) {
      return { allowed: m.voice?.logMoves !== false, module: 'voice' };
    }
    return { allowed: m.voice?.logJoinLeave !== false, module: 'voice' };
  }
  if (channelKey === 'serverLogs') {
    if (m.server?.enabled === false) return { allowed: false, module: 'server' };
    if (st === 'thread' || t.includes('thread') || t.includes('forum post')) {
      return { allowed: m.server?.logThreads !== false, module: 'server' };
    }
    if (st === 'channel' || t.includes('channel')) {
      return { allowed: m.server?.logChannels !== false, module: 'server' };
    }
    if (st === 'role' || t.includes('role')) {
      return { allowed: m.server?.logRoles !== false, module: 'server' };
    }
    if (st === 'ban' || t.includes('ban')) {
      return { allowed: m.server?.logManualBans !== false, module: 'server' };
    }
    return { allowed: true, module: 'server' };
  }

  return { allowed: true, module: 'moderation' };
}

export function isIgnoredLogSourceChannel(channelId) {
  if (!channelId) return false;
  const config = getConfig();
  const logging = config.settings?.logging || {};
  const ch = config.settings?.channels || {};
  const masterId = logging.channelId || ch.logs;
  if (masterId && channelId === masterId) return true;
  if (ch.mediaLogs && channelId === ch.mediaLogs) return true;
  if (Array.isArray(logging.ignoredChannelIds) && logging.ignoredChannelIds.includes(channelId)) return true;
  return false;
}

export async function sendAuditLog(
  client,
  channelKey,
  { title, description, fields = [], color = null, footer = null, subType = null, sourceChannelId = null, files = [], imageUrl = null }
) {
  try {
    const config = getConfig();
    const logging = config.settings?.logging || {};
    if (logging.enabled === false) return;

    if (sourceChannelId && isIgnoredLogSourceChannel(sourceChannelId)) return;

    const decision = resolveLogDecision(channelKey, title, subType, logging);
    if (!decision.allowed) return;

    const channels = config.settings?.channels || {};
    const channelId =
      channelKey === 'mediaLogs'
        ? channels.mediaLogs || logging.channelId || channels.logs
        : logging.channelId || channels.logs || channels[channelKey];
    if (!channelId) return;

    const guild = client.guilds.cache.get(getGuildId());
    if (!guild) return;

    const channel = guild.channels.cache.get(channelId) || (await guild.channels.fetch(channelId).catch(() => null));
    if (!channel || !channel.isTextBased()) return;

    const moduleLabel = MODULE_LABELS[decision.module] || 'Audit Log';
    const embed = new EmbedBuilder()
      .setTitle(title)
      .setColor(color ?? getBrandColorInt())
      .setFooter({ text: footer || `Logging | ${moduleLabel}` })
      .setTimestamp();

    if (description) embed.setDescription(description);
    if (fields.length) embed.addFields(fields);
    if (imageUrl) embed.setImage(imageUrl);

    const payload = { embeds: [embed] };
    if (Array.isArray(files) && files.length) {
      payload.files = files;
    }

    await channel.send(payload);
  } catch {
    // Non-fatal: audit log failures should never interrupt primary actions.
  }
}
