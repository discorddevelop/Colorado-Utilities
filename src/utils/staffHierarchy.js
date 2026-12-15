export const STAFF_TEAM_ROLE_ID = '';
export const LOWEST_PERSONNEL_ROLE_ID = '1582520197191835841';

// Ordered lowest -> highest. Each rank maps to its nickname prefix.
export const STAFF_RANKS = [
  { id: '1582520197191835841', name: 'Fire Cadet', prefix: 'CADET', teamId: '', teamName: 'Firefighter Personnel' },
  { id: '1582520192481890499', name: 'Probationary Firefighter', prefix: 'PFF', teamId: '', teamName: 'Firefighter Personnel' },
  { id: '1582520189621117028', name: 'Firefighter', prefix: 'FF', teamId: '', teamName: 'Firefighter Personnel' },
  { id: '1582520152946114570', name: 'Lieutenant', prefix: 'LT', teamId: '', teamName: 'Company Officers' },
  { id: '1582520149959778325', name: 'Captain', prefix: 'CAPT', teamId: '', teamName: 'Company Officers' },
  { id: '1582520147975995563', name: 'Battalion Chief', prefix: 'BC', teamId: '', teamName: 'Department Command' },
  { id: '1582520142217084958', name: 'Deputy Fire Chief', prefix: 'DFC', teamId: '', teamName: 'Department Command' },
  { id: '1582520140468330536', name: 'Fire Chief', prefix: 'FC', teamId: '', teamName: 'Department Command' },
  { id: '1582526885949083833', name: 'Director', prefix: 'DIR', teamId: '', teamName: 'Department Command' },
  { id: '1582520138618380348', name: 'Chief of Staff', prefix: 'COS', teamId: '', teamName: 'Executive Commission' },
  { id: '1582520136374558822', name: 'Assistant Fire Commissioner', prefix: 'ACOMM', teamId: '', teamName: 'Executive Commission' },
  { id: '1582520131844575357', name: 'Deputy Fire Commissioner', prefix: 'DCOMM', teamId: '', teamName: 'Executive Commission' },
  { id: '1582520129638629378', name: 'Fire Commissioner', prefix: 'COMM', teamId: '', teamName: 'Executive Commission' },
];

export const STAFF_RANK_IDS = new Set(STAFF_RANKS.map((r) => r.id));
export const STAFF_TEAM_ROLE_IDS = new Set(STAFF_RANKS.map((r) => r.teamId).filter(Boolean));

export const KNOWN_STAFF_PREFIXES = new Set([
  ...STAFF_RANKS.map((r) => r.prefix.toUpperCase()),
  'PROB',
  'CDT',
  'CPT',
  'CHIEF',
  'DIV',
  'DC',
  'AFC',
  'FCM',
  'DFCM',
  'AFCM',
  'TM',
  'M',
  'SM',
  'HM',
  'TA',
  'A',
  'SA',
  'HA',
  'TMGMT',
  'MGMT',
  'SMGMT',
  'HOM',
  'HOS',
  'TE',
  'EMGMT',
  'ED',
  'TD',
  'DD',
  'D',
  'AO',
  'CO',
  'O',
]);

export function isDepartmentPersonnel(member, configuredStaffRoleId = '') {
  if (!member?.roles?.cache) return false;
  if (configuredStaffRoleId && member.roles.cache.has(configuredStaffRoleId)) return true;
  for (const rId of STAFF_RANK_IDS) {
    if (member.roles.cache.has(rId)) return true;
  }
  return false;
}

export function buildStaffNickname(currentDisplayName, targetPrefix) {
  const raw = String(currentDisplayName || '').trim();
  const parts = raw
    .split('|')
    .map((p) => p.trim())
    .filter(Boolean);

  const prefixIdx = parts.findIndex((p) => KNOWN_STAFF_PREFIXES.has(p.toUpperCase()));

  let next;
  if (targetPrefix) {
    if (prefixIdx !== -1) {
      const updated = parts.slice();
      updated[prefixIdx] = targetPrefix;
      next = updated.join(' | ');
    } else if (raw) {
      next = `${targetPrefix} | ${raw}`;
    } else {
      next = targetPrefix;
    }
  } else {
    const cleaned = parts.filter((p) => !KNOWN_STAFF_PREFIXES.has(p.toUpperCase()));
    next = cleaned.join(' | ');
  }

  return next.slice(0, 32).trim();
}

export async function syncMemberStaffNickname(guild, member, targetRank, auditReason = 'Department rank nickname sync') {
  const currentName = member.nickname || member.user.globalName || member.user.username;
  const targetPrefix = targetRank?.prefix || null;
  const nextNick = buildStaffNickname(currentName, targetPrefix);
  const currentNick = member.nickname || '';

  if (targetPrefix && currentName.trim() === nextNick) {
    return { changed: false, skipped: false, before: currentName, after: nextNick };
  }
  if (!targetPrefix && (!currentNick || currentNick === nextNick)) {
    return { changed: false, skipped: false, before: currentName, after: nextNick };
  }

  if (member.id === guild.ownerId || !member.manageable) {
    return {
      changed: false,
      skipped: true,
      reason: member.id === guild.ownerId ? 'Server owner' : 'Role above bot',
      before: currentName,
      after: nextNick,
    };
  }

  const finalNick = nextNick && nextNick !== (member.user.globalName || member.user.username) ? nextNick : null;
  try {
    await member.setNickname(finalNick, auditReason);
    return { changed: true, skipped: false, before: currentName, after: nextNick || member.user.username };
  } catch (err) {
    return {
      changed: false,
      skipped: true,
      reason: err?.message || 'Permission error',
      before: currentName,
      after: nextNick,
    };
  }
}

