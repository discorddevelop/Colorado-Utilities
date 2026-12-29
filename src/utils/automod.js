import { ActionRowBuilder, ButtonBuilder, ButtonStyle, EmbedBuilder } from 'discord.js';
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
  for (const m of matches) {
    const code = String(m[1] || '').trim();
    if (!code) continue;
    if (ownCode && code.toLowerCase() === ownCode) continue;
    return { code, fullUrl: `https://discord.gg/${code}`, raw: m[0] };
  }
  return null;
}

export async function addInviteToDiscordAutomod(guild, code) {
  if (!guild || !code) return { added: false, ruleName: null };
  try {
    const rules = await guild.autoModerationRules.fetch();
    const automodCfg = getConfig().settings?.automod || {};
    const softCfg = (automodCfg.discordRules || []).find((r) => r.key === 'soft_keywords');

    let targetRule = softCfg?.discordRuleId ? rules.get(softCfg.discordRuleId) : null;
    if (!targetRule) {
      targetRule = Array.from(rules.values()).find(
        (r) => r.triggerType === 1 && /soft/i.test(r.name || '')
      );
    }
    if (!targetRule) {
      targetRule = Array.from(rules.values()).find((r) => r.triggerType === 1);
    }
    if (!targetRule) return { added: false, ruleName: null };

    const existing = Array.isArray(targetRule.triggerMetadata?.keywordFilter)
      ? [...targetRule.triggerMetadata.keywordFilter]
      : [];
    const patterns = [`*discord.gg/${code}*`, `*discord.com/invite/${code}*`];
    let changed = false;
    for (const pat of patterns) {
      if (!existing.some((k) => k.toLowerCase() === pat.toLowerCase()) && existing.length < 1000) {
        existing.push(pat);
        changed = true;
      }
    }
    if (changed) {
      await targetRule.edit({
        triggerMetadata: {
          ...targetRule.triggerMetadata,
          keywordFilter: existing,
        },
        reason: `Automod denied invite ${code}`,
      });
    }
    return { added: true, ruleName: targetRule.name };
  } catch {
    return { added: false, ruleName: null };
  }
}

function isTicketChannel(channel, config) {
  if (!channel) return false;
  const ticketCategoryId = config?.settings?.tickets?.categoryId;
  if (ticketCategoryId && channel.parentId === ticketCategoryId) return true;
  const topic = String(channel.topic || '').toLowerCase();
  if (topic.startsWith('ticket:') || (topic.includes('opener:') && topic.includes('category:'))) return true;
  const name = String(channel.name || '').toLowerCase();
  if (name.startsWith('ticket-') || name.startsWith('claimed-') || name.startsWith('closed-')) return true;
  return false;
}

function isExempt(member, guild, automod) {
  if (!member || !guild) return true;
  if (member.id === guild.ownerId) return true;
  if (isBotAdmin(member, guild)) return true;
  if (automod.bypassRoleId && hasRoleOrAbove(member, automod.bypassRoleId)) return true;
  return false;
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
    const foundInvite = findDisallowedInvite(content, config);
    if (foundInvite) {
      const inviteMeta = await message.client.fetchInvite(foundInvite.code).catch(() => null);
      const targetGuildId = inviteMeta?.guild?.id || null;
      const targetGuildName = inviteMeta?.guild?.name || null;

      // Always allow invites pointing to this server itself.
      if (targetGuildId && targetGuildId === message.guild.id) {
        // Allowed (own server invite).
      } else {
        let decision = null;
        if (isDatabaseConnected()) {
          const decRes = await query(
            `SELECT status FROM invite_reviews
             WHERE status IN ('allowed', 'denied')
               AND (LOWER(code) = LOWER($1) OR ($2::text IS NOT NULL AND target_guild_id = $2))
             ORDER BY reviewed_at DESC NULLS LAST, id DESC
             LIMIT 1`,
            [foundInvite.code, targetGuildId]
          ).catch(() => ({ rows: [] }));
          decision = decRes.rows[0]?.status || null;
        }

        if (decision === 'allowed') {
          // Previously approved by staff.
        } else if (decision === 'denied') {
          violation = 'Blocked Discord invite link (previously denied)';
          ruleType = 'invite';
          matchedDetail = `Denied invite: ${foundInvite.fullUrl}${targetGuildName ? ` (${targetGuildName})` : ''}`;
        } else {
          // Unreviewed invite: delete message and post staff review card right in chat.
          markSuppressedDelete(message.id);
          await message.delete().catch(() => {});

          let reviewId = null;
          if (isDatabaseConnected()) {
            const ins = await query(
              `INSERT INTO invite_reviews
                 (code, full_url, target_guild_id, target_guild_name, author_id, author_tag, channel_id, original_content, status)
               VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'pending')
               RETURNING id`,
              [
                foundInvite.code,
                foundInvite.fullUrl,
                targetGuildId,
                targetGuildName,
                message.author.id,
                message.author.tag,
                message.channelId,
                content.slice(0, 2000),
              ]
            ).catch(() => ({ rows: [] }));
            reviewId = ins.rows[0]?.id || null;

            await query(
              `INSERT INTO automod_logs
                 (user_id, user_tag, channel_id, channel_name, rule_type, trigger_reason, matched_detail, action_taken, message_content)
               VALUES ($1, $2, $3, $4, 'invite', 'Unapproved Discord invite link', $5, 'Deleted (Pending Review)', $6)`,
              [
                message.author.id,
                message.author.tag,
                message.channelId || null,
                message.channel?.name || null,
                `${foundInvite.fullUrl}${targetGuildName ? ` (${targetGuildName})` : ''}`,
                content.slice(0, 4000),
              ]
            ).catch(() => {});
          }

          const embed = new EmbedBuilder()
            .setTitle('Invite Link Removed')
            .setDescription(
              `<@${message.author.id}> That Discord invite link is not approved yet and has been removed.\nStaff can review and accept or deny it below.`
            )
            .setColor(0xd97706)
            .setTimestamp();

          const components = reviewId
            ? [
                new ActionRowBuilder().addComponents(
                  new ButtonBuilder()
                    .setCustomId(`invite_view:${reviewId}`)
                    .setLabel('View Invite')
                    .setStyle(ButtonStyle.Secondary),
                  new ButtonBuilder()
                    .setCustomId(`invite_accept:${reviewId}`)
                    .setLabel('Accept')
                    .setStyle(ButtonStyle.Success),
                  new ButtonBuilder()
                    .setCustomId(`invite_deny:${reviewId}`)
                    .setLabel('Deny')
                    .setStyle(ButtonStyle.Danger)
                ),
              ]
            : [];

          await message.channel.send({ embeds: [embed], components }).catch(() => {});

          await sendAuditLog(message.client, 'automodLogs', {
            title: 'Invite Link Pending Review',
            color: 0xd97706,
            fields: [
              { name: 'Member', value: `${message.author.tag} (${message.author.id})`, inline: true },
              { name: 'Channel', value: `<#${message.channelId}>`, inline: true },
              {
                name: 'Invite',
                value: `${foundInvite.fullUrl}${targetGuildName ? ` (${targetGuildName})` : ''}`,
                inline: false,
              },
            ],
          });

          return true;
        }
      }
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
