import { setTimeout as sleep } from 'node:timers/promises';
import { z } from 'zod';
import { logRepeatedFailure } from '../../ports/failure-log.ts';
import { discordId } from '../../ports/channel-settings.ts';
import {
  MessagingConnectionError,
  type MessagingAttachment,
  type MessagingChannel,
  type MessagingTransport,
} from '../../ports/messaging.ts';
import { isMessageReaction } from '../../shared/emoji.ts';
import { errorCode } from '../../shared/error-code.ts';
import { modelServiceError, ModelServiceError } from '../model-error.ts';
import { attachmentBytes } from './content.ts';
import { discordGateway } from './discord-gateway.ts';
import { chunks } from './format.ts';

const id = z.string().regex(discordId);
const emoji = z.object({ id: z.null(), name: z.string().refine(isMessageReaction) });
const message = z.object({
  id,
  channel_id: id,
  guild_id: z.undefined().optional(),
  webhook_id: z.undefined().optional(),
  author: z.object({
    id,
    username: z.string().min(1).max(100),
    bot: z.literal(false).optional(),
    system: z.literal(false).optional(),
  }),
  type: z.union([z.literal(0), z.literal(19)]),
  content: z.string().trim(),
  timestamp: z.iso.datetime({ offset: true }),
  flags: z.number().int().default(0),
  message_reference: z
    .object({
      message_id: id,
      channel_id: id,
      guild_id: z.undefined().optional(),
      type: z.literal(0).optional(),
    })
    .optional(),
  attachments: z
    .array(
      z.object({
        id,
        url: z.string(),
        filename: z.string().min(1).max(255),
        content_type: z.string().max(200).optional(),
        size: z.number().int().nonnegative(),
      }),
    )
    .max(10)
    .default([]),
});
const reaction = z.object({
  user_id: id,
  channel_id: id,
  guild_id: z.undefined().optional(),
  message_id: id,
  emoji,
});
const uploadLimit = 10 * 1024 * 1024;
const pairing = /^nod-[a-zA-Z0-9_-]{32}$/;
type Event =
  { message: z.infer<typeof message> } | { reaction: z.infer<typeof reaction>; removed: boolean };

export function discordHeaders(token: string) {
  return {
    Authorization: `Bot ${token}`,
    'User-Agent': 'DiscordBot (https://github.com/n8n-io/nod, 1.0)',
  };
}

