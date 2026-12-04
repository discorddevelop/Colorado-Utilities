import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  ChannelType,
  EmbedBuilder,
  PermissionFlagsBits,
} from 'discord.js';
import { getConfig } from '../configStore.js';
import { isDatabaseConnected, query } from '../db.js';
import { getBrandColorInt, sendAuditLog } from './auditLog.js';

export async function getActiveInfractionCounts(userId) {
  if (!isDatabaseConnected()) return { warnings: 0, strikes: 0 };
  const res = await query(
    `SELECT stage, COUNT(*)::int AS count FROM staff_infractions
     WHERE user_id = $1 AND active = TRUE GROUP BY stage`,
    [userId]
  );
  let warnings = 0;
  let strikes = 0;
  for (const row of res.rows) {
    if (row.stage === 'warn') warnings = row.count;
    if (row.stage === 'strike') strikes = row.count;
  }
  return { warnings, strikes };
}

export function determineNextStage(counts, cfg, override = 'auto') {
  const maxWarnings = Number(cfg.maxWarnings) || 3;
  const maxStrikes = Number(cfg.maxStrikes) || 3;

  if (override === 'warn') {
    return { stage: 'warn', stageNumber: counts.warnings + 1, label: `Warning ${counts.warnings + 1}/${maxWarnings}` };
  }
  if (override === 'strike') {
    return { stage: 'strike', stageNumber: counts.strikes + 1, label: `Strike ${counts.strikes + 1}/${maxStrikes}` };
  }
  if (override === 'under_investigation') {
    return { stage: 'under_investigation', stageNumber: 1, label: 'Under Investigation' };
  }

  if (counts.warnings < maxWarnings) {
    return { stage: 'warn', stageNumber: counts.warnings + 1, label: `Warning ${counts.warnings + 1}/${maxWarnings}` };
  }
  if (counts.strikes < maxStrikes) {
    return { stage: 'strike', stageNumber: counts.strikes + 1, label: `Strike ${counts.strikes + 1}/${maxStrikes}` };
  }
  return { stage: 'under_investigation', stageNumber: 1, label: 'Under Investigation' };
}

export async function startUnderInvestigation(guild, member, issuerUser, reason) {
  const config = getConfig();
  const infCfg = config.settings?.infractions || {};
  const botHighestPos = guild.members.me?.roles?.highest?.position ?? 0;

  let rolesToRemove = [];
  if (infCfg.removeAboveRoleId && guild.roles.cache.has(infCfg.removeAboveRoleId)) {
    const thresholdPos = guild.roles.cache.get(infCfg.removeAboveRoleId).position;
    rolesToRemove = member.roles.cache
      .filter((r) => r.id !== guild.id && !r.managed && r.position >= thresholdPos && r.position < botHighestPos)
      .map((r) => r.id);
  } else {
    const staffSet = new Set(
      [
        ...(config.settings?.staff?.hierarchyRoleIds || []),
        config.settings?.roles?.staff,
        config.settings?.roles?.moderator,
      ].filter(Boolean)
    );
    rolesToRemove = member.roles.cache
      .filter((r) => staffSet.has(r.id) && !r.managed && r.position < botHighestPos)
      .map((r) => r.id);
  }

  if (rolesToRemove.length) {
    await member.roles.remove(rolesToRemove, `Placed Under Investigation by ${issuerUser.tag}`).catch(() => {});
  }

  if (infCfg.uiRoleId && guild.roles.cache.has(infCfg.uiRoleId)) {
    await member.roles.add(infCfg.uiRoleId, 'Under Investigation role').catch(() => {});
  }

  const overwrites = [
    { id: guild.id, deny: [PermissionFlagsBits.ViewChannel] },
    {
      id: member.id,
      allow: [
        PermissionFlagsBits.ViewChannel,
        PermissionFlagsBits.SendMessages,
        PermissionFlagsBits.ReadMessageHistory,
      ],
    },
    {
      id: guild.members.me.id,
      allow: [
        PermissionFlagsBits.ViewChannel,
        PermissionFlagsBits.SendMessages,
        PermissionFlagsBits.ManageChannels,
        PermissionFlagsBits.ReadMessageHistory,
      ],
    },
  ];

  if (infCfg.investigatorRoleId && guild.roles.cache.has(infCfg.investigatorRoleId)) {
    overwrites.push({
      id: infCfg.investigatorRoleId,
      allow: [
        PermissionFlagsBits.ViewChannel,
        PermissionFlagsBits.SendMessages,
        PermissionFlagsBits.ReadMessageHistory,
      ],
    });
  }

  const safeName = member.user.username.toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 16) || 'staff';
  const uiChannel = await guild.channels.create({
    name: `ui-${safeName}`,
    type: ChannelType.GuildText,
    parent: infCfg.uiCategoryId || config.settings?.tickets?.categoryId || null,
    topic: `ui:${member.id}`,
    permissionOverwrites: overwrites,
  });

  if (isDatabaseConnected()) {
    await query(
      `INSERT INTO investigations (user_id, user_tag, channel_id, saved_role_ids, status, started_by, reason)
       VALUES ($1, $2, $3, $4::jsonb, 'active', $5, $6)
       ON CONFLICT (user_id) DO UPDATE
       SET channel_id = EXCLUDED.channel_id,
           saved_role_ids = EXCLUDED.saved_role_ids,
           status = 'active',
           started_by = EXCLUDED.started_by,
           reason = EXCLUDED.reason,
           created_at = NOW(),
           resolved_at = NULL`,
      [member.id, member.user.tag, uiChannel.id, JSON.stringify(rolesToRemove), issuerUser.tag, reason]
    );
  }

  const embed = new EmbedBuilder()
    .setTitle(infCfg.uiTitle || 'Under Investigation')
    .setDescription(
      infCfg.uiMessage ||
        'You have been placed under investigation. Your staff roles have been temporarily removed while leadership reviews this case.'
    )
    .addFields(
      { name: 'Staff Member', value: `<@${member.id}> (${member.user.tag})`, inline: true },
      { name: 'Issued By', value: issuerUser.tag, inline: true },
      { name: 'Suspended Roles Saved', value: String(rolesToRemove.length), inline: true },
      { name: 'Reason', value: reason, inline: false }
    )
    .setColor(0xb91c1c)
    .setTimestamp();

  const row = new ActionRowBuilder().addComponents(
    new ButtonBuilder()
      .setCustomId(`ui_restore:${member.id}`)
      .setLabel('End UI & Restore Roles')
      .setStyle(ButtonStyle.Success),
    new ButtonBuilder()
      .setCustomId(`ui_terminate:${member.id}`)
      .setLabel('Terminate Staff')
      .setStyle(ButtonStyle.Danger)
  );

  const ping = infCfg.investigatorRoleId ? `<@&${infCfg.investigatorRoleId}> ` : '';
  await uiChannel.send({ content: `${ping}<@${member.id}>`, embeds: [embed], components: [row] });

  return { uiChannel, removedCount: rolesToRemove.length };
}

