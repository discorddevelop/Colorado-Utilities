import { getConfig } from '../configStore.js';
import { isDatabaseConnected, query } from '../db.js';
import { sendAuditLog } from './auditLog.js';
import { markSuppressedDelete } from './dotCommands.js';
import { sendMemberDm } from './dmNotice.js';
import { hasRoleOrAbove, isBotAdmin } from './permissions.js';

const spamTracker = new Map();
const duplicateTracker = new Map();
const recentJoins = [];

const INVITE_REGEX = /(?:https?:\/\/)?(?:www\.)?(?:discord(?:\.gg|app\.com\/invite|\.com\/invite)|dsc\.gg|invite\.gg)\s*\/\s*([a-z0-9-]+)/gi;

function findDisallowedInvite(content, config) {
  const matches = [...String(content || '').matchAll(INVITE_REGEX)];
  if (!matches.length) return null;
  const ownInviteRaw = String(config?.settings?.inviteUrl || '').trim();
  const ownCodeMatch = ownInviteRaw.match(/(?:discord(?:\.gg|app\.com\/invite|\.com\/invite)|dsc\.gg|invite\.gg)\/([a-z0-9-]+)/i);
  const ownCode = ownCodeMatch?.[1]?.toLowerCase() || null;
  if (!ownCode) return matches[0]?.[0] || matches[0]?.[1] || 'invite';
  const bad = matches.find((m) => (m[1] || '').toLowerCase() !== ownCode);
  return bad ? bad[0] || bad[1] : null;
}

function isTicketChannel(channel, config) {
  if (!channel) return false;
  const ticketCategoryId = config?.settings?.tickets?.categoryId;
  if (ticketCategoryId && channel.parentId === ticketCategoryId) return true;
  const topic = String(channel.topic || '').toLowerCase();
  if (topic.startsWith('ticket:')) return true;
  const name = String(channel.name || '').toLowerCase();
  if (name.startsWith('ticket-') || name.startsWith('closed-')) return true;
  return false;
}

function isExempt(member, guild, automod) {
  if (!member || !guild) return true;
  if (isBotAdmin(member, guild)) return true;
  if (automod.bypassRoleId && hasRoleOrAbove(member, automod.bypassRoleId)) return true;
  return false;
}

function normalizeForFilter(text) {
  return String(text || '')
    .toLowerCase()
    .replace(/[@4]/g, 'a')
    .replace(/[3]/g, 'e')
    .replace(/[1!|]/g, 'i')
    .replace(/[0]/g, 'o')
    .replace(/[$5]/g, 's')
    .replace(/(.)\1{2,}/g, '$1$1');
}

