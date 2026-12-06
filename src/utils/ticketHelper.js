import {
  ActionRowBuilder,
  AttachmentBuilder,
  ButtonBuilder,
  ButtonStyle,
  ChannelType,
  EmbedBuilder,
  PermissionFlagsBits,
  StringSelectMenuBuilder,
  UserSelectMenuBuilder,
} from 'discord.js';
import { APP_CONFIG } from '../config.js';
import { getConfig } from '../configStore.js';
import { isDatabaseConnected, query } from '../db.js';
import { getBrandColorInt, sendAuditLog } from './auditLog.js';
import { sendMemberDm } from './dmNotice.js';

const pendingStaffReportDrafts = new Map();
const SR_DRAFT_TTL_MS = 20 * 60 * 1000;
const archivedTicketChannels = new Set();
const cachedTicketMedia = new Map(); // channelId -> Array<{ url, name, buffer }>
const mediaMirrorQueues = new Map(); // channelId -> Promise

export function isTicketAlreadyArchived(channelId) {
  return archivedTicketChannels.has(channelId);
}

export function getGuildUploadLimitBytes(guild) {
  const tier = Number(guild?.premiumTier || 0);
  if (tier >= 3) return 100 * 1024 * 1024;
  if (tier === 2) return 50 * 1024 * 1024;
  return 10 * 1024 * 1024;
}

function buildTicketMediaStickyEmbed(ticketRow, { status = 'Open', closedBy = null, closeReason = null } = {}) {
  const padded = String(ticketRow.ticket_number || 0).padStart(4, '0');
  const isClosed = status.toLowerCase() === 'closed';
  const fields = [
    { name: 'Ticket', value: `#${padded} (${ticketRow.category || 'Support'})`, inline: true },
    { name: 'Status', value: isClosed ? '`Closed`' : '`Open`', inline: true },
    { name: 'Opener', value: `<@${ticketRow.opener_id}> (${ticketRow.opener_tag || ticketRow.opener_id})`, inline: true },
    { name: 'Ticket Channel', value: isClosed ? 'Deleted on close' : `<#${ticketRow.channel_id}>`, inline: true },
    { name: 'Media Archived', value: String(ticketRow.media_count || 0), inline: true },
  ];
  if (ticketRow.claimed_by) {
    fields.push({ name: 'Claimed By', value: `<@${ticketRow.claimed_by}>`, inline: true });
  }
  if (closedBy) {
    fields.push({ name: 'Closed By', value: closedBy, inline: true });
  }
  if (closeReason) {
    fields.push({ name: 'Close Reason', value: closeReason, inline: false });
  }

  return new EmbedBuilder()
    .setTitle(`Ticket #${padded} | Media Archive`)
    .setColor(isClosed ? 0x64748b : getBrandColorInt())
    .addFields(fields)
    .setFooter({ text: 'Ticket Media Archive | Automatically updated when media is sent' })
    .setTimestamp();
}

export function mirrorMediaToTicketArchive(guild, channelId, authorLabel, rawAttachments = []) {
  if (!guild || !channelId || !Array.isArray(rawAttachments) || !rawAttachments.length) return Promise.resolve();

  const prev = mediaMirrorQueues.get(channelId) || Promise.resolve();
  const next = prev
    .catch(() => {})
    .then(() => runMirrorMediaToTicketArchive(guild, channelId, authorLabel, rawAttachments))
    .catch(() => {});
  mediaMirrorQueues.set(channelId, next);
  return next;
}

