import { PermissionFlagsBits } from 'discord.js';
import { DEFAULT_DOT_COMMAND_TEMPLATES, getConfig } from '../configStore.js';
import { isDatabaseConnected, query } from '../db.js';
import { markRoleChangeLogged } from '../events/guildMemberUpdate.js';
import { sendAuditLog } from './auditLog.js';
import { recordCommandLog } from './commandLogger.js';
import { sendMemberDm } from './dmNotice.js';
import {
  buildDraftPreviewPayload,
  createInfractionDraft,
  findSimilarStaffWarning,
  isStaffMemberForWarn,
} from './infractionHelper.js';
import { logWarn } from './logger.js';
import { hasRoleOrAbove, isBotAdmin } from './permissions.js';

const suppressedDeleteIds = new Set();

export function markSuppressedDelete(messageId) {
  if (!messageId) return;
  suppressedDeleteIds.add(messageId);
  setTimeout(() => suppressedDeleteIds.delete(messageId), 15_000);
}

export const BUILTIN_DOT_COMMAND_LIST = [
  {
    name: 'topic',
    usage: '.topic [new subject]',
    description: 'Initiates a topic change in the current channel using your rank.',
    defaultAccess: 'Staff / Manage Messages',
  },
  {
    name: 'purge',
    usage: '.purge <1-100>',
    description: 'Bulk deletes recent messages in the current channel.',
    defaultAccess: 'Staff / Manage Messages',
  },
  {
    name: 'lock',
    usage: '.lock [reason]',
    description: 'Locks the current channel for @everyone.',
    defaultAccess: 'Staff / Manage Messages',
  },
  {
    name: 'unlock',
    usage: '.unlock',
    description: 'Unlocks the current channel for @everyone.',
    defaultAccess: 'Staff / Manage Messages',
  },
  {
    name: 'slowmode',
    usage: '.slowmode <seconds>',
    description: 'Sets channel slowmode between 0 and 21600 seconds.',
    defaultAccess: 'Staff / Manage Messages',
  },
  {
    name: 'say',
    usage: '.say <message>',
    description: 'Sends a message as the bot, preserving replies and attachments.',
    defaultAccess: 'Staff / Manage Messages',
  },
  {
    name: 'role',
    usage: '.role <user> <role1, role2>',
    description: 'Adds one or more roles to a member (supports fuzzy names and replies).',
    defaultAccess: 'Staff / Manage Messages',
  },
  {
    name: 'unrole',
    usage: '.unrole <user> <role1, role2>',
    description: 'Removes one or more roles from a member.',
    defaultAccess: 'Staff / Manage Messages',
  },
  {
    name: 'warn',
    usage: '.warn <user> <reason>',
    description: 'Warns a member (auto-escalates repeat staff warnings to a Strike infraction draft).',
    defaultAccess: 'Staff / Manage Messages',
  },
  {
    name: 'appeal',
    usage: '.appeal',
    description: 'Sends the appeal questions (why it should be appealed and taking responsibility).',
    defaultAccess: 'Staff / Manage Messages',
  },
  {
    name: 'fastpass',
    usage: '.fastpass',
    description: 'Sends the staff fastpass requirements.',
    defaultAccess: 'Staff / Manage Messages',
  },
  {
    name: 'fastpassapp',
    usage: '.fastpassapp',
    description: 'Sends the staff fastpass application questions.',
    defaultAccess: 'Staff / Manage Messages',
  },
  {
    name: 'transfer',
    usage: '.transfer',
    description: 'Sends the staff transfer requirements.',
    defaultAccess: 'Staff / Manage Messages',
  },
  {
    name: 'transferapp',
    usage: '.transferapp',
    description: 'Sends the staff transfer application questions.',
    defaultAccess: 'Staff / Manage Messages',
  },
  {
    name: 'ping',
    usage: '.ping',
    description: 'Checks bot responsiveness and Discord gateway latency.',
    defaultAccess: 'Everyone',
  },
  {
    name: 'dotcommands',
    usage: '.dotcommands',
    description: 'Lists all available built-in and custom dot commands.',
    defaultAccess: 'Everyone',
  },
];

const BUILTIN_DOT_COMMANDS = new Set(BUILTIN_DOT_COMMAND_LIST.map((c) => c.name));

export function isSuppressedDelete(messageId) {
  return suppressedDeleteIds.has(messageId);
}

