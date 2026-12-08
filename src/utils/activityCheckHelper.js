import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  ContainerBuilder,
  EmbedBuilder,
  MessageFlags,
  SectionBuilder,
  SeparatorBuilder,
  StringSelectMenuBuilder,
  TextDisplayBuilder,
} from 'discord.js';
import { getConfig } from '../configStore.js';
import { isDatabaseConnected, query } from '../db.js';
import { getBrandColorInt } from './auditLog.js';
import { canManageInfraction } from './infractionHelper.js';
import { hasRoleOrAbove, isBotAdmin } from './permissions.js';

const DEFAULT_LOA_ROLE_ID = '1559369211413794816';

export const ACTIVITY_CHECK_STAGES = [
  { value: 'termination', label: 'Termination', style: ButtonStyle.Danger },
  { value: 'none', label: 'None', style: ButtonStyle.Secondary },
  { value: 'strike', label: 'Strike', style: ButtonStyle.Primary },
  { value: 'demotion', label: 'Demotion', style: ButtonStyle.Primary },
  { value: 'suspension', label: 'Suspension', style: ButtonStyle.Danger },
];

const STAGE_ORDER = ACTIVITY_CHECK_STAGES.map((s) => s.value);
const STAGE_MAP = new Map(ACTIVITY_CHECK_STAGES.map((s) => [s.value, s]));

const reviewSessions = new Map(); // `${checkId}:${reviewerId}` -> { checkId, reviewerId, assignments: Map, loaExcludedIds: [], page: 0, expiresAt }
const REVIEW_TTL_MS = 30 * 60 * 1000;
const PAGE_SIZE = 8;

export function canManageActivityCheck(member, guild) {
  if (!member || !guild) return false;
  if (isBotAdmin(member, guild)) return true;
  const minRoleId = getConfig().settings?.staff?.activityCheckApproverMinRoleId || '';
  if (minRoleId) {
    return hasRoleOrAbove(member, minRoleId);
  }
  return canManageInfraction(member, guild);
}

export async function isMemberOnLoa(guild, userId, member = null) {
  const loaRoleId = getConfig().settings?.staff?.loaRoleId || DEFAULT_LOA_ROLE_ID;
  const m = member || guild?.members?.cache?.get(userId) || null;
  if (loaRoleId && m?.roles?.cache?.has(loaRoleId)) return true;
  if (isDatabaseConnected()) {
    const res = await query(
      `SELECT 1 FROM staff_loas WHERE user_id = $1 AND status = 'approved' LIMIT 1`,
      [userId]
    ).catch(() => ({ rows: [] }));
    if (res.rows.length) return true;
  }
  return false;
}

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

