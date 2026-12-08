import { EmbedBuilder } from 'discord.js';
import { getConfig, getGuildId } from '../configStore.js';
import { isDatabaseConnected, query } from '../db.js';
import { getBrandColorInt, sendAuditLog } from './auditLog.js';
import { sendMemberDm } from './dmNotice.js';
import { issueInfraction, updatePostedInfractionMessage } from './infractionHelper.js';
import { finalizeActivityCheck } from './activityCheckHelper.js';
import { logError, logInfo } from './logger.js';
import { STAFF_TEAM_ROLE_ID } from './staffHierarchy.js';

let intervalHandle = null;
let lastBackupDay = null;
let lastInactivityCheckAt = 0;

export async function createDatabaseBackup(createdBy = 'system:auto') {
  if (!isDatabaseConnected()) return null;
  const snapshot = {
    createdAt: new Date().toISOString(),
    config: getConfig(),
    tables: {},
  };

  const tables = ['mod_cases', 'role_requests', 'tickets', 'suggestions', 'staff_records', 'blacklist'];
  for (const table of tables) {
    const res = await query(`SELECT * FROM ${table} ORDER BY 1 DESC LIMIT 500`);
    snapshot.tables[table] = res.rows;
  }

  const inserted = await query(
    'INSERT INTO db_backups (created_by, snapshot) VALUES ($1, $2::jsonb) RETURNING id, created_at',
    [createdBy, JSON.stringify(snapshot)]
  );

  // Keep the latest 14 backups to bound storage growth.
  await query(
    'DELETE FROM db_backups WHERE id NOT IN (SELECT id FROM db_backups ORDER BY id DESC LIMIT 14)'
  );

  return inserted.rows[0];
}

async function processExpiredPunishments(client) {
  const res = await query(
    `SELECT * FROM mod_cases
     WHERE active = TRUE AND expires_at IS NOT NULL AND expires_at <= NOW()
     LIMIT 20`
  );
  if (!res.rows.length) return;

  const guild = client.guilds.cache.get(getGuildId());
  for (const row of res.rows) {
    if (row.action === 'ban' && guild) {
      await guild.members.unban(row.user_id, `Case #${row.id} temporary ban expired`).catch(() => {});
      await sendAuditLog(client, 'modLogs', {
        title: `Case #${row.id} Expired (Auto-Unban)`,
        fields: [
          { name: 'Member', value: `${row.user_tag} (${row.user_id})`, inline: true },
          { name: 'Original Reason', value: row.reason, inline: false },
        ],
        color: 0x10b981,
      });
    }
    await query('UPDATE mod_cases SET active = FALSE WHERE id = $1', [row.id]);
  }
}

async function processExpiredSuspensions(client) {
  const res = await query(
    `SELECT * FROM staff_suspensions WHERE restored = FALSE AND ends_at <= NOW() LIMIT 20`
  );
  if (!res.rows.length) return;

  const guild = client.guilds.cache.get(getGuildId());
  const infCfg = getConfig().settings?.infractions || {};

  for (const row of res.rows) {
    await query('UPDATE staff_suspensions SET restored = TRUE WHERE id = $1', [row.id]);
    const endedSusp = await query(
      `UPDATE staff_infractions SET active = FALSE, status = 'ended', updated_at = NOW()
       WHERE user_id = $1 AND stage = 'suspension' AND active = TRUE
       RETURNING *`,
      [row.user_id]
    ).catch(() => ({ rows: [] }));
    if (!guild) continue;
    for (const infRow of endedSusp.rows || []) {
      await updatePostedInfractionMessage(guild, infRow).catch(() => {});
    }

    const member = await guild.members.fetch(row.user_id).catch(() => null);
    let restoredCount = 0;

    if (member) {
      if (infCfg.suspensionRoleId && member.roles.cache.has(infCfg.suspensionRoleId)) {
        await member.roles.remove(infCfg.suspensionRoleId, 'Staff suspension expired').catch(() => {});
      }

      const savedRoles = Array.isArray(row.saved_role_ids) ? row.saved_role_ids : [];
      const botHighestPos = guild.members.me?.roles?.highest?.position ?? 0;
      const valid = savedRoles.filter((rId) => {
        const role = guild.roles.cache.get(rId);
        return role && !role.managed && role.position < botHighestPos;
      });
      if (valid.length) {
        await member.roles.add(valid, 'Staff suspension expired').catch(() => {});
        restoredCount = valid.length;
      }

      await sendMemberDm(member, guild, {
        title: 'Staff Suspension Ended',
        description: `Your staff suspension has expired and ${restoredCount} saved role(s) have been automatically restored.`,
        fields: [{ name: 'Original Reason', value: row.reason, inline: false }],
        color: 0x10b981,
        category: 'suspensions',
      });
    }

    await sendAuditLog(client, 'staffLogs', {
      title: 'Staff Suspension Expired (Roles Restored)',
      fields: [
        { name: 'Staff Member', value: `${row.user_tag} (${row.user_id})`, inline: true },
        { name: 'Roles Restored', value: String(restoredCount), inline: true },
        { name: 'Original Reason', value: row.reason, inline: false },
      ],
      color: 0x10b981,
    });
  }
}

