import { AuditLogEvent, Events } from 'discord.js';
import { fetchRecentAuditExecutor, sendAuditLog, shouldUseAuditLog } from '../utils/auditLog.js';

export default {
  name: Events.GuildBanAdd,
  async execute(ban) {
    if (!ban?.guild || !ban.user) return;
    const fields = [
      { name: 'Member', value: `${ban.user.tag} (${ban.user.id})`, inline: true },
    ];

    if (shouldUseAuditLog('server')) {
      const audit = await fetchRecentAuditExecutor(ban.guild, AuditLogEvent.MemberBanAdd, {
        targetId: ban.user.id,
      });
      if (audit?.executor) {
        // Avoid double-logging bans already issued by this bot.
        if (audit.executor.id === ban.client.user?.id) return;
        fields.push({
          name: 'Banned By',
          value: `<@${audit.executor.id}> (${audit.executor.tag})`,
          inline: true,
        });
      }
      if (audit?.reason || ban.reason) {
        fields.push({ name: 'Reason', value: audit?.reason || ban.reason, inline: false });
      }
    }

    await sendAuditLog(ban.client, 'serverLogs', {
      title: 'Member Banned',
      subType: 'ban',
      fields,
      color: 0xb91c1c,
    });
  },
};
