import { AttachmentBuilder, AuditLogEvent, Events } from 'discord.js';
import { getConfig } from '../configStore.js';
import { isDatabaseConnected, query } from '../db.js';
import { fetchRecentAuditExecutor, isIgnoredLogSourceChannel, sendAuditLog, shouldUseAuditLog } from '../utils/auditLog.js';
import { isDotCommandContent, isSuppressedDelete } from '../utils/dotCommands.js';
import {
  consumeCachedMediaFiles,
  deleteCachedMessage,
  getCachedMessage,
  isMediaAttachment,
} from '../utils/messageCache.js';

export default {
  name: Events.MessageDelete,
  async execute(message) {
    if (!message?.guild) return;

    const cached = await getCachedMessage(message.id);
    deleteCachedMessage(message.id);

    // Always mark deleted ticket messages in PostgreSQL (even if uncached after a restart or channel rename).
    let ticketRow = null;
    if (isDatabaseConnected()) {
      const upd = await query(
        `UPDATE ticket_messages
         SET deleted = TRUE, deleted_at = NOW()
         WHERE message_id = $1
         RETURNING author_id, author_tag, content`,
        [message.id]
      ).catch(() => ({ rows: [] }));
      ticketRow = upd.rows[0] || null;
    }

    if (message.author?.bot) return;
    if (isIgnoredLogSourceChannel(message.channelId)) return;
    if (isSuppressedDelete(message.id)) return;

    const content =
      typeof message.content === 'string' && !message.partial
        ? message.content
        : cached?.content ?? ticketRow?.content ?? null;

    if (content && isDotCommandContent(content)) return;

    const authorId = message.author?.id || cached?.authorId || ticketRow?.author_id || null;
    const authorDisplay = message.author
      ? `${message.author.tag} (${message.author.id})`
      : cached?.authorTag
      ? `${cached.authorTag} (${cached.authorId || 'unknown'})`
      : ticketRow?.author_tag
      ? `${ticketRow.author_tag} (${ticketRow.author_id || 'unknown'})`
      : 'Unknown (sent before last bot restart)';

    const fields = [
      { name: 'Author', value: authorDisplay, inline: true },
      { name: 'Channel', value: `<#${message.channelId}>`, inline: true },
    ];

    if (shouldUseAuditLog('messages')) {
      const audit = await fetchRecentAuditExecutor(message.guild, AuditLogEvent.MessageDelete, {
        targetId: authorId,
        channelId: message.channelId,
      });
      if (audit?.executor) {
        fields.push({
          name: 'Deleted By',
          value: `<@${audit.executor.id}> (${audit.executor.tag})`,
          inline: true,
        });
      }
    }

    const liveAtts = message.attachments?.size
      ? Array.from(message.attachments.values()).map((a) => ({
          name: a.name || 'media',
          url: a.url,
          proxyURL: a.proxyURL || a.url,
          contentType: a.contentType || '',
          size: a.size || 0,
        }))
      : [];
    const allAtts = liveAtts.length ? liveAtts : cached?.attachments || [];
    const mediaAtts = allAtts.filter(isMediaAttachment);

    if (mediaAtts.length) {
      const recovered = await consumeCachedMediaFiles(message.id, mediaAtts);
      const attachments = [];
      let previewImageName = null;

      recovered.forEach((f, idx) => {
        const cleanName = String(f.name || `deleted_${idx + 1}`).replace(/[^a-zA-Z0-9._-]/g, '_');
        const safeName = `${idx + 1}_${cleanName}`;
        attachments.push(new AttachmentBuilder(f.buffer, { name: safeName }));
        if (!previewImageName && String(f.contentType || '').toLowerCase().startsWith('image/')) {
          previewImageName = safeName;
        }
      });

      const mediaFields = fields.slice();
      if (content && content.trim()) {
        mediaFields.push({ name: 'Caption / Text', value: content.slice(0, 1000), inline: false });
      }
      mediaFields.push({
        name: `Deleted Media (${mediaAtts.length})`,
        value: mediaAtts
          .map((a) => a.name || 'media')
          .slice(0, 10)
          .join(', ')
          .slice(0, 1000),
        inline: false,
      });

      await sendAuditLog(message.client, 'mediaLogs', {
        title: 'Media Deleted',
        subType: 'delete',
        sourceChannelId: message.channelId,
        fields: mediaFields,
        color: 0xb91c1c,
        files: attachments,
        imageUrl: previewImageName ? `attachment://${previewImageName}` : null,
      });

      // If a dedicated Media Logs channel is set and the message had no text, skip duplicating it in Message Logs.
      const hasDedicatedMediaLogs = Boolean(getConfig().settings?.channels?.mediaLogs);
      if (hasDedicatedMediaLogs && (!content || !content.trim())) {
        return;
      }
    }

    fields.push({
      name: 'Content',
      value:
        content === null
          ? '*(unavailable: message was sent before last bot restart)*'
          : (content || '(no text content)').slice(0, 1000),
      inline: false,
    });

    await sendAuditLog(message.client, 'messageLogs', {
      title: 'Message Deleted',
      subType: 'delete',
      sourceChannelId: message.channelId,
      fields,
      color: 0xb91c1c,
    });
  },
};
