import { AuditLogEvent, Events } from 'discord.js';
import { isDatabaseConnected, query } from '../db.js';
import { fetchRecentAuditExecutor, shouldUseAuditLog } from '../utils/auditLog.js';
import { archiveTicketToLogs, isTicketAlreadyArchived } from '../utils/ticketHelper.js';

export default {
  name: Events.ChannelDelete,
  async execute(channel) {
    if (!channel?.guild || !channel.id) return;
    if (isTicketAlreadyArchived(channel.id)) return;
    if (!isDatabaseConnected()) return;

    const res = await query(`SELECT opener_id, opener_tag, category, status FROM tickets WHERE channel_id = $1`, [
      channel.id,
    ]).catch(() => ({ rows: [] }));
    const ticket = res.rows[0];
    if (!ticket) return;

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
      reason: 'Ticket channel was deleted before using Close Ticket; archived from saved database records.',
    });
  },
};
