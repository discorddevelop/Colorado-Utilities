import {
  AutoModerationActionType,
  AutoModerationRuleEventType,
  AutoModerationRuleTriggerType,
} from 'discord.js';
import { APP_CONFIG } from '../config.js';
import { DEFAULT_DISCORD_AUTOMOD_RULES, DEFAULT_WARN_ESCALATION, getConfig, updateSettings } from '../configStore.js';
import { isDatabaseConnected, query } from '../db.js';
import { sendAuditLog } from './auditLog.js';
import { sendMemberDm } from './dmNotice.js';
import { hasRoleOrAbove, isBotAdmin } from './permissions.js';

function getAppealUrl() {
  const base = (APP_CONFIG.adminPagesUrls?.[0] || 'https://colorado-utilities.pages.dev').replace(/\/+$/, '');
  return `${base}/appeal`;
}

// Deduplicate multi-action executions (Discord fires one event per configured action on a rule).
const seenExecutions = new Map();
const DEDUPE_TTL_MS = 15_000;

function isDuplicateExecution(key) {
  const now = Date.now();
  for (const [k, ts] of seenExecutions.entries()) {
    if (now - ts > DEDUPE_TTL_MS) seenExecutions.delete(k);
  }
  if (seenExecutions.has(key)) return true;
  seenExecutions.set(key, now);
  return false;
}

function matchConfiguredRule(rules, ruleId, ruleName, ruleTriggerType = null) {
  const idStr = String(ruleId || '');
  const byId = rules.find((r) => r.discordRuleId && r.discordRuleId === idStr);
  if (byId) return byId;

  // Discord's Member Profile rule (triggerType 6) is often omitted from guild.autoModerationRules.fetch(),
  // so match it directly by triggerType.
  if (ruleTriggerType === AutoModerationRuleTriggerType.MemberProfile || ruleTriggerType === 6) {
    const profileRule = rules.find((r) => r.key === 'member_profile');
    if (profileRule) return profileRule;
  }

  const nameLower = String(ruleName || '').toLowerCase();
  if (!nameLower) return null;
  return (
    rules.find((r) => {
      const kws = Array.isArray(r.matchKeywords) ? r.matchKeywords : [];
      return kws.some((kw) => kw && nameLower.includes(String(kw).toLowerCase()));
    }) || null
  );
}

async function checkWarnEscalation(guild, member, user, automodCfg) {
  const esc = automodCfg.warnEscalation || DEFAULT_WARN_ESCALATION;
  if (esc.enabled === false || !isDatabaseConnected()) return null;

  const windowDays = Math.min(Math.max(Number(esc.windowDays) || 30, 1), 365);
  const res = await query(
    `SELECT COUNT(*)::int AS c
     FROM mod_cases
     WHERE user_id = $1
       AND action = 'warn'
       AND created_at >= NOW() - ($2 || ' days')::interval`,
    [user.id, String(windowDays)]
  ).catch(() => ({ rows: [{ c: 0 }] }));

  const warnCount = Number(res.rows[0]?.c || 0);
  const banAt = Number(esc.banAt) || 5;
  const finalAt = Number(esc.finalWarningAt) || 4;
  const noticeAt = Number(esc.noticeAt) || 2;

  if (warnCount >= banAt) {
    const reason = `Reached ${warnCount} warnings within ${windowDays} days.`;
    const appealUrl = getAppealUrl();
    await sendMemberDm(user, guild, {
      title: 'Automatic Ban Issued',
      description: `You have been banned from the server for reaching ${warnCount} warnings within ${windowDays} days.\n\nAppeal your ban: ${appealUrl}`,
      fields: [
        { name: 'Reason', value: reason, inline: false },
        { name: 'Ban Appeal Portal', value: `[Submit Ban Appeal](${appealUrl})`, inline: false },
      ],
      color: 0xb91c1c,
      category: 'automod',
    });
    if (member?.bannable) {
      await member.ban({ reason: `AutoMod Warn Escalation: ${reason}` }).catch(() => {});
    }
    await query(
      `INSERT INTO mod_cases (user_id, user_tag, mod_id, mod_tag, action, reason, active)
       VALUES ($1, $2, $3, 'AutoMod', 'ban', $4, TRUE)`,
      [user.id, user.tag, guild.client.user.id, reason]
    ).catch(() => {});
    await sendAuditLog(guild.client, 'automodLogs', {
      title: `AutoMod Warn Escalation | Banned (${warnCount}/${banAt})`,
      color: 0xb91c1c,
      fields: [
        { name: 'Member', value: `${user.tag} (${user.id})`, inline: true },
        { name: 'Warnings', value: `${warnCount} in ${windowDays}d`, inline: true },
        { name: 'Reason', value: reason, inline: false },
      ],
    });
    return `Auto-Banned (${warnCount} warns in ${windowDays}d)`;
  }

  if (warnCount === finalAt) {
    await sendMemberDm(user, guild, {
      title: `Final Warning Notice (${warnCount}/${banAt})`,
      description: `You now have ${warnCount} warnings in the last ${windowDays} days. Reaching ${banAt} warnings will result in an automatic ban.`,
      color: 0xb91c1c,
      category: 'automod',
    });
  } else if (warnCount === noticeAt) {
    await sendMemberDm(user, guild, {
      title: `Warning Threshold Notice (${warnCount}/${banAt})`,
      description: `You now have ${warnCount} warnings in the last ${windowDays} days. Reaching ${banAt} warnings will result in an automatic ban.`,
      color: 0xd97706,
      category: 'automod',
    });
  }

  return null;
}

