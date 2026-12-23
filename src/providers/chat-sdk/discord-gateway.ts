import { z } from 'zod';
import { discordId } from '../../ports/channel-settings.ts';
import { MessagingConnectionError } from '../../ports/messaging.ts';
import { ModelServiceError } from '../model-error.ts';

const gatewayUrl = z.string().regex(/^wss:\/\/gateway(?:-[a-z0-9-]+)?\.discord\.gg\/?$/);
const ready = z.object({
  user: z.object({ id: z.string().regex(discordId), bot: z.literal(true) }),
  session_id: z.string().min(1),
  resume_gateway_url: gatewayUrl,
});
const stopped: Record<number, string> = {
  4004: 'Authentication failed. Check the bot token.',
  4010: 'Invalid shard.',
  4011: 'This bot requires sharding.',
  4012: 'Invalid API version.',
  4013: 'Invalid Gateway intents.',
  4014: 'Disallowed Gateway intents.',
};
const directMessages = 1 << 12;
const directMessageReactions = 1 << 13;

export function discordGateway(options: {
  token: string;
  botId?: string;
  gateway: () => Promise<unknown>;
  socket: (url: string) => WebSocket;
  status: (available: boolean, error?: string, accountId?: string) => void;
  dispatch: (type: string, data: unknown) => void;
}) {
  let closed = false;
  let gateway: string | undefined;
  let session: z.infer<typeof ready> | undefined;
  let sequence: number | null = null;
  let retry: NodeJS.Timeout | undefined;
  let delay = 1000;
  let disconnect: (() => void) | undefined;

  function lost(error: string, fatal = false) {
    if (closed) return;
    options.status(false, error);
    if (fatal) return;
    const wait = Math.max(session ? 0 : 5000, delay);
    retry = setTimeout(connect, wait + Math.random() * 1000).unref();
    delay = Math.min(delay * 2, 60_000);
  }

  async function connect() {
    try {
      gateway ??= z.object({ url: gatewayUrl }).parse(await options.gateway()).url;
      if (closed) return;
      const socket = options.socket(`${session?.resume_gateway_url ?? gateway}?v=10&encoding=json`);
      let heartbeat: NodeJS.Timeout | undefined;
      let waiting = false;
      let active = true;
      const timeout = setTimeout(() => end('Discord Gateway timed out.'), 30_000).unref();
      function end(reason: string, fatal = false) {
        if (!active) return;
        active = false;
        clearTimeout(timeout);
        clearTimeout(heartbeat);
        socket.close(closed ? 1000 : 4200);
        lost(reason, fatal);
      }
      disconnect = () => end('');
      socket.onclose = ({ code }) => {
        if (!active) return;
        if ([1000, 1001, 4003, 4005, 4007, 4009].includes(code)) session = undefined;
        const reason = stopped[code] ?? (code === 4008 ? 'Rate limited.' : 'Reconnecting.');
        end(`Discord Gateway closed (${code}). ${reason}`, Boolean(stopped[code]));
      };
      socket.onerror = () => end('Discord Gateway connection failed. Reconnecting.');
      function send(op: number, d: unknown) {
        if (active && socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify({ op, d }));
      }
      function beat(interval: number) {
        if (waiting) return end('Discord Gateway missed a heartbeat. Reconnecting.');
        send(1, sequence);
        waiting = true;
        heartbeat = setTimeout(() => beat(interval), interval).unref();
      }
      socket.onmessage = ({ data }) => {
        if (!active) return;
        try {
          const { op, t, s, d } = JSON.parse(data);
          if (op === 10 && !heartbeat) {
            const interval = z.number().int().positive().max(120_000).parse(d.heartbeat_interval);
            heartbeat = setTimeout(() => beat(interval), Math.random() * interval).unref();
            if (session)
              send(6, { token: options.token, session_id: session.session_id, seq: sequence });
            else {
              sequence = null;
              send(2, {
                token: options.token,
                intents: directMessages | directMessageReactions,
                properties: { os: process.platform, browser: 'Nod', device: 'Nod' },
              });
            }
          } else if (op === 1) send(1, sequence);
          else if (op === 11) waiting = false;
          else if (op === 7 || op === 9) {
            if (op === 9 && d !== true) session = undefined;
            end('Discord requested a new Gateway connection. Reconnecting.');
          } else if (op === 0 && Number.isSafeInteger(s)) {
            sequence = s;
            if (t === 'READY') {
              session = ready.parse(d);
              if (options.botId && options.botId !== session.user.id)
                return end('Discord connected a different bot. Check the bot token.', true);
            }
            if (!session) return;
            if (t === 'READY' || t === 'RESUMED') {
              clearTimeout(timeout);
              delay = 1000;
              options.status(true, undefined, session.user.id);
            } else options.dispatch(t, d);
          }
        } catch {
          end('Discord returned an invalid Gateway event. Reconnecting.');
        }
      };
    } catch (error) {
      if (error instanceof ModelServiceError)
        lost(error.message, error.status === 401 || error.status === 403);
      else if (error instanceof MessagingConnectionError) lost(error.message);
      else lost('Discord Gateway could not be reached. Reconnecting.');
    }
  }

  void connect();
  return () => {
    closed = true;
    clearTimeout(retry);
    disconnect?.();
  };
}