export function createDiscordTransport(
  env: Record<string, string | undefined>,
  options: { fetch?: typeof fetch; socket?: (url: string) => WebSocket } = {},
): MessagingTransport {
  const request = options.fetch ?? fetch;
  const token = env.DISCORD_BOT_TOKEN ?? '';
  const owner = id.safeParse(env.DISCORD_ALLOWED_USER_ID).data;
  const botId = id.safeParse(env.DISCORD_BOT_ID).data;
  const missing = [
    ...(!token ? ['DISCORD_BOT_TOKEN'] : []),
    ...(!owner && !(botId && env.DISCORD_PAIRING_CODE_HASH) ? ['DISCORD_ALLOWED_USER_ID'] : []),
  ];
  const enabled = env.DISCORD_ENABLED === 'true';
  const channel: MessagingChannel = {
    id: 'discord',
    status: !enabled ? 'disabled' : missing.length ? 'setup_required' : 'configured',
    missing: enabled ? missing : [],
    accountId: botId,
    allowedSenderIds: enabled && owner ? [owner] : [],
    supportsAttachments: true,
    presenceMs: 8000,
    ...(enabled && !missing.length ? { available: false } : {}),
  };
  const closed = new AbortController();
  const events: Event[] = [];
  let stop: (() => void) | undefined;
  let wake: (() => void) | undefined;
  let verifiedDM: { senderId: string; threadId: string } | undefined;
  let waitUntil = 0;
  function operation(ms: number, signal?: AbortSignal) {
    return AbortSignal.any([closed.signal, AbortSignal.timeout(ms), ...(signal ? [signal] : [])]);
  }

  async function api(
    path: string,
    method = 'GET',
    body?: object,
    signal?: AbortSignal,
  ): Promise<unknown> {
    const timeout = operation(body instanceof FormData ? 60_000 : 15_000, signal);
    const wait = waitUntil - Date.now();
    if (wait > 0) await sleep(wait, undefined, { signal: timeout });
    timeout.throwIfAborted();
    let response: Response;
    try {
      response = await request(`https://discord.com/api/v10${path}`, {
        method,
        signal: timeout,
        redirect: 'error',
        headers: {
          ...discordHeaders(token),
          ...(body && !(body instanceof FormData) ? { 'Content-Type': 'application/json' } : {}),
        },
        body: body instanceof FormData ? body : JSON.stringify(body),
      });
    } catch (error) {
      const reason = timeout.aborted ? 'timeout or cancellation' : errorCode(error);
      throw new MessagingConnectionError(`Discord request failed${reason ? `: ${reason}` : ''}.`);
    }
    const reset =
      response.status === 429
        ? response.headers.get('retry-after')
        : response.headers.get('x-ratelimit-remaining') === '0'
          ? response.headers.get('x-ratelimit-reset-after')
          : null;
    if (reset && Number.isFinite(Number(reset)))
      waitUntil = Math.max(waitUntil, Date.now() + Number(reset) * 1000);
    if (!response.ok)
      throw await modelServiceError(response, 'Discord', [token], ['message', 'code']);
    return response.status === 204 ? undefined : response.json();
  }

  async function direct(senderId: string, threadId: string, signal?: AbortSignal) {
    if (!discordId.test(threadId)) return false;
    if (verifiedDM?.senderId === senderId && verifiedDM.threadId === threadId) return true;
    const dm = z
      .object({
        id: z.literal(threadId),
        type: z.literal(1),
        recipients: z.tuple([z.object({ id: z.literal(senderId) })]),
      })
      .safeParse(await api(`/channels/${threadId}`, 'GET', undefined, signal));
    if (dm.success) verifiedDM = { senderId, threadId };
    return dm.success;
  }

  function messageFiles({
    attachments,
    flags,
    channel_id: threadId,
  }: z.infer<typeof message>): MessagingAttachment[] {
    return attachments.map((file) => ({
      name: file.filename,
      mimeType: file.content_type?.split(';')[0] || 'application/octet-stream',
      size: file.size,
      voice: Boolean(flags & (1 << 13)),
      async read(signal) {
        const url = new URL(file.url);
        if (
          url.origin !== 'https://cdn.discordapp.com' ||
          url.username ||
          url.password ||
          !url.pathname.startsWith(`/attachments/${threadId}/${file.id}/`)
        )
          throw new Error('Invalid Discord attachment URL.');
        const timeout = operation(30_000, signal);
        const response = await request(url, { signal: timeout, redirect: 'error' });
        if (!response.ok)
          throw await modelServiceError(response, 'Discord file download', [
            token,
            file.url,
            url.search,
          ]);
        return attachmentBytes(response, 50 * 1024 * 1024, timeout);
      },
    }));
  }

  function enqueue(event: Event) {
    if (events.length >= 1000) {
      logRepeatedFailure(
        'channel_queue_full',
        'discord',
        new Error('Discord input queue is full.'),
        { provider: 'discord' },
      );
      return;
    }
    events.push(event);
    wake?.();
  }

  function start() {
    if (stop || closed.signal.aborted || channel.status !== 'configured') return;
    stop = discordGateway({
      token,
      botId,
      gateway: () => api('/gateway/bot'),
      socket: options.socket ?? ((url) => new WebSocket(url)),
      status(available, error, accountId) {
        channel.available = available;
        channel.error = error;
        if (accountId) channel.accountId = accountId;
        wake?.();
      },
      dispatch(type, data) {
        if (type === 'MESSAGE_CREATE') {
          const value = message.safeParse(data).data;
          if (
            !value ||
            value.author.id === channel.accountId ||
            (!value.content && !value.attachments.length)
          )
            return;
          if (value.message_reference && value.message_reference.channel_id !== value.channel_id)
            return;
          if (value.type === 19 && !value.message_reference) return;
          const linked = channel.allowedSenderIds[0];
          if (linked) {
            if (value.author.id !== linked || pairing.test(value.content)) return;
          } else if (pairing.test(value.content)) {
            if (value.attachments.length || value.message_reference) return;
          } else if (
            !events.some(
              (event) =>
                'message' in event &&
                event.message.author.id === value.author.id &&
                pairing.test(event.message.content),
            )
          )
            return;
          enqueue({ message: value });
        } else if (type === 'MESSAGE_REACTION_ADD' || type === 'MESSAGE_REACTION_REMOVE') {
          const value = reaction.safeParse(data).data;
          if (!value || !channel.allowedSenderIds.includes(value.user_id)) return;
          enqueue({ reaction: value, removed: type === 'MESSAGE_REACTION_REMOVE' });
        }
      },
    });
  }

  async function destination(input: {
    channelId: string;
    accountId: string;
    threadId: string;
    signal?: AbortSignal;
  }) {
    const senderId = channel.allowedSenderIds[0];
    if (
      input.channelId !== channel.id ||
      input.accountId !== channel.accountId ||
      !channel.available ||
      !senderId ||
      !(await direct(senderId, input.threadId, input.signal))
    )
      throw new MessagingConnectionError('Discord could not verify the linked direct message.');
    return `/channels/${input.threadId}`;
  }

  return {
    channels: [channel],
    onInput(listener) {
      wake = listener;
      start();
    },
    async receive() {
      return { status: 404, body: { error: 'Discord does not accept webhooks.' } };
    },
    link(input) {
      if (
        input.channelId === channel.id &&
        input.accountId === channel.accountId &&
        input.threadId === verifiedDM?.threadId &&
        input.senderId === verifiedDM.senderId
      )
        channel.allowedSenderIds = [input.senderId];
    },
    async poll(accept, pair, react) {
      start();
      const accountId = channel.accountId;
      if (!accountId || !channel.available) return;
      const base = { channelId: channel.id, accountId };
      for (const event of events.slice()) {
        if (closed.signal.aborted || !channel.available) return;
        const senderId = 'message' in event ? event.message.author.id : event.reaction.user_id;
        const threadId = 'message' in event ? event.message.channel_id : event.reaction.channel_id;
        const code = 'message' in event && pairing.test(event.message.content);
        const permitted = code
          ? !channel.allowedSenderIds.length
          : channel.allowedSenderIds.includes(senderId);
        let verified = false;
        try {
          verified = permitted && (await direct(senderId, threadId));
        } catch (error) {
          if (!(error instanceof ModelServiceError)) throw error;
          if (error.status === 403 || error.status === 404) events.shift();
          throw new MessagingConnectionError(error.message);
        }
        if (verified && 'reaction' in event) {
          const { message_id: messageId, emoji } = event.reaction;
          await react?.({
            ...base,
            senderId,
            messageId,
            reaction: event.removed ? null : emoji.name,
          });
        } else if (verified && 'message' in event) {
          const {
            id: messageId,
            content: text,
            author,
            timestamp,
            message_reference,
          } = event.message;
          const source = { ...base, senderId, threadId, messageId, sentAt: new Date(timestamp) };
          if (code) await pair?.({ ...source, senderName: author.username, code: text });
          else
            await accept({
              ...source,
              text,
              replyToMessageId: message_reference?.message_id,
              attachments: messageFiles(event.message),
            });
        }
        events.shift();
      }
    },
    async post(input) {
      const path = await destination(input);
      const ids: string[] = [];
      const send = async (
        content?: string,
        file?: { bytes: Uint8Array; name: string; mimeType: string },
      ) => {
        const payload = {
          content,
          allowed_mentions: { parse: [], replied_user: false },
          flags: 4,
          ...(!ids.length && input.replyToMessageId
            ? {
                message_reference: {
                  message_id: id.parse(input.replyToMessageId),
                  fail_if_not_exists: false,
                },
              }
            : {}),
        };
        let body: object = payload;
        if (file) {
          const form = new FormData();
          form.append('payload_json', JSON.stringify(payload));
          form.append(
            'files[0]',
            new Blob([new Uint8Array(file.bytes)], { type: file.mimeType }),
            file.name,
          );
          body = form;
        }
        const sent = await api(`${path}/messages`, 'POST', body);
        ids.push(z.object({ id }).parse(sent).id);
      };
      for (const part of chunks(input.text, 2000)) await send(part);
      const failed: { name: string; reason?: string }[] = [];
      for (const file of input.attachments ?? []) {
        try {
          const bytes = file.size <= uploadLimit ? await file.read(operation(30_000)) : undefined;
          if (!bytes || bytes.byteLength > uploadLimit) {
            failed.push({ name: file.name, reason: 'Discord uploads are limited to 10 MB.' });
            continue;
          }
          await send(undefined, { name: file.name, mimeType: file.mimeType, bytes });
        } catch (error) {
          failed.push({
            name: file.name,
            reason: error instanceof ModelServiceError ? error.message : undefined,
          });
        }
      }
      if (failed.length) {
        const notice = await input.attachmentFailure?.(failed);
        for (const part of chunks(notice ?? '', 2000)) await send(part);
      }
      if (!ids.length) throw new Error('Discord did not confirm delivery.');
      return { id: ids[0], ids };
    },
    async presence(input) {
      const path = await destination(input);
      await api(`${path}/typing`, 'POST', undefined, input.signal);
    },
    async react(input) {
      if (
        !discordId.test(input.messageId) ||
        (input.reaction !== null && !isMessageReaction(input.reaction))
      )
        return 'unsupported';
      const path = `${await destination(input)}/messages/${input.messageId}`;
      const current = z
        .object({
          reactions: z
            .array(
              z.object({
                me: z.boolean(),
                emoji: z.object({ id: id.nullable(), name: z.string().nullable() }),
              }),
            )
            .default([]),
        })
        .parse(await api(path, 'GET', undefined, input.signal));
      const change = (value: string, method: string) =>
        api(`${path}/reactions/${encodeURIComponent(value)}/@me`, method, undefined, input.signal);
      for (const prior of current.reactions) {
        if (prior.me && !prior.emoji.id && prior.emoji.name && prior.emoji.name !== input.reaction)
          await change(prior.emoji.name, 'DELETE');
      }
      if (input.reaction) await change(input.reaction, 'PUT');
      return 'sent';
    },
    async close() {
      closed.abort();
      stop?.();
      events.length = 0;
      channel.available = false;
    },
  };
}