async function processExpiredLoas(client) {
  const res = await query(
    `SELECT * FROM staff_loas WHERE status = 'approved' AND ends_at IS NOT NULL AND ends_at <= NOW() LIMIT 20`
  );
  if (!res.rows.length) return;

  const guild = client.guilds.cache.get(getGuildId());
  const loaRoleId = getConfig().settings?.staff?.loaRoleId;

  for (const row of res.rows) {
    await query(`UPDATE staff_loas SET status = 'ended' WHERE id = $1`, [row.id]);
    if (!guild) continue;

    const member = await guild.members.fetch(row.user_id).catch(() => null);
    if (member) {
      if (loaRoleId && member.roles.cache.has(loaRoleId)) {
        await member.roles.remove(loaRoleId, `LOA #${row.id} expired`).catch(() => {});
      }
      await sendMemberDm(member, guild, {
        title: `Leave of Absence Ended (#${row.id})`,
        description: 'Your approved Leave of Absence has ended and your LOA role has been removed. Welcome back!',
        fields: [{ name: 'Duration', value: row.duration, inline: true }],
        color: 0x10b981,
        category: 'loas',
      });
    }

    await sendAuditLog(client, 'staffLogs', {
      title: `LOA Expired (#${row.id})`,
      fields: [
        { name: 'Staff Member', value: `${row.user_tag} (${row.user_id})`, inline: true },
        { name: 'Duration', value: row.duration, inline: true },
      ],
      color: 0x10b981,
    });
  }
}

async function processGiveaways(client) {
  const res = await query(
    `SELECT * FROM giveaways WHERE ended = FALSE AND ends_at <= NOW() LIMIT 10`
  );
  for (const gw of res.rows) {
    const entries = Array.isArray(gw.entries) ? gw.entries : [];
    const shuffled = [...entries].sort(() => Math.random() - 0.5);
    const winners = shuffled.slice(0, Math.max(1, gw.winners_count));

    await query('UPDATE giveaways SET ended = TRUE WHERE id = $1', [gw.id]);

    const channel = await client.channels.fetch(gw.channel_id).catch(() => null);
    if (!channel || !channel.isTextBased()) continue;

    const winnerText = winners.length
      ? winners.map((id) => `<@${id}>`).join(', ')
      : 'No valid entries.';

    const embed = new EmbedBuilder()
      .setTitle(`Giveaway Ended: ${gw.prize}`)
      .setDescription(`**Winner(s):** ${winnerText}\n**Total Entries:** ${entries.length}`)
      .setColor(getBrandColorInt())
      .setTimestamp();

    if (gw.message_id) {
      const msg = await channel.messages.fetch(gw.message_id).catch(() => null);
      if (msg) await msg.edit({ embeds: [embed], components: [] }).catch(() => {});
    }

    await channel
      .send(winners.length ? `Congratulations ${winnerText}! You won **${gw.prize}**.` : `Giveaway for **${gw.prize}** ended with no entries.`)
      .catch(() => {});
  }
}