async function runMirrorMediaToTicketArchive(guild, channelId, authorLabel, rawAttachments) {
  const config = getConfig();
  const mediaChannelId = config.settings?.tickets?.mediaChannelId || '';
  if (!mediaChannelId || !isDatabaseConnected()) return;

  const mediaChannel =
    guild.channels.cache.get(mediaChannelId) || (await guild.channels.fetch(mediaChannelId).catch(() => null));
  if (!mediaChannel) return;

  const res = await query('SELECT * FROM tickets WHERE channel_id = $1', [channelId]).catch(() => ({ rows: [] }));
  const ticketRow = res.rows[0];
  if (!ticketRow) return;

  const maxBytes = getGuildUploadLimitBytes(guild);
  const files = [];
  const skipped = [];

  for (let i = 0; i < rawAttachments.length; i += 1) {
    const item = rawAttachments[i];
    const url = typeof item === 'string' ? item : item?.url;
    const name = (typeof item === 'object' ? item?.name : null) || guessFileNameFromUrl(url, i);
    if (!url || !/^https?:\/\/.+/i.test(url)) continue;

    try {
      const resp = await fetch(url);
      if (!resp.ok) {
        skipped.push(url);
        continue;
      }
      const arrBuf = await resp.arrayBuffer();
      if (arrBuf.byteLength > maxBytes) {
        skipped.push(`${name} (exceeds server upload limit)`);
        continue;
      }
      files.push(new AttachmentBuilder(Buffer.from(arrBuf), { name: name.slice(0, 90) }));
    } catch {
      skipped.push(url);
    }
  }

  if (!files.length && !skipped.length) return;

  const padded = String(ticketRow.ticket_number || 0).padStart(4, '0');
  const openerClean = String(ticketRow.opener_tag || ticketRow.opener_id).split('#')[0].slice(0, 24);
  const threadTitle = `Ticket #${padded} | ${ticketRow.category || 'Support'} | ${openerClean}`.slice(0, 100);
  const ts = Math.floor(Date.now() / 1000);
  const caption = `Media sent by **${authorLabel}** (<t:${ts}:f>)${skipped.length ? `\nSkipped: ${skipped.join(', ')}` : ''}`;

  let targetThread = null;
  let stickyMsgId = ticketRow.media_sticky_message_id || null;
  const newMediaCount = (Number(ticketRow.media_count) || 0) + files.length;
  ticketRow.media_count = newMediaCount;

  if (mediaChannel.type === ChannelType.GuildForum) {
    if (ticketRow.media_thread_id) {
      targetThread =
        mediaChannel.threads.cache.get(ticketRow.media_thread_id) ||
        (await mediaChannel.threads.fetch(ticketRow.media_thread_id).catch(() => null));
      if (targetThread?.archived) {
        await targetThread.setArchived(false).catch(() => {});
      }
    }

    if (!targetThread) {
      const firstBatch = files.slice(0, 10);
      targetThread = await mediaChannel.threads.create({
        name: threadTitle,
        message: {
          content: caption,
          ...(firstBatch.length ? { files: firstBatch } : {}),
        },
      });
      ticketRow.media_thread_id = targetThread.id;

      for (let i = 10; i < files.length; i += 10) {
        await targetThread.send({ content: caption, files: files.slice(i, i + 10) }).catch(() => {});
      }
    } else {
      if (files.length) {
        for (let i = 0; i < files.length; i += 10) {
          await targetThread.send({ content: caption, files: files.slice(i, i + 10) }).catch(() => {});
        }
      } else {
        await targetThread.send({ content: caption }).catch(() => {});
      }
    }

    // Repost the sticky Ticket Info embed at the bottom of the Forum post.
    if (stickyMsgId) {
      const oldSticky = await targetThread.messages.fetch(stickyMsgId).catch(() => null);
      if (oldSticky) await oldSticky.delete().catch(() => {});
    }
    const stickyEmbed = buildTicketMediaStickyEmbed(ticketRow, { status: ticketRow.status === 'closed' ? 'Closed' : 'Open' });
    const newSticky = await targetThread.send({ embeds: [stickyEmbed] }).catch(() => null);
    stickyMsgId = newSticky?.id || null;

    await query(
      `UPDATE tickets SET media_thread_id = $1, media_sticky_message_id = $2, media_count = $3 WHERE channel_id = $4`,
      [targetThread.id, stickyMsgId, newMediaCount, channelId]
    ).catch(() => {});
  } else if (mediaChannel.isTextBased()) {
    for (let i = 0; i < Math.max(files.length, 1); i += 10) {
      const batch = files.slice(i, i + 10);
      await mediaChannel
        .send({ content: `**${threadTitle}**\n${caption}`, ...(batch.length ? { files: batch } : {}) })
        .catch(() => {});
    }
    await query(`UPDATE tickets SET media_count = $1 WHERE channel_id = $2`, [newMediaCount, channelId]).catch(() => {});
  }
}

export async function cacheTicketMediaAttachment(channelId, url, name = null, guild = null) {
  if (!channelId || !url || !/^https?:\/\/.+/i.test(url)) return;
  try {
    const existing = cachedTicketMedia.get(channelId) || [];
    if (existing.some((item) => item.url === url) || existing.length >= 30) return;
    const res = await fetch(url);
    if (!res.ok) return;
    const arrBuf = await res.arrayBuffer();
    const limit = getGuildUploadLimitBytes(guild);
    if (arrBuf.byteLength > limit) return;
    existing.push({
      url,
      name: name || guessFileNameFromUrl(url, existing.length),
      buffer: Buffer.from(arrBuf),
    });
    cachedTicketMedia.set(channelId, existing);
  } catch {
    // Non-fatal: fallback fetch still runs at archive time.
  }
}

