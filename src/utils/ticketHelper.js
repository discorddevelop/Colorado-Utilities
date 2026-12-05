import {
  ActionRowBuilder,
  AttachmentBuilder,
  ButtonBuilder,
  ButtonStyle,
  ChannelType,
  EmbedBuilder,
  PermissionFlagsBits,
} from 'discord.js';
import { getConfig } from '../configStore.js';
import { isDatabaseConnected, query } from '../db.js';
import { getBrandColorInt, sendAuditLog } from './auditLog.js';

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
  const { deniedMember = null, reportedInput = null } = options || {};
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

export async function generateTranscriptAttachment(channel) {
  let lines = [];
  if (isDatabaseConnected()) {
    const res = await query(
      `SELECT author_tag, author_id, content, attachments, created_at
       FROM ticket_messages WHERE channel_id = $1 ORDER BY id ASC`,
      [channel.id]
    );
    lines = res.rows.map((r) => {
      const ts = new Date(r.created_at).toISOString();
      const atts = Array.isArray(r.attachments) && r.attachments.length ? ` [Attachments: ${r.attachments.join(', ')}]` : '';
      return `[${ts}] ${r.author_tag} (${r.author_id}): ${r.content}${atts}`;
    });
  }

  if (!lines.length) {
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

  const body = `Ticket Transcript: #${channel.name} (${channel.id})\nGenerated: ${new Date().toISOString()}\n\n${lines.join('\n') || 'No messages recorded.'}`;
  return new AttachmentBuilder(Buffer.from(body, 'utf8'), { name: `transcript-${channel.name}.txt` });
}

export async function closeTicketChannel(channel, actorUser, reason = 'Closed by staff') {
  const config = getConfig();
  const ticketCfg = config.settings?.tickets || {};

  let openerId = null;
  const topicMatch = channel.topic?.match(/opener:(\d{17,22})/);
  if (topicMatch) openerId = topicMatch[1];

  if (isDatabaseConnected()) {
    const res = await query('SELECT opener_id FROM tickets WHERE channel_id = $1', [channel.id]);
    if (res.rows[0]?.opener_id) openerId = res.rows[0].opener_id;
    await query(
      `UPDATE tickets SET status = 'closed', closed_at = NOW() WHERE channel_id = $1`,
      [channel.id]
    );
  }

  if (openerId) {
    await channel.permissionOverwrites.edit(openerId, { ViewChannel: false, SendMessages: false }).catch(() => {});
  }
  if (ticketCfg.closedCategoryId) {
    await channel.setParent(ticketCfg.closedCategoryId, { lockPermissions: false }).catch(() => {});
  }

  const transcript = await generateTranscriptAttachment(channel);
  const embed = new EmbedBuilder()
    .setTitle('Ticket Closed')
    .setDescription(`Closed by <@${actorUser.id}>\n**Reason:** ${reason}`)
    .setColor(0xb91c1c)
    .setTimestamp();

  const row = new ActionRowBuilder().addComponents(
    new ButtonBuilder().setCustomId(`ticket_reopen:${channel.id}`).setLabel('Reopen').setStyle(ButtonStyle.Secondary),
    new ButtonBuilder().setCustomId(`ticket_delete:${channel.id}`).setLabel('Delete Channel').setStyle(ButtonStyle.Danger)
  );

  await channel.send({ embeds: [embed], components: [row], files: [transcript] });

  await sendAuditLog(channel.client, 'ticketLogs', {
    title: `Ticket Closed (#${channel.name})`,
    fields: [
      { name: 'Closed By', value: `${actorUser.tag || actorUser.username} (${actorUser.id})`, inline: true },
      { name: 'Reason', value: reason, inline: false },
    ],
    color: 0xb91c1c,
  });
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
