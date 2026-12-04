import { SlashCommandBuilder } from 'discord.js';

export const category = 'Utility';
export const defaultAccess = 'everyone';

export const data = new SlashCommandBuilder()
  .setName('ping')
  .setDescription('Check bot response time and gateway latency');

export async function execute(interaction) {
  const sent = await interaction.reply({ content: 'Checking latency...', fetchReply: true });
  const roundtrip = sent.createdTimestamp - interaction.createdTimestamp;
  const wsPing = Math.round(interaction.client.ws.ping);

  await interaction.editReply(`Roundtrip: ${roundtrip}ms | WebSocket: ${wsPing}ms`);
}
