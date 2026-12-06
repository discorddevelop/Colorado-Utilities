import { AuditLogEvent, Events } from 'discord.js';
import { isDatabaseConnected, query } from '../db.js';
import { fetchRecentAuditExecutor, sendAuditLog, shouldUseAuditLog } from '../utils/auditLog.js';
import { archiveTicketToLogs, isTicketAlreadyArchived } from '../utils/ticketHelper.js';

export default {
  name: Events.ChannelDelete,
  async execute(channel) {
    if (!channel?.guild || !channel.id) return;
    if (isTicketAlreadyArchived(channel.id)) return;

    let ticket = null;
    if (isDatabaseConnected()) {
      const res = await query(`SELECT opener_id, opener_tag, category, status FROM tickets WHERE channel_id = $1`, [
        channel.id,
      ]).catch(() => ({ rows: [] }));
      ticket = res.rows[0] || null;
    }

    if (!ticket) {
      const fields = [
        { name: 'Channel', value: `#${channel.name || channel.id} (\`${channel.id}\`)`, inline: true },
      ];
      if (shouldUseAuditLog('server')) {
        const audit = await fetchRecentAuditExecutor(channel.guild, AuditLogEvent.ChannelDelete, {
          targetId: channel.id,
        });
        if (audit?.executor) {
          fields.push({
            name: 'Deleted By',
            value: `<@${audit.executor.id}> (${audit.executor.tag})`,
            inline: true,
          });
        }
      }
      await sendAuditLog(channel.client, 'serverLogs', {
        title: 'Channel Deleted',
        subType: 'channel',
        fields,
        color: 0xb91c1c,
      });
      return;
    }

    await query(`UPDATE tickets SET status = 'closed', closed_at = NOW() WHERE channel_id = $1`, [channel.id]).catch(
      () => {}
    );

    let actorLabel = 'Channel Deleted Manually';
    if (shouldUseAuditLog('tickets')) {
      const audit = await fetchRecentAuditExecutor(channel.guild, AuditLogEvent.ChannelDelete, {
        targetId: channel.id,
      });
      if (audit?.executor) {
        actorLabel = `${audit.executor.tag} (${audit.executor.id}) (Manual Delete)`;
      }
    }

    await archiveTicketToLogs(channel.guild, {
      channel: null,
      channelId: channel.id,
      channelName: channel.name || channel.id,
      openerId: ticket.opener_id,
      openerTag: ticket.opener_tag,
      category: ticket.category,
      actorLabel,
      reason: 'Ticket channel was deleted manually',
    });
  },
};