export function findStaffRankByInput(input) {
  const raw = String(input || '').trim();
  if (!raw) return null;
  const byId = STAFF_RANKS.findIndex((r) => r.id === raw);
  if (byId !== -1) return { index: byId, rank: STAFF_RANKS[byId] };
  const lower = raw.toLowerCase();
  const byName = STAFF_RANKS.findIndex((r) => r.name.toLowerCase() === lower);
  if (byName !== -1) return { index: byName, rank: STAFF_RANKS[byName] };
  return null;
}

export function getCurrentStaffRank(member) {
  if (!member?.roles?.cache) return null;
  for (let i = STAFF_RANKS.length - 1; i >= 0; i--) {
    if (member.roles.cache.has(STAFF_RANKS[i].id)) {
      return { index: i, rank: STAFF_RANKS[i] };
    }
  }
  return null;
}

export function getRanksAbove(currentIndex) {
  if (currentIndex === null || currentIndex === undefined) {
    return STAFF_RANKS.slice();
  }
  return STAFF_RANKS.slice(currentIndex + 1);
}

export function getRanksBelow(currentIndex) {
  if (currentIndex === null || currentIndex === undefined || currentIndex <= 0) {
    return [];
  }
  return STAFF_RANKS.slice(0, currentIndex).reverse();
}

export function filterRankAutocompleteChoices(ranks, queryText = '') {
  const q = String(queryText || '').trim().toLowerCase();
  const tokens = q ? q.split(/\s+/).filter(Boolean) : [];

  const filtered = tokens.length
    ? ranks.filter((r) => {
        const hay = `${r.name} ${r.prefix} ${r.teamName} ${r.id}`.toLowerCase();
        return tokens.every((t) => hay.includes(t));
      })
    : ranks;

  return filtered.slice(0, 25).map((r) => ({
    name: `${r.name} [${r.prefix}]`.slice(0, 100),
    value: r.id,
  }));
}

export async function applyStaffRankChange(guild, member, targetRank, actorUser, reason, direction = 'promote') {
  const botHighest = guild.members.me?.roles?.highest?.position ?? 0;
  const targetRole = guild.roles.cache.get(targetRank.id);
  if (!targetRole) {
    throw new Error(`Role **${targetRank.name}** (${targetRank.id}) was not found in this server.`);
  }
  if (targetRole.managed || targetRole.position >= botHighest) {
    throw new Error(`Cannot assign **${targetRole.name}** because it is managed or above the bot's highest role.`);
  }

  const current = getCurrentStaffRank(member);
  const auditReason = `${direction === 'demote' ? 'Demoted' : 'Promoted'} by ${actorUser.tag}: ${reason}`;
  const teamNeedsUpdate =
    Boolean(targetRank.teamId) &&
    (!current || current.rank.teamId !== targetRank.teamId || !member.roles.cache.has(targetRank.teamId));

  const toRemove = [];
  for (const rId of STAFF_RANK_IDS) {
    if (rId === targetRank.id) continue;
    if (member.roles.cache.has(rId)) {
      const r = guild.roles.cache.get(rId);
      if (r && !r.managed && r.position < botHighest) toRemove.push(rId);
    }
  }
  if (teamNeedsUpdate) {
    for (const tId of STAFF_TEAM_ROLE_IDS) {
      if (tId === targetRank.teamId) continue;
      if (member.roles.cache.has(tId)) {
        const r = guild.roles.cache.get(tId);
        if (r && !r.managed && r.position < botHighest) toRemove.push(tId);
      }
    }
  }

  const toAdd = [];
  const candidateAdds = [targetRank.id, ...(teamNeedsUpdate ? [targetRank.teamId] : []), STAFF_TEAM_ROLE_ID].filter(Boolean);
  for (const addId of candidateAdds) {
    if (!addId || member.roles.cache.has(addId)) continue;
    const r = guild.roles.cache.get(addId);
    if (r && !r.managed && r.position < botHighest) toAdd.push(addId);
  }

  if (toRemove.length) {
    await member.roles.remove(toRemove, auditReason);
  }
  if (toAdd.length) {
    await member.roles.add(toAdd, auditReason);
  }

  const nickResult = await syncMemberStaffNickname(guild, member, targetRank, auditReason);

  return {
    previousRank: current?.rank || null,
    removedRoleIds: toRemove,
    addedRoleIds: toAdd,
    nicknameResult: nickResult,
  };
}