async function processPolls(client) {
  const res = await query(
    `SELECT * FROM polls WHERE ended = FALSE AND ends_at IS NOT NULL AND ends_at <= NOW() LIMIT 10`
  );
  for (const poll of res.rows) {
    await query('UPDATE polls SET ended = TRUE WHERE id = $1', [poll.id]);
    const channel = await client.channels.fetch(poll.channel_id).catch(() => null);
    if (!channel || !channel.isTextBased() || !poll.message_id) continue;

    const msg = await channel.messages.fetch(poll.message_id).catch(() => null);
    if (!msg) continue;

    const options = Array.isArray(poll.options) ? poll.options : [];
    const votes = poll.votes && typeof poll.votes === 'object' ? poll.votes : {};
    const counts = options.map((_, i) => Object.values(votes).filter((v) => v === i).length);
    const total = counts.reduce((a, b) => a + b, 0);

    const lines = options.map((opt, i) => {
      const pct = total ? Math.round((counts[i] / total) * 100) : 0;
      return `**${i + 1}. ${opt}** - ${counts[i]} vote(s) (${pct}%)`;
    });

    const embed = new EmbedBuilder()
      .setTitle(`Poll Closed: ${poll.question}`)
      .setDescription(lines.join('\n'))
      .setFooter({ text: `Final results | ${total} total vote(s)` })
      .setColor(getBrandColorInt());

    await msg.edit({ embeds: [embed], components: [] }).catch(() => {});
  }
}

async function processReminders(client) {
  const res = await query(
    `SELECT * FROM reminders WHERE sent = FALSE AND remind_at <= NOW() LIMIT 20`
  );
  for (const rem of res.rows) {
    await query('UPDATE reminders SET sent = TRUE WHERE id = $1', [rem.id]);
    const channel = await client.channels.fetch(rem.channel_id).catch(() => null);
    if (channel && channel.isTextBased()) {
      await channel.send(`<@${rem.user_id}> Reminder: ${rem.message}`).catch(() => {});
    }
  }
}

async function processScheduledAnnouncements(client) {
  const res = await query(
    `SELECT * FROM scheduled_announcements WHERE sent = FALSE AND send_at <= NOW() LIMIT 10`
  );
  for (const item of res.rows) {
    await query('UPDATE scheduled_announcements SET sent = TRUE WHERE id = $1', [item.id]);
    const channel = await client.channels.fetch(item.channel_id).catch(() => null);
    if (!channel || !channel.isTextBased()) continue;

    const embed = new EmbedBuilder()
      .setTitle(item.title || 'Announcement')
      .setDescription(item.content)
      .setColor(getBrandColorInt())
      .setTimestamp();

    const content = item.ping_role_id ? `<@&${item.ping_role_id}>` : undefined;
    await channel.send({ content, embeds: [embed] }).catch(() => {});
  }
}

export async function syncStaffActivityRoster(client) {
  if (!client?.isReady() || !isDatabaseConnected()) return 0;
  const config = getConfig();
  const staffRoleId = config.settings?.roles?.staff || STAFF_TEAM_ROLE_ID;
  const guild = client.guilds.cache.get(getGuildId());
  if (!guild || !staffRoleId) return 0;

  await guild.members.fetch().catch(() => {});
  const staffMembers = guild.members.cache.filter((m) => !m.user.bot && m.roles.cache.has(staffRoleId));
  let enrolled = 0;

  for (const member of staffMembers.values()) {
    const res = await query(
      `INSERT INTO staff_activity (user_id, last_active_at)
       VALUES ($1, NOW())
       ON CONFLICT (user_id) DO NOTHING`,
      [member.id]
    ).catch(() => null);
    if (res?.rowCount) enrolled += 1;
  }

  if (enrolled > 0) {
    logInfo('scheduler:inactivity', `Enrolled ${enrolled} Staff Team member(s) into inactivity tracking.`);
  }
  return enrolled;
}

