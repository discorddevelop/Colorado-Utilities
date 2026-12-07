import { AuditLogEvent, Events } from 'discord.js';
import { isDatabaseConnected, query } from '../db.js';
import { fetchRecentAuditExecutor, sendAuditLog, shouldUseAuditLog } from '../utils/auditLog.js';

const suppressedRoleChanges = new Map();

export function markRoleChangeLogged(userId, roleIds) {
  if (!userId || !Array.isArray(roleIds)) return;
  const expiresAt = Date.now() + 8_000;
  for (const rId of roleIds) {
    if (!rId) continue;
    const key = `${userId}:${rId}`;
    suppressedRoleChanges.set(key, expiresAt);
  }
  if (suppressedRoleChanges.size > 500) {
    const now = Date.now();
    for (const [k, exp] of suppressedRoleChanges.entries()) {
      if (exp <= now) suppressedRoleChanges.delete(k);
    }
  }
}

function isRoleChangeSuppressed(userId, roleId) {
  const key = `${userId}:${roleId}`;
  const exp = suppressedRoleChanges.get(key);
  if (!exp) return false;
  if (exp <= Date.now()) {
    suppressedRoleChanges.delete(key);
    return false;
  }
  suppressedRoleChanges.delete(key);
  return true;
}

export default {
  name: Events.GuildMemberUpdate,
  async execute(oldMember, newMember) {
    const useAudit = shouldUseAuditLog('members');

    // If oldMember is partial (uncached), fall back to Discord Audit Log for role changes so they are not silently dropped.
    if (oldMember.partial) {
      if (!useAudit) return;
      try {
        await new Promise((r) => setTimeout(r, 350));
        const logs = await newMember.guild
          .fetchAuditLogs({ type: AuditLogEvent.MemberRoleUpdate, limit: 5 })
          .catch(() => null);
        const now = Date.now();
        const entry = logs?.entries?.find(
          (e) => e.target?.id === newMember.id && now - e.createdTimestamp <= 6000
        );
        if (!entry || !Array.isArray(entry.changes)) return;

        const addedNames = [];
        const removedNames = [];
        for (const ch of entry.changes) {
          if (ch.key === '$add' && Array.isArray(ch.new)) {
            for (const item of ch.new) {
              if (!isRoleChangeSuppressed(newMember.id, item.id)) {
                addedNames.push(item.name || item.id);
              }
            }
          } else if (ch.key === '$remove' && Array.isArray(ch.new)) {
            for (const item of ch.new) {
              if (!isRoleChangeSuppressed(newMember.id, item.id)) {
                removedNames.push(item.name || item.id);
              }
            }
          }
        }
        if (!addedNames.length && !removedNames.length) return;

        const addedList = addedNames.join(', ');
        const removedList = removedNames.join(', ');
        if (isDatabaseConnected()) {
          const detail = [addedList ? `+ ${addedList}` : '', removedList ? `- ${removedList}` : '']
            .filter(Boolean)
            .join(' | ');
          await query(
            `INSERT INTO member_history (user_id, event_type, details) VALUES ($1, 'roles', $2)`,
            [newMember.id, detail]
          ).catch(() => {});
        }

        const fields = [{ name: 'Member', value: `${newMember.user.tag} (${newMember.id})`, inline: true }];
        if (entry.executor) {
          fields.push({ name: 'Updated By', value: `<@${entry.executor.id}> (${entry.executor.tag})`, inline: true });
        }
        if (entry.reason) {
          fields.push({ name: 'Reason', value: entry.reason, inline: false });
        }
        if (addedList) fields.push({ name: 'Added', value: addedList, inline: false });
        if (removedList) fields.push({ name: 'Removed', value: removedList, inline: false });

        await sendAuditLog(newMember.client, 'roleLogs', {
          title: 'Member Roles Updated',
          subType: 'role',
          fields,
        });
      } catch {
        // Non-fatal
      }
      return;
    }

    if (oldMember.nickname !== newMember.nickname) {
      const fields = [
        { name: 'Member', value: `${newMember.user.tag} (${newMember.id})`, inline: true },
        { name: 'Before', value: oldMember.nickname || '(none)', inline: true },
        { name: 'After', value: newMember.nickname || '(none)', inline: true },
      ];
      if (useAudit) {
        const audit = await fetchRecentAuditExecutor(newMember.guild, AuditLogEvent.MemberUpdate, {
          targetId: newMember.id,
        });
        if (audit?.executor) {
          fields.push({ name: 'Changed By', value: `<@${audit.executor.id}> (${audit.executor.tag})`, inline: true });
        }
      }
      await sendAuditLog(newMember.client, 'memberLogs', {
        title: 'Nickname Changed',
        subType: 'nick',
        fields,
      });
    }

    const added = newMember.roles.cache.filter(
      (r) => !oldMember.roles.cache.has(r.id) && !isRoleChangeSuppressed(newMember.id, r.id)
    );
    const removed = oldMember.roles.cache.filter(
      (r) => !newMember.roles.cache.has(r.id) && !isRoleChangeSuppressed(newMember.id, r.id)
    );

    if (added.size || removed.size) {
      const addedList = added.map((r) => r.name).join(', ');
      const removedList = removed.map((r) => r.name).join(', ');

      if (isDatabaseConnected()) {
        const detail = [addedList ? `+ ${addedList}` : '', removedList ? `- ${removedList}` : '']
          .filter(Boolean)
          .join(' | ');
        await query(
          `INSERT INTO member_history (user_id, event_type, details) VALUES ($1, 'roles', $2)`,
          [newMember.id, detail]
        ).catch(() => {});
      }

      const fields = [{ name: 'Member', value: `${newMember.user.tag} (${newMember.id})`, inline: true }];
      if (useAudit) {
        const audit = await fetchRecentAuditExecutor(newMember.guild, AuditLogEvent.MemberRoleUpdate, {
          targetId: newMember.id,
        });
        if (audit?.executor) {
          fields.push({ name: 'Updated By', value: `<@${audit.executor.id}> (${audit.executor.tag})`, inline: true });
        }
        if (audit?.reason) {
          fields.push({ name: 'Reason', value: audit.reason, inline: false });
        }
      }
      if (addedList) fields.push({ name: 'Added', value: addedList, inline: false });
      if (removedList) fields.push({ name: 'Removed', value: removedList, inline: false });

      await sendAuditLog(newMember.client, 'roleLogs', {
        title: 'Member Roles Updated',
        subType: 'role',
        fields,
      });
    }
  },
};
