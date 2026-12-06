import { ChannelType } from 'discord.js';
import { getConfig, getDevUserId, getGuildId, PANEL_SECTIONS } from '../configStore.js';
import { hasRoleOrAbove } from '../utils/permissions.js';

export function getTargetGuild(client) {
  if (!client?.isReady()) return null;
  return client.guilds.cache.get(getGuildId()) || null;
}

export function getGuildSnapshot(client) {
  const guild = getTargetGuild(client);
  if (!guild) {
    return {
      connected: false,
      guildId: getGuildId(),
      name: null,
      iconUrl: null,
      ownerId: null,
      memberCount: 0,
      roles: [],
      channels: [],
      forums: [],
      categories: [],
    };
  }

  const roles = guild.roles.cache
    .filter((r) => r.id !== guild.id && !r.managed)
    .sort((a, b) => b.position - a.position)
    .map((r) => ({
      id: r.id,
      name: r.name,
      color: r.hexColor,
      position: r.position,
    }));

  const channels = guild.channels.cache
    .filter((c) => c.type === ChannelType.GuildText || c.type === ChannelType.GuildAnnouncement)
    .sort((a, b) => a.rawPosition - b.rawPosition)
    .map((c) => ({
      id: c.id,
      name: c.name,
      parentId: c.parentId,
      type: c.type === ChannelType.GuildAnnouncement ? 'announcement' : 'text',
    }));

  const forums = guild.channels.cache
    .filter((c) => c.type === ChannelType.GuildForum)
    .sort((a, b) => a.rawPosition - b.rawPosition)
    .map((c) => ({
      id: c.id,
      name: c.name,
      parentId: c.parentId,
      type: 'forum',
    }));

  const categories = guild.channels.cache
    .filter((c) => c.type === ChannelType.GuildCategory)
    .sort((a, b) => a.rawPosition - b.rawPosition)
    .map((c) => ({
      id: c.id,
      name: c.name,
    }));

  return {
    connected: true,
    guildId: guild.id,
    name: guild.name,
    iconUrl: guild.iconURL({ size: 128 }),
    ownerId: guild.ownerId,
    memberCount: guild.memberCount,
    roles,
    channels,
    forums,
    categories,
  };
}

export async function isConfiguredBotAdmin(client, userId) {
  if (!userId) return false;
  if (userId === getDevUserId()) return true;
  const config = getConfig();
  const botAdmins = config.botAdmins || { roleIds: [], userIds: [] };
  if (Array.isArray(botAdmins.userIds) && botAdmins.userIds.includes(userId)) return true;

  const guild = getTargetGuild(client);
  if (!guild) return false;
  let member = guild.members.cache.get(userId);
  if (!member) member = await guild.members.fetch(userId).catch(() => null);
  if (!member) return false;
  if (botAdmins.minRoleId && hasRoleOrAbove(member, botAdmins.minRoleId)) return true;
  if (Array.isArray(botAdmins.roleIds) && botAdmins.roleIds.some((rId) => member.roles.cache.has(rId))) return true;
  return false;
}