export function createStaffReportDraft(data) {
  const id = `${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
  const draft = {
    id,
    createdAt: Date.now(),
    expiresAt: Date.now() + SR_DRAFT_TTL_MS,
    ...data,
  };
  pendingStaffReportDrafts.set(id, draft);
  return draft;
}

export function getStaffReportDraft(id) {
  const draft = pendingStaffReportDrafts.get(id);
  if (!draft) return null;
  if (Date.now() > draft.expiresAt) {
    pendingStaffReportDrafts.delete(id);
    return null;
  }
  return draft;
}

export function deleteStaffReportDraft(id) {
  pendingStaffReportDrafts.delete(id);
}

export async function buildStaffReportDraftPayload(guild, draft) {
  const config = getConfig();
  const staffRoleId = config.settings?.roles?.staff || '';

  if (guild.members.cache.size < guild.memberCount) {
    await guild.members.fetch().catch(() => {});
  }

  let staffMembers = [];
  if (staffRoleId && guild.roles.cache.has(staffRoleId)) {
    staffMembers = Array.from(guild.members.cache.values())
      .filter((m) => !m.user.bot && m.id !== draft.openerId && m.roles.cache.has(staffRoleId))
      .sort((a, b) => b.roles.highest.position - a.roles.highest.position);
  }

  const hasProof = Boolean(draft.proofFileUrl || draft.proofLink);
  const proofLines = [];
  if (draft.proofFileUrl) proofLines.push(`File: [${draft.proofFileName || 'Attached File'}](${draft.proofFileUrl})`);
  if (draft.proofLink) proofLines.push(`Link: ${draft.proofLink}`);

  const embed = new EmbedBuilder()
    .setTitle('Staff Report Ticket Setup')
    .setDescription(
      'Select the staff member you are reporting, fill in the details, and attach proof (file upload or proof link). **Proof is required** before submitting.'
    )
    .setColor(getBrandColorInt())
    .addFields(
      {
        name: '1. Reported Staff Member',
        value: draft.reportedUserId ? `<@${draft.reportedUserId}>` : '*Not selected yet*',
        inline: true,
      },
      {
        name: '2. Proof Status (Required)',
        value: hasProof ? proofLines.join('\n') : '*Missing (upload a file or add a proof link)*',
        inline: true,
      },
      {
        name: '3. Report Details',
        value: draft.details ? draft.details.slice(0, 1000) : '*Not filled in yet*',
        inline: false,
      }
    )
    .setFooter({ text: 'The reported staff member will automatically be denied access to the ticket channel.' });

  if (draft.proofFileUrl && /\.(png|jpe?g|gif|webp)(\?|$)/i.test(draft.proofFileUrl)) {
    embed.setImage(draft.proofFileUrl);
  } else if (draft.proofLink && /\.(png|jpe?g|gif|webp)(\?|$)/i.test(draft.proofLink)) {
    embed.setImage(draft.proofLink);
  }

  let memberSelectRow;
  if (staffMembers.length > 0 && staffMembers.length <= 25) {
    const select = new StringSelectMenuBuilder()
      .setCustomId(`sr_draft_member:${draft.id}`)
      .setPlaceholder('Select the Staff Team member to report...')
      .addOptions(
        staffMembers.map((m) => ({
          label: (m.displayName || m.user.username).slice(0, 100),
          value: m.id,
          description: `@${m.user.username} | ${m.roles.highest?.name || 'Staff'}`.slice(0, 100),
          default: m.id === draft.reportedUserId,
        }))
      );
    memberSelectRow = new ActionRowBuilder().addComponents(select);
  } else {
    const userSelect = new UserSelectMenuBuilder()
      .setCustomId(`sr_draft_member:${draft.id}`)
      .setPlaceholder('Select the staff member to report...')
      .setMinValues(1)
      .setMaxValues(1);
    memberSelectRow = new ActionRowBuilder().addComponents(userSelect);
  }

  const btnRow = new ActionRowBuilder().addComponents(
    new ButtonBuilder()
      .setCustomId(`sr_draft_details:${draft.id}`)
      .setLabel(draft.details ? 'Edit Details & Link' : 'Details & Proof Link')
      .setStyle(ButtonStyle.Primary),
    new ButtonBuilder()
      .setCustomId(`sr_draft_upload:${draft.id}`)
      .setLabel(draft.proofFileUrl ? 'Replace Proof File' : 'Upload Proof File')
      .setStyle(ButtonStyle.Secondary),
    new ButtonBuilder()
      .setCustomId(`sr_draft_submit:${draft.id}`)
      .setLabel('Submit Staff Report')
      .setStyle(ButtonStyle.Success),
    new ButtonBuilder()
      .setCustomId(`sr_draft_cancel:${draft.id}`)
      .setLabel('Cancel')
      .setStyle(ButtonStyle.Danger)
  );

  return { embeds: [embed], components: [memberSelectRow, btnRow] };
}

export function isTicketChannel(channel) {
  if (!channel) return false;
  const topic = String(channel.topic || '');
  if (topic.includes('opener:') && topic.includes('category:')) return true;
  const ticketCategoryId = getConfig().settings?.tickets?.categoryId || '';
  if (ticketCategoryId && channel.parentId === ticketCategoryId) return true;
  const name = String(channel.name || '').toLowerCase();
  if (name.startsWith('ticket-') || name.startsWith('claimed-') || name.startsWith('closed-')) return true;
  return false;
}

export function isStaffReportCategory(category) {
  return /staff\s*report/i.test(String(category || ''));
}

export async function resolveReportedMember(guild, rawQuery) {
  const token = String(rawQuery || '').trim();
  if (!token || !guild) return null;

  const idMatch = token.match(/^<@!?(\d{17,22})>$/) || token.match(/^(\d{17,22})$/);
  if (idMatch) {
    return guild.members.cache.get(idMatch[1]) || (await guild.members.fetch(idMatch[1]).catch(() => null));
  }

  if (guild.members.cache.size < guild.memberCount) {
    await guild.members.fetch().catch(() => {});
  }

  const q = token.replace(/^@/, '').toLowerCase();
  const all = Array.from(guild.members.cache.values());

  const exact = all.find(
    (m) =>
      m.user.username.toLowerCase() === q ||
      (m.user.globalName && m.user.globalName.toLowerCase() === q) ||
      m.displayName.toLowerCase() === q
  );
  if (exact) return exact;

  const partial = all.filter(
    (m) =>
      m.user.username.toLowerCase().includes(q) ||
      (m.user.globalName && m.user.globalName.toLowerCase().includes(q)) ||
      m.displayName.toLowerCase().includes(q)
  );
  return partial.length === 1 ? partial[0] : null;
}

export async function openTicketForUser(
  guild,
  user,
  category = 'General Support',
  reason = 'No reason provided',
  options = {}
) {
  const {
    deniedMember = null,
    reportedInput = null,
    proofLink = null,
    proofFileUrl = null,
    proofFileName = null,
  } = options || {};
  const config = getConfig();
  const ticketCfg = config.settings?.tickets || {};
  if (!ticketCfg.enabled) {
    throw new Error('Ticket system is currently disabled.');
  }

  let ticketNumber = Math.floor(Date.now() / 1000) % 10000;
  if (isDatabaseConnected()) {
    const seq = await query('SELECT COALESCE(MAX(ticket_number), 0) + 1 AS next_num FROM tickets');
    ticketNumber = Number(seq.rows[0]?.next_num || 1);
  }

  const padded = String(ticketNumber).padStart(4, '0');
  const firstCatWord =
    String(category || 'ticket')
      .trim()
      .split(/\s+/)[0]
      .toLowerCase()
      .replace(/[^a-z0-9]/g, '')
      .slice(0, 24) || 'ticket';
  const safeName = user.username.toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 24) || 'user';
  const channelName = `${firstCatWord}-${safeName}`.slice(0, 96);

  const overwrites = [
    { id: guild.id, deny: [PermissionFlagsBits.ViewChannel] },
    {
      id: user.id,
      allow: [
        PermissionFlagsBits.ViewChannel,
        PermissionFlagsBits.SendMessages,
        PermissionFlagsBits.ReadMessageHistory,
        PermissionFlagsBits.AttachFiles,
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

  const categoryRoleId = ticketCfg.categoryRoles?.[category] || ticketCfg.staffRoleId || config.settings?.roles?.staff;
  if (categoryRoleId && guild.roles.cache.has(categoryRoleId)) {
    const minRolePos = guild.roles.cache.get(categoryRoleId).position;
    const accessRoles = guild.roles.cache.filter(
      (r) => r.id !== guild.id && !r.managed && r.position >= minRolePos
    );
    for (const r of accessRoles.values()) {
      overwrites.push({
        id: r.id,
        allow: [
          PermissionFlagsBits.ViewChannel,
          PermissionFlagsBits.SendMessages,
          PermissionFlagsBits.ReadMessageHistory,
          PermissionFlagsBits.AttachFiles,
        ],
      });
    }
  }

  // Explicitly deny the reported staff member access to this ticket channel.
  if (deniedMember && deniedMember.id !== user.id && deniedMember.id !== guild.members.me.id) {
    overwrites.push({
      id: deniedMember.id,
      deny: [
        PermissionFlagsBits.ViewChannel,
        PermissionFlagsBits.SendMessages,
        PermissionFlagsBits.ReadMessageHistory,
      ],
    });
  }

  const channel = await guild.channels.create({
    name: channelName,
    type: ChannelType.GuildText,
    parent: ticketCfg.categoryId || null,
    topic: `opener:${user.id} | category:${category}${deniedMember ? ` | reported:${deniedMember.id}` : ''}`,
    permissionOverwrites: overwrites,
  });

  if (isDatabaseConnected()) {
    await query(
      `INSERT INTO tickets (channel_id, channel_name, opener_id, opener_tag, category, status)
       VALUES ($1, $2, $3, $4, $5, 'open')`,
      [channel.id, channel.name, user.id, user.tag || user.username, category]
    );
    if (proofFileUrl || proofLink) {
      const initialAttachments = proofFileUrl ? [proofFileUrl] : [];
      const initialContent = `[Initial Ticket Submission] Reason: ${reason}${proofLink ? ` | Proof Link: ${proofLink}` : ''}`;
      const avatar = user.displayAvatarURL?.({ size: 128 }) || null;
      await query(
        `INSERT INTO ticket_messages (channel_id, author_id, author_tag, author_avatar, content, attachments)
         VALUES ($1, $2, $3, $4, $5, $6::jsonb)`,
        [channel.id, user.id, user.tag || user.username, avatar, initialContent, JSON.stringify(initialAttachments)]
      ).catch(() => {});
    }
  }
  if (proofFileUrl) {
    cacheTicketMediaAttachment(channel.id, proofFileUrl, proofFileName, guild).catch(() => {});
    mirrorMediaToTicketArchive(guild, channel.id, user.tag || user.username, [
      { url: proofFileUrl, name: proofFileName || 'proof-file' },
    ]).catch(() => {});
  }

  const embed = new EmbedBuilder()
    .setTitle(`Ticket #${padded} | ${category}`)
    .setDescription(
      `Opened by <@${user.id}>\n**Reason:** ${reason}\n\nStaff will be with you shortly. Use the controls below to claim or close this ticket.`
    )
    .setColor(getBrandColorInt())
    .setTimestamp();

  if (deniedMember) {
    const hasAdmin = deniedMember.permissions?.has(PermissionFlagsBits.Administrator);
    embed.addFields({
      name: 'Reported Staff Member',
      value: `<@${deniedMember.id}> (${deniedMember.user.tag})\n${
        hasAdmin
          ? 'Note: Member has Discord Administrator permission (Discord does not allow channel overwrites to hide channels from Administrators).'
          : 'Channel access has been explicitly denied for this member.'
      }`,
      inline: false,
    });
  } else if (reportedInput) {
    embed.addFields({
      name: 'Reported Staff Member',
      value: `\`${reportedInput}\` (Could not auto-match a server member. Use \`/ticket-remove\` if you need to block access manually.)`,
      inline: false,
    });
  }

  if (proofFileUrl || proofLink) {
    const proofParts = [];
    if (proofFileUrl) proofParts.push(`File: [${proofFileName || 'Attached Proof'}](${proofFileUrl})`);
    if (proofLink) proofParts.push(`Link: ${proofLink}`);
    embed.addFields({ name: 'Proof / Evidence', value: proofParts.join('\n'), inline: false });

    const imgUrl = [proofFileUrl, proofLink].find((u) => u && /\.(png|jpe?g|gif|webp)(\?|$)/i.test(u));
    if (imgUrl) embed.setImage(imgUrl);
  }

  const row = new ActionRowBuilder().addComponents(
    new ButtonBuilder().setCustomId(`ticket_claim:${channel.id}`).setLabel('Claim').setStyle(ButtonStyle.Secondary),
    new ButtonBuilder().setCustomId(`ticket_close:${channel.id}`).setLabel('Close Ticket').setStyle(ButtonStyle.Danger)
  );

  const ping = categoryRoleId ? `<@&${categoryRoleId}>` : '';
  await channel.send({ content: `${ping} <@${user.id}>`.trim(), embeds: [embed], components: [row] });

  await sendAuditLog(guild.client, 'ticketLogs', {
    title: `Ticket #${padded} Opened`,
    fields: [
      { name: 'Opener', value: `${user.tag || user.username} (${user.id})`, inline: true },
      { name: 'Category', value: category, inline: true },
      { name: 'Channel', value: `<#${channel.id}>`, inline: true },
    ],
  });

  return { channel, ticketNumber: padded };
}

