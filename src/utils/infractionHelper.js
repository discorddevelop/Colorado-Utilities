import {
  ActionRowBuilder,
  AttachmentBuilder,
  ButtonBuilder,
  ButtonStyle,
  ChannelType,
  EmbedBuilder,
  FileUploadBuilder,
  LabelBuilder,
  ModalBuilder,
  PermissionFlagsBits,
  StringSelectMenuBuilder,
  TextInputBuilder,
  TextInputStyle,
  UserSelectMenuBuilder,
} from 'discord.js';
import { getConfig } from '../configStore.js';
import { isDatabaseConnected, query } from '../db.js';
import { getBrandColorInt, sendAuditLog } from './auditLog.js';
import { sendMemberDm } from './dmNotice.js';
import { parseDurationMs } from './duration.js';
import { hasRoleOrAbove, isBotAdmin } from './permissions.js';
import { LOWEST_PERSONNEL_ROLE_ID, STAFF_TEAM_ROLE_ID, syncMemberStaffNickname } from './staffHierarchy.js';

const pendingDrafts = new Map();
const DRAFT_TTL_MS = 30 * 60 * 1000;

export const NON_APPEALABLE_STAGES = new Set(['suspension', 'under_investigation']);
export const APPEAL_COOLDOWN_MS = 12 * 60 * 60 * 1000;
export const APPEAL_WINDOW_MS = 48 * 60 * 60 * 1000;

export function formatCaseCode(id, date = new Date()) {
  const d = date instanceof Date ? date : new Date(date || Date.now());
  const y = d.getUTCFullYear();
  const m = String(d.getUTCMonth() + 1).padStart(2, '0');
  const day = String(d.getUTCDate()).padStart(2, '0');
  return `INF-${y}${m}${day}-${String(id).padStart(3, '0')}`;
}

export function getRowCaseCode(row) {
  if (!row) return 'INF-UNKNOWN';
  return row.case_code || formatCaseCode(row.id, row.created_at);
}

export async function findInfractionByIdentifier(identifier) {
  if (!isDatabaseConnected() || !identifier) return null;
  const raw = String(identifier).trim();
  if (!raw) return null;

  if (/^\d+$/.test(raw)) {
    const res = await query('SELECT * FROM staff_infractions WHERE id = $1', [Number(raw)]);
    return res.rows[0] || null;
  }

  const byCode = await query('SELECT * FROM staff_infractions WHERE UPPER(case_code) = UPPER($1) LIMIT 1', [raw]);
  if (byCode.rows[0]) return byCode.rows[0];

  const tailNum = raw.match(/(\d+)$/);
  if (tailNum) {
    const res = await query('SELECT * FROM staff_infractions WHERE id = $1', [Number(tailNum[1])]);
    return res.rows[0] || null;
  }
  return null;
}

export async function searchInfractionsForAutocomplete({
  queryText = '',
  userId = null,
  activeOnly = false,
  fallbackToAll = false,
  limit = 25,
} = {}) {
  if (!isDatabaseConnected()) return [];
  const infCfg = getConfig().settings?.infractions || {};
  const q = String(queryText || '').trim().toLowerCase();
  const tokens = q ? q.split(/\s+/).filter(Boolean) : [];

  const runSearch = async (onlyActive) => {
    const whereParts = [];
    const params = [];
    if (userId) {
      params.push(userId);
      whereParts.push(`user_id = $${params.length}`);
    }
    if (onlyActive) {
      whereParts.push(`active = TRUE AND (status IS NULL OR status = 'active')`);
    }
    const whereClause = whereParts.length ? `WHERE ${whereParts.join(' AND ')}` : '';

    const res = await query(
      `SELECT id, case_code, user_id, user_tag, stage, stage_number, duration, reason, active, status, created_at
       FROM staff_infractions
       ${whereClause}
       ORDER BY id DESC
       LIMIT 200`,
      params
    );

    const choices = [];
    for (const r of res.rows) {
      const code = getRowCaseCode(r);
      const label = formatStageLabel(r.stage, r.stage_number, infCfg, r.duration);
      const d = new Date(r.created_at);
      const dateStr = d.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });
      const isoDate = d.toISOString().slice(0, 10);
      const dmyDate = `${String(d.getUTCDate()).padStart(2, '0')}/${String(d.getUTCMonth() + 1).padStart(2, '0')}/${d.getUTCFullYear()}`;
      const mdyDate = `${String(d.getUTCMonth() + 1).padStart(2, '0')}/${String(d.getUTCDate()).padStart(2, '0')}/${d.getUTCFullYear()}`;
      const effStatus = (
        !r.active && (!r.status || r.status === 'active') ? 'ended' : r.status || (r.active ? 'active' : 'ended')
      ).toUpperCase();
      const stageWords = String(r.stage || '').replace(/_/g, ' ');

      if (tokens.length) {
        const hay = `${code} #${r.id} ${r.id} ${r.user_tag} ${r.user_id} ${label} ${r.stage} ${stageWords} ${dateStr} ${isoDate} ${dmyDate} ${mdyDate} ${effStatus} ${r.reason || ''}`.toLowerCase();
        if (!tokens.every((tok) => hay.includes(tok))) continue;
      }

      const shortUser = String(r.user_tag || r.user_id).split('#')[0];
      const name = `${code} | ${shortUser} | ${label} | ${dateStr} [${effStatus}]`.slice(0, 100);
      choices.push({ name, value: code });
      if (choices.length >= Math.min(limit, 25)) break;
    }
    return choices;
  };

  const results = await runSearch(activeOnly);
  if (results.length || !activeOnly || !fallbackToAll) return results;
  return runSearch(false);
}

export async function buildHistoryPagePayload(guild, user, page = 0) {
  const infCfg = getConfig().settings?.infractions || {};
  const pageSize = 5;

  const [counts, totalsRes] = await Promise.all([
    getActiveInfractionCounts(user.id),
    query(
      `SELECT
         COUNT(*) FILTER (WHERE active = TRUE AND (status IS NULL OR status = 'active'))::int AS active_count,
         COUNT(*) FILTER (WHERE active = FALSE OR status IN ('revoked', 'ended'))::int AS ended_count,
         COUNT(*) FILTER (WHERE status = 'pending')::int AS pending_count,
         COUNT(*)::int AS total_count
       FROM staff_infractions WHERE user_id = $1`,
      [user.id]
    ),
  ]);

  const totals = totalsRes.rows[0] || { active_count: 0, ended_count: 0, pending_count: 0, total_count: 0 };
  const totalPages = Math.max(1, Math.ceil(totals.total_count / pageSize));
  const safePage = Math.min(Math.max(0, Number(page) || 0), totalPages - 1);
  const offset = safePage * pageSize;

  const res = await query(
    `SELECT * FROM staff_infractions WHERE user_id = $1 ORDER BY id DESC LIMIT $2 OFFSET $3`,
    [user.id, pageSize, offset]
  );

  const lines = res.rows.map((r) => {
    const code = getRowCaseCode(r);
    const effStatus = (!r.active && (!r.status || r.status === 'active') ? 'ended' : r.status || (r.active ? 'active' : 'ended')).toUpperCase();
    const label = formatStageLabel(r.stage, r.stage_number, infCfg, r.duration);
    const ts = Math.floor(new Date(r.created_at).getTime() / 1000);
    const extras = [];
    if (r.proof_url || r.proof_note) extras.push('Proof attached');
    if (r.notes) extras.push('Has notes');
    if (effStatus === 'REVOKED' && r.revoked_by) extras.push(`Revoked by ${r.revoked_by}`);
    const extraStr = extras.length ? ` (${extras.join(', ')})` : '';
    return `**${code}** \`[${effStatus}]\` **${label}** (<t:${ts}:d>) by <@${r.issuer_id}>\n> ${r.reason}${extraStr}`;
  });

  const serverName = getConfig().settings?.serverName || guild?.name || 'Server';
  const embed = new EmbedBuilder()
    .setAuthor({
      name: `${serverName} | Infraction History`,
      ...(guild?.iconURL() ? { iconURL: guild.iconURL({ size: 128 }) } : {}),
    })
    .setTitle(`Staff History: ${user.tag || user.username}`)
    .setThumbnail(user.displayAvatarURL?.({ size: 128 }) || null)
    .setColor(getBrandColorInt())
    .setDescription(
      [
        `**Active:** ${totals.active_count} | **Ended/Revoked:** ${totals.ended_count} | **Pending:** ${totals.pending_count} | **Total:** ${totals.total_count}`,
        `**Ladder:** Warnings ${counts.warnings}/${infCfg.maxWarnings || 3} | Strikes ${counts.strikes}/${infCfg.maxStrikes || 3}`,
        '',
        lines.length ? lines.join('\n\n') : 'No infractions on record.',
      ].join('\n')
    )
    .setFooter({ text: `Page ${safePage + 1} of ${totalPages} | Use /history case:<ID> to inspect, edit, or revoke a case` })
    .setTimestamp();

  const components =
    totalPages > 1
      ? [
          new ActionRowBuilder().addComponents(
            new ButtonBuilder()
              .setCustomId(`history_page:${user.id}:${safePage - 1}`)
              .setLabel('Newer')
              .setStyle(ButtonStyle.Secondary)
              .setDisabled(safePage <= 0),
            new ButtonBuilder()
              .setCustomId(`history_page:${user.id}:${safePage + 1}`)
              .setLabel('Older')
              .setStyle(ButtonStyle.Secondary)
              .setDisabled(safePage >= totalPages - 1)
          ),
        ]
      : [];

  return { embeds: [embed], components };
}

