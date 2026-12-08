import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  EmbedBuilder,
  StringSelectMenuBuilder,
} from 'discord.js';
import { getConfig } from '../configStore.js';
import { isDatabaseConnected, query } from '../db.js';
import { getBrandColorInt } from './auditLog.js';

export const ACTIVITY_CHECK_STAGES = [
  { value: 'warn', label: 'Warning' },
  { value: 'strike', label: 'Strike' },
  { value: 'demotion', label: 'Demotion' },
  { value: 'suspension', label: 'Suspension' },
  { value: 'under_investigation', label: 'Under Investigation (UI)' },
  { value: 'termination', label: 'Termination' },
  { value: 'auto', label: 'Auto (Follow Infraction Ladder)' },
];

export function getInactiveMemberIds(row) {
  const targets = Array.isArray(row?.target_member_ids) ? row.target_member_ids : [];
  const voted = new Set(Array.isArray(row?.voted_member_ids) ? row.voted_member_ids : []);
  return targets.filter((id) => !voted.has(id));
}

export function buildActivityCheckEmbed(guild, row) {
  const targets = Array.isArray(row.target_member_ids) ? row.target_member_ids : [];
  const voted = Array.isArray(row.voted_member_ids) ? row.voted_member_ids : [];
  const inactiveCount = Math.max(0, targets.length - voted.length);
  const endsTs = Math.floor(new Date(row.ends_at).getTime() / 1000);
  const ended = row.status === 'ended';
  const serverName = getConfig().settings?.serverName || guild?.name || 'Server';

  const lines = [
    `**Role Checked:** <@&${row.role_id}>`,
    `**Status:** ${ended ? 'Ended' : `Active (ends <t:${endsTs}:R> / <t:${endsTs}:f>)`}`,
    `**Responded:** ${voted.length} / ${targets.length} | **Inactive:** ${inactiveCount}`,
    `**Started By:** <@${row.created_by}>`,
  ];
  if (row.note) lines.push('', `**Note:** ${row.note}`);

  return new EmbedBuilder()
    .setAuthor({
      name: `${serverName} | Activity Check #${row.id}`,
      ...(guild?.iconURL() ? { iconURL: guild.iconURL({ size: 128 }) } : {}),
    })
    .setTitle(ended ? `Activity Check #${row.id} (Ended)` : `Activity Check #${row.id}`)
    .setDescription(lines.join('\n'))
    .setColor(ended ? 0x64748b : getBrandColorInt())
    .setFooter({
      text: ended
        ? 'Use the button below to review inactive members and issue infractions.'
        : 'Click Mark Active below before the timer expires.',
    })
    .setTimestamp();
}

export function buildActivityCheckComponents(row) {
  const targets = Array.isArray(row.target_member_ids) ? row.target_member_ids : [];
  const voted = Array.isArray(row.voted_member_ids) ? row.voted_member_ids : [];
  const inactiveCount = Math.max(0, targets.length - voted.length);

  if (row.status === 'ended') {
    return [
      new ActionRowBuilder().addComponents(
        new ButtonBuilder()
          .setCustomId(`ac_review:${row.id}`)
          .setLabel(`View Inactive & Infract (${inactiveCount})`)
          .setStyle(ButtonStyle.Danger)
      ),
    ];
  }

  return [
    new ActionRowBuilder().addComponents(
      new ButtonBuilder()
        .setCustomId(`ac_vote:${row.id}`)
        .setLabel(`Mark Active (${voted.length})`)
        .setStyle(ButtonStyle.Success),
      new ButtonBuilder()
        .setCustomId(`ac_inactive:${row.id}`)
        .setLabel(`View Inactive (${inactiveCount})`)
        .setStyle(ButtonStyle.Secondary),
      new ButtonBuilder()
        .setCustomId(`ac_end:${row.id}`)
        .setLabel('End Check')
        .setStyle(ButtonStyle.Danger)
    ),
  ];
}

