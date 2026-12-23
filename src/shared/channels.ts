export const channelProviders = ['telegram', 'whatsapp', 'discord'] as const;
export type ChannelProvider = (typeof channelProviders)[number];
export const channelNames: Record<ChannelProvider, string> = {
  telegram: 'Telegram',
  whatsapp: 'WhatsApp',
  discord: 'Discord',
};

export function isChannelProvider(value: string): value is ChannelProvider {
  return Object.hasOwn(channelNames, value);
}

export function messageChannel(source: string): ChannelProvider | 'web' | 'other' {
  return source === 'web' || isChannelProvider(source) ? source : 'other';
}