export function createInfractionDraft(data) {
  const id = `${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
  const draft = {
    id,
    createdAt: Date.now(),
    expiresAt: Date.now() + DRAFT_TTL_MS,
    ...data,
  };
  pendingDrafts.set(id, draft);
  return draft;
}

export function getInfractionDraft(id) {
  const draft = pendingDrafts.get(id);
  if (!draft) return null;
  if (Date.now() > draft.expiresAt) {
    pendingDrafts.delete(id);
    return null;
  }
  return draft;
}

export function getDraftTargets(draft) {
  if (Array.isArray(draft?.targets) && draft.targets.length) {
    return draft.targets;
  }
  if (draft?.targetId) {
    return [
      {
        id: draft.targetId,
        tag: draft.targetTag || draft.targetId,
        avatarUrl: draft.targetAvatarUrl || null,
      },
    ];
  }
  return [];
}

const WARN_STOP_WORDS = new Set([
  'the', 'and', 'for', 'with', 'that', 'this', 'from', 'have', 'has', 'had', 'was', 'were', 'are', 'been',
  'being', 'not', 'you', 'your', 'they', 'them', 'their', 'his', 'her', 'she', 'him', 'its', 'our', 'who',
  'what', 'when', 'where', 'why', 'how', 'all', 'any', 'can', 'did', 'does', 'done', 'got', 'get', 'getting',
  'just', 'very', 'too', 'also', 'into', 'onto', 'over', 'under', 'about', 'after', 'before', 'again',
  'staff', 'member', 'user', 'warn', 'warning', 'rule', 'rules', 'please', 'stop', 'dont', 'didnt',
]);

function extractWarnKeywords(text) {
  return String(text || '')
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .split(/\s+/)
    .map((w) => w.trim())
    .filter((w) => w.length >= 3 && !WARN_STOP_WORDS.has(w));
}

function wordsRoughlyMatch(a, b) {
  if (a === b) return true;
  const minLen = Math.min(a.length, b.length);
  if (minLen >= 4 && (a.startsWith(b.slice(0, 4)) || b.startsWith(a.slice(0, 4)))) {
    // Check shared prefix of at least 4 chars (e.g. inactive/inactivity, disrespect/disrespectful, ping/pinging).
    let shared = 0;
    while (shared < minLen && a[shared] === b[shared]) shared += 1;
    if (shared >= 4 && shared / minLen >= 0.65) return true;
  }
  if (minLen >= 5 && (a.includes(b) || b.includes(a))) return true;
  return false;
}

export async function findSimilarStaffWarning(userId, newReason) {
  if (!isDatabaseConnected() || !userId || !newReason) return null;
  const newWords = extractWarnKeywords(newReason);
  if (!newWords.length) return null;

  const [infRes, modRes] = await Promise.all([
    query(
      `SELECT id, case_code, reason, created_at
       FROM staff_infractions
       WHERE user_id = $1 AND stage = 'warn' AND active = TRUE AND (status IS NULL OR status = 'active')
       ORDER BY id DESC LIMIT 15`,
      [userId]
    ).catch(() => ({ rows: [] })),
    query(
      `SELECT id, reason, created_at
       FROM mod_cases
       WHERE user_id = $1 AND action = 'warn'
       ORDER BY id DESC LIMIT 15`,
      [userId]
    ).catch(() => ({ rows: [] })),
  ]);

  const candidates = [
    ...infRes.rows.map((r) => ({
      source: 'infraction',
      label: r.case_code || `INF-${r.id}`,
      reason: r.reason || '',
      createdAt: r.created_at,
    })),
    ...modRes.rows.map((r) => ({
      source: 'warn',
      label: `Case #${r.id}`,
      reason: r.reason || '',
      createdAt: r.created_at,
    })),
  ].sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());

  for (const prev of candidates) {
    const prevWords = extractWarnKeywords(prev.reason);
    if (!prevWords.length) continue;
    const matchedWords = newWords.filter((nw) => prevWords.some((pw) => wordsRoughlyMatch(nw, pw)));
    if (matchedWords.length >= 1) {
      return { ...prev, matchedWords };
    }
  }
  return null;
}

export function isStaffMemberForWarn(member, guild) {
  if (!member) return false;
  const staffRoleId = getConfig().settings?.roles?.staff || STAFF_TEAM_ROLE_ID;
  if (staffRoleId && hasRoleOrAbove(member, staffRoleId)) return true;
  return false;
}

export async function buildDraftPreviewPayload(guild, member, draft) {
  const infCfg = getConfig().settings?.infractions || {};
  const targets = getDraftTargets(draft);
  const primary = targets[0] || { id: draft.targetId, tag: draft.targetTag, avatarUrl: draft.targetAvatarUrl };
  const counts = targets.length === 1 ? await getActiveInfractionCounts(primary.id) : null;
  const next = determineNextStage(counts || { warnings: 0, strikes: 0 }, infCfg, draft.stageOverride);
  const label = formatStageLabel(next.stage, next.stageNumber, infCfg, draft.duration);
  const exempt = isProofExempt(member, guild);
  const hasProof = Boolean(draft.proofUrl || draft.proofNote || (Array.isArray(draft.proofFiles) && draft.proofFiles.length));
  const proofStatusText = hasProof
    ? null
    : exempt
    ? 'Optional'
    : 'Required before submitting (use Add Proof Link or Upload Proof File)';

  const embed = buildInfractionEmbed(guild, {
    targetId: primary.id,
    targetTag: primary.tag,
    targetAvatarUrl: primary.avatarUrl,
    targets,
    issuerId: draft.issuerId,
    issuerTag: draft.issuerTag,
    label,
    color: next.color,
    status: 'draft',
    reason: draft.reason,
    duration: draft.duration || null,
    notes: draft.notes || null,
    proofUrl: draft.proofUrl || null,
    proofFiles: draft.proofFiles || [],
    proofNote: draft.proofNote || null,
    counts,
    isDraft: true,
    proofStatusText,
  });

  const components = buildDraftButtons(draft, member, guild);
  return { embeds: [embed], components };
}

export function deleteInfractionDraft(id) {
  pendingDrafts.delete(id);
}

export function parsePunishmentInput(raw) {
  const val = String(raw || '').trim().toLowerCase();
  if (!val || val === 'auto' || val === 'automatic') return 'auto';
  if (val.startsWith('warn')) return 'warn';
  if (val.startsWith('strike')) return 'strike';
  if (val.startsWith('demot')) return 'demotion';
  if (val.startsWith('susp')) return 'suspension';
  if (val === 'ui' || val.includes('investigat')) return 'under_investigation';
  if (val.startsWith('term') || val === 'fire') return 'termination';
  if (val.includes('blacklist') || val === 'bl') return 'staff_blacklist';
  return 'auto';
}

