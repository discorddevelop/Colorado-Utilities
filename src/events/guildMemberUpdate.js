import { AuditLogEvent, Events } from 'discord.js';
import { isDatabaseConnected, query } from '../db.js';
import { fetchRecentAuditExecutor, sendAuditLog, shouldUseAuditLog } from '../utils/auditLog.js';

export default {
  name: Events.GuildMemberUpdate,
  async execute(oldMember, newMember) {
    // Ignore partial oldMember states (uncached members have empty old roles/nickname and would log fake diffs).
    if (oldMember.partial) return;
    const useAudit = shouldUseAuditLog('members');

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

    const added = newMember.roles.cache.filter((r) => !oldMember.roles.cache.has(r.id));
    const removed = oldMember.roles.cache.filter((r) => !newMember.roles.cache.has(r.id));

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
