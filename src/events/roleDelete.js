import { AuditLogEvent, Events } from 'discord.js';
import { fetchRecentAuditExecutor, sendAuditLog, shouldUseAuditLog } from '../utils/auditLog.js';

export default {
  name: Events.GuildRoleDelete,
  async execute(role) {
    if (!role?.guild) return;
    const fields = [
      { name: 'Role', value: `${role.name} (\`${role.id}\`)`, inline: true },
    ];

    if (shouldUseAuditLog('server')) {
      const audit = await fetchRecentAuditExecutor(role.guild, AuditLogEvent.RoleDelete, {
        targetId: role.id,
      });
      if (audit?.executor) {
        fields.push({
          name: 'Deleted By',
          value: `<@${audit.executor.id}> (${audit.executor.tag})`,
          inline: true,
        });
      }
    }

    await sendAuditLog(role.client, 'serverLogs', {
      title: 'Role Deleted',
      subType: 'role',
      fields,
      color: 0xb91c1c,
    });
  },
};