export function getStageColor(stage) {
  switch (stage) {
    case 'warn':
      return 0xd97706;
    case 'strike':
      return 0xea580c;
    case 'demotion':
      return 0xd97706;
    case 'suspension':
      return 0xb91c1c;
    case 'under_investigation':
      return 0xb91c1c;
    case 'termination':
      return 0x991b1b;
    case 'staff_blacklist':
      return 0x7f1d1d;
    default:
      return getBrandColorInt();
  }
}

export function formatStageLabel(stage, stageNumber = 1, cfg = {}, duration = null) {
  const maxWarnings = Number(cfg.maxWarnings) || 3;
  const maxStrikes = Number(cfg.maxStrikes) || 3;
  let base = 'Infraction';
  if (stage === 'warn') base = `Warning ${stageNumber}/${maxWarnings}`;
  else if (stage === 'strike') base = `Strike ${stageNumber}/${maxStrikes}`;
  else if (stage === 'demotion') base = 'Demotion';
  else if (stage === 'suspension') base = 'Suspension';
  else if (stage === 'under_investigation') base = 'Under Investigation';
  else if (stage === 'termination') base = 'Termination';
  else if (stage === 'staff_blacklist') base = 'Staff Blacklist';
  return duration && stage === 'suspension' ? `${base} (${duration})` : base;
}

export function isProofExempt(member, guild) {
  if (!member) return false;
  if (isBotAdmin(member, guild)) return true;
  const infCfg = getConfig().settings?.infractions || {};
  if (!infCfg.proofExemptMinRoleId) return true;
  return hasRoleOrAbove(member, infCfg.proofExemptMinRoleId);
}

export function canApproveInfraction(member, guild) {
  if (!member) return false;
  if (isBotAdmin(member, guild)) return true;
  const infCfg = getConfig().settings?.infractions || {};
  if (infCfg.approverMinRoleId) {
    return hasRoleOrAbove(member, infCfg.approverMinRoleId);
  }
  return Boolean(member.permissions?.has(PermissionFlagsBits.ManageGuild));
}

export function canManageInfraction(member, guild, issuerId = null) {
  if (canApproveInfraction(member, guild)) return true;
  if (issuerId && member?.id === issuerId) return true;
  return false;
}

export function isImageUrl(url) {
  if (!url || typeof url !== 'string') return false;
  return /^https?:\/\/.+/i.test(url.trim());
}

export function buildInfractionCreateModal({
  customId,
  title = 'Issue Staff Infraction',
  defaultUserIds = [],
  stageOverride = 'auto',
  reason = '',
  notes = '',
  proofUrl = '',
}) {
  const modal = new ModalBuilder().setCustomId(customId).setTitle(title.slice(0, 45));

  const userSelect = new UserSelectMenuBuilder()
    .setCustomId('inf_targets')
    .setPlaceholder('Select one or more staff members...')
    .setMinValues(1)
    .setMaxValues(10);
  if (Array.isArray(defaultUserIds) && defaultUserIds.length) {
    userSelect.setDefaultUsers(defaultUserIds.slice(0, 10));
  }

  const stageOptions = [
    { label: 'Auto (Follow Infraction Ladder)', value: 'auto' },
    { label: 'Warning', value: 'warn' },
    { label: 'Strike', value: 'strike' },
    { label: 'Demotion', value: 'demotion' },
    { label: 'Suspension', value: 'suspension' },
    { label: 'Under Investigation (UI)', value: 'under_investigation' },
    { label: 'Termination', value: 'termination' },
    { label: 'Staff Blacklist', value: 'staff_blacklist' },
  ];
  const selectedStage = stageOptions.some((o) => o.value === stageOverride) ? stageOverride : 'auto';
  const stageSelect = new StringSelectMenuBuilder()
    .setCustomId('inf_stage')
    .setPlaceholder('Select punishment...')
    .addOptions(stageOptions.map((o) => ({ ...o, default: o.value === selectedStage })));

  const reasonInput = new TextInputBuilder()
    .setCustomId('inf_reason')
    .setStyle(TextInputStyle.Paragraph)
    .setPlaceholder('Describe the reason for this infraction...')
    .setRequired(true)
    .setMaxLength(1000);
  if (reason) reasonInput.setValue(reason.slice(0, 1000));

  const combinedNotes = [proofUrl, notes].filter(Boolean).join('\n').trim();
  const notesInput = new TextInputBuilder()
    .setCustomId('inf_notes')
    .setStyle(TextInputStyle.Paragraph)
    .setPlaceholder('Paste proof links (https://...), suspension duration (e.g. 3d), or notes...')
    .setRequired(false)
    .setMaxLength(1000);
  if (combinedNotes) notesInput.setValue(combinedNotes.slice(0, 1000));

  const fileUpload = new FileUploadBuilder()
    .setCustomId('inf_files')
    .setMaxValues(5)
    .setRequired(false);

  modal.addLabelComponents(
    new LabelBuilder()
      .setLabel('Staff Member(s)')
      .setDescription('Select one or more staff members to infract')
      .setUserSelectMenuComponent(userSelect),
    new LabelBuilder()
      .setLabel('Punishment')
      .setStringSelectMenuComponent(stageSelect),
    new LabelBuilder()
      .setLabel('Reason')
      .setTextInputComponent(reasonInput),
    new LabelBuilder()
      .setLabel('Proof Links / Duration / Notes (optional)')
      .setTextInputComponent(notesInput),
    new LabelBuilder()
      .setLabel('Proof Files (optional)')
      .setDescription('Upload screenshots or videos directly here')
      .setFileUploadComponent(fileUpload)
  );

  return modal;
}

export function buildInfractionModal({
  customId,
  title = 'Issue Staff Infraction',
  reason = '',
  duration = '',
  notes = '',
}) {
  const modal = new ModalBuilder().setCustomId(customId).setTitle(title.slice(0, 45));

  const reasonInput = new TextInputBuilder()
    .setCustomId('inf_reason')
    .setLabel('Reason')
    .setStyle(TextInputStyle.Paragraph)
    .setPlaceholder('Describe the reason for this infraction...')
    .setRequired(true)
    .setMaxLength(1000);
  if (reason) reasonInput.setValue(reason.slice(0, 1000));

  const durationInput = new TextInputBuilder()
    .setCustomId('inf_duration')
    .setLabel('Duration (optional, e.g. 3d, 12h)')
    .setStyle(TextInputStyle.Short)
    .setPlaceholder('Leave blank if not timed')
    .setRequired(false)
    .setMaxLength(40);
  if (duration) durationInput.setValue(duration.slice(0, 40));

  const notesInput = new TextInputBuilder()
    .setCustomId('inf_notes')
    .setLabel('Notes (optional)')
    .setStyle(TextInputStyle.Paragraph)
    .setPlaceholder('Optional notes shown on the infraction and DM...')
    .setRequired(false)
    .setMaxLength(1000);
  if (notes) notesInput.setValue(notes.slice(0, 1000));

  modal.addComponents(
    new ActionRowBuilder().addComponents(reasonInput),
    new ActionRowBuilder().addComponents(durationInput),
    new ActionRowBuilder().addComponents(notesInput)
  );
  return modal;
}

export async function getActiveInfractionCounts(userId) {
  if (!isDatabaseConnected()) return { warnings: 0, strikes: 0 };
  const res = await query(
    `SELECT stage, COUNT(*)::int AS count FROM staff_infractions
     WHERE user_id = $1 AND active = TRUE AND (status IS NULL OR status = 'active')
     GROUP BY stage`,
    [userId]
  );
  let warnings = 0;
  let strikes = 0;
  for (const row of res.rows) {
    if (row.stage === 'warn') warnings = row.count;
    if (row.stage === 'strike') strikes = row.count;
  }
  return { warnings, strikes };
}

