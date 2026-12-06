import { PermissionFlagsBits, SlashCommandBuilder } from 'discord.js';
import { isTicketChannel } from '../../utils/ticketHelper.js';

export const commands = [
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
];
