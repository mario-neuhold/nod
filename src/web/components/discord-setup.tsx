import { useRef, useState, type FormEvent } from 'react';
import type { ChannelSetupSummary } from '../../shared/contracts';
import { ExternalLink } from '../ui/icons';
import { Button, DialogDescription, DialogTitle, Field, Input, Notice } from '../ui/ui';

export function DiscordSetup({
  setup,
  code,
  token,
  busy,
  available,
  error,
  onToken,
  onVerify,
  onNewCode,
  onDisconnect,
}: {
  setup?: ChannelSetupSummary;
  code: string | null;
  token: string;
  busy: boolean;
  available?: boolean;
  error?: string;
  onToken(value: string): void;
  onVerify(event: FormEvent): void;
  onNewCode(): void;
  onDisconnect(): void;
}) {
  const codeInput = useRef<HTMLTextAreaElement>(null);
  const [copied, setCopied] = useState<string>();
  const liveCode =
    setup?.pairingExpiresAt && Date.parse(setup.pairingExpiresAt) > Date.now() ? code : null;
  return (
    <>
      <DialogTitle className="channel-wizard-title">
        <img src="/logos/discord.svg" alt="" width={24} height={24} />
        {setup?.enabled ? 'Link your Discord account' : 'Connect Discord'}
      </DialogTitle>
      <DialogDescription>
        Nod replies only in your private chat with the bot. It ignores servers and group chats.
      </DialogDescription>
      {error && <Notice>{error}</Notice>}
      {setup?.managed ? (
        <p>Discord is managed by your server.</p>
      ) : setup?.enabled ? (
        <div className="channel-wizard-step" data-analytics-private>
          <p>
            <a
              className="channel-external-link"
              href={`https://discord.com/oauth2/authorize?client_id=${setup.botId}&scope=bot&permissions=0`}
              target="_blank"
              rel="noopener noreferrer"
            >
              Add {setup.accountName} to a server <ExternalLink size={14} />
            </a>{' '}
            you manage. Skip this if the bot is already there.
          </p>
          <p>
            Open the bot’s profile in the server member list and choose <strong>Message</strong>.
            Send the code in that private chat. The first person to use it gets access to Nod. It
            expires in 15 minutes.
          </p>
          {liveCode ? (
            <>
              <Field label="Pairing code">
                <textarea
                  ref={codeInput}
                  className="input channel-pairing-code"
                  rows={2}
                  readOnly
                  value={liveCode}
                  onFocus={(event) => event.target.select()}
                />
              </Field>
              <p role="status">
                {available ? 'Waiting for your direct message…' : 'Waiting for the bot to connect…'}
              </p>
            </>
          ) : (
            <p>Get a new code to finish linking your account.</p>
          )}
          <div className="channel-wizard-actions">
            <Button variant="ghost" size="sm" disabled={busy} onClick={onDisconnect}>
              Disconnect
            </Button>
            {liveCode ? (
              <Button
                disabled={!available || busy}
                onClick={async () => {
                  try {
                    await navigator.clipboard.writeText(liveCode);
                    setCopied(liveCode);
                  } catch {
                    setCopied(undefined);
                    codeInput.current?.select();
                  }
                }}
              >
                {copied === liveCode ? 'Copied' : 'Copy pairing code'}
              </Button>
            ) : (
              <Button disabled={busy} onClick={onNewCode}>
                Get a new code
              </Button>
            )}
          </div>
        </div>
      ) : (
        <form onSubmit={onVerify}>
          <div className="channel-wizard-step">
            <p>
              Create a new application for Nod in the{' '}
              <a
                className="channel-external-link"
                href="https://discord.com/developers/applications"
                target="_blank"
                rel="noopener noreferrer"
              >
                Discord Developer Portal <ExternalLink size={14} />
              </a>
              . Under <strong>Bot</strong>, choose <strong>Reset Token</strong> and copy the token.
            </p>
            <Field label="Bot token" hint="Nod encrypts the token and keeps it out of chat.">
              <Input
                type="password"
                autoComplete="off"
                spellCheck={false}
                required
                disabled={busy}
                data-analytics-private
                value={token}
                onChange={(event) => onToken(event.target.value)}
              />
            </Field>
          </div>
          <div className="channel-wizard-actions">
            <Button type="submit" disabled={busy || !token.trim()}>
              {busy ? 'Verifying…' : 'Connect bot'}
            </Button>
          </div>
        </form>
      )}
    </>
  );
}
