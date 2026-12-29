import {
  ChannelType,
  EmbedBuilder,
  LabelBuilder,
  ModalBuilder,
  SlashCommandBuilder,
  StringSelectMenuBuilder,
  TextInputBuilder,
  TextInputStyle,
  UserSelectMenuBuilder,
} from 'discord.js';
import { getConfig } from '../../configStore.js';
import { getBrandColorInt } from '../../utils/auditLog.js';

export const SESSION_STATIONS = [
  { id: 'little_belgium_house', name: 'Little Belgium House', bays: 3, max: 7 },
  { id: 'westside_zoo', name: 'The Westside Zoo', bays: 2, max: 7 },
  { id: 'pride_of_madison', name: 'Pride of Madison', bays: 1, max: 5 },
  { id: 'bakehouse_washington', name: 'Bakehouse on Washington', bays: 2, max: 6 },
];

const STATION_MAP = new Map(SESSION_STATIONS.map((s) => [s.id, s]));

export function buildSessionModal(targetChannelId, pingRoleId = '') {
  const modal = new ModalBuilder()
    .setCustomId(`session_modal:${targetChannelId}:${pingRoleId || 'none'}`)
    .setTitle('Start Deployment Session');

  modal.addLabelComponents(
    new LabelBuilder()
      .setLabel('Server Name')
      .setTextInputComponent(
        new TextInputBuilder()
          .setCustomId('server_name')
          .setStyle(TextInputStyle.Short)
          .setPlaceholder('Enter server name')
          .setRequired(true)
          .setMaxLength(100)
      ),
    new LabelBuilder()
      .setLabel('Password')
      .setTextInputComponent(
        new TextInputBuilder()
          .setCustomId('password')
          .setStyle(TextInputStyle.Short)
          .setPlaceholder('Enter server password')
          .setRequired(true)
          .setMaxLength(60)
      ),
    new LabelBuilder()
      .setLabel('Station(s)')
      .setDescription('Select 1 to 4 stations for this session')
      .setStringSelectMenuComponent(
        new StringSelectMenuBuilder()
          .setCustomId('stations')
          .setPlaceholder('Select station(s)')
          .setMinValues(1)
          .setMaxValues(SESSION_STATIONS.length)
          .addOptions(
            SESSION_STATIONS.map((s) => ({
              label: s.name,
              description: `${s.bays} ${s.bays === 1 ? 'bay' : 'bays'}, max ${s.max}`,
              value: s.id,
            }))
          )
      ),
    new LabelBuilder()
      .setLabel('Shift Lead(s)')
      .setUserSelectMenuComponent(
        new UserSelectMenuBuilder()
          .setCustomId('shift_leads')
          .setPlaceholder('Select shift lead(s)')
          .setMinValues(1)
          .setMaxValues(5)
      ),
    new LabelBuilder()
      .setLabel('Dispatcher(s)')
      .setUserSelectMenuComponent(
        new UserSelectMenuBuilder()
          .setCustomId('dispatchers')
          .setPlaceholder('Select dispatcher(s) (optional)')
          .setRequired(false)
          .setMinValues(1)
          .setMaxValues(5)
      )
  );

  return modal;
}

export async function handleSessionModalSubmit(interaction) {
  const [, channelId, pingRoleIdRaw] = String(interaction.customId || '').split(':');
  const pingRoleId = pingRoleIdRaw && pingRoleIdRaw !== 'none' ? pingRoleIdRaw : '';

  const serverName = interaction.fields.getTextInputValue('server_name').trim();
  const password = interaction.fields.getTextInputValue('password').trim();
  const stationIds = interaction.fields.getStringSelectValues('stations') || [];
  const shiftLeadIds = interaction.fields.getSelectedUsers('shift_leads')?.map((u) => u.id) || [];
  const dispatcherIds = interaction.fields.getSelectedUsers('dispatchers')?.map((u) => u.id) || [];

  const stations = stationIds
    .map((id) => STATION_MAP.get(id))
    .filter(Boolean)
    .map((s) => `${s.name} (${s.bays} ${s.bays === 1 ? 'bay' : 'bays'}, max ${s.max})`);

  const stationLabel = stations.length > 1 ? 'Stations' : 'Station';
  const shiftLeadLabel = shiftLeadIds.length > 1 ? 'Shift Leads' : 'Shift Lead';
  const dispatcherLabel = dispatcherIds.length > 1 ? 'Dispatchers' : 'Dispatcher';

  const lines = [
    `**Server Name:** ${serverName}`,
    `**Password:** \`${password}\``,
    `**${stationLabel}:** ${stations.join(', ') || 'None'}`,
    `**${shiftLeadLabel}:** ${shiftLeadIds.map((id) => `<@${id}>`).join(', ') || 'None'}`,
    `**${dispatcherLabel}:** ${dispatcherIds.length ? dispatcherIds.map((id) => `<@${id}>`).join(', ') : 'None'}`,
  ];

  const cfg = getConfig();
  const embed = new EmbedBuilder()
    .setAuthor({ name: cfg.settings?.serverName || interaction.guild.name })
    .setTitle('Session Deployment')
    .setDescription(lines.join('\n'))
    .setColor(getBrandColorInt())
    .setFooter({ text: `Hosted by ${interaction.user.tag}` })
    .setTimestamp();

  const targetChannel =
    interaction.guild.channels.cache.get(channelId) ||
    (await interaction.guild.channels.fetch(channelId).catch(() => null)) ||
    interaction.channel;

  const pingContent = pingRoleId ? `<@&${pingRoleId}>` : undefined;
  await targetChannel.send({
    content: pingContent,
    ...(pingRoleId ? { allowedMentions: { roles: [pingRoleId] } } : {}),
    embeds: [embed],
  });

  return interaction.reply({
    content: `Session posted in <#${targetChannel.id}>.`,
    ephemeral: true,
  });
}

export const commands = [
  {
    category: 'Community',
    defaultAccess: 'mod',
    data: new SlashCommandBuilder()
      .setName('session')
      .setDescription('Start a South Metro Fire Rescue session announcement')
      .addChannelOption((o) =>
        o
          .setName('channel')
          .setDescription('Channel to post the session in (defaults to current)')
          .addChannelTypes(ChannelType.GuildText, ChannelType.GuildAnnouncement)
          .setRequired(false)
      )
      .addRoleOption((o) =>
        o.setName('ping').setDescription('Optional role to ping (e.g. Session Ping)').setRequired(false)
      ),
    async execute(interaction) {
      const configuredId = getConfig().settings?.channels?.sessions || '';
      const targetChannel =
        interaction.options.getChannel('channel') ||
        (configuredId ? interaction.guild.channels.cache.get(configuredId) : null) ||
        interaction.channel;
      const pingRole = interaction.options.getRole('ping');
      const modal = buildSessionModal(targetChannel.id, pingRole?.id || '');
      return interaction.showModal(modal);
    },
  },
];