export async function getEligibleInactiveIds(guild, row, excludeLoa = true) {
  const allInactive = getInactiveMemberIds(row);
  if (!excludeLoa || !allInactive.length) {
    return { eligibleIds: allInactive, loaExcludedIds: [] };
  }

  const config = getConfig();
  const loaRoleId = config.settings?.staff?.loaRoleId || '';
  const loaSet = new Set();

  if (isDatabaseConnected()) {
    const loaRes = await query(`SELECT DISTINCT user_id FROM staff_loas WHERE status = 'approved'`).catch(() => ({
      rows: [],
    }));
    for (const r of loaRes.rows) loaSet.add(r.user_id);
  }

  const eligibleIds = [];
  const loaExcludedIds = [];
  for (const uid of allInactive) {
    const member = guild?.members?.cache?.get(uid) || null;
    const hasLoaRole = Boolean(loaRoleId && member?.roles?.cache?.has(loaRoleId));
    if (loaSet.has(uid) || hasLoaRole) {
      loaExcludedIds.push(uid);
    } else {
      eligibleIds.push(uid);
    }
  }
  return { eligibleIds, loaExcludedIds };
}

export async function buildInactiveReviewPayload(guild, row, selectedStage = 'warn', excludeLoa = true) {
  const { eligibleIds, loaExcludedIds } = await getEligibleInactiveIds(guild, row, excludeLoa);
  const stageMeta = ACTIVITY_CHECK_STAGES.find((s) => s.value === selectedStage) || ACTIVITY_CHECK_STAGES[0];

  const shown = eligibleIds.slice(0, 40).map((id) => `<@${id}>`);
  const extra = eligibleIds.length > 40 ? `\n...and ${eligibleIds.length - 40} more.` : '';

  const lines = [
    `**Role:** <@&${row.role_id}>`,
    `**Selected Infraction:** ${stageMeta.label}`,
    `**Inactive Members To Infract (${eligibleIds.length}):**`,
    shown.length ? `${shown.join(', ')}${extra}` : 'None (all members responded or are excluded).',
  ];
  if (excludeLoa && loaExcludedIds.length) {
    lines.push('', `**Excluded on LOA (${loaExcludedIds.length}):** ${loaExcludedIds.slice(0, 20).map((id) => `<@${id}>`).join(', ')}`);
  }

  const embed = new EmbedBuilder()
    .setTitle(`Activity Check #${row.id} | Inactive Members`)
    .setDescription(lines.join('\n').slice(0, 4000))
    .setColor(eligibleIds.length ? 0xb91c1c : 0x10b981)
    .setFooter({ text: 'Choose the infraction type below, then click Mass Infract to apply it to all listed members.' })
    .setTimestamp();

  const loaFlag = excludeLoa ? '1' : '0';
  const stageMenu = new StringSelectMenuBuilder()
    .setCustomId(`ac_review_stage:${row.id}:${loaFlag}`)
    .setPlaceholder('Select infraction type...')
    .addOptions(
      ACTIVITY_CHECK_STAGES.map((s) => ({
        label: s.label,
        value: s.value,
        default: s.value === stageMeta.value,
      }))
    );

  const btnRow = new ActionRowBuilder().addComponents(
    new ButtonBuilder()
      .setCustomId(`ac_review_submit:${row.id}:${stageMeta.value}:${loaFlag}`)
      .setLabel(`Mass Infract (${eligibleIds.length})`)
      .setStyle(ButtonStyle.Danger)
      .setDisabled(eligibleIds.length === 0),
    new ButtonBuilder()
      .setCustomId(`ac_review_loa:${row.id}:${stageMeta.value}:${excludeLoa ? '0' : '1'}`)
      .setLabel(`Exclude LOA: ${excludeLoa ? 'ON' : 'OFF'}`)
      .setStyle(ButtonStyle.Secondary)
  );

  return {
    embeds: [embed],
    components: [new ActionRowBuilder().addComponents(stageMenu), btnRow],
  };
}

export async function finalizeActivityCheck(client, row) {
  if (!row || row.status === 'ended') return row;
  let updated = { ...row, status: 'ended' };
  if (isDatabaseConnected()) {
    const res = await query(
      `UPDATE activity_checks SET status = 'ended' WHERE id = $1 RETURNING *`,
      [row.id]
    ).catch(() => null);
    if (res?.rows?.[0]) updated = res.rows[0];
  }

  const guild = client.guilds.cache.get(updated.guild_id);
  if (guild && updated.channel_id && updated.message_id) {
    const ch =
      guild.channels.cache.get(updated.channel_id) ||
      (await guild.channels.fetch(updated.channel_id).catch(() => null));
    if (ch?.isTextBased()) {
      const msg = await ch.messages.fetch(updated.message_id).catch(() => null);
      if (msg) {
        await msg
          .edit({
            embeds: [buildActivityCheckEmbed(guild, updated)],
            components: buildActivityCheckComponents(updated),
          })
          .catch(() => {});
      }
    }
  }

  return updated;
}