export function determineNextStage(counts, cfg, override = 'auto') {
  const maxWarnings = Number(cfg.maxWarnings) || 3;
  const maxStrikes = Number(cfg.maxStrikes) || 3;

  if (override === 'warn') {
    return { stage: 'warn', stageNumber: counts.warnings + 1, label: `Warning ${counts.warnings + 1}/${maxWarnings}`, color: 0xd97706 };
  }
  if (override === 'strike') {
    return { stage: 'strike', stageNumber: counts.strikes + 1, label: `Strike ${counts.strikes + 1}/${maxStrikes}`, color: 0xea580c };
  }
  if (override === 'demotion') {
    return { stage: 'demotion', stageNumber: 1, label: 'Demotion', color: 0xd97706 };
  }
  if (override === 'suspension') {
    return { stage: 'suspension', stageNumber: 1, label: 'Suspension', color: 0xb91c1c };
  }
  if (override === 'under_investigation') {
    return { stage: 'under_investigation', stageNumber: 1, label: 'Under Investigation', color: 0xb91c1c };
  }
  if (override === 'termination') {
    return { stage: 'termination', stageNumber: 1, label: 'Termination', color: 0x991b1b };
  }
  if (override === 'staff_blacklist') {
    return { stage: 'staff_blacklist', stageNumber: 1, label: 'Staff Blacklist', color: 0x7f1d1d };
  }

  if (counts.warnings < maxWarnings) {
    return { stage: 'warn', stageNumber: counts.warnings + 1, label: `Warning ${counts.warnings + 1}/${maxWarnings}`, color: 0xd97706 };
  }
  if (counts.strikes < maxStrikes) {
    return { stage: 'strike', stageNumber: counts.strikes + 1, label: `Strike ${counts.strikes + 1}/${maxStrikes}`, color: 0xea580c };
  }
  return { stage: 'under_investigation', stageNumber: 1, label: 'Under Investigation', color: 0xb91c1c };
}

export function collectRemovableStaffRoles(guild, member) {
  const config = getConfig();
  const infCfg = config.settings?.infractions || {};
  const botHighestPos = guild.members.me?.roles?.highest?.position ?? 0;

  const thresholdRoleId = infCfg.removeAboveRoleId || config.settings?.roles?.staff || LOWEST_PERSONNEL_ROLE_ID;
  if (thresholdRoleId && guild.roles.cache.has(thresholdRoleId)) {
    const thresholdPos = guild.roles.cache.get(thresholdRoleId).position;
    return member.roles.cache
      .filter((r) => r.id !== guild.id && !r.managed && r.position >= thresholdPos && r.position < botHighestPos)
      .map((r) => r.id);
  }

  const staffSet = new Set(
    [config.settings?.roles?.staff, config.settings?.roles?.moderator].filter(Boolean)
  );
  return member.roles.cache
    .filter((r) => staffSet.has(r.id) && !r.managed && r.position < botHighestPos)
    .map((r) => r.id);
}

export async function removeStaffRoles(guild, member, auditReason) {
  const roleIds = collectRemovableStaffRoles(guild, member);
  if (roleIds.length) {
    await member.roles.remove(roleIds, auditReason).catch(() => {});
  }
  return roleIds;
}

export async function startUnderInvestigation(guild, member, issuerUser, reason) {
  const config = getConfig();
  const infCfg = config.settings?.infractions || {};
  const rolesToRemove = await removeStaffRoles(guild, member, `Placed Under Investigation by ${issuerUser.tag}`);

  if (infCfg.uiRoleId && guild.roles.cache.has(infCfg.uiRoleId)) {
    await member.roles.add(infCfg.uiRoleId, 'Under Investigation role').catch(() => {});
  }

  const overwrites = [
    { id: guild.id, deny: [PermissionFlagsBits.ViewChannel] },
    {
      id: member.id,
      allow: [
        PermissionFlagsBits.ViewChannel,
        PermissionFlagsBits.SendMessages,
        PermissionFlagsBits.ReadMessageHistory,
      ],
    },
    {
      id: guild.members.me.id,
      allow: [
        PermissionFlagsBits.ViewChannel,
        PermissionFlagsBits.SendMessages,
        PermissionFlagsBits.ManageChannels,
        PermissionFlagsBits.ReadMessageHistory,
      ],
    },
  ];

  if (infCfg.investigatorRoleId && guild.roles.cache.has(infCfg.investigatorRoleId)) {
    overwrites.push({
      id: infCfg.investigatorRoleId,
      allow: [
        PermissionFlagsBits.ViewChannel,
        PermissionFlagsBits.SendMessages,
        PermissionFlagsBits.ReadMessageHistory,
      ],
    });
  }

  const safeName = member.user.username.toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 16) || 'staff';
  const uiChannel = await guild.channels.create({
    name: `ui-${safeName}`,
    type: ChannelType.GuildText,
    parent: infCfg.uiCategoryId || config.settings?.tickets?.categoryId || null,
    topic: `ui:${member.id}`,
    permissionOverwrites: overwrites,
  });

  if (isDatabaseConnected()) {
    await query(
      `INSERT INTO investigations (user_id, user_tag, channel_id, saved_role_ids, status, started_by, reason)
       VALUES ($1, $2, $3, $4::jsonb, 'active', $5, $6)
       ON CONFLICT (user_id) DO UPDATE
       SET channel_id = EXCLUDED.channel_id,
           saved_role_ids = EXCLUDED.saved_role_ids,
           status = 'active',
           started_by = EXCLUDED.started_by,
           reason = EXCLUDED.reason,
           created_at = NOW(),
           resolved_at = NULL`,
      [member.id, member.user.tag, uiChannel.id, JSON.stringify(rolesToRemove), issuerUser.tag, reason]
    );
  }

  const embed = new EmbedBuilder()
    .setTitle(infCfg.uiTitle || 'Under Investigation')
    .setDescription(
      infCfg.uiMessage ||
        'You have been placed under investigation. Your staff roles have been temporarily removed while this case is reviewed.'
    )
    .addFields(
      { name: 'Staff Member', value: `<@${member.id}> (${member.user.tag})`, inline: true },
      { name: 'Issued By', value: issuerUser.tag, inline: true },
      { name: 'Suspended Roles Saved', value: String(rolesToRemove.length), inline: true },
      { name: 'Reason', value: reason, inline: false }
    )
    .setColor(0xb91c1c)
    .setTimestamp();

  const row = new ActionRowBuilder().addComponents(
    new ButtonBuilder()
      .setCustomId(`ui_restore:${member.id}`)
      .setLabel('End UI & Restore Roles')
      .setStyle(ButtonStyle.Success),
    new ButtonBuilder()
      .setCustomId(`ui_terminate:${member.id}`)
      .setLabel('Terminate Staff')
      .setStyle(ButtonStyle.Danger)
  );

  const ping = infCfg.investigatorRoleId ? `<@&${infCfg.investigatorRoleId}> ` : '';
  await uiChannel.send({ content: `${ping}<@${member.id}>`, embeds: [embed], components: [row] });

  return { uiChannel, removedCount: rolesToRemove.length };
}