export async function evaluateAdminAccess(client, userId) {
  if (!userId) {
    return { allowed: false, reason: 'Not signed in.' };
  }

  if (userId === getDevUserId()) {
    return { allowed: true, reason: 'Bot Developer' };
  }

  if (await isConfiguredBotAdmin(client, userId)) {
    return { allowed: true, reason: 'Bot Admin' };
  }

  const config = getConfig();
  const access = config.adminAccess || {};

  if (Array.isArray(access.allowedUserIds) && access.allowedUserIds.includes(userId)) {
    return { allowed: true, reason: 'Allowed Admin User' };
  }

  const guild = getTargetGuild(client);
  if (!guild) {
    return {
      allowed: false,
      reason: 'Bot is currently offline or not connected to the target server.',
    };
  }

  if (access.allowGuildOwner && guild.ownerId === userId) {
    return { allowed: true, reason: 'Server Owner' };
  }

  const needsMemberCheck =
    Boolean(access.minRoleId) || (Array.isArray(access.allowedRoleIds) && access.allowedRoleIds.length > 0);
  if (needsMemberCheck) {
    let member = guild.members.cache.get(userId);
    if (!member) {
      member = await guild.members.fetch(userId).catch(() => null);
    }
    if (member) {
      if (access.minRoleId && hasRoleOrAbove(member, access.minRoleId)) {
        const minRole = guild.roles.cache.get(access.minRoleId);
        return {
          allowed: true,
          reason: minRole ? `${minRole.name} & Above` : 'Allowed Admin Role',
        };
      }
      const matchedRoleId = (access.allowedRoleIds || []).find((roleId) => member.roles.cache.has(roleId));
      if (matchedRoleId) {
        const role = guild.roles.cache.get(matchedRoleId);
        return {
          allowed: true,
          reason: role ? `Role: ${role.name}` : 'Allowed Admin Role',
        };
      }
    }
  }

  return {
    allowed: false,
    reason: 'Your Discord account does not have an authorized admin role or allowlist entry.',
  };
}

function isRoleConfiguredBotAdmin(guild, role) {
  if (!guild || !role) return false;
  const botAdmins = getConfig().botAdmins || { roleIds: [], userIds: [] };
  if (botAdmins.minRoleId) {
    const minRole = guild.roles.cache.get(botAdmins.minRoleId);
    if (minRole && role.position >= minRole.position) return true;
  }
  if (Array.isArray(botAdmins.roleIds) && botAdmins.roleIds.includes(role.id)) return true;
  return false;
}

export function evaluateAdminAccessForRole(client, roleId) {
  const guild = getTargetGuild(client);
  if (!guild) {
    return { allowed: false, reason: 'Bot is currently offline or not connected to the target server.', roleName: null };
  }
  const role = guild.roles.cache.get(roleId);
  if (!role) {
    return { allowed: false, reason: 'Selected role was not found in this server.', roleName: null };
  }

  if (isRoleConfiguredBotAdmin(guild, role)) {
    return { allowed: true, reason: 'Bot Admin Role', roleName: role.name };
  }

  const config = getConfig();
  const access = config.adminAccess || {};

  if (access.minRoleId) {
    const minRole = guild.roles.cache.get(access.minRoleId);
    if (minRole && role.position >= minRole.position) {
      return {
        allowed: true,
        reason: `${minRole.name} & Above`,
        roleName: role.name,
      };
    }
  }

  if (Array.isArray(access.allowedRoleIds) && access.allowedRoleIds.includes(roleId)) {
    return {
      allowed: true,
      reason: `Allowed Role: ${role.name}`,
      roleName: role.name,
    };
  }

  return {
    allowed: false,
    reason: 'This role does not have an authorized admin role or minimum rank for the Admin Panel.',
    roleName: role.name,
  };
}

export function evaluatePanelSectionPermissionsForRole(client, roleId) {
  const result = {};
  const config = getConfig();
  const guild = getTargetGuild(client);
  const role = guild?.roles?.cache?.get(roleId) || null;

  if (isRoleConfiguredBotAdmin(guild, role)) {
    for (const sec of PANEL_SECTIONS) {
      result[sec.id] = { view: true, edit: true };
    }
    return result;
  }

  const permsMap = config.panelPermissions || {};

  const meetsMinRole = (minRoleId) => {
    if (!role || !minRoleId || !guild) return false;
    const minRole = guild.roles.cache.get(minRoleId);
    return Boolean(minRole && role.position >= minRole.position);
  };

  for (const sec of PANEL_SECTIONS) {
    const rule = permsMap[sec.id];
    if (!rule || !rule.restricted) {
      result[sec.id] = { view: true, edit: true };
      continue;
    }

    const canEdit =
      meetsMinRole(rule.editMinRoleId) ||
      Boolean(role && (rule.editRoleIds || []).includes(role.id));

    const canView =
      canEdit ||
      meetsMinRole(rule.viewMinRoleId) ||
      Boolean(role && (rule.viewRoleIds || []).includes(role.id));

    result[sec.id] = { view: canView, edit: canEdit };
  }

  return result;
}