function guessFileNameFromUrl(url, idx) {
  try {
    const pathname = new URL(url).pathname;
    const base = pathname.split('/').pop();
    if (base && base.includes('.')) return base.slice(0, 80);
  } catch {}
  return `ticket-media-${idx + 1}.bin`;
}

async function collectTicketMediaAttachments(channel, channelId, dbRows = []) {
  const cachedList = cachedTicketMedia.get(channelId) || [];
  const cachedByUrl = new Map(cachedList.map((item) => [item.url, item]));
  const urlMap = new Map();

  for (const item of cachedList) {
    urlMap.set(item.url, item.name);
  }

  for (const r of dbRows) {
    if (Array.isArray(r.attachments)) {
      for (const rawUrl of r.attachments) {
        const u = String(rawUrl || '').trim();
        if (/^https?:\/\/.+/i.test(u) && !urlMap.has(u)) {
          urlMap.set(u, guessFileNameFromUrl(u, urlMap.size));
        }
      }
    }
  }

  if (channel && typeof channel.messages?.fetch === 'function') {
    const fetched = await channel.messages.fetch({ limit: 100 }).catch(() => null);
    if (fetched) {
      for (const msg of Array.from(fetched.values()).reverse()) {
        for (const att of msg.attachments.values()) {
          if (att.url && !urlMap.has(att.url)) {
            urlMap.set(att.url, att.name || guessFileNameFromUrl(att.url, urlMap.size));
          }
        }
      }
    }
  }

  const files = [];
  const skippedUrls = [];
  let idx = 0;

  for (const [url, name] of urlMap.entries()) {
    idx += 1;
    const preCached = cachedByUrl.get(url);
    if (preCached?.buffer) {
      files.push(new AttachmentBuilder(preCached.buffer, { name: `${idx}-${preCached.name}`.slice(0, 90) }));
      continue;
    }
    try {
      const res = await fetch(url);
      if (!res.ok) {
        skippedUrls.push(url);
        continue;
      }
      const arrBuf = await res.arrayBuffer();
      if (arrBuf.byteLength > getGuildUploadLimitBytes(channel?.guild)) {
        skippedUrls.push(url);
        continue;
      }
      files.push(new AttachmentBuilder(Buffer.from(arrBuf), { name: `${idx}-${name}`.slice(0, 90) }));
    } catch {
      skippedUrls.push(url);
    }
  }

  cachedTicketMedia.delete(channelId);
  return { files, totalFound: urlMap.size, skippedUrls };
}