export async function resolveInvestigation(guild, userId, actorUser, restoreRoles) {
  if (!isDatabaseConnected()) throw new Error('Database is unavailable.');

  const res = await query('SELECT * FROM investigations WHERE user_id = $1', [userId]);
  const inv = res.rows[0];
  if (!inv) throw new Error('No investigation record found for this user.');
  if (inv.status !== 'active') throw new Error(`Investigation is already marked as ${inv.status}.`);

  const infCfg = getConfig().settings?.infractions || {};
  const member = await guild.members.fetch(userId).catch(() => null);
  const savedRoles = Array.isArray(inv.saved_role_ids) ? inv.saved_role_ids : [];
  let restoredCount = 0;

  if (member) {
    if (infCfg.uiRoleId && member.roles.cache.has(infCfg.uiRoleId)) {
      await member.roles.remove(infCfg.uiRoleId, 'Investigation concluded').catch(() => {});
    }
    if (restoreRoles && infCfg.suspensionRoleId && member.roles.cache.has(infCfg.suspensionRoleId)) {
      await member.roles.remove(infCfg.suspensionRoleId, 'Investigation cleared').catch(() => {});
    }
    if (!restoreRoles && infCfg.terminationRoleId && guild.roles.cache.has(infCfg.terminationRoleId)) {
      await member.roles.add(infCfg.terminationRoleId, `Terminated by ${actorUser.tag}`).catch(() => {});
    }
    if (restoreRoles && savedRoles.length) {
      const botHighestPos = guild.members.me?.roles?.highest?.position ?? 0;
      const valid = savedRoles.filter((rId) => {
        const role = guild.roles.cache.get(rId);
        return role && !role.managed && role.position < botHighestPos;
      });
      if (valid.length) {
        await member.roles.add(valid, `Investigation cleared by ${actorUser.tag}`).catch(() => {});
        restoredCount = valid.length;
      }
    }
  }

  const nextStatus = restoreRoles ? 'cleared' : 'terminated';
  await query(`UPDATE investigations SET status = $1, resolved_at = NOW() WHERE user_id = $2`, [
    nextStatus,
    userId,
  ]);
  const endedUi = await query(
    `UPDATE staff_infractions SET active = FALSE, status = 'ended', updated_at = NOW()
     WHERE user_id = $1 AND stage = 'under_investigation' AND active = TRUE
     RETURNING *`,
    [userId]
  ).catch(() => ({ rows: [] }));
  for (const row of endedUi.rows || []) {
    await updatePostedInfractionMessage(guild, row).catch(() => {});
  }

  await sendAuditLog(guild.client, 'staffLogs', {
    title: restoreRoles ? 'Investigation Cleared (Roles Restored)' : 'Investigation Concluded (Staff Terminated)',
    fields: [
      { name: 'Member', value: `${inv.user_tag} (${userId})`, inline: true },
      { name: 'Resolved By', value: actorUser.tag, inline: true },
      ...(restoreRoles ? [{ name: 'Roles Restored', value: String(restoredCount), inline: true }] : []),
    ],
    color: restoreRoles ? 0x10b981 : 0xb91c1c,
  });

  return { restoredCount, nextStatus, savedCount: savedRoles.length };
}

export function parseProofUrls(raw) {
  if (!raw) return [];
  if (Array.isArray(raw)) {
    return raw
      .map((item) => (typeof item === 'string' ? { url: item.trim(), name: '' } : { url: String(item?.url || '').trim(), name: String(item?.name || '').trim() }))
      .filter((item) => /^https?:\/\/.+/i.test(item.url));
  }
  return String(raw)
    .split(/\r?\n+/)
    .map((s) => s.trim())
    .filter((s) => /^https?:\/\/.+/i.test(s))
    .map((url) => ({ url, name: '' }));
}

export function buildInfractionEmbed(
  guild,
  {
    caseId = null,
    targetId,
    targetTag,
    targetAvatarUrl = null,
    targets = null,
    issuerId,
    issuerTag,
    approvedBy = null,
    label,
    color = null,
    status = 'active',
    reason,
    duration = null,
    customMessage = null,
    notes = null,
    proofUrl = null,
    proofFiles = null,
    proofNote = null,
    counts = null,
    uiChannelId = null,
    revokedBy = null,
    revokeReason = null,
    isDraft = false,
    proofStatusText = null,
    createdAt = null,
  }
) {
  const config = getConfig();
  const infCfg = config.settings?.infractions || {};
  const serverName = config.settings?.serverName || guild?.name || 'South Metro Fire Rescue';
  const iconURL = guild?.iconURL({ size: 128 }) || undefined;

  const statusUpper = String(status || 'active').toUpperCase();
  const statusMap = {
    ACTIVE: 'Active',
    PENDING: 'Pending Approval',
    REVOKED: 'Revoked',
    ENDED: 'Ended',
    DENIED: 'Denied',
    DRAFT: 'Draft Preview',
  };
  const statusDisplay = isDraft ? 'Draft Preview' : statusMap[statusUpper] || 'Active';

  let embedColor = color ?? getBrandColorInt();
  if (statusUpper === 'REVOKED' || statusUpper === 'ENDED') embedColor = 0x64748b;
  if (statusUpper === 'DENIED') embedColor = 0x475569;
  if (isDraft || statusUpper === 'PENDING') embedColor = 0x00a1d8;

  const caseDisplay = caseId ? (String(caseId).startsWith('INF-') ? String(caseId) : `Case #${caseId}`) : null;
  const effectiveNotes = notes || customMessage || null;
  const parsedProofs = [...parseProofUrls(proofFiles), ...parseProofUrls(proofUrl)];
  const uniqueProofUrls = Array.from(new Map(parsedProofs.map((p) => [p.url, p])).values());
  const hasProof = uniqueProofUrls.length > 0 || Boolean(proofNote);

  const lines = [];
  if (caseDisplay) lines.push(`**Case ID:** \`${caseDisplay}\``);
  if (Array.isArray(targets) && targets.length > 1) {
    lines.push(`**Staff Members (${targets.length}):** ${targets.map((t) => `<@${t.id}>`).join(', ')}`);
  } else {
    lines.push(`**Staff Member:** <@${targetId}>`);
  }
  lines.push(`**Punishment:** ${label}`);
  if (duration) lines.push(`**Duration:** ${duration}`);
  lines.push(`**Reason:** ${reason || 'No reason provided.'}`);
  if (effectiveNotes) {
    lines.push('');
    lines.push(`**Notes:** ${effectiveNotes}`);
  }
  lines.push('');
  lines.push(`**Issued By:** <@${issuerId}>${approvedBy ? ` | **Approved By:** ${approvedBy}` : ''}`);
  lines.push(`**Status:** ${statusDisplay} | **Proof Provided:** ${hasProof ? 'Yes' : 'No'}`);

  if (counts) {
    lines.push(
      `**Active Record:** Warnings ${counts.warnings}/${infCfg.maxWarnings || 3} | Strikes ${counts.strikes}/${infCfg.maxStrikes || 3}`
    );
  }
  if (uiChannelId) {
    lines.push(`**Investigation Channel:** <#${uiChannelId}>`);
  }
  if (statusUpper === 'REVOKED') {
    lines.push(`**Revoked By:** ${revokedBy || 'Staff'}${revokeReason ? ` (${revokeReason})` : ''}`);
  }

  // Show proof details inline only while reviewing a draft or pending approval (published infractions put proof in the attached thread).
  if (isDraft || statusUpper === 'PENDING') {
    const proofParts = [];
    if (uniqueProofUrls.length) {
      proofParts.push(
        uniqueProofUrls.map((p, idx) => `[Attachment ${idx + 1}](${p.url})`).join(' | ')
      );
    }
    if (proofNote) proofParts.push(proofNote);
    if (!proofParts.length && proofStatusText) proofParts.push(proofStatusText);
    if (proofParts.length) {
      lines.push('');
      lines.push(`**Proof:** ${proofParts.join('\n')}`);
    }
  }

  const title = isDraft
    ? 'Infraction Draft'
    : statusUpper === 'PENDING'
    ? `Pending Approval | ${label}`
    : statusUpper === 'REVOKED'
    ? `[REVOKED] Staff Infraction`
    : `Staff Disciplinary Action | ${serverName}`;

  const embed = new EmbedBuilder()
    .setAuthor({ name: `${serverName} | Staff Discipline`, ...(iconURL ? { iconURL } : {}) })
    .setTitle(title)
    .setDescription(lines.join('\n').slice(0, 4096))
    .setColor(embedColor)
    .setFooter({ text: caseDisplay ? `${serverName} | ${caseDisplay}` : `${serverName} | Draft` })
    .setTimestamp(createdAt ? new Date(createdAt) : new Date());

  if (targetAvatarUrl) {
    embed.setThumbnail(targetAvatarUrl);
  }

  return embed;
}

export function buildInfractionActionButtons(infractionId, status = 'active') {
  if (String(status).toLowerCase() !== 'active') return [];
  return [
    new ActionRowBuilder().addComponents(
      new ButtonBuilder()
        .setCustomId(`infract_edit:${infractionId}`)
        .setLabel('Edit Infraction')
        .setStyle(ButtonStyle.Secondary),
      new ButtonBuilder()
        .setCustomId(`infract_revoke:${infractionId}`)
        .setLabel('Revoke')
        .setStyle(ButtonStyle.Danger)
    ),
  ];
}

