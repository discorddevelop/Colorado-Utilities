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
import { getConfig } from '../configStore.js';
import { isDatabaseConnected, query } from '../db.js';
import { getBrandColorInt, sendAuditLog } from './auditLog.js';
import { sendMemberDm } from './dmNotice.js';

const pendingStaffReportDrafts = new Map();
const SR_DRAFT_TTL_MS = 20 * 60 * 1000;
const archivedTicketChannels = new Set();
const cachedTicketMedia = new Map(); // channelId -> Array<{ url, name, buffer }>

export function isTicketAlreadyArchived(channelId) {
  return archivedTicketChannels.has(channelId);
}

export async function cacheTicketMediaAttachment(channelId, url, name = null) {
  if (!channelId || !url || !/^https?:\/\/.+/i.test(url)) return;
  try {
    const existing = cachedTicketMedia.get(channelId) || [];
    if (existing.some((item) => item.url === url) || existing.length >= 30) return;
    const res = await fetch(url);
    if (!res.ok) return;
    const arrBuf = await res.arrayBuffer();
    if (arrBuf.byteLength > 8 * 1024 * 1024) return;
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
  const safeName = user.username.toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 12) || 'user';
  const channelName = `ticket-${padded}-${safeName}`;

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
      `INSERT INTO tickets (channel_id, opener_id, opener_tag, category, status)
       VALUES ($1, $2, $3, $4, 'open')`,
      [channel.id, user.id, user.tag || user.username, category]
    );
    if (proofFileUrl || proofLink) {
      const initialAttachments = proofFileUrl ? [proofFileUrl] : [];
      const initialContent = `[Initial Ticket Submission] Reason: ${reason}${proofLink ? ` | Proof Link: ${proofLink}` : ''}`;
      await query(
        `INSERT INTO ticket_messages (channel_id, author_id, author_tag, content, attachments)
         VALUES ($1, $2, $3, $4, $5::jsonb)`,
        [channel.id, user.id, user.tag || user.username, initialContent, JSON.stringify(initialAttachments)]
      ).catch(() => {});
    }
  }
  if (proofFileUrl) {
    cacheTicketMediaAttachment(channel.id, proofFileUrl, proofFileName).catch(() => {});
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
      if (arrBuf.byteLength > 8 * 1024 * 1024) {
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

  let dbRows = [];
  if (isDatabaseConnected()) {
    const msgRes = await query(
      `SELECT author_tag, author_id, content, attachments, created_at
       FROM ticket_messages WHERE channel_id = $1 ORDER BY id ASC`,
      [channelId]
    ).catch(() => ({ rows: [] }));
    dbRows = msgRes.rows || [];
  }

  const channelLike = channel || { id: channelId, name: channelName || channelId };
  const transcript = await generateTranscriptAttachment(channelLike, dbRows);
  const { files: mediaFiles, totalFound, skippedUrls } = await collectTicketMediaAttachments(channel, channelId, dbRows);

  const config = getConfig();
  const logging = config.settings?.logging || {};
  const channels = config.settings?.channels || {};
  const logChannelId = logging.channelId || channels.logs || channels.ticketLogs;

  if (logChannelId && guild) {
    const logChannel =
      guild.channels.cache.get(logChannelId) || (await guild.channels.fetch(logChannelId).catch(() => null));

    if (logChannel && logChannel.isTextBased()) {
      const fields = [
        { name: 'Ticket', value: `#${channelName || channelId}`, inline: true },
        { name: 'Closed By', value: actorLabel, inline: true },
      ];
      if (openerId || openerTag) {
        fields.push({ name: 'Opener', value: openerId ? `<@${openerId}> (${openerTag || openerId})` : openerTag, inline: true });
      }
      if (category) {
        fields.push({ name: 'Category', value: category, inline: true });
      }
      fields.push({ name: 'Media Archived', value: `${mediaFiles.length}/${totalFound} file(s) re-uploaded`, inline: true });
      fields.push({ name: 'Reason', value: reason || 'Closed by staff', inline: false });
      if (skippedUrls.length) {
        fields.push({
          name: 'Skipped Media (too large or expired)',
          value: skippedUrls.slice(0, 5).join('\n').slice(0, 1000),
          inline: false,
        });
      }

      const embed = new EmbedBuilder()
        .setTitle(`Ticket Closed & Archived (#${channelName || channelId})`)
        .setColor(0xb91c1c)
        .addFields(fields)
        .setFooter({ text: 'Logging | Tickets & Roles' })
        .setTimestamp();

      // First log message carries the embed + transcript + up to 9 media files (Discord max = 10 files/msg).
      const firstBatch = [transcript, ...mediaFiles.slice(0, 9)];
      await logChannel.send({ embeds: [embed], files: firstBatch }).catch(() => {});

      // Any remaining media files are re-uploaded in follow-up batches of 10 so nothing is lost.
      for (let i = 9; i < mediaFiles.length; i += 10) {
        const batch = mediaFiles.slice(i, i + 10);
        await logChannel
          .send({ content: `Archived media (cont.) for **#${channelName || channelId}**:`, files: batch })
          .catch(() => {});
      }
    }
  }

  return { archived: true, mediaCount: mediaFiles.length };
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
        description: 'Your support ticket has been closed and archived by staff.',
        fields: [
          { name: 'Closed By', value: actorUser.tag || actorUser.username, inline: true },
          { name: 'Reason', value: reason, inline: false },
        ],
        color: getBrandColorInt(),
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