async function processDailyBackupAndInactivity(client) {
  const config = getConfig();
  const today = new Date().toISOString().slice(0, 10);

  if (config.settings?.backups?.autoDaily && lastBackupDay !== today) {
    lastBackupDay = today;
    await createDatabaseBackup('system:daily').catch((err) => logError('scheduler:backup', err));
  }

  const now = Date.now();
  if (now - lastInactivityCheckAt < 60 * 60 * 1000) return;
  lastInactivityCheckAt = now;

  const staffCfg = config.settings?.staff || {};
  const infCfg = config.settings?.infractions || {};
  const staffRoleId = config.settings?.roles?.staff || STAFF_TEAM_ROLE_ID;
  const guild = client.guilds.cache.get(getGuildId());
  if (!guild) return;

  // Ensure every current Staff Team member is enrolled in staff_activity.
  await syncStaffActivityRoster(client);

  const days = Math.max(1, Number(staffCfg.inactivityDays) || 7);
  const res = await query(
    `SELECT user_id, last_active_at, last_inactivity_warn_at FROM staff_activity
     WHERE last_active_at < NOW() - ($1 || ' days')::interval
       AND (last_inactivity_warn_at IS NULL OR last_inactivity_warn_at < NOW() - ($1 || ' days')::interval)
     ORDER BY last_active_at ASC`,
    [days]
  );

  if (!res.rows.length) return;

  // Load users currently on an approved LOA so they are exempt from inactivity warnings.
  const loaRes = await query(`SELECT DISTINCT user_id FROM staff_loas WHERE status = 'approved'`).catch(() => ({
    rows: [],
  }));
  const onLoaSet = new Set(loaRes.rows.map((r) => r.user_id));

  const warnedLines = [];
  for (const r of res.rows) {
    if (onLoaSet.has(r.user_id)) continue;

    const member = guild.members.cache.get(r.user_id) || (await guild.members.fetch(r.user_id).catch(() => null));
    if (!member || member.user.bot) continue;

    // Only warn current Staff Team members; exempt LOA role, Suspension role, and UI role holders.
    if (staffRoleId && !member.roles.cache.has(staffRoleId)) continue;
    if (staffCfg.loaRoleId && member.roles.cache.has(staffCfg.loaRoleId)) continue;
    if (infCfg.suspensionRoleId && member.roles.cache.has(infCfg.suspensionRoleId)) continue;
    if (infCfg.uiRoleId && member.roles.cache.has(infCfg.uiRoleId)) continue;

    await query('UPDATE staff_activity SET last_inactivity_warn_at = NOW() WHERE user_id = $1', [r.user_id]).catch(
      () => {}
    );

    if (infCfg.enabled !== false) {
      await issueInfraction(guild, {
        targetUser: member.user,
        issuerUser: client.user,
        stageOverride: 'warn',
        reason: `Automatic inactivity warning: no tracked staff activity for ${days}+ days.`,
        notes: 'Issued automatically by the staff inactivity monitor.',
      }).catch((err) => logError('scheduler:inactivityWarn', err));
    }

    warnedLines.push(
      `<@${r.user_id}> (last active <t:${Math.floor(new Date(r.last_active_at).getTime() / 1000)}:R>) -> Warning issued`
    );
  }

  if (!warnedLines.length) return;

  await sendAuditLog(client, 'staffLogs', {
    title: `Staff Inactivity Warnings Issued (${days}+ days)`,
    subType: 'roster',
    description: warnedLines.join('\n').slice(0, 4000),
    color: 0xd97706,
  });
}

async function processActivityChecks(client) {
  const res = await query(
    `SELECT * FROM activity_checks WHERE status = 'active' AND ends_at <= NOW() LIMIT 10`
  ).catch(() => ({ rows: [] }));
  for (const row of res.rows) {
    await finalizeActivityCheck(client, row).catch((err) => logError('scheduler:activityCheck', err));
  }
}

export function startScheduler(client) {
  if (intervalHandle) return;
  logInfo('scheduler', 'Started 5-second background scheduler.');

  intervalHandle = setInterval(async () => {
    if (!client?.isReady() || !isDatabaseConnected()) return;
    try {
      await processExpiredPunishments(client);
      await processExpiredSuspensions(client);
      await processExpiredLoas(client);
      await processActivityChecks(client);
      await processGiveaways(client);
      await processPolls(client);
      await processReminders(client);
      await processScheduledAnnouncements(client);
      await processDailyBackupAndInactivity(client);
    } catch (err) {
      logError('scheduler', err);
    }
  }, 5_000);
}