export async function generateTranscriptAttachment(channel, preloadedRows = null) {
  const channelId = channel.id;
  const channelName = channel.name || channelId;
  let dbRows = Array.isArray(preloadedRows) ? preloadedRows : [];

  if (!dbRows.length && isDatabaseConnected()) {
    const res = await query(
      `SELECT author_tag, author_id, content, attachments, created_at
       FROM ticket_messages WHERE channel_id = $1 ORDER BY id ASC`,
      [channelId]
    );
    dbRows = res.rows;
  }

  let lines = dbRows.map((r) => {
    const ts = new Date(r.created_at).toISOString();
    const atts = Array.isArray(r.attachments) && r.attachments.length ? ` [Attachments: ${r.attachments.join(', ')}]` : '';
    return `[${ts}] ${r.author_tag} (${r.author_id}): ${r.content}${atts}`;
  });

  if (!lines.length && typeof channel.messages?.fetch === 'function') {
    const fetched = await channel.messages.fetch({ limit: 100 }).catch(() => null);
    if (fetched) {
      lines = Array.from(fetched.values())
        .reverse()
        .map((m) => {
          const atts = m.attachments.size ? ` [Attachments: ${m.attachments.map((a) => a.url).join(', ')}]` : '';
          return `[${m.createdAt.toISOString()}] ${m.author.tag} (${m.author.id}): ${m.content}${atts}`;
        });
    }
  }

  const body = `Ticket Transcript: #${channelName} (${channelId})\nGenerated: ${new Date().toISOString()}\n\n${lines.join('\n') || 'No messages recorded.'}`;
  return new AttachmentBuilder(Buffer.from(body, 'utf8'), { name: `transcript-${channelName}.txt` });
}

