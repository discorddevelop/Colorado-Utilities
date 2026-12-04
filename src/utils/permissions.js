import { PermissionFlagsBits } from 'discord.js';
import { getConfig, getDevUserId } from '../configStore.js';
import { isDatabaseConnected, query } from '../db.js';

export function isDeveloper(userId) {
  return String(userId || '') === getDevUserId();
}

export function isBotAdmin(member, guild = null) {
  if (!member) return false;
  const userId = typeof member === 'string' ? member : member.id;
  if (isDeveloper(userId)) return true;

  const targetGuild = guild || member.guild || null;
  if (targetGuild && targetGuild.ownerId === userId) return true;

  const config = getConfig();
  const botAdmins = config.botAdmins || { roleIds: [], userIds: [] };
  if (botAdmins.userIds.includes(userId)) return true;

  if (typeof member !== 'string' && member.permissions?.has(PermissionFlagsBits.Administrator)) {
    return true;
  }

  if (typeof member !== 'string' && member.roles?.cache) {
    if (botAdmins.minRoleId && hasRoleOrAbove(member, botAdmins.minRoleId)) {
      return true;
    }
    if ((botAdmins.roleIds || []).some((roleId) => member.roles.cache.has(roleId))) {
      return true;
    }
  }

  return false;
}

export async function isBlacklisted(userId) {
  if (isDeveloper(userId)) return null;
  if (!isDatabaseConnected()) return null;
  try {
    const res = await query('SELECT reason FROM blacklist WHERE user_id = $1', [userId]);
    return res.rows[0] || null;
  } catch {
    return null;
  }
}

export function hasRoleOrAbove(member, minRoleId) {
  if (!member || !minRoleId || !member.guild) return false;
  const minRole = member.guild.roles.cache.get(minRoleId);
  if (!minRole) return false;
  if (member.roles.cache.has(minRoleId)) return true;
  return member.roles.highest.position >= minRole.position;
}

export async function checkCommandAccess(interaction, command) {
  const userId = interaction.user?.id;
  const member = interaction.member;
  const guild = interaction.guild;

  if (command.devOnly) {
    if (isDeveloper(userId)) return { allowed: true };
    return { allowed: false, reason: 'This command is restricted to the bot developer.' };
  }

  const config = getConfig();
  const botAdmin = isBotAdmin(member || userId, guild);

  if (config.maintenance?.enabled && !botAdmin) {
    return {
      allowed: false,
      reason: `Bot is currently in maintenance mode: ${config.maintenance.reason || 'Please try again later.'}`,
    };
  }

  if (!botAdmin) {
    const bl = await isBlacklisted(userId);
    if (bl) {
      return {
        allowed: false,
        reason: `You are blacklisted from using this bot. Reason: ${bl.reason}`,
      };
    }
  }

  if (botAdmin) {
    return { allowed: true };
  }

  const cmdName = command.data?.name;
  const customRule = config.commandPermissions?.[cmdName];

  if (customRule) {
    if (customRule.allowEveryone) return { allowed: true };
    if (customRule.minRoleId) {
      if (hasRoleOrAbove(member, customRule.minRoleId)) {
        return { allowed: true };
      }
      const minRole = guild?.roles?.cache?.get(customRule.minRoleId);
      return {
        allowed: false,
        reason: minRole
          ? `Requires role ${minRole.name} or higher to run /${cmdName}.`
          : `You do not have permission to run /${cmdName}.`,
      };
    }
  }

  const defaultAccess = command.defaultAccess || 'everyone';
  if (defaultAccess === 'everyone') return { allowed: true };

  if (defaultAccess === 'staff') {
    const staffRoleId = config.settings?.roles?.staff;
    if (staffRoleId && hasRoleOrAbove(member, staffRoleId)) return { allowed: true };
    if (member?.permissions?.has(PermissionFlagsBits.ManageMessages)) return { allowed: true };
    return { allowed: false, reason: 'This command requires Staff permissions.' };
  }

  if (defaultAccess === 'mod') {
    const modRoleId = config.settings?.roles?.moderator;
    if (modRoleId && hasRoleOrAbove(member, modRoleId)) return { allowed: true };
    if (
      member?.permissions?.has(PermissionFlagsBits.ModerateMembers) ||
      member?.permissions?.has(PermissionFlagsBits.KickMembers) ||
      member?.permissions?.has(PermissionFlagsBits.BanMembers)
    ) {
      return { allowed: true };
    }
    return { allowed: false, reason: 'This command requires Moderator permissions.' };
  }

  if (defaultAccess === 'admin') {
    return { allowed: false, reason: 'This command requires Server Owner or Bot Admin permissions.' };
  }

  return { allowed: true };
}
