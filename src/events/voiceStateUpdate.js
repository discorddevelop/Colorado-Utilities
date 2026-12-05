import { AuditLogEvent, Events } from 'discord.js';
import { getConfig } from '../configStore.js';
import { isDatabaseConnected, query } from '../db.js';
import { fetchRecentAuditExecutor, sendAuditLog, shouldUseAuditLog } from '../utils/auditLog.js';

const voiceJoinTimes = new Map();

export default {
  name: Events.VoiceStateUpdate,
  async execute(oldState, newState) {
    const member = newState.member || oldState.member;
    if (!member || member.user.bot) return;

    const oldCh = oldState.channel;
    const newCh = newState.channel;
    if (oldCh?.id === newCh?.id) return;

    const staffRoleId = getConfig().settings?.roles?.staff;
    const isStaff = staffRoleId && member.roles.cache.has(staffRoleId);

    if (!oldCh && newCh) {
      if (isStaff) voiceJoinTimes.set(member.id, Date.now());
      await sendAuditLog(member.client, 'voiceLogs', {
        title: 'Voice Channel Joined',
        fields: [
          { name: 'Member', value: `${member.user.tag} (${member.id})`, inline: true },
          { name: 'Channel', value: newCh.name, inline: true },
        ],
        color: 0x10b981,
      });
    } else if (oldCh && !newCh) {
      const joinedAt = voiceJoinTimes.get(member.id);
      voiceJoinTimes.delete(member.id);
      if (isStaff && joinedAt && isDatabaseConnected()) {
        const mins = Math.max(1, Math.round((Date.now() - joinedAt) / 60_000));
        await query(
          `INSERT INTO staff_activity (user_id, voice_minutes, last_active_at)
           VALUES ($1, $2, NOW())
           ON CONFLICT (user_id) DO UPDATE
           SET voice_minutes = staff_activity.voice_minutes + $2, last_active_at = NOW()`,
          [member.id, mins]
        ).catch(() => {});
      }

      const leaveFields = [
        { name: 'Member', value: `${member.user.tag} (${member.id})`, inline: true },
        { name: 'Channel', value: oldCh.name, inline: true },
      ];
      let leaveTitle = 'Voice Channel Left';
      if (shouldUseAuditLog('voice')) {
        const discAudit = await fetchRecentAuditExecutor(member.guild, AuditLogEvent.MemberDisconnect, {
          maxAgeMs: 5000,
        });
        if (discAudit?.executor && discAudit.executor.id !== member.id) {
          leaveTitle = 'Voice Channel Disconnected';
          leaveFields.push({
            name: 'Disconnected By',
            value: `<@${discAudit.executor.id}> (${discAudit.executor.tag})`,
            inline: true,
          });
        }
      }

      await sendAuditLog(member.client, 'voiceLogs', {
        title: leaveTitle,
        subType: 'leave',
        fields: leaveFields,
        color: 0xb91c1c,
      });
    } else if (oldCh && newCh) {
      const moveFields = [
        { name: 'Member', value: `${member.user.tag} (${member.id})`, inline: true },
        { name: 'From', value: oldCh.name, inline: true },
        { name: 'To', value: newCh.name, inline: true },
      ];
      if (shouldUseAuditLog('voice')) {
        const moveAudit = await fetchRecentAuditExecutor(member.guild, AuditLogEvent.MemberMove, {
          channelId: newCh.id,
          maxAgeMs: 5000,
        });
        if (moveAudit?.executor && moveAudit.executor.id !== member.id) {
          moveFields.push({
            name: 'Moved By',
            value: `<@${moveAudit.executor.id}> (${moveAudit.executor.tag})`,
            inline: true,
          });
        }
      }
      await sendAuditLog(member.client, 'voiceLogs', {
        title: 'Voice Channel Moved',
        subType: 'move',
        fields: moveFields,
      });
    }
  },
};