export async function archiveTicketToLogs(guild, { channel = null, channelId, channelName, openerId = null, openerTag = null, category = null, actorLabel = 'Staff', reason = 'Closed by staff' }) {
  if (!channelId || archivedTicketChannels.has(channelId)) return { archived: false, mediaCount: 0 };
  archivedTicketChannels.add(channelId);
  setTimeout(() => archivedTicketChannels.delete(channelId), 10 * 60 * 1000);

  // Wait for any in-flight live media mirroring to finish first.
  const pendingMirror = mediaMirrorQueues.get(channelId);
  if (pendingMirror) {
    await pendingMirror.catch(() => {});
    mediaMirrorQueues.delete(channelId);
  }

  let dbRows = [];
  let ticketRow = null;
  if (isDatabaseConnected()) {
    const [msgRes, tktRes] = await Promise.all([
      query(
        `SELECT author_tag, author_id, content, attachments, created_at
         FROM ticket_messages WHERE channel_id = $1 ORDER BY id ASC`,
        [channelId]
      ).catch(() => ({ rows: [] })),
      query('SELECT * FROM tickets WHERE channel_id = $1', [channelId]).catch(() => ({ rows: [] })),
    ]);
    dbRows = msgRes.rows || [];
    ticketRow = tktRes.rows[0] || null;
  }

  const config = getConfig();
  const ticketCfg = config.settings?.tickets || {};
  const mediaChannelId = ticketCfg.mediaChannelId || '';
  const transcriptChannelId = ticketCfg.transcriptChannelId || '';

  // Update the Forum post's sticky embed to Closed (if one was created for this ticket).
  let mediaThreadId = ticketRow?.media_thread_id || null;
  if (mediaThreadId && mediaChannelId && guild) {
    const mediaCh =
      guild.channels.cache.get(mediaChannelId) || (await guild.channels.fetch(mediaChannelId).catch(() => null));
    if (mediaCh?.type === ChannelType.GuildForum) {
      const thread =
        mediaCh.threads.cache.get(mediaThreadId) || (await mediaCh.threads.fetch(mediaThreadId).catch(() => null));
      if (thread) {
        if (thread.archived) await thread.setArchived(false).catch(() => {});
        if (ticketRow.media_sticky_message_id) {
          const oldSticky = await thread.messages.fetch(ticketRow.media_sticky_message_id).catch(() => null);
          if (oldSticky) await oldSticky.delete().catch(() => {});
        }
        const closedSticky = buildTicketMediaStickyEmbed(ticketRow, {
          status: 'Closed',
          closedBy: actorLabel,
          closeReason: reason,
        });
        const newSticky = await thread.send({ embeds: [closedSticky] }).catch(() => null);
        if (newSticky && isDatabaseConnected()) {
          await query('UPDATE tickets SET media_sticky_message_id = $1 WHERE channel_id = $2', [
            newSticky.id,
            channelId,
          ]).catch(() => {});
        }
      }
    }
  }

  // Persist close metadata in PostgreSQL so the online transcript viewer has complete info.
  if (isDatabaseConnected()) {
    await query(
      `UPDATE tickets
       SET status = 'closed',
           closed_at = COALESCE(closed_at, NOW()),
           channel_name = COALESCE(channel_name, $1),
           closed_by = $2,
           close_reason = $3
       WHERE channel_id = $4`,
      [channelName || channelId, actorLabel, reason || 'Closed by staff', channelId]
    ).catch(() => {});
  }

  // If no messages were recorded in DB yet (e.g. legacy ticket), backfill from live channel before deletion.
  if (isDatabaseConnected() && !dbRows.length && channel && typeof channel.messages?.fetch === 'function') {
    const fetched = await channel.messages.fetch({ limit: 100 }).catch(() => null);
    if (fetched) {
      for (const m of Array.from(fetched.values()).reverse()) {
        if (m.author?.bot) continue;
        const atts = Array.from(m.attachments.values()).map((a) => a.url);
        await query(
          `INSERT INTO ticket_messages (channel_id, author_id, author_tag, author_avatar, content, attachments, created_at)
           VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7)`,
          [
            channelId,
            m.author.id,
            m.author.tag,
            m.author.displayAvatarURL?.({ size: 128 }) || null,
            m.content || '',
            JSON.stringify(atts),
            m.createdAt,
          ]
        ).catch(() => {});
      }
    }
  }

  cachedTicketMedia.delete(channelId);

  if (transcriptChannelId && guild) {
    const transcriptChannel =
      guild.channels.cache.get(transcriptChannelId) ||
      (await guild.channels.fetch(transcriptChannelId).catch(() => null));

    if (transcriptChannel && transcriptChannel.isTextBased()) {
      const displayName = channelName || ticketRow?.channel_name || channelId;
      const ticketNum = ticketRow?.ticket_number || null;
      const baseAdminUrl = (APP_CONFIG.adminPagesUrls?.[0] || '').replace(/\/+$/, '');
      const transcriptUrl =
        baseAdminUrl && ticketNum ? `${baseAdminUrl}/transcripts?id=${ticketNum}` : baseAdminUrl ? `${baseAdminUrl}/transcripts` : null;

      const fields = [
        { name: 'Ticket Name', value: `#${displayName}`, inline: true },
        { name: 'Opened By', value: openerId ? `<@${openerId}> (${openerTag || openerId})` : openerTag || 'Unknown', inline: true },
        { name: 'Closed By', value: actorLabel, inline: true },
        { name: 'How Closed', value: reason || 'Closed by staff', inline: false },
      ];
      if (category || ticketRow?.category) {
        fields.push({ name: 'Category', value: category || ticketRow.category, inline: true });
      }
      if (mediaThreadId) {
        fields.push({ name: 'Media Archive', value: `<#${mediaThreadId}>`, inline: true });
      }

      const embed = new EmbedBuilder()
        .setTitle(`#${displayName}`)
        .setColor(getBrandColorInt())
        .addFields(fields)
        .setTimestamp();

      const components = transcriptUrl
        ? [
            new ActionRowBuilder().addComponents(
              new ButtonBuilder()
                .setLabel('View Transcript Online')
                .setStyle(ButtonStyle.Link)
                .setURL(transcriptUrl)
            ),
          ]
        : [];

      await transcriptChannel.send({ embeds: [embed], components }).catch(() => {});
    }
  }

  // Strictly obey Logging -> Tickets & Role Requests toggle for the audit log channel.
  await sendAuditLog(guild.client, 'ticketLogs', {
    title: `Ticket Closed (#${channelName || channelId})`,
    color: 0xb91c1c,
    fields: [
      { name: 'Closed By', value: actorLabel, inline: true },
      ...(openerId ? [{ name: 'Opener', value: `<@${openerId}>`, inline: true }] : []),
      ...(mediaThreadId ? [{ name: 'Media Thread', value: `<#${mediaThreadId}>`, inline: true }] : []),
      { name: 'Reason', value: reason || 'Closed by staff', inline: false },
    ],
  });

  return { archived: true, mediaCount: ticketRow?.media_count || 0 };
}