export function isDotCommandContent(content) {
  if (!content || typeof content !== 'string') return false;
  const config = getConfig();
  const configuredPrefix = config.settings?.prefix || '.';
  const matchedPrefix = content.startsWith('.') ? '.' : content.startsWith(configuredPrefix) ? configuredPrefix : null;
  if (!matchedPrefix) return false;
  const body = content.slice(matchedPrefix.length).trim();
  if (!body) return false;
  const cmdName = body.split(/\s+/)[0].toLowerCase();
  if (BUILTIN_DOT_COMMANDS.has(cmdName)) return true;
  const customList = Array.isArray(config.settings?.dotCommands?.custom) ? config.settings.dotCommands.custom : [];
  return customList.some((c) => c.name?.toLowerCase() === cmdName);
}

const RANK_ROLE_PATTERN = /^(?:--+|──+)\s*(.+?)\s*(?:--+|──+)$/;

export function resolveMemberRank(member, guild) {
  if (!member) return 'Staff';

  const dashedRole = member.roles.cache
    .filter((r) => r.id !== guild?.id && RANK_ROLE_PATTERN.test(r.name.trim()))
    .sort((a, b) => b.position - a.position)
    .first();
  if (dashedRole) {
    const match = dashedRole.name.trim().match(RANK_ROLE_PATTERN);
    if (match?.[1]) return match[1].trim();
  }

  const config = getConfig();
  const hierarchyIds = config.settings?.staff?.hierarchyRoleIds || [];
  if (hierarchyIds.length) {
    const matched = member.roles.cache
      .filter((r) => hierarchyIds.includes(r.id))
      .sort((a, b) => b.position - a.position)
      .first();
    if (matched) return matched.name.replace(RANK_ROLE_PATTERN, '$1').trim();
  }

  const highest = member.roles.highest;
  if (highest && highest.id !== guild?.id) {
    return highest.name.replace(RANK_ROLE_PATTERN, '$1').trim();
  }
  return 'Staff';
}

function isStaffOrAdmin(member, guild) {
  if (isBotAdmin(member, guild)) return true;
  const staffRoleId = getConfig().settings?.roles?.staff;
  if (staffRoleId && hasRoleOrAbove(member, staffRoleId)) return true;
  return Boolean(member?.permissions?.has(PermissionFlagsBits.ManageMessages));
}

async function resolveMemberFromQuery(guild, rawToken) {
  const token = String(rawToken || '').trim();
  if (!token) return { error: 'Missing member.' };

  const mentionMatch = token.match(/^<@!?(\d{17,22})>$/) || token.match(/^(\d{17,22})$/);
  if (mentionMatch) {
    const m = guild.members.cache.get(mentionMatch[1]) || (await guild.members.fetch(mentionMatch[1]).catch(() => null));
    if (!m) return { error: `No member found with ID \`${mentionMatch[1]}\`.` };
    return { member: m };
  }

  if (guild.members.cache.size < guild.memberCount) {
    await guild.members.fetch().catch(() => {});
  }

  const q = token.toLowerCase();
  const all = Array.from(guild.members.cache.values());

  const exact = all.filter(
    (m) =>
      m.user.username.toLowerCase() === q ||
      (m.user.globalName && m.user.globalName.toLowerCase() === q) ||
      m.displayName.toLowerCase() === q
  );
  if (exact.length === 1) return { member: exact[0] };
  if (exact.length > 1) {
    const names = exact.slice(0, 6).map((m) => `${m.displayName} (${m.user.username})`).join(', ');
    return { error: `Multiple members match "${token}": ${names}. Ping them or use their Discord ID.` };
  }

  const partial = all.filter(
    (m) =>
      m.user.username.toLowerCase().includes(q) ||
      (m.user.globalName && m.user.globalName.toLowerCase().includes(q)) ||
      m.displayName.toLowerCase().includes(q)
  );
  if (partial.length === 1) return { member: partial[0] };
  if (partial.length > 1) {
    const names = partial.slice(0, 6).map((m) => `${m.displayName} (${m.user.username})`).join(', ');
    return { error: `Multiple members match "${token}": ${names}. Type their full username or ping them.` };
  }

  return { error: `No member found matching "${token}".` };
}