export async function handleDiscordAutoModExecution(execution) {
  const guild = execution?.guild;
  if (!guild) return;

  const config = getConfig();
  const automodCfg = config.settings?.automod || {};
  if (automodCfg.discordAutomodEnabled === false) return;

  const dedupeKey = `${guild.id}:${execution.userId}:${execution.ruleId}:${execution.messageId || execution.alertSystemMessageId || Math.floor(Date.now() / 5000)}`;
  if (isDuplicateExecution(dedupeKey)) return;

  const member =
    guild.members.cache.get(execution.userId) ||
    (await guild.members.fetch(execution.userId).catch(() => null));
  const user =
    member?.user || (await guild.client.users.fetch(execution.userId).catch(() => null));
  if (!user || user.bot) return;

  const isMemberProfileTrigger =
    execution.ruleTriggerType === AutoModerationRuleTriggerType.MemberProfile || execution.ruleTriggerType === 6;
  const ruleObj =
    guild.autoModerationRules.cache.get(execution.ruleId) ||
    (await guild.autoModerationRules.fetch(execution.ruleId).catch(() => null));
  const ruleName =
    ruleObj?.name || (isMemberProfileTrigger ? 'Block Words in Member Profile Names' : `Rule ${execution.ruleId}`);

  const configuredRules =
    Array.isArray(automodCfg.discordRules) && automodCfg.discordRules.length
      ? automodCfg.discordRules
      : DEFAULT_DISCORD_AUTOMOD_RULES;
  const matchedCfg = matchConfiguredRule(configuredRules, execution.ruleId, ruleName, execution.ruleTriggerType);

  const channel = execution.channelId
    ? guild.channels.cache.get(execution.channelId) || null
    : null;
  const content = String(execution.content || '').slice(0, 4000);
  const matchedKeyword = execution.matchedKeyword || execution.matchedContent || null;
  const matchedDetail = matchedKeyword
    ? `Rule: ${ruleName} | Matched: "${String(matchedKeyword).slice(0, 120)}"`
    : `Rule: ${ruleName}`;
  const ruleKey = matchedCfg?.key || 'discord_automod';

  // Exempt configured Bot Admins, Guild Owner, and Ignore Role (& above) completely.
  const exempt =
    user.id === guild.ownerId ||
    isBotAdmin(member || user.id, guild) ||
    Boolean(member && automodCfg.bypassRoleId && hasRoleOrAbove(member, automodCfg.bypassRoleId));

  if (exempt) return;

  let actionTaken = 'Blocked by Discord AutoMod';

  if (matchedCfg && matchedCfg.enabled !== false && !exempt) {
    const mode = matchedCfg.mode || 'log_only';
    const inviteLine = config.settings?.inviteUrl ? `\nInvite: ${config.settings.inviteUrl}` : '';
    const dmBody = String(matchedCfg.dmMessage || '').trim();

    if (mode === 'dm_only') {
      if (dmBody) {
        await sendMemberDm(user, guild, {
          title: `Message Blocked | ${ruleName}`,
          description: dmBody,
          fields: matchedKeyword ? [{ name: 'Matched', value: `\`${String(matchedKeyword).slice(0, 120)}\``, inline: true }] : [],
          color: 0xd97706,
          category: 'automod',
        });
      }
      actionTaken = 'Blocked + DM Sent';
    } else if (mode === 'warn') {
      if (isDatabaseConnected()) {
        await query(
          `INSERT INTO mod_cases (user_id, user_tag, mod_id, mod_tag, action, reason, active)
           VALUES ($1, $2, $3, 'AutoMod', 'warn', $4, TRUE)`,
          [user.id, user.tag, guild.client.user.id, `Discord AutoMod (${ruleName})`]
        ).catch(() => {});
      }
      if (dmBody) {
        await sendMemberDm(user, guild, {
          title: `AutoMod Warning | ${ruleName}`,
          description: dmBody,
          color: 0xd97706,
          category: 'automod',
        });
      }
      const escOutcome = await checkWarnEscalation(guild, member, user, automodCfg);
      actionTaken = escOutcome ? `Warned -> ${escOutcome}` : 'Blocked + Warned';
    } else if (mode === 'timeout') {
      const mins = Math.min(Math.max(Number(matchedCfg.timeoutMinutes) || 60, 1), 40320);
      const ms = mins * 60 * 1000;
      if (member?.moderatable) {
        await member.timeout(ms, `Discord AutoMod: ${ruleName}`).catch(() => {});
      }
      if (dmBody) {
        await sendMemberDm(user, guild, {
          title: `AutoMod Timeout (${mins}m) | ${ruleName}`,
          description: dmBody,
          color: 0xd97706,
          category: 'automod',
        });
      }
      actionTaken = `Blocked + Timeout (${mins}m)`;
    } else if (mode === 'kick') {
      if (dmBody) {
        await sendMemberDm(user, guild, {
          title: `Removed From Server | ${ruleName}`,
          description: `${dmBody}${matchedCfg.key === 'scam_nuker' ? inviteLine : ''}`,
          color: 0xb91c1c,
          category: 'automod',
        });
      }
      if (member?.kickable) {
        await member.kick(`Discord AutoMod: ${ruleName}`).catch(() => {});
      }
      if (isDatabaseConnected()) {
        await query(
          `INSERT INTO mod_cases (user_id, user_tag, mod_id, mod_tag, action, reason, active)
           VALUES ($1, $2, $3, 'AutoMod', 'kick', $4, TRUE)`,
          [user.id, user.tag, guild.client.user.id, `Discord AutoMod (${ruleName})`]
        ).catch(() => {});
      }
      actionTaken = 'Blocked + Kicked';
    } else if (mode === 'ban') {
      const appealUrl = getAppealUrl();
      await sendMemberDm(user, guild, {
        title: `Banned From Server | ${ruleName}`,
        description: `${dmBody || 'You have been banned from the server.'}\n\nAppeal your ban: ${appealUrl}`,
        fields: [{ name: 'Ban Appeal Portal', value: `[Submit Ban Appeal](${appealUrl})`, inline: false }],
        color: 0xb91c1c,
        category: 'automod',
      });
      if (member?.bannable) {
        await member.ban({ reason: `Discord AutoMod: ${ruleName}` }).catch(() => {});
      }
      if (isDatabaseConnected()) {
        await query(
          `INSERT INTO mod_cases (user_id, user_tag, mod_id, mod_tag, action, reason, active)
           VALUES ($1, $2, $3, 'AutoMod', 'ban', $4, TRUE)`,
          [user.id, user.tag, guild.client.user.id, `Discord AutoMod (${ruleName})`]
        ).catch(() => {});
      }
      actionTaken = 'Blocked + Banned';
    } else if (mode === 'escalate_medium') {
      // 7-day rolling hit count (including this hit).
      let priorHits = 0;
      if (isDatabaseConnected()) {
        const hitsRes = await query(
          `SELECT COUNT(*)::int AS c
           FROM automod_logs
           WHERE user_id = $1
             AND rule_type = $2
             AND created_at >= NOW() - INTERVAL '7 days'`,
          [user.id, ruleKey]
        ).catch(() => ({ rows: [{ c: 0 }] }));
        priorHits = Number(hitsRes.rows[0]?.c || 0);
      }
      const hitNum = priorHits + 1;

      if (hitNum === 1) {
        await sendMemberDm(user, guild, {
          title: `AutoMod Reminder (1/5 in 7d) | ${ruleName}`,
          description: dmBody || 'Your message was blocked for breaking the server rules. Please stop.',
          color: 0xd97706,
          category: 'automod',
        });
        actionTaken = 'Hit 1/5 (7d): DM Reminder';
      } else if (hitNum === 2) {
        if (isDatabaseConnected()) {
          await query(
            `INSERT INTO mod_cases (user_id, user_tag, mod_id, mod_tag, action, reason, active)
             VALUES ($1, $2, $3, 'AutoMod', 'warn', $4, TRUE)`,
            [user.id, user.tag, guild.client.user.id, `Discord AutoMod (${ruleName}) - 2nd trigger in 7d`]
          ).catch(() => {});
        }
        await sendMemberDm(user, guild, {
          title: `AutoMod Warning (2/5 in 7d) | ${ruleName}`,
          description: dmBody || 'Your message was blocked and a warning has been added to your record.',
          color: 0xd97706,
          category: 'automod',
        });
        const escOutcome = await checkWarnEscalation(guild, member, user, automodCfg);
        actionTaken = escOutcome ? `Hit 2/5 (7d): Warned -> ${escOutcome}` : 'Hit 2/5 (7d): Warned + DM';
      } else if (hitNum === 3) {
        if (member?.moderatable) {
          await member.timeout(24 * 60 * 60 * 1000, `Discord AutoMod (${ruleName}) - 3rd trigger in 7d`).catch(() => {});
        }
        await sendMemberDm(user, guild, {
          title: `AutoMod Timeout 1d (3/5 in 7d) | ${ruleName}`,
          description: dmBody || 'You have been timed out for 1 day due to repeated AutoMod triggers.',
          color: 0xea580c,
          category: 'automod',
        });
        actionTaken = 'Hit 3/5 (7d): Timeout 1d + DM';
      } else if (hitNum === 4) {
        if (member?.moderatable) {
          await member.timeout(3 * 24 * 60 * 60 * 1000, `Discord AutoMod (${ruleName}) - 4th trigger in 7d`).catch(() => {});
        }
        await sendMemberDm(user, guild, {
          title: `AutoMod Timeout 3d (4/5 in 7d) | ${ruleName}`,
          description: dmBody || 'You have been timed out for 3 days due to repeated AutoMod triggers. Next trigger is a ban.',
          color: 0xb91c1c,
          category: 'automod',
        });
        actionTaken = 'Hit 4/5 (7d): Timeout 3d + DM';
      } else {
        const appealUrl = getAppealUrl();
        await sendMemberDm(user, guild, {
          title: `AutoMod Ban (5/5 in 7d) | ${ruleName}`,
          description: `You have been banned for reaching 5 AutoMod violations within 7 days.\n\nAppeal your ban: ${appealUrl}`,
          fields: [{ name: 'Ban Appeal Portal', value: `[Submit Ban Appeal](${appealUrl})`, inline: false }],
          color: 0xb91c1c,
          category: 'automod',
        });
        if (member?.bannable) {
          await member.ban({ reason: `Discord AutoMod (${ruleName}) - 5+ triggers in 7d` }).catch(() => {});
        }
        if (isDatabaseConnected()) {
          await query(
            `INSERT INTO mod_cases (user_id, user_tag, mod_id, mod_tag, action, reason, active)
             VALUES ($1, $2, $3, 'AutoMod', 'ban', $4, TRUE)`,
            [user.id, user.tag, guild.client.user.id, `Discord AutoMod (${ruleName}) - 5+ triggers in 7d`]
          ).catch(() => {});
        }
        actionTaken = `Hit ${hitNum}/5 (7d): Banned`;
      }
    }
  }

  if (isDatabaseConnected()) {
    await query(
      `INSERT INTO automod_logs
         (user_id, user_tag, channel_id, channel_name, rule_type, trigger_reason, matched_detail, action_taken, message_content)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
      [
        user.id,
        user.tag,
        execution.channelId || null,
        channel?.name || null,
        ruleKey,
        ruleName,
        matchedDetail,
        actionTaken,
        content,
      ]
    ).catch(() => {});
  }

  await sendAuditLog(guild.client, 'automodLogs', {
    title: `Discord AutoMod | ${ruleName}`,
    color: actionTaken.includes('Ban') || actionTaken.includes('Kick') ? 0xb91c1c : 0xd97706,
    fields: [
      { name: 'Member', value: `${user.tag} (${user.id})`, inline: true },
      ...(execution.channelId ? [{ name: 'Channel', value: `<#${execution.channelId}>`, inline: true }] : []),
      { name: 'Follow-Up Action', value: actionTaken, inline: true },
      ...(matchedKeyword ? [{ name: 'Matched', value: `\`${String(matchedKeyword).slice(0, 200)}\``, inline: false }] : []),
      ...(content ? [{ name: 'Message Content', value: content.slice(0, 1000), inline: false }] : []),
    ],
  });
}