const PUNISHMENT_CHOICES = [
  { label: 'Auto (3 Warns -> 3 Strikes -> UI)', value: 'auto', description: 'Follows the automatic staff escalation ladder' },
  { label: 'Warning', value: 'warn', description: 'Issue a staff warning' },
  { label: 'Strike', value: 'strike', description: 'Issue a staff strike' },
  { label: 'Demotion', value: 'demotion', description: 'Log a staff demotion' },
  { label: 'Suspension', value: 'suspension', description: 'Remove staff roles and apply suspension role/timer' },
  { label: 'Under Investigation', value: 'under_investigation', description: 'Save & remove staff roles and open a private UI ticket' },
  { label: 'Termination', value: 'termination', description: 'Remove staff roles and apply termination role' },
  { label: 'Staff Blacklist', value: 'staff_blacklist', description: 'Remove staff roles and add to staff blacklist' },
];

export function buildDraftButtons(draft, member, guild) {
  const infCfg = getConfig().settings?.infractions || {};
  const needsApproval = Boolean(infCfg.approvalsChannelId && !canApproveInfraction(member, guild));
  const submitLabel = needsApproval ? 'Submit for Approval' : 'Submit Infraction';
  const currentStage = draft.stageOverride || 'auto';
  const hasProof = Boolean(draft.proofUrl || draft.proofNote || (Array.isArray(draft.proofFiles) && draft.proofFiles.length));

  const stageSelect = new StringSelectMenuBuilder()
    .setCustomId(`infract_draft_stage:${draft.id}`)
    .setPlaceholder('Select punishment...')
    .addOptions(
      PUNISHMENT_CHOICES.map((opt) => ({
        label: opt.label,
        value: opt.value,
        description: opt.description,
        default: opt.value === currentStage,
      }))
    );

  return [
    new ActionRowBuilder().addComponents(stageSelect),
    new ActionRowBuilder().addComponents(
      new ButtonBuilder()
        .setCustomId(`infract_draft_edit:${draft.id}`)
        .setLabel(hasProof ? 'Edit Details / Proof' : 'Edit Details & Add Proof')
        .setStyle(ButtonStyle.Secondary),
      new ButtonBuilder()
        .setCustomId(`infract_draft_submit:${draft.id}`)
        .setLabel(submitLabel)
        .setStyle(ButtonStyle.Success),
      new ButtonBuilder()
        .setCustomId(`infract_draft_cancel:${draft.id}`)
        .setLabel('Cancel')
        .setStyle(ButtonStyle.Danger)
    ),
  ];
}

async function postProofToThread(thread, caseDisplay, { proofUrl = null, proofFiles = null, proofNote = null } = {}) {
  if (!thread) return;
  const parsed = [...parseProofUrls(proofFiles), ...parseProofUrls(proofUrl)];
  const unique = Array.from(new Map(parsed.map((p) => [p.url, p])).values());

  if (!unique.length && !proofNote) {
    await thread
      .send({ content: `No proof was attached when **${caseDisplay}** was issued. Additional evidence can be posted in this thread.` })
      .catch(() => {});
    return;
  }

  const files = [];
  const externalLinks = [];

  for (let i = 0; i < unique.length && files.length < 10; i++) {
    const item = unique[i];
    const isMediaLike =
      /\.(png|jpe?g|gif|webp|mp4|mov|webm|pdf|txt)(\?|$)/i.test(item.url) ||
      /cdn\.discordapp\.com|media\.discordapp\.net/i.test(item.url);

    if (isMediaLike) {
      try {
        const res = await fetch(item.url);
        if (res.ok) {
          const contentLen = Number(res.headers.get('content-length') || 0);
          if (!contentLen || contentLen <= 8 * 1024 * 1024) {
            const buf = Buffer.from(await res.arrayBuffer());
            if (buf.length > 0 && buf.length <= 8 * 1024 * 1024) {
              const urlPath = new URL(item.url).pathname;
              const rawName = item.name || urlPath.split('/').pop() || `proof-${i + 1}.png`;
              files.push(new AttachmentBuilder(buf, { name: rawName.slice(0, 100) }));
              continue;
            }
          }
        }
      } catch {
        // Fall back to posting the link below.
      }
    }
    externalLinks.push(item.url);
  }

  const headerLines = [`**Proof for ${caseDisplay}**`];
  if (files.length) headerLines.push(`${files.length} file(s) uploaded.`);
  if (proofNote) headerLines.push(`**Notes:** ${proofNote}`);
  if (externalLinks.length) headerLines.push(`**Links:**\n${externalLinks.join('\n')}`);

  await thread
    .send({
      content: headerLines.join('\n').slice(0, 2000),
      ...(files.length ? { files } : {}),
    })
    .catch(() => {});
}

export async function postInfractionEmbed(guild, payload) {
  const config = getConfig();
  const infCfg = config.settings?.infractions || {};
  const channelId = infCfg.channelId || config.settings?.channels?.staffLogs;
  if (!channelId) return null;

  const ch = guild.channels.cache.get(channelId) || (await guild.channels.fetch(channelId).catch(() => null));
  if (!ch || !ch.isTextBased()) return null;

  const caseDisplay = payload.caseCode || (payload.caseId ? `Case #${payload.caseId}` : 'Infraction');
  const embed = buildInfractionEmbed(guild, {
    caseId: caseDisplay,
    targetId: payload.targetUser.id,
    targetTag: payload.targetUser.tag,
    targetAvatarUrl: payload.targetUser.displayAvatarURL?.({ size: 128 }) || null,
    issuerId: payload.issuerUser.id,
    issuerTag: payload.issuerUser.tag,
    approvedBy: payload.approvedBy || null,
    label: payload.label,
    color: payload.color,
    status: payload.status || 'active',
    reason: payload.reason,
    duration: payload.duration,
    customMessage: payload.customMessage || null,
    notes: payload.notes,
    proofUrl: payload.proofUrl,
    proofFiles: payload.proofFiles || null,
    proofNote: payload.proofNote || null,
    counts: payload.counts,
    uiChannelId: payload.uiChannel?.id || null,
  });

  const components = payload.caseId ? buildInfractionActionButtons(payload.caseId, payload.status || 'active') : [];
  const sent = await ch
    .send({ content: `<@${payload.targetUser.id}> has been infracted.`, embeds: [embed], components })
    .catch(() => null);

  if (sent && typeof sent.startThread === 'function') {
    const shortName = payload.targetUser.username || payload.targetUser.tag || payload.targetUser.id;
    const threadName = `Proof | ${caseDisplay} (${shortName})`.slice(0, 100);
    const thread = await sent
      .startThread({
        name: threadName,
        autoArchiveDuration: 10080,
        reason: `Proof thread for ${caseDisplay}`,
      })
      .catch(() => null);

    if (thread) {
      await postProofToThread(thread, caseDisplay, {
        proofUrl: payload.proofUrl,
        proofFiles: payload.proofFiles,
        proofNote: payload.proofNote,
      });
    }
  }

  return sent ? { channelId: ch.id, messageId: sent.id } : null;
}

export async function updatePostedInfractionMessage(guild, row) {
  if (!row?.channel_id || !row?.message_id) return false;
  const ch = guild.channels.cache.get(row.channel_id) || (await guild.channels.fetch(row.channel_id).catch(() => null));
  if (!ch || !ch.isTextBased()) return false;
  const msg = await ch.messages.fetch(row.message_id).catch(() => null);
  if (!msg) return false;

  const infCfg = getConfig().settings?.infractions || {};
  const counts = await getActiveInfractionCounts(row.user_id);
  const label = formatStageLabel(row.stage, row.stage_number, infCfg, row.duration);
  const targetUser = await guild.client.users.fetch(row.user_id).catch(() => null);

  const embed = buildInfractionEmbed(guild, {
    caseId: getRowCaseCode(row),
    targetId: row.user_id,
    targetTag: row.user_tag,
    targetAvatarUrl: targetUser?.displayAvatarURL?.({ size: 128 }) || null,
    issuerId: row.issuer_id,
    issuerTag: row.issuer_tag,
    approvedBy: row.approved_by || null,
    label,
    color: getStageColor(row.stage),
    status: row.status || (row.active ? 'active' : 'revoked'),
    reason: row.reason,
    duration: row.duration,
    customMessage: row.custom_message,
    notes: row.notes,
    proofUrl: row.proof_url,
    proofNote: row.proof_note,
    counts,
    revokedBy: row.revoked_by,
    revokeReason: row.revoke_reason,
    createdAt: row.created_at,
  });

  const effectiveStatus = row.status || (row.active ? 'active' : 'revoked');
  const components = buildInfractionActionButtons(row.id, effectiveStatus);
  await msg.edit({ embeds: [embed], components }).catch(() => {});
  return true;
}

