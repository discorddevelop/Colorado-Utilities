import { AuditLogEvent, Events } from 'discord.js';
import { fetchRecentAuditExecutor, sendAuditLog, shouldUseAuditLog } from '../utils/auditLog.js';

export default {
  name: Events.GuildBanRemove,
  async execute(ban) {
    if (!ban?.guild || !ban.user) return;
    const fields = [
      { name: 'Member', value: `${ban.user.tag} (${ban.user.id})`, inline: true },
    ];

    if (shouldUseAuditLog('server')) {
      const audit = await fetchRecentAuditExecutor(ban.guild, AuditLogEvent.MemberBanRemove, {
        targetId: ban.user.id,
      });
      if (audit?.executor) {
        if (audit.executor.id === ban.client.user?.id) return;
        fields.push({
          name: 'Unbanned By',
          value: `<@${audit.executor.id}> (${audit.executor.tag})`,
          inline: true,
        });
      }
    }

    await sendAuditLog(ban.client, 'serverLogs', {
      title: 'Member Unbanned',
      subType: 'ban',
      fields,
      color: 0x10b981,
    });
  },
};