export function evaluateTranscriptAccessForRole(client, roleId) {
  const guild = getTargetGuild(client);
  if (!guild) return { allowed: false, reason: 'Bot is currently offline.' };
  const role = guild.roles.cache.get(roleId);
  if (!role) return { allowed: false, reason: 'Selected role not found.' };
  if (isRoleConfiguredBotAdmin(guild, role)) return { allowed: true, reason: 'Bot Admin Role' };

  const config = getConfig();
  const viewerRoleId = config.settings?.tickets?.transcriptViewerRoleId || '';
  if (viewerRoleId) {
    const viewerRole = guild.roles.cache.get(viewerRoleId);
    if (viewerRole && role.position >= viewerRole.position) {
      return { allowed: true, reason: `${viewerRole.name} & Above` };
    }
  }

  const adminAccess = evaluateAdminAccessForRole(client, roleId);
  if (adminAccess.allowed) {
    const perms = evaluatePanelSectionPermissionsForRole(client, roleId);
    if (perms.transcripts?.view !== false) {
      return { allowed: true, reason: adminAccess.reason };
    }
  }

  return { allowed: false, reason: 'This role does not have permission to view ticket transcripts.' };
}

export async function evaluatePanelSectionPermissions(client, userId) {
  const result = {};
  const config = getConfig();
  const guild = getTargetGuild(client);

  if (await isConfiguredBotAdmin(client, userId)) {
    for (const sec of PANEL_SECTIONS) {
      result[sec.id] = { view: true, edit: true };
    }
    return result;
  }

  let member = guild?.members?.cache?.get(userId) || null;
  if (!member && guild) {
    member = await guild.members.fetch(userId).catch(() => null);
  }

  const permsMap = config.panelPermissions || {};
  for (const sec of PANEL_SECTIONS) {
    const rule = permsMap[sec.id];
    if (!rule || !rule.restricted) {
      result[sec.id] = { view: true, edit: true };
      continue;
    }

    const canEdit =
      (rule.editUserIds || []).includes(userId) ||
      Boolean(member && rule.editMinRoleId && hasRoleOrAbove(member, rule.editMinRoleId)) ||
      Boolean(member && (rule.editRoleIds || []).some((rId) => member.roles.cache.has(rId)));

    const canView =
      canEdit ||
      (rule.viewUserIds || []).includes(userId) ||
      Boolean(member && rule.viewMinRoleId && hasRoleOrAbove(member, rule.viewMinRoleId)) ||
      Boolean(member && (rule.viewRoleIds || []).some((rId) => member.roles.cache.has(rId)));

    result[sec.id] = { view: canView, edit: canEdit };
  }

  return result;
}

export async function evaluateTranscriptAccess(client, userId) {
  if (!userId) return { allowed: false, reason: 'Not signed in.' };
  if (userId === getDevUserId()) return { allowed: true, reason: 'Bot Developer' };
  if (await isConfiguredBotAdmin(client, userId)) return { allowed: true, reason: 'Bot Admin' };

  const config = getConfig();
  const guild = getTargetGuild(client);

  const viewerRoleId = config.settings?.tickets?.transcriptViewerRoleId || '';
  if (viewerRoleId && guild) {
    let member = guild.members.cache.get(userId);
    if (!member) member = await guild.members.fetch(userId).catch(() => null);
    if (member && hasRoleOrAbove(member, viewerRoleId)) {
      const role = guild.roles.cache.get(viewerRoleId);
      return { allowed: true, reason: role ? `${role.name} & Above` : 'Transcript Viewer' };
    }
  }

  const adminAccess = await evaluateAdminAccess(client, userId);
  if (adminAccess.allowed) {
    const perms = await evaluatePanelSectionPermissions(client, userId);
    if (perms.transcripts?.view !== false) {
      return { allowed: true, reason: adminAccess.reason };
    }
  }

  return {
    allowed: false,
    reason: 'You do not have permission to view ticket transcripts.',
  };
}