export async function closeTicketChannel(channel, actorUser, reason = 'Closed by staff') {
  let openerId = null;
  let openerTag = null;
  let category = null;
  const topicMatch = channel.topic?.match(/opener:(\d{17,22})/);
  if (topicMatch) openerId = topicMatch[1];

  if (isDatabaseConnected()) {
    const res = await query('SELECT opener_id, opener_tag, category FROM tickets WHERE channel_id = $1', [channel.id]);
    if (res.rows[0]) {
      openerId = res.rows[0].opener_id || openerId;
      openerTag = res.rows[0].opener_tag || null;
      category = res.rows[0].category || null;
    }
    await query(`UPDATE tickets SET status = 'closed', closed_at = NOW() WHERE channel_id = $1`, [channel.id]);
  }

  // Archive transcript + re-upload all ticket media to the Logging Channel BEFORE deleting the ticket channel.
  await archiveTicketToLogs(channel.guild, {
    channel,
    channelId: channel.id,
    channelName: channel.name,
    openerId,
    openerTag,
    category,
    actorLabel: `${actorUser.tag || actorUser.username} (${actorUser.id})`,
    reason,
  });

  if (openerId) {
    const openerUser = await channel.client.users.fetch(openerId).catch(() => null);
    if (openerUser) {
      await sendMemberDm(openerUser, channel.guild, {
        title: `Ticket Closed (#${channel.name})`,
        description: 'Your support ticket has been closed and archived.',
        fields: [
          { name: 'Closed By', value: actorUser.tag || actorUser.username, inline: true },
          { name: 'Reason', value: reason, inline: false },
        ],
        color: getBrandColorInt(),
        category: 'tickets',
      });
    }
  }

  // Delete the ticket channel after a brief pause so any ephemeral reply finishes cleanly.
  setTimeout(() => {
    channel.delete(`Ticket closed by ${actorUser.tag || actorUser.username}: ${reason}`).catch(() => {});
  }, 2500);
}