export async function syncDiscordAutoModRules(guild) {
  if (!guild) throw new Error('Target guild is unavailable.');
  const config = getConfig();
  const automodCfg = config.settings?.automod || {};
  const rules =
    Array.isArray(automodCfg.discordRules) && automodCfg.discordRules.length
      ? automodCfg.discordRules.map((r) => ({ ...r }))
      : DEFAULT_DISCORD_AUTOMOD_RULES.map((r) => ({ ...r }));

  const existing = await guild.autoModerationRules.fetch().catch(() => new Map());
  const alertChannelId = config.settings?.channels?.modLogs || config.settings?.channels?.logs || '';

  // Collect all roles at or above the configured AutoMod ignore role (Discord cap: 20).
  const exemptRoles = [];
  if (automodCfg.bypassRoleId) {
    const baseRole = guild.roles.cache.get(automodCfg.bypassRoleId);
    if (baseRole) {
      const above = Array.from(guild.roles.cache.values())
        .filter((r) => r.id !== guild.id && r.position >= baseRole.position)
        .sort((a, b) => b.position - a.position)
        .slice(0, 20)
        .map((r) => r.id);
      exemptRoles.push(...above);
    }
  }

  const results = [];
  let configChanged = false;

  for (const rule of rules) {
    const blockedWords = (Array.isArray(rule.blockedWords) ? rule.blockedWords : []).slice(0, 1000);
    const regexPatterns = (Array.isArray(rule.regexPatterns) ? rule.regexPatterns : []).slice(0, 10);
    const allowedWords = (Array.isArray(rule.allowedWords) ? rule.allowedWords : []).slice(0, 100);

    if (!blockedWords.length && !regexPatterns.length) {
      results.push({ key: rule.key, label: rule.label, status: 'skipped', detail: 'No blocked words or regex patterns' });
      continue;
    }

    const isProfile = rule.key === 'member_profile';
    const triggerType = isProfile ? AutoModerationRuleTriggerType.MemberProfile : AutoModerationRuleTriggerType.Keyword;
    const eventType = isProfile ? AutoModerationRuleEventType.MemberUpdate : AutoModerationRuleEventType.MessageSend;

    const actions = isProfile
      ? [{ type: AutoModerationActionType.BlockMemberInteraction }]
      : [
          { type: AutoModerationActionType.BlockMessage },
          ...(alertChannelId && guild.channels.cache.has(alertChannelId)
            ? [{ type: AutoModerationActionType.SendAlertMessage, metadata: { channel: alertChannelId } }]
            : []),
        ];

    const payload = {
      name: String(rule.label || rule.key).slice(0, 100),
      eventType,
      triggerType,
      triggerMetadata: {
        keywordFilter: blockedWords,
        regexPatterns,
        allowList: allowedWords,
      },
      actions,
      exemptRoles: isProfile ? [] : exemptRoles,
      enabled: rule.enabled !== false,
    };

    try {
      let target =
        (rule.discordRuleId && existing.get(rule.discordRuleId)) ||
        Array.from(existing.values()).find(
          (r) => r.name.toLowerCase() === payload.name.toLowerCase() && r.triggerType === triggerType
        );

      if (target) {
        await target.edit({
          name: payload.name,
          triggerMetadata: payload.triggerMetadata,
          actions: payload.actions,
          ...(isProfile ? {} : { exemptRoles }),
          enabled: payload.enabled,
        });
        if (rule.discordRuleId !== target.id) {
          rule.discordRuleId = target.id;
          configChanged = true;
        }
        results.push({ key: rule.key, label: rule.label, status: 'updated', id: target.id });
      } else {
        const created = await guild.autoModerationRules.create(payload);
        rule.discordRuleId = created.id;
        configChanged = true;
        results.push({ key: rule.key, label: rule.label, status: 'created', id: created.id });
      }
    } catch (err) {
      results.push({ key: rule.key, label: rule.label, status: 'error', detail: err.message });
    }
  }

  if (configChanged) {
    await updateSettings({ automod: { ...automodCfg, discordRules: rules } }).catch(() => {});
  }

  return results;
}