export async function runMessageAutomod(message) {
  if (!message?.guild || !message.author || message.author.bot) return false;

  const config = getConfig();
  const automod = config.settings?.automod || {};
  if (!automod.enabled) return false;

  const member =
    message.member || (await message.guild.members.fetch(message.author.id).catch(() => null));
  if (isExempt(member, message.guild, automod)) return false;

  const content = message.content || '';
  let violation = null;
  let ruleType = null;
  let matchedDetail = null;
  let forceTimeout = false;

  const allowInviteHere = automod.allowInvitesInTickets !== false && isTicketChannel(message.channel, config);
  if (automod.antiInvite && !allowInviteHere) {
    const badInvite = findDisallowedInvite(content, config);
    if (badInvite) {
      violation = 'Discord invite link';
      ruleType = 'invite';
      matchedDetail = `Matched invite: ${badInvite}`;
    }
  }

  if (!violation && automod.antiMassMention) {
    const rawMentions = (content.match(/<@[!&]?\d{17,22}>/g) || []).length;
    const mentionCount = Math.max(
      message.mentions.users.size + message.mentions.roles.size,
      rawMentions
    ) + (message.mentions.everyone ? 2 : 0);
    const maxAllowed = Number(automod.maxMentions) || 5;
    if (mentionCount >= maxAllowed) {
      violation = `Mass mention (${mentionCount} mentions)`;
      ruleType = 'mass_mention';
      matchedDetail = `${mentionCount} mentions (limit: ${maxAllowed})`;
    }
  }

  if (!violation && automod.wordFilter && Array.isArray(automod.filteredWords) && automod.filteredWords.length) {
    const lower = content.toLowerCase();
    const normalized = normalizeForFilter(content);
    const matched = automod.filteredWords.find((w) => {
      const word = String(w || '').trim().toLowerCase();
      return word && (lower.includes(word) || normalized.includes(word));
    });
    if (matched) {
      violation = 'Filtered language detected';
      ruleType = 'word_filter';
      matchedDetail = `Matched word: "${String(matched).trim()}"`;
    }
  }

  if (!violation && automod.antiDuplicate && content.trim().length >= 3) {
    const now = Date.now();
    const key = message.author.id;
    const prev = (duplicateTracker.get(key) || []).filter((item) => now - item.at < 12_000);
    prev.push({ text: content.trim().toLowerCase(), at: now, id: message.id });
    duplicateTracker.set(key, prev);

    const sameCount = prev.filter((item) => item.text === content.trim().toLowerCase()).length;
    if (sameCount >= 3) {
      duplicateTracker.set(key, []);
      violation = 'Repeated duplicate message spam';
      ruleType = 'duplicate';
      matchedDetail = `${sameCount} identical messages within 12s`;
      forceTimeout = true;
    }
  }

  if (!violation && automod.antiSpam) {
    const now = Date.now();
    const windowMs = (Number(automod.spamWindowSec) || 5) * 1000;
    const limit = Number(automod.spamLimit) || 6;
    const history = (spamTracker.get(message.author.id) || []).filter((t) => now - t < windowMs);
    history.push(now);
    spamTracker.set(message.author.id, history);
    if (history.length >= limit) {
      spamTracker.set(message.author.id, []);
      violation = `Message spam (${limit}+ messages in ${automod.spamWindowSec || 5}s)`;
      ruleType = 'spam';
      matchedDetail = `${history.length} messages in ${automod.spamWindowSec || 5}s (limit: ${limit})`;
      forceTimeout = true;
    }
  }

  if (!violation) return false;

  // Suppress Message Deleted log before deleting so automod actions do not double-log.
  markSuppressedDelete(message.id);
  await message.delete().catch(() => {});

  const action = automod.action || 'delete_warn';
  const timeoutMins = Math.min(Math.max(Number(automod.timeoutMinutes) || 5, 1), 1440);
  const shouldTimeout = forceTimeout || action === 'delete_timeout';
  let appliedTimeout = false;

  if (shouldTimeout && member?.moderatable) {
    const ms = timeoutMins * 60 * 1000;
    await member.timeout(ms, `Automod: ${violation}`).catch(() => {});
    appliedTimeout = true;

    if (isDatabaseConnected()) {
      await query(
        `INSERT INTO mod_cases (user_id, user_tag, mod_id, mod_tag, action, reason, duration_ms, expires_at, active)
         VALUES ($1, $2, $3, $4, 'timeout', $5, $6, $7, TRUE)`,
        [
          message.author.id,
          message.author.tag,
          message.client.user.id,
          'Automod',
          `Automod: ${violation}`,
          ms,
          new Date(Date.now() + ms),
        ]
      ).catch(() => {});
    }
  }

  if (action !== 'delete_only') {
    const notice = await message.channel
      .send(
        appliedTimeout
          ? `<@${message.author.id}> Message removed and timed out for ${timeoutMins}m (${violation}).`
          : `<@${message.author.id}> Message removed by automod: ${violation}.`
      )
      .catch(() => null);
    if (notice) setTimeout(() => notice.delete().catch(() => {}), 6000);
  }

  if (appliedTimeout) {
    await sendMemberDm(message.author, message.guild, {
      title: 'Automod Timeout',
      description: `You were automatically timed out for ${timeoutMins} minute(s).`,
      fields: [{ name: 'Trigger', value: violation, inline: false }],
      color: 0xd97706,
      category: 'automod',
    });
  }

  const actionTaken = appliedTimeout
    ? `Deleted + Timeout (${timeoutMins}m)`
    : action === 'delete_only'
    ? 'Deleted Only'
    : 'Deleted + Warned';

  if (isDatabaseConnected()) {
    await query(
      `INSERT INTO automod_logs
         (user_id, user_tag, channel_id, channel_name, rule_type, trigger_reason, matched_detail, action_taken, message_content)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
      [
        message.author.id,
        message.author.tag,
        message.channelId || null,
        message.channel?.name || null,
        ruleType || 'other',
        violation,
        matchedDetail,
        actionTaken,
        content.slice(0, 4000),
      ]
    ).catch(() => {});
  }

  await sendAuditLog(message.client, 'automodLogs', {
    title: appliedTimeout ? `Automod Timeout (${timeoutMins}m)` : 'Automod Action',
    fields: [
      { name: 'Member', value: `${message.author.tag} (${message.author.id})`, inline: true },
      { name: 'Channel', value: `<#${message.channelId}>`, inline: true },
      { name: 'Trigger', value: matchedDetail ? `${violation} (${matchedDetail})` : violation, inline: false },
      { name: 'Message', value: content.slice(0, 500) || '(empty)', inline: false },
    ],
    color: appliedTimeout ? 0xb91c1c : 0xd97706,
  });

  return true;
}

export async function runRaidCheck(member) {
  const automod = getConfig().settings?.automod || {};
  if (!automod.enabled || !automod.antiRaid) return false;

  const now = Date.now();
  const windowMs = (Number(automod.raidWindowSec) || 15) * 1000;
  const threshold = Number(automod.raidThreshold) || 8;

  recentJoins.push(now);
  while (recentJoins.length && now - recentJoins[0] > windowMs) {
    recentJoins.shift();
  }

  if (recentJoins.length >= threshold) {
    if (member.moderatable) {
      await member.timeout(10 * 60 * 1000, 'Automod: Anti-raid protection').catch(() => {});
    }
    if (isDatabaseConnected()) {
      await query(
        `INSERT INTO automod_logs
           (user_id, user_tag, channel_id, channel_name, rule_type, trigger_reason, matched_detail, action_taken, message_content)
         VALUES ($1, $2, NULL, NULL, 'anti_raid', 'Anti-Raid Protection Triggered', $3, 'Timeout (10m)', '')`,
        [
          member.id,
          member.user.tag,
          `${recentJoins.length} joins within ${automod.raidWindowSec || 15}s (threshold: ${threshold})`,
        ]
      ).catch(() => {});
    }
    await sendAuditLog(member.client, 'automodLogs', {
      title: 'Anti-Raid Protection Triggered',
      description: `${recentJoins.length} accounts joined within ${automod.raidWindowSec || 15}s. Timed out ${member.user.tag} (${member.id}) for 10 minutes.`,
      color: 0xb91c1c,
    });
    return true;
  }

  return false;
}