export async function resolveInvestigation(guild, userId, actorUser, restoreRoles) {
  if (!isDatabaseConnected()) throw new Error('Database is unavailable.');

  const res = await query('SELECT * FROM investigations WHERE user_id = $1', [userId]);
  const inv = res.rows[0];
  if (!inv) throw new Error('No investigation record found for this user.');
  if (inv.status !== 'active') throw new Error(`Investigation is already marked as ${inv.status}.`);

  const infCfg = getConfig().settings?.infractions || {};
  const member = await guild.members.fetch(userId).catch(() => null);
  const savedRoles = Array.isArray(inv.saved_role_ids) ? inv.saved_role_ids : [];
  let restoredCount = 0;

  if (member) {
    if (infCfg.uiRoleId && member.roles.cache.has(infCfg.uiRoleId)) {
      await member.roles.remove(infCfg.uiRoleId, 'Investigation concluded').catch(() => {});
    }
    if (restoreRoles && savedRoles.length) {
      const botHighestPos = guild.members.me?.roles?.highest?.position ?? 0;
      const valid = savedRoles.filter((rId) => {
        const role = guild.roles.cache.get(rId);
        return role && !role.managed && role.position < botHighestPos;
      });
      if (valid.length) {
        await member.roles.add(valid, `Investigation cleared by ${actorUser.tag}`).catch(() => {});
        restoredCount = valid.length;
      }
    }
  }

  const nextStatus = restoreRoles ? 'cleared' : 'terminated';
  await query(`UPDATE investigations SET status = $1, resolved_at = NOW() WHERE user_id = $2`, [
    nextStatus,
    userId,
  ]);

  await sendAuditLog(guild.client, 'staffLogs', {
    title: restoreRoles ? 'Investigation Cleared (Roles Restored)' : 'Investigation Concluded (Staff Terminated)',
    fields: [
      { name: 'Member', value: `${inv.user_tag} (${userId})`, inline: true },
      { name: 'Resolved By', value: actorUser.tag, inline: true },
      ...(restoreRoles ? [{ name: 'Roles Restored', value: String(restoredCount), inline: true }] : []),
    ],
    color: restoreRoles ? 0x10b981 : 0xb91c1c,
  });

  return { restoredCount, nextStatus, savedCount: savedRoles.length };
}

export async function postInfractionEmbed(guild, { targetUser, issuerUser, label, reason, uiChannel = null }) {
  const infCfg = getConfig().settings?.infractions || {};
  const channelId = infCfg.channelId || getConfig().settings?.channels?.staffLogs;
  if (!channelId) return;

  const ch = guild.channels.cache.get(channelId) || (await guild.channels.fetch(channelId).catch(() => null));
  if (!ch || !ch.isTextBased()) return;

  const embed = new EmbedBuilder()
    .setTitle(`Staff Infraction | ${label}`)
    .setColor(label === 'Under Investigation' ? 0xb91c1c : label.startsWith('Strike') ? 0xd97706 : getBrandColorInt())
    .addFields(
      { name: 'Staff Member', value: `<@${targetUser.id}> (${targetUser.tag})`, inline: true },
      { name: 'Issued By', value: `<@${issuerUser.id}>`, inline: true },
      { name: 'Action', value: label, inline: true },
      { name: 'Reason', value: reason, inline: false }
    )
    .setTimestamp();

  if (uiChannel) {
    embed.addFields({ name: 'Investigation Channel', value: `<#${uiChannel.id}>`, inline: false });
  }

  await ch.send({ content: `<@${targetUser.id}>`, embeds: [embed] }).catch(() => {});
}