function resolveRoleFromQuery(guild, rawToken) {
  const token = String(rawToken || '').trim();
  if (!token) return { error: 'Empty role name.' };

  const idMatch = token.match(/^<@&(\d{17,22})>$/) || token.match(/^(\d{17,22})$/);
  if (idMatch) {
    const role = guild.roles.cache.get(idMatch[1]);
    if (!role) return { error: `Role ID \`${idMatch[1]}\` not found.` };
    return { role };
  }

  const q = token.toLowerCase();
  const selectable = Array.from(guild.roles.cache.values()).filter((r) => r.id !== guild.id && !r.managed);

  const exact = selectable.filter((r) => r.name.toLowerCase() === q);
  if (exact.length === 1) return { role: exact[0] };
  if (exact.length > 1) {
    return { error: `Multiple roles are named "${token}". Use the role mention or ID.` };
  }

  const startsWith = selectable.filter((r) => r.name.toLowerCase().startsWith(q));
  if (startsWith.length === 1) return { role: startsWith[0] };

  const partial = selectable.filter((r) => r.name.toLowerCase().includes(q));
  if (partial.length === 1) return { role: partial[0] };
  if (partial.length > 1) {
    const names = partial.slice(0, 6).map((r) => r.name).join(', ');
    return { error: `Multiple roles match "${token}": ${names}. Type the full role name.` };
  }

  return { error: `No role found matching "${token}".` };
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
    color: status === 'error' ? 0xb91c1c : 0x00a1d8,
  });
}