export async function getEligibleInactiveIds(guild, row) {
  const allInactive = getInactiveMemberIds(row);
  if (!allInactive.length) return { eligibleIds: [], loaExcludedIds: [] };

  const loaRoleId = getConfig().settings?.staff?.loaRoleId || DEFAULT_LOA_ROLE_ID;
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

export async function getOrCreateReviewSession(guild, row, reviewerId, reset = false) {
  const key = `${row.id}:${reviewerId}`;
  const existing = reviewSessions.get(key);
  if (!reset && existing && existing.expiresAt > Date.now()) {
    existing.expiresAt = Date.now() + REVIEW_TTL_MS;
    return existing;
  }

  const { eligibleIds, loaExcludedIds } = await getEligibleInactiveIds(guild, row);
  const assignments = new Map();
  for (const uid of eligibleIds) {
    assignments.set(uid, 'termination');
  }

  const session = {
    checkId: row.id,
    roleId: row.role_id,
    roleName: row.role_name,
    reviewerId,
    assignments,
    loaExcludedIds,
    page: 0,
    expiresAt: Date.now() + REVIEW_TTL_MS,
  };
  reviewSessions.set(key, session);
  return session;
}

export function getReviewSession(checkId, reviewerId) {
  const key = `${checkId}:${reviewerId}`;
  const session = reviewSessions.get(key);
  if (!session) return null;
  if (session.expiresAt <= Date.now()) {
    reviewSessions.delete(key);
    return null;
  }
  session.expiresAt = Date.now() + REVIEW_TTL_MS;
  return session;
}

export function deleteReviewSession(checkId, reviewerId) {
  reviewSessions.delete(`${checkId}:${reviewerId}`);
}

export function cycleMemberReviewStage(session, userId) {
  const current = session.assignments.get(userId) || 'termination';
  const idx = STAGE_ORDER.indexOf(current);
  const next = STAGE_ORDER[(idx + 1) % STAGE_ORDER.length];
  session.assignments.set(userId, next);
  return next;
}

export function setAllReviewStage(session, stage) {
  const valid = STAGE_MAP.has(stage) ? stage : 'termination';
  for (const uid of session.assignments.keys()) {
    session.assignments.set(uid, valid);
  }
}

export function buildReviewV2Payload(session) {
  const entries = Array.from(session.assignments.entries());
  const totalPages = Math.max(1, Math.ceil(entries.length / PAGE_SIZE));
  const safePage = Math.min(Math.max(0, session.page || 0), totalPages - 1);
  session.page = safePage;

  const counts = {};
  let toInfractCount = 0;
  for (const [, stage] of entries) {
    counts[stage] = (counts[stage] || 0) + 1;
    if (stage !== 'none') toInfractCount += 1;
  }

  const summaryParts = ACTIVITY_CHECK_STAGES.filter((s) => counts[s.value]).map(
    (s) => `${s.label}: **${counts[s.value]}**`
  );

  const headerLines = [
    `### Activity Check #${session.checkId} | Review Inactive (${entries.length})`,
    `**Role:** <@&${session.roleId}> | ${summaryParts.join(' | ') || 'No inactive members'}`,
  ];
  if (session.loaExcludedIds.length) {
    headerLines.push(`**Exempt on LOA (${session.loaExcludedIds.length}):** ${session.loaExcludedIds.slice(0, 15).map((id) => `<@${id}>`).join(', ')}`);
  }
  headerLines.push('Click the button next to any member to cycle their infraction (`Termination -> None -> Strike -> Demotion -> Suspension`), or set everyone at once below.');

  const container = new ContainerBuilder()
    .setAccentColor(toInfractCount ? 0xb91c1c : 0x10b981)
    .addTextDisplayComponents(new TextDisplayBuilder().setContent(headerLines.join('\n')));

  if (entries.length) {
    const bulkSelect = new StringSelectMenuBuilder()
      .setCustomId(`ac_rev_all:${session.checkId}`)
      .setPlaceholder('Set everyone to...')
      .addOptions(
        ACTIVITY_CHECK_STAGES.map((s) => ({
          label: `Set Everyone: ${s.label}`,
          value: s.value,
        }))
      );
    container.addActionRowComponents(new ActionRowBuilder().addComponents(bulkSelect));
    container.addSeparatorComponents(new SeparatorBuilder());

    const slice = entries.slice(safePage * PAGE_SIZE, safePage * PAGE_SIZE + PAGE_SIZE);
    for (const [uid, stage] of slice) {
      const meta = STAGE_MAP.get(stage) || ACTIVITY_CHECK_STAGES[0];
      const section = new SectionBuilder()
        .addTextDisplayComponents(new TextDisplayBuilder().setContent(`<@${uid}>`))
        .setButtonAccessory(
          new ButtonBuilder()
            .setCustomId(`ac_rev_cycle:${session.checkId}:${uid}:${safePage}`)
            .setLabel(meta.label)
            .setStyle(meta.style)
        );
      container.addSectionComponents(section);
    }

    container.addSeparatorComponents(new SeparatorBuilder());
  }

  const footerBtns = [
    new ButtonBuilder()
      .setCustomId(`ac_rev_submit:${session.checkId}`)
      .setLabel(`Submit Infractions (${toInfractCount})`)
      .setStyle(ButtonStyle.Danger)
      .setDisabled(toInfractCount === 0),
  ];

  if (totalPages > 1) {
    footerBtns.push(
      new ButtonBuilder()
        .setCustomId(`ac_rev_page:${session.checkId}:${safePage - 1}`)
        .setLabel('Prev')
        .setStyle(ButtonStyle.Secondary)
        .setDisabled(safePage <= 0),
      new ButtonBuilder()
        .setCustomId(`ac_rev_page:${session.checkId}:${safePage + 1}`)
        .setLabel(`Next (${safePage + 1}/${totalPages})`)
        .setStyle(ButtonStyle.Secondary)
        .setDisabled(safePage >= totalPages - 1)
    );
  }

  container.addActionRowComponents(new ActionRowBuilder().addComponents(...footerBtns));

  return {
    components: [container],
    flags: MessageFlags.IsComponentsV2 | MessageFlags.Ephemeral,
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
