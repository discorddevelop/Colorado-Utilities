import { AuditLogEvent, Events } from 'discord.js';
import { fetchRecentAuditExecutor, sendAuditLog, shouldUseAuditLog } from '../utils/auditLog.js';

export default {
  name: Events.GuildRoleCreate,
  async execute(role) {
    if (!role?.guild) return;
    const fields = [
      { name: 'Role', value: `${role.name} (\`${role.id}\`)`, inline: true },
    ];

    if (shouldUseAuditLog('server')) {
      const audit = await fetchRecentAuditExecutor(role.guild, AuditLogEvent.RoleCreate, {
        targetId: role.id,
      });
      if (audit?.executor) {
        fields.push({
          name: 'Created By',
          value: `<@${audit.executor.id}> (${audit.executor.tag})`,
          inline: true,
        });
      }
    }

    await sendAuditLog(role.client, 'serverLogs', {
      title: 'Role Created',
      subType: 'role',
      fields,
      color: 0x10b981,
    });
  },
};