export async function issueInfraction(
  guild,
  {
    existingId = null,
    targetUser,
    issuerUser,
    approverUser = null,
    stageOverride = 'auto',
    reason,
    duration = null,
    notes = null,
    customMessage = null,
    proofUrl = null,
    proofFiles = null,
    proofNote = null,
  }
) {
  const infCfg = getConfig().settings?.infractions || {};
  const member = await guild.members.fetch(targetUser.id).catch(() => null);
  const counts = await getActiveInfractionCounts(targetUser.id);
  const next = determineNextStage(counts, infCfg, stageOverride);
  const label = formatStageLabel(next.stage, next.stageNumber, infCfg, duration);
  const combinedNotes = notes || customMessage || null;
  const parsedProofs = [...parseProofUrls(proofFiles), ...parseProofUrls(proofUrl)];
  const uniqueProofs = Array.from(new Map(parsedProofs.map((p) => [p.url, p])).values());
  const storedProofUrl = uniqueProofs.length ? uniqueProofs.map((p) => p.url).join('\n') : null;

  let caseId = existingId;
  let caseCode = null;
  if (existingId) {
    const upd = await query(
      `UPDATE staff_infractions
       SET stage = $1, stage_number = $2, reason = $3, duration = $4, notes = $5,
           custom_message = $6, proof_url = $7, proof_note = $8,
           active = TRUE, status = 'active', approved_by = $9, updated_at = NOW()
       WHERE id = $10
       RETURNING id, case_code, created_at`,
      [
        next.stage,
        next.stageNumber,
        reason,
        duration,
        combinedNotes,
        null,
        storedProofUrl,
        proofNote,
        approverUser ? approverUser.tag : null,
        existingId,
      ]
    );
    caseCode = upd.rows[0]?.case_code || formatCaseCode(existingId, upd.rows[0]?.created_at);
  } else {
    const inserted = await query(
      `INSERT INTO staff_infractions
         (user_id, user_tag, issuer_id, issuer_tag, stage, stage_number, reason, duration, notes, custom_message, proof_url, proof_note, active, status, approved_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, TRUE, 'active', $13)
       RETURNING id, created_at`,
      [
        targetUser.id,
        targetUser.tag,
        issuerUser.id,
        issuerUser.tag,
        next.stage,
        next.stageNumber,
        reason,
        duration,
        combinedNotes,
        null,
        storedProofUrl,
        proofNote,
        approverUser ? approverUser.tag : null,
      ]
    );
    caseId = inserted.rows[0].id;
    caseCode = formatCaseCode(caseId, inserted.rows[0].created_at);
    await query('UPDATE staff_infractions SET case_code = $1 WHERE id = $2', [caseCode, caseId]).catch(() => {});
  }

  await query(
    `INSERT INTO staff_records (user_id, user_tag, type, details, actor_id, actor_tag)
     VALUES ($1, $2, $3, $4, $5, $6)`,
    [targetUser.id, targetUser.tag, `infract:${next.stage}`, `${caseCode} (${label}): ${reason}`, issuerUser.id, issuerUser.tag]
  ).catch(() => {});

  let uiResult = null;
  let removedCount = 0;

  if (member) {
    if (next.stage === 'under_investigation') {
      uiResult = await startUnderInvestigation(guild, member, issuerUser, reason);
      removedCount = uiResult.removedCount;
    } else if (next.stage === 'termination' || next.stage === 'staff_blacklist' || next.stage === 'suspension') {
      const removed = await removeStaffRoles(guild, member, `${label} by ${issuerUser.tag}`);
      removedCount = removed.length;

      if (next.stage === 'suspension') {
        if (infCfg.suspensionRoleId && guild.roles.cache.has(infCfg.suspensionRoleId)) {
          await member.roles.add(infCfg.suspensionRoleId, `Suspension by ${issuerUser.tag}`).catch(() => {});
        }
        const suspMs = duration ? parseDurationMs(duration) : null;
        if (suspMs) {
          const endsAt = new Date(Date.now() + suspMs);
          await query(
            `INSERT INTO staff_suspensions (user_id, user_tag, saved_role_ids, ends_at, issued_by, reason)
             VALUES ($1, $2, $3::jsonb, $4, $5, $6)`,
            [targetUser.id, targetUser.tag, JSON.stringify(removed), endsAt, issuerUser.tag, reason]
          );
        }
      }

      if (next.stage === 'termination' && infCfg.terminationRoleId && guild.roles.cache.has(infCfg.terminationRoleId)) {
        await member.roles.add(infCfg.terminationRoleId, `Termination by ${issuerUser.tag}`).catch(() => {});
      }

      if (next.stage === 'termination' || next.stage === 'staff_blacklist') {
        await syncMemberStaffNickname(guild, member, null, `${label} by ${issuerUser.tag}`).catch(() => {});
      }

      if (next.stage === 'staff_blacklist') {
        if (infCfg.blacklistRoleId && guild.roles.cache.has(infCfg.blacklistRoleId)) {
          await member.roles.add(infCfg.blacklistRoleId, `Staff Blacklist by ${issuerUser.tag}`).catch(() => {});
        }
        await query(
          `INSERT INTO blacklist (user_id, reason, added_by) VALUES ($1, $2, $3)
           ON CONFLICT (user_id) DO UPDATE SET reason = EXCLUDED.reason, added_by = EXCLUDED.added_by`,
          [targetUser.id, `Staff Blacklist: ${reason}`, issuerUser.id]
        ).catch(() => {});
      }
    }
  }

  const updatedCounts = await getActiveInfractionCounts(targetUser.id);
  const posted = await postInfractionEmbed(guild, {
    caseId,
    caseCode,
    targetUser,
    issuerUser,
    approvedBy: approverUser ? approverUser.tag : null,
    label,
    color: next.color,
    status: 'active',
    reason,
    duration,
    notes: combinedNotes,
    proofUrl: storedProofUrl,
    proofFiles: uniqueProofs,
    proofNote,
    counts: updatedCounts,
    uiChannel: uiResult?.uiChannel || null,
  });

  if (posted) {
    await query('UPDATE staff_infractions SET channel_id = $1, message_id = $2 WHERE id = $3', [
      posted.channelId,
      posted.messageId,
      caseId,
    ]).catch(() => {});
  }

  const dmFields = [
    { name: 'Case ID', value: caseCode, inline: true },
    { name: 'Punishment', value: label, inline: true },
    { name: 'Issued By', value: issuerUser.tag, inline: true },
  ];
  if (duration) dmFields.push({ name: 'Duration', value: duration, inline: true });
  dmFields.push({ name: 'Reason', value: reason, inline: false });
  if (combinedNotes) dmFields.push({ name: 'Notes', value: combinedNotes, inline: false });

  const canAppealViaBot = Boolean(caseId) && !NON_APPEALABLE_STAGES.has(next.stage);
  const appealComponents = canAppealViaBot
    ? [
        new ActionRowBuilder().addComponents(
          new ButtonBuilder()
            .setCustomId(`infract_appeal:${caseId}`)
            .setLabel('Appeal Infraction')
            .setStyle(ButtonStyle.Primary)
        ),
      ]
    : [];

  await sendMemberDm(targetUser, guild, {
    title: `Staff Infraction | ${label}`,
    description: uiResult
      ? `You have been placed under investigation. ${removedCount} staff role(s) have been temporarily suspended. Please check <#${uiResult.uiChannel.id}>.`
      : next.stage === 'termination'
      ? 'Your position on the staff team has been terminated.'
      : next.stage === 'staff_blacklist'
      ? 'You have been removed from the staff team and placed on the staff blacklist.'
      : 'You have received a staff infraction.',
    fields: dmFields,
    color: next.color,
    category: 'infractions',
    components: appealComponents,
  });

  await sendAuditLog(guild.client, 'staffLogs', {
    title: `Staff Infraction Issued | ${caseCode}`,
    subType: 'infraction',
    color: next.color,
    fields: [
      { name: 'Staff Member', value: `${targetUser.tag} (${targetUser.id})`, inline: true },
      { name: 'Punishment', value: label, inline: true },
      { name: 'Issued By', value: issuerUser.tag, inline: true },
      { name: 'Reason', value: reason, inline: false },
    ],
  });

  return { caseId, caseCode, label, next, uiResult, removedCount, posted };
}