export async function handleDotCommand(message) {
  const config = getConfig();
  const dotCfg = config.settings?.dotCommands || {};

  const configuredPrefix = config.settings?.prefix || '.';
  const content = message.content || '';
  const prefix = content.startsWith('.') ? '.' : content.startsWith(configuredPrefix) ? configuredPrefix : null;
  if (!prefix) return false;

  const body = content.slice(prefix.length).trim();
  if (!body) return false;

  const firstSpace = body.indexOf(' ');
  const cmdName = (firstSpace === -1 ? body : body.slice(0, firstSpace)).toLowerCase();
  const args = firstSpace === -1 ? '' : body.slice(firstSpace + 1).trim();

  if (!/^[a-z0-9_-]{1,32}$/.test(cmdName)) return false;

  const customList = Array.isArray(dotCfg.custom) ? dotCfg.custom : [];
  const customCmd = customList.find((c) => c.name?.toLowerCase() === cmdName);

  if (!BUILTIN_DOT_COMMANDS.has(cmdName) && !customCmd) return false;

  if (dotCfg.enabled === false) {
    logWarn('dotCommands', `Ignored .${cmdName} because Dot Commands are disabled in Admin Panel.`);
    return false;
  }

  const guild = message.guild;
  const member = message.member || (await guild.members.fetch(message.author.id).catch(() => null));
  if (!member) return false;

  // Permission check before deleting or executing.
  const builtinMinRoleId = dotCfg.builtinPermissions?.[cmdName] || '';
  if (customCmd) {
    if (customCmd.minRoleId && !isBotAdmin(member, guild) && !hasRoleOrAbove(member, customCmd.minRoleId)) {
      return false;
    }
  } else if (builtinMinRoleId) {
    if (!isBotAdmin(member, guild) && !hasRoleOrAbove(member, builtinMinRoleId)) {
      return false;
    }
  } else if (cmdName !== 'dotcommands' && cmdName !== 'ping' && !isStaffOrAdmin(member, guild)) {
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
    } else if (cmdName === 'role' || cmdName === 'unrole') {
      const isAdd = cmdName === 'role';
      let targetMember = null;
      let rolesRaw = '';

      if (message.reference?.messageId && args) {
        const refMsg = await message.channel.messages.fetch(message.reference.messageId).catch(() => null);
        if (refMsg?.member) {
          targetMember = refMsg.member;
          rolesRaw = args;
        }
      }

      if (!targetMember) {
        const spaceIdx = args.indexOf(' ');
        if (spaceIdx === -1) {
          await message.channel.send(`Usage: \`.${cmdName} <user> <role1>, <role2>\``);
          await deletePromise;
          await logDotCommand(message, cmdName, args, 'error', Date.now() - startedAt, 'Missing arguments');
          return true;
        }
        const userToken = args.slice(0, spaceIdx).trim();
        rolesRaw = args.slice(spaceIdx + 1).trim();

        const resolvedMember = await resolveMemberFromQuery(guild, userToken);
        if (resolvedMember.error) {
          await message.channel.send(resolvedMember.error);
          await deletePromise;
          await logDotCommand(message, cmdName, args, 'error', Date.now() - startedAt, resolvedMember.error);
          return true;
        }
        targetMember = resolvedMember.member;
      }

      const roleTokens = rolesRaw
        .split(',')
        .map((t) => t.trim())
        .filter(Boolean);

      if (!roleTokens.length) {
        await message.channel.send(`Usage: \`.${cmdName} <user> <role1>, <role2>\``);
        await deletePromise;
        await logDotCommand(message, cmdName, args, 'error', Date.now() - startedAt, 'No roles provided');
        return true;
      }

      targetMember = await guild.members.fetch({ user: targetMember.id, force: true }).catch(() => targetMember);

      const botTop = guild.members.me?.roles?.highest?.position ?? 0;
      const actorIsTop = isBotAdmin(member, guild);
      const actorTop = member.roles.highest.position;

      const applied = [];
      const changedRoleNames = [];
      const warnings = [];

      for (const token of roleTokens) {
        const res = resolveRoleFromQuery(guild, token);
        if (res.error) {
          warnings.push(res.error);
          continue;
        }
        const role = res.role;
        if (role.position >= botTop) {
          warnings.push(`Cannot modify **${role.name}** (role is above or equal to bot).`);
          continue;
        }
        if (!actorIsTop && role.position >= actorTop) {
          warnings.push(`Cannot modify **${role.name}** (role is above or equal to your highest role).`);
          continue;
        }

        if (isAdd) {
          if (!targetMember.roles.cache.has(role.id)) {
            markRoleChangeLogged(targetMember.id, [role.id]);
            await targetMember.roles.add(role.id, `.role by ${message.author.tag}`);
            changedRoleNames.push(role.name);
          }
          applied.push(role.name);
        } else {
          if (targetMember.roles.cache.has(role.id)) {
            markRoleChangeLogged(targetMember.id, [role.id]);
            await targetMember.roles.remove(role.id, `.unrole by ${message.author.tag}`);
            changedRoleNames.push(role.name);
          }
          applied.push(role.name);
        }
      }

      if (changedRoleNames.length) {
        const roleListStr = changedRoleNames.join(', ');
        if (isDatabaseConnected()) {
          await query(
            `INSERT INTO member_history (user_id, event_type, details) VALUES ($1, 'roles', $2)`,
            [targetMember.id, `${isAdd ? '+' : '-'} ${roleListStr}`]
          ).catch(() => {});
        }
        await sendAuditLog(message.client, 'roleLogs', {
          title: 'Member Roles Updated',
          subType: 'role',
          fields: [
            { name: 'Member', value: `${targetMember.user.tag} (${targetMember.id})`, inline: true },
            { name: 'Updated By', value: `<@${message.author.id}> (${message.author.tag})`, inline: true },
            { name: 'Reason', value: `.${cmdName} by ${message.author.tag}`, inline: false },
            { name: isAdd ? 'Added' : 'Removed', value: roleListStr, inline: false },
          ],
        });
      }

      const lines = [];
      if (applied.length) {
        lines.push(
          isAdd
            ? `Added **${applied.join('**, **')}** to **${targetMember.displayName}**.`
            : `Removed **${applied.join('**, **')}** from **${targetMember.displayName}**.`
        );
      }
      if (warnings.length) {
        lines.push(warnings.join('\n'));
      }
      await message.channel.send({ content: lines.join('\n') || 'No role changes made.', allowedMentions: { parse: [] } });
    } else if (
      cmdName === 'appeal' ||
      cmdName === 'fastpass' ||
      cmdName === 'fastpassapp' ||
      cmdName === 'transfer' ||
      cmdName === 'transferapp'
    ) {
      const templateKeyMap = {
        appeal: 'appealTemplate',
        fastpass: 'fastpassTemplate',
        fastpassapp: 'fastpassAppTemplate',
        transfer: 'transferTemplate',
        transferapp: 'transferAppTemplate',
      };
      const key = templateKeyMap[cmdName];
      const template = dotCfg[key] || DEFAULT_DOT_COMMAND_TEMPLATES[key] || '';
      const text = formatPlaceholders(template, {
        member,
        guild,
        channel: message.channel,
        args,
        target: message.mentions.users.first() || null,
      }).slice(0, 2000);
      if (text.trim()) {
        const payload = { content: text, allowedMentions: { parse: ['users'] } };
        if (message.reference?.messageId) {
          payload.reply = { messageReference: message.reference.messageId, failIfNotExists: false };
        }
        await message.channel.send(payload);
      }
    } else if (cmdName === 'warn') {
      let targetMember = null;
      let reason = '';

      if (message.reference?.messageId && args) {
        const refMsg = await message.channel.messages.fetch(message.reference.messageId).catch(() => null);
        if (refMsg?.member) {
          targetMember = refMsg.member;
          reason = args;
        }
      }

      if (!targetMember) {
        const spaceIdx = args.indexOf(' ');
        if (spaceIdx === -1) {
          await message.channel.send('Usage: `.warn <user> <reason>`');
          await deletePromise;
          await logDotCommand(message, cmdName, args, 'error', Date.now() - startedAt, 'Missing arguments');
          return true;
        }
        const userToken = args.slice(0, spaceIdx).trim();
        reason = args.slice(spaceIdx + 1).trim();
        const resolvedMember = await resolveMemberFromQuery(guild, userToken);
        if (resolvedMember.error) {
          await message.channel.send(resolvedMember.error);
          await deletePromise;
          await logDotCommand(message, cmdName, args, 'error', Date.now() - startedAt, resolvedMember.error);
          return true;
        }
        targetMember = resolvedMember.member;
      }

      if (!reason) {
        await message.channel.send('Usage: `.warn <user> <reason>`');
        await deletePromise;
        await logDotCommand(message, cmdName, args, 'error', Date.now() - startedAt, 'Missing reason');
        return true;
      }

      if (targetMember.id === message.author.id || targetMember.user.bot) {
        await message.channel.send('Cannot warn yourself or a bot.');
      } else if (
        !isBotAdmin(member, guild) &&
        targetMember.roles.highest.position >= member.roles.highest.position
      ) {
        await message.channel.send('You cannot warn a member with an equal or higher role.');
      } else {
        const matched = isStaffMemberForWarn(targetMember, guild)
          ? await findSimilarStaffWarning(targetMember.id, reason)
          : null;

        if (matched) {
          const draft = createInfractionDraft({
            guildId: guild.id,
            channelId: message.channelId,
            issuerId: message.author.id,
            issuerTag: message.author.tag,
            targetId: targetMember.id,
            targetTag: targetMember.user.tag,
            targetAvatarUrl: targetMember.user.displayAvatarURL({ size: 128 }),
            targets: [
              {
                id: targetMember.id,
                tag: targetMember.user.tag,
                avatarUrl: targetMember.user.displayAvatarURL({ size: 128 }),
              },
            ],
            stageOverride: 'strike',
            reason,
            duration: '',
            notes: `Auto-escalated from repeat warning (matched ${matched.label}: "${matched.reason.slice(0, 120)}")`,
            proofUrl: null,
            proofFiles: [],
            proofNote: '',
          });
          const payload = await buildDraftPreviewPayload(guild, member, draft);
          await message.channel.send({
            content: `<@${message.author.id}> Repeat staff warning detected for **${targetMember.user.tag}** (matches ${matched.label}). Escalated to a **Strike** infraction draft:`,
            ...payload,
          });
        } else {
          let caseId = 0;
          if (isDatabaseConnected()) {
            const ins = await query(
              `INSERT INTO mod_cases (user_id, user_tag, mod_id, mod_tag, action, reason, active)
               VALUES ($1, $2, $3, $4, 'warn', $5, TRUE) RETURNING id`,
              [targetMember.id, targetMember.user.tag, message.author.id, message.author.tag, reason]
            );
            caseId = ins.rows[0]?.id || 0;
          }

          await sendMemberDm(targetMember.user, guild, {
            title: 'Warning Issued',
            description: 'You have received a warning. Please review the server rules to avoid further action.',
            fields: [
              { name: 'Case ID', value: `#${caseId}`, inline: true },
              { name: 'Reason', value: reason, inline: false },
            ],
            color: 0xd97706,
            category: 'moderation',
          });

          await sendAuditLog(message.client, 'modLogs', {
            title: `Case #${caseId} | Warning`,
            fields: [
              { name: 'Member', value: `${targetMember.user.tag} (${targetMember.id})`, inline: true },
              { name: 'Moderator', value: message.author.tag, inline: true },
              { name: 'Reason', value: reason, inline: false },
            ],
            color: 0xd97706,
          });

          await message.channel.send({
            content: `Warned **${targetMember.user.tag}** (Case #${caseId}). Reason: ${reason}`,
            allowedMentions: { parse: [] },
          });
        }
      }
    } else if (cmdName === 'ping') {
      const wsPing = Math.round(message.client.ws.ping);
      await message.channel.send({
        content: `Pong! Gateway latency: **${wsPing}ms**`,
        allowedMentions: { parse: [] },
      });
    } else if (cmdName === 'dotcommands') {
      const builtinNames = BUILTIN_DOT_COMMAND_LIST.map((c) => `\`${prefix}${c.name}\``).join(', ');
      const customNames = customList.map((c) => `\`${prefix}${c.name}\``).join(', ');
      const listText = `Built-in: ${builtinNames}${customNames ? `\nCustom: ${customNames}` : ''}`;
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