export async function reopenTicketChannel(channel, actorUser) {
  const config = getConfig();
  const ticketCfg = config.settings?.tickets || {};

  let openerId = null;
  const topicMatch = channel.topic?.match(/opener:(\d{17,22})/);
  if (topicMatch) openerId = topicMatch[1];

  if (isDatabaseConnected()) {
    const res = await query('SELECT opener_id FROM tickets WHERE channel_id = $1', [channel.id]);
    if (res.rows[0]?.opener_id) openerId = res.rows[0].opener_id;
    await query(`UPDATE tickets SET status = 'open', closed_at = NULL WHERE channel_id = $1`, [channel.id]);
  }

  if (openerId) {
    await channel.permissionOverwrites
      .edit(openerId, {
        ViewChannel: true,
        SendMessages: true,
        ReadMessageHistory: true,
        AttachFiles: true,
      })
      .catch(() => {});
  }

  if (ticketCfg.categoryId) {
    await channel.setParent(ticketCfg.categoryId, { lockPermissions: false }).catch(() => {});
  }

  await channel.send(`Ticket reopened by <@${actorUser.id}>.${openerId ? ` <@${openerId}>` : ''}`);
  await sendAuditLog(channel.client, 'ticketLogs', {
    title: `Ticket Reopened (#${channel.name})`,
    fields: [{ name: 'Reopened By', value: `${actorUser.tag || actorUser.username} (${actorUser.id})`, inline: true }],
    color: 0x10b981,
  });
}
