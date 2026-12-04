import { PermissionFlagsBits } from 'discord.js';
import { getConfig } from '../configStore.js';
import { sendAuditLog } from './auditLog.js';
import { recordCommandLog } from './commandLogger.js';
import { hasRoleOrAbove, isBotAdmin } from './permissions.js';

const suppressedDeleteIds = new Set();

export function markSuppressedDelete(messageId) {
  if (!messageId) return;
  suppressedDeleteIds.add(messageId);
  setTimeout(() => suppressedDeleteIds.delete(messageId), 15_000);
}

const BUILTIN_DOT_COMMANDS = new Set(['topic', 'purge', 'lock', 'unlock', 'slowmode', 'say', 'dotcommands']);

export function isSuppressedDelete(messageId) {
  return suppressedDeleteIds.has(messageId);
}

export function isDotCommandContent(content) {
  if (!content || typeof content !== 'string') return false;
  const config = getConfig();
  const prefix = config.settings?.prefix || '.';
  if (!content.startsWith(prefix)) return false;
  const body = content.slice(prefix.length).trim();
  if (!body) return false;
  const cmdName = body.split(/\s+/)[0].toLowerCase();
  if (BUILTIN_DOT_COMMANDS.has(cmdName)) return true;
  const customList = Array.isArray(config.settings?.dotCommands?.custom) ? config.settings.dotCommands.custom : [];
  return customList.some((c) => c.name?.toLowerCase() === cmdName);
}

export function resolveMemberRank(member, guild) {
  if (!member) return 'Staff';
  if (guild && guild.ownerId === member.id) return 'Owner';

  const config = getConfig();
  const hierarchyIds = config.settings?.staff?.hierarchyRoleIds || [];
  if (hierarchyIds.length) {
    const matched = member.roles.cache
      .filter((r) => hierarchyIds.includes(r.id))
      .sort((a, b) => b.position - a.position)
      .first();
    if (matched) return matched.name;
  }

  const highest = member.roles.highest;
  if (highest && highest.id !== guild?.id) {
    return highest.name;
  }
  return 'Staff';
}

function isStaffOrAdmin(member, guild) {
  if (isBotAdmin(member, guild)) return true;
  const staffRoleId = getConfig().settings?.roles?.staff;
  if (staffRoleId && hasRoleOrAbove(member, staffRoleId)) return true;
  return Boolean(member?.permissions?.has(PermissionFlagsBits.ManageMessages));
}

function formatPlaceholders(template, { member, guild, channel, args, target }) {
  const rank = resolveMemberRank(member, guild);
  const serverName = getConfig().settings?.serverName || guild?.name || 'the server';
  return String(template || '')
    .replace(/\{rank\}/gi, rank)
    .replace(/\{user\}/gi, `<@${member.id}>`)
    .replace(/\{username\}/gi, member.user?.username || 'user')
    .replace(/\{target\}/gi, target ? `<@${target.id}>` : '')
    .replace(/\{channel\}/gi, `<#${channel.id}>`)
    .replace(/\{server\}/gi, serverName)
    .replace(/\{args\}/gi, args || '');
}

async function logDotCommand(message, cmdName, args, status, durationMs, errorMessage = null) {
  await recordCommandLog({
    commandName: `.${cmdName}`,
    userId: message.author.id,
    userTag: message.author.tag,
    channelId: message.channelId,
    channelName: message.channel?.name || null,
    options: args ? { args } : {},
    status,
    durationMs,
    errorMessage,
  });

  await sendAuditLog(message.client, 'dotCommandLogs', {
    title: 'Dot Command Executed',
    fields: [
      { name: 'Author', value: `${message.author.tag} (${message.author.id})`, inline: true },
      { name: 'Channel', value: `<#${message.channelId}>`, inline: true },
      { name: 'Command', value: (args ? `.${cmdName} ${args}` : `.${cmdName}`).slice(0, 1000), inline: false },
    ],
    color: status === 'error' ? 0xb91c1c : 0x1d3557,
  });
}

