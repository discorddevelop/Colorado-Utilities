export const STAFF_TEAM_ROLE_ID = '1559369209115443201';

// Ordered lowest -> highest. Each rank maps to its team divider role and nickname prefix.
export const STAFF_RANKS = [
  // Moderation Team
  { id: '1559369206250864661', name: 'Trial Moderator', prefix: 'TM', teamId: '1559369207685324941', teamName: 'Moderation Team' },
  { id: '1559369205135183902', name: 'Moderator', prefix: 'M', teamId: '1559369207685324941', teamName: 'Moderation Team' },
  { id: '1559369203478167672', name: 'Senior Moderator', prefix: 'SM', teamId: '1559369207685324941', teamName: 'Moderation Team' },
  { id: '1559369202522005635', name: 'Assistant Head of Moderation', prefix: 'AHOMOD', teamId: '1559369207685324941', teamName: 'Moderation Team' },
  { id: '1559369201595060354', name: 'Head of Moderation', prefix: 'HOMOD', teamId: '1559369207685324941', teamName: 'Moderation Team' },

  // Administration Team
  { id: '1559369199434858496', name: 'Trial Administrator', prefix: 'TA', teamId: '1559369200340828244', teamName: 'Administration Team' },
  { id: '1559369198021517312', name: 'Administrator', prefix: 'A', teamId: '1559369200340828244', teamName: 'Administration Team' },
  { id: '1559369197027594270', name: 'Senior Administrator', prefix: 'SA', teamId: '1559369200340828244', teamName: 'Administration Team' },
  { id: '1559369195563778078', name: 'Assistant Lead of Administration', prefix: 'ALOA', teamId: '1559369200340828244', teamName: 'Administration Team' },
  { id: '1559369194045317131', name: 'Lead of Administration', prefix: 'LOA', teamId: '1559369200340828244', teamName: 'Administration Team' },

  // Management Team
  { id: '1559369192052891769', name: 'Trial Management', prefix: 'TMGMT', teamId: '1559369193022033940', teamName: 'Management Team' },
  { id: '1559369190362718208', name: 'Management', prefix: 'MGMT', teamId: '1559369193022033940', teamName: 'Management Team' },
  { id: '1559369188085211168', name: 'Senior Management', prefix: 'SMGMT', teamId: '1559369193022033940', teamName: 'Management Team' },
  { id: '1559369187208601640', name: 'Head of Management', prefix: 'HOM', teamId: '1559369193022033940', teamName: 'Management Team' },
  { id: '1559369186206154782', name: 'Head of Staff', prefix: 'HOS', teamId: '1559369193022033940', teamName: 'Management Team' },

  // Executive Team
  { id: '1572800450854527027', name: 'Trial Executive', prefix: 'TE', teamId: '1572800557398229022', teamName: 'Executive Team' },
  { id: '1572800306897625150', name: 'Executive Management', prefix: 'EMGMT', teamId: '1572800557398229022', teamName: 'Executive Team' },
  { id: '1572800057189605486', name: 'Co-Executive Director', prefix: 'COED', teamId: '1572800557398229022', teamName: 'Executive Team' },
  { id: '1572799804960940052', name: 'Executive Director', prefix: 'ED', teamId: '1572800557398229022', teamName: 'Executive Team' },

  // Directive Team
  { id: '1559369184465387622', name: 'Trial Director', prefix: 'TD', teamId: '1559369185308704898', teamName: 'Directive Team' },
  { id: '1559369183324541000', name: 'Deputy Director', prefix: 'DD', teamId: '1559369185308704898', teamName: 'Directive Team' },
  { id: '1559369182045544468', name: 'Director', prefix: 'D', teamId: '1559369185308704898', teamName: 'Directive Team' },

  // Ownership Team
  { id: '1579962657371455702', name: 'Assistant Owner', prefix: 'AO', teamId: '1559369179570901012', teamName: 'Ownership Team' },
  { id: '1559369178606080153', name: 'Co-Owner', prefix: 'CO', teamId: '1559369179570901012', teamName: 'Ownership Team' },
  { id: '1559369177024962653', name: 'Owner', prefix: 'O', teamId: '1559369179570901012', teamName: 'Ownership Team' },
];

export const STAFF_RANK_IDS = new Set(STAFF_RANKS.map((r) => r.id));
export const STAFF_TEAM_ROLE_IDS = new Set(STAFF_RANKS.map((r) => r.teamId));

export const KNOWN_STAFF_PREFIXES = new Set([
  ...STAFF_RANKS.map((r) => r.prefix.toUpperCase()),
  'TMOD',
  'MOD',
  'SMOD',
  'AHOM',
  'TADMIN',
  'ADMIN',
  'SADMIN',
  'HOMGMT',
  'HMGMT',
  'TEXEC',
  'EXEC',
  'CO-ED',
  'TDIR',
  'DIR',
  'CO-O',
]);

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

export async function syncMemberStaffNickname(guild, member, targetRank, auditReason = 'Staff rank nickname sync') {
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
        const hay = `${r.name} ${r.teamName} ${r.id}`.toLowerCase();
        return tokens.every((t) => hay.includes(t));
      })
    : ranks;

  return filtered.slice(0, 25).map((r) => ({
    name: `${r.name} (${r.teamName})`.slice(0, 100),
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
    !current ||
    current.rank.teamId !== targetRank.teamId ||
    !member.roles.cache.has(targetRank.teamId);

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
  const candidateAdds = teamNeedsUpdate
    ? [targetRank.id, targetRank.teamId, STAFF_TEAM_ROLE_ID]
    : [targetRank.id, STAFF_TEAM_ROLE_ID];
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