export async function submitInfractionForApproval(guild, draft, issuerUser) {
  const infCfg = getConfig().settings?.infractions || {};
  const approvalsChannelId = infCfg.approvalsChannelId;
  if (!approvalsChannelId) {
    throw new Error('Infraction Approvals channel is not configured.');
  }

  const ch =
    guild.channels.cache.get(approvalsChannelId) ||
    (await guild.channels.fetch(approvalsChannelId).catch(() => null));
  if (!ch || !ch.isTextBased()) {
    throw new Error('Configured Infraction Approvals channel could not be found.');
  }

  const counts = await getActiveInfractionCounts(draft.targetId);
  const previewStage = determineNextStage(counts, infCfg, draft.stageOverride);
  const label = formatStageLabel(previewStage.stage, previewStage.stageNumber, infCfg, draft.duration);

  const parsedProofs = [...parseProofUrls(draft.proofFiles), ...parseProofUrls(draft.proofUrl)];
  const uniqueProofs = Array.from(new Map(parsedProofs.map((p) => [p.url, p])).values());
  const storedProofUrl = uniqueProofs.length ? uniqueProofs.map((p) => p.url).join('\n') : null;

  const inserted = await query(
    `INSERT INTO staff_infractions
       (user_id, user_tag, issuer_id, issuer_tag, stage, stage_number, reason, duration, notes, custom_message, proof_url, proof_note, active, status)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, FALSE, 'pending')
     RETURNING id, created_at`,
    [
      draft.targetId,
      draft.targetTag,
      issuerUser.id,
      issuerUser.tag,
      previewStage.stage,
      previewStage.stageNumber,
      draft.reason,
      draft.duration || null,
      draft.notes || null,
      null,
      storedProofUrl,
      draft.proofNote || null,
    ]
  );
  const caseId = inserted.rows[0].id;
  const caseCode = formatCaseCode(caseId, inserted.rows[0].created_at);
  await query('UPDATE staff_infractions SET case_code = $1 WHERE id = $2', [caseCode, caseId]).catch(() => {});

  const targetUser = await guild.client.users.fetch(draft.targetId).catch(() => null);
  const embed = buildInfractionEmbed(guild, {
    caseId: caseCode,
    targetId: draft.targetId,
    targetTag: draft.targetTag,
    targetAvatarUrl: targetUser?.displayAvatarURL?.({ size: 128 }) || null,
    issuerId: issuerUser.id,
    issuerTag: issuerUser.tag,
    label,
    color: 0x00a1d8,
    status: 'pending',
    reason: draft.reason,
    duration: draft.duration,
    customMessage: draft.customMessage,
    notes: draft.notes,
    proofUrl: draft.proofUrl,
    proofNote: draft.proofNote,
    counts,
  });

  const row = new ActionRowBuilder().addComponents(
    new ButtonBuilder()
      .setCustomId(`infract_approve:${caseId}`)
      .setLabel('Approve & Issue')
      .setStyle(ButtonStyle.Success),
    new ButtonBuilder()
      .setCustomId(`infract_deny:${caseId}`)
      .setLabel('Deny')
      .setStyle(ButtonStyle.Danger)
  );

  const ping = infCfg.approverMinRoleId ? `<@&${infCfg.approverMinRoleId}> ` : '';
  const msg = await ch.send({
    content: `${ping}New staff infraction pending approval (${caseCode})`,
    embeds: [embed],
    components: [row],
  });

  await query('UPDATE staff_infractions SET approval_channel_id = $1, approval_message_id = $2 WHERE id = $3', [
    ch.id,
    msg.id,
    caseId,
  ]).catch(() => {});

  return { caseId, caseCode, channelId: ch.id, label };
}

export async function revokeInfractionById(guild, infractionId, actorUser, revokeReason = 'Revoked') {
  if (!isDatabaseConnected()) throw new Error('Database is unavailable.');
  const res = await query('SELECT * FROM staff_infractions WHERE id = $1', [infractionId]);
  const row = res.rows[0];
  if (!row) throw new Error(`Infraction Case #${infractionId} not found.`);
  const caseCode = getRowCaseCode(row);
  if (!row.active && row.status === 'revoked') throw new Error(`${caseCode} is already revoked.`);

  const updated = await query(
    `UPDATE staff_infractions
     SET active = FALSE, status = 'revoked', revoked_by = $1, revoke_reason = $2, revoked_at = NOW(), updated_at = NOW()
     WHERE id = $3
     RETURNING *`,
    [actorUser.tag, revokeReason, infractionId]
  );
  const updatedRow = updated.rows[0];

  const infCfg = getConfig().settings?.infractions || {};
  let restoredCount = 0;

  if (row.stage === 'suspension') {
    const suspRes = await query(
      `SELECT * FROM staff_suspensions WHERE user_id = $1 AND restored = FALSE ORDER BY id DESC LIMIT 1`,
      [row.user_id]
    );
    const susp = suspRes.rows[0];
    const member = await guild.members.fetch(row.user_id).catch(() => null);
    if (member) {
      if (infCfg.suspensionRoleId && member.roles.cache.has(infCfg.suspensionRoleId)) {
        await member.roles.remove(infCfg.suspensionRoleId, `Infraction #${infractionId} revoked by ${actorUser.tag}`).catch(() => {});
      }
      if (susp) {
        const savedRoles = Array.isArray(susp.saved_role_ids) ? susp.saved_role_ids : [];
        const botHighestPos = guild.members.me?.roles?.highest?.position ?? 0;
        const valid = savedRoles.filter((rId) => {
          const role = guild.roles.cache.get(rId);
          return role && !role.managed && role.position < botHighestPos;
        });
        if (valid.length) {
          await member.roles.add(valid, `Infraction #${infractionId} revoked by ${actorUser.tag}`).catch(() => {});
          restoredCount = valid.length;
        }
        await query('UPDATE staff_suspensions SET restored = TRUE WHERE id = $1', [susp.id]);
      }
    }
  }

  await updatePostedInfractionMessage(guild, updatedRow);

  const targetUser = await guild.client.users.fetch(row.user_id).catch(() => null);
  if (targetUser) {
    await sendMemberDm(targetUser, guild, {
      title: `Staff Infraction Revoked | ${caseCode}`,
      description: `Your staff infraction (${caseCode}) has been revoked.${restoredCount ? ` ${restoredCount} saved role(s) have been restored.` : ''}`,
      fields: [
        { name: 'Revoked By', value: actorUser.tag, inline: true },
        { name: 'Reason', value: revokeReason, inline: false },
      ],
      color: 0x10b981,
      category: 'infractions',
    });
  }

  await sendAuditLog(guild.client, 'staffLogs', {
    title: `Staff Infraction Revoked | ${caseCode}`,
    subType: 'infraction',
    color: 0x10b981,
    fields: [
      { name: 'Staff Member', value: `${row.user_tag} (${row.user_id})`, inline: true },
      { name: 'Revoked By', value: actorUser.tag, inline: true },
      { name: 'Revoke Reason', value: revokeReason, inline: false },
    ],
  });

  return { updatedRow, restoredCount };
}
