import { SlashCommandBuilder } from 'discord.js';

export const data = new SlashCommandBuilder()
  .setName('ping')
  .setDescription('Check Texas Operations bot responsiveness and gateway latency.');

export async function execute(interaction) {
  const sent = await interaction.reply({ content: 'Checking latency...', fetchReply: true });
  const roundtrip = sent.createdTimestamp - interaction.createdTimestamp;
  const wsPing = Math.round(interaction.client.ws.ping);

  await interaction.editReply(
    `Texas Operations is online. Roundtrip: ${roundtrip}ms | WebSocket: ${wsPing}ms`
  );
}
