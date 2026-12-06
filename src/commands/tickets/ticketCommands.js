import { PermissionFlagsBits, SlashCommandBuilder } from 'discord.js';
import {
  closeTicketChannel,
  generateTranscriptAttachment,
  isTicketChannel,
  openTicketForUser,
  reopenTicketChannel,
} from '../../utils/ticketHelper.js';

export const commands = [
  {
    category: 'Tickets',
    defaultAccess: 'everyone',
    data: new SlashCommandBuilder()
      .setName('ticket')
      .setDescription('Open a private support ticket')
      .addStringOption((o) => o.setName('category').setDescription('Ticket category').setRequired(false))
      .addStringOption((o) => o.setName('reason').setDescription('Brief summary of your issue').setRequired(false))
      .addUserOption((o) => o.setName('reported_staff').setDescription('Staff member being reported (will be denied access to this ticket)').setRequired(false)),
    async execute(interaction) {
      const category = interaction.options.getString('category') || 'General Support';
      const reason = interaction.options.getString('reason') || 'No reason provided';
      const reportedUser = interaction.options.getUser('reported_staff');
      await interaction.deferReply({ ephemeral: true });
      const deniedMember = reportedUser
        ? await interaction.guild.members.fetch(reportedUser.id).catch(() => null)
        : null;
      const { channel, ticketNumber } = await openTicketForUser(interaction.guild, interaction.user, category, reason, {
        deniedMember,
        reportedInput: reportedUser?.tag || null,
      });
      return interaction.editReply(`Ticket #${ticketNumber} opened: <#${channel.id}>`);
    },
  },
  {
    category: 'Tickets',
    defaultAccess: 'staff',
    data: new SlashCommandBuilder()
      .setName('ticket-close')
      .setDescription('Close the current ticket channel and save its transcript')
      .addStringOption((o) => o.setName('reason').setDescription('Reason for closing').setRequired(false)),
    async execute(interaction) {
      if (!isTicketChannel(interaction.channel)) {
        return interaction.reply({ content: 'Run this command inside a ticket channel.', ephemeral: true });
      }
      const reason = interaction.options.getString('reason') || 'Closed by staff';
      await interaction.deferReply({ ephemeral: true });
      await closeTicketChannel(interaction.channel, interaction.user, reason);
      return interaction
        .editReply('Ticket transcript and media archived to the logging channel. Deleting this ticket channel...')
        .catch(() => {});
    },
  },
  {
    category: 'Tickets',
    defaultAccess: 'staff',
    data: new SlashCommandBuilder()
      .setName('ticket-reopen')
      .setDescription('Reopen a closed ticket and restore opener access'),
    async execute(interaction) {
      if (!isTicketChannel(interaction.channel)) {
        return interaction.reply({ content: 'Run this command inside a ticket channel.', ephemeral: true });
      }
      await interaction.deferReply({ ephemeral: true });
      await reopenTicketChannel(interaction.channel, interaction.user);
      return interaction.editReply('Ticket reopened.');
    },
  },
  {
    category: 'Tickets',
    defaultAccess: 'staff',
    data: new SlashCommandBuilder()
      .setName('ticket-add')
      .setDescription('Add a member to this ticket channel')
      .addUserOption((o) => o.setName('member').setDescription('Member to add').setRequired(true)),
    async execute(interaction) {
      if (!isTicketChannel(interaction.channel)) {
        return interaction.reply({ content: 'Run this command inside a ticket channel.', ephemeral: true });
      }
      const user = interaction.options.getUser('member', true);
      await interaction.channel.permissionOverwrites.edit(user.id, {
        [PermissionFlagsBits.ViewChannel]: true,
        [PermissionFlagsBits.SendMessages]: true,
        [PermissionFlagsBits.ReadMessageHistory]: true,
      });
      return interaction.reply(`Added <@${user.id}> to this ticket.`);
    },
  },
  {
    category: 'Tickets',
    defaultAccess: 'staff',
    data: new SlashCommandBuilder()
      .setName('ticket-remove')
      .setDescription('Remove a member from this ticket channel')
      .addUserOption((o) => o.setName('member').setDescription('Member to remove').setRequired(true)),
    async execute(interaction) {
      if (!isTicketChannel(interaction.channel)) {
        return interaction.reply({ content: 'Run this command inside a ticket channel.', ephemeral: true });
      }
      const user = interaction.options.getUser('member', true);
      await interaction.channel.permissionOverwrites.edit(user.id, {
        [PermissionFlagsBits.ViewChannel]: false,
        [PermissionFlagsBits.SendMessages]: false,
        [PermissionFlagsBits.ReadMessageHistory]: false,
      });
      return interaction.reply(`Removed <@${user.id}> from this ticket.`);
    },
  },
  {
    category: 'Tickets',
    defaultAccess: 'staff',
    data: new SlashCommandBuilder()
      .setName('ticket-transcript')
      .setDescription('Export a text transcript of this ticket channel'),
    async execute(interaction) {
      if (!isTicketChannel(interaction.channel)) {
        return interaction.reply({ content: 'Run this command inside a ticket channel.', ephemeral: true });
      }
      await interaction.deferReply();
      const file = await generateTranscriptAttachment(interaction.channel);
      return interaction.editReply({ content: 'Ticket transcript generated:', files: [file] });
    },
  },
];