export async function handleDotCommand(message) {
  const config = getConfig();
  const dotCfg = config.settings?.dotCommands || {};
  if (dotCfg.enabled === false) return false;

  const prefix = config.settings?.prefix || '.';
  if (!message.content || !message.content.startsWith(prefix)) return false;

  const body = message.content.slice(prefix.length).trim();
  if (!body) return false;

  const firstSpace = body.indexOf(' ');
  const cmdName = (firstSpace === -1 ? body : body.slice(0, firstSpace)).toLowerCase();
  const args = firstSpace === -1 ? '' : body.slice(firstSpace + 1).trim();

  if (!/^[a-z0-9_-]{1,32}$/.test(cmdName)) return false;

  const customList = Array.isArray(dotCfg.custom) ? dotCfg.custom : [];
  const customCmd = customList.find((c) => c.name?.toLowerCase() === cmdName);

  if (!BUILTIN_DOT_COMMANDS.has(cmdName) && !customCmd) return false;

  const member = message.member;
  const guild = message.guild;

  // Permission check before deleting or executing.
  if (customCmd) {
    if (customCmd.minRoleId && !isBotAdmin(member, guild) && !hasRoleOrAbove(member, customCmd.minRoleId)) {
      return false;
    }
  } else if (cmdName !== 'dotcommands' && !isStaffOrAdmin(member, guild)) {
    return false;
  }

  // Suppress deletion log and delete trigger message immediately in parallel.
  markSuppressedDelete(message.id);
  const deletePromise = message.delete().catch(() => {});

  const startedAt = Date.now();
  let status = 'ok';
  let errorMessage = null;

  try {
    if (cmdName === 'topic') {
      const template = args
        ? dotCfg.topicWithSubjectTemplate || '{rank} has initiated a topic change. New topic: {args}'
        : dotCfg.topicTemplate || '{rank} has initiated a topic change. Please move on to a new conversation.';
      const text = formatPlaceholders(template, {
        member,
        guild,
        channel: message.channel,
        args,
        target: message.mentions.users.first() || null,
      });
      await message.channel.send({ content: text, allowedMentions: { parse: [] } });
    } else if (cmdName === 'purge') {
      const amount = Math.min(Math.max(Number(args) || 0, 1), 100);
      if (!amount) {
        const note = await message.channel.send('Usage: `.purge <1-100>`');
        setTimeout(() => note.delete().catch(() => {}), 4000);
      } else {
        await deletePromise;
        const deleted = await message.channel.bulkDelete(amount, true);
        const note = await message.channel.send(`Deleted ${deleted.size} message(s).`);
        setTimeout(() => note.delete().catch(() => {}), 3500);
      }
    } else if (cmdName === 'lock') {
      await message.channel.permissionOverwrites.edit(guild.roles.everyone, {
        [PermissionFlagsBits.SendMessages]: false,
      });
      await message.channel.send(
        args ? `Channel locked by ${resolveMemberRank(member, guild)}. Reason: ${args}` : `Channel locked by ${resolveMemberRank(member, guild)}.`
      );
    } else if (cmdName === 'unlock') {
      await message.channel.permissionOverwrites.edit(guild.roles.everyone, {
        [PermissionFlagsBits.SendMessages]: null,
      });
      await message.channel.send(`Channel unlocked by ${resolveMemberRank(member, guild)}.`);
    } else if (cmdName === 'slowmode') {
      const sec = Math.min(Math.max(Number(args) || 0, 0), 21600);
      await message.channel.setRateLimitPerUser(sec);
      await message.channel.send(sec === 0 ? 'Slowmode disabled.' : `Slowmode set to ${sec} second(s).`);
    } else if (cmdName === 'say') {
      const files = Array.from(message.attachments.values()).map((a) => a.url);
      if (args || files.length) {
        const payload = {
          content: args || undefined,
          files: files.length ? files : undefined,
          allowedMentions: { parse: ['users'] },
        };
        if (message.reference?.messageId) {
          payload.reply = { messageReference: message.reference.messageId, failIfNotExists: false };
        }
        await message.channel.send(payload);
      }
    } else if (cmdName === 'dotcommands') {
      const customNames = customList.map((c) => `${prefix}${c.name}`).join(', ');
      const listText = `Built-in: \`${prefix}topic\`, \`${prefix}purge\`, \`${prefix}lock\`, \`${prefix}unlock\`, \`${prefix}slowmode\`, \`${prefix}say\`${customNames ? `\nCustom: ${customNames}` : ''}`;
      const note = await message.channel.send(listText);
      setTimeout(() => note.delete().catch(() => {}), 15_000);
    } else if (customCmd) {
      const text = formatPlaceholders(customCmd.response, {
        member,
        guild,
        channel: message.channel,
        args,
        target: message.mentions.users.first() || null,
      });
      if (text.trim()) {
        await message.channel.send({ content: text, allowedMentions: { parse: ['users'] } });
      }
    }
  } catch (err) {
    status = 'error';
    errorMessage = err?.message || String(err);
  }

  await deletePromise;
  await logDotCommand(message, cmdName, args, status, Date.now() - startedAt, errorMessage);
  return true;
}
