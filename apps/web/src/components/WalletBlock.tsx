// Connecting a wallet: Concordium Wallet for Web (browser extension) or, with `mobile`, the Concordium mobile wallet
// (or CryptoX) over WalletConnect: a QR code on desktop, a deep link on phones.
import { explorer } from '../lib/explorer';
import { useWallet } from '../lib/useWallet';
import type { WalletSession } from '../lib/wallet';
import { Icon } from './Icon';
import { ErrorNotice, Hash, Notice, Pill } from './ui';

export function WalletBlock({ purpose, expectedAccount, accountMatches, mobile = false }: { purpose: string; expectedAccount?: string; accountMatches?: boolean; mobile?: boolean }) {
    const { session, connecting, error, connect, disconnect } = useWallet();
    return (
        <div className="stack">
            {session ? (
                <ConnectedAccount session={session} onDisconnect={session.kind === 'mobile' ? disconnect : undefined} />
            ) : (
                <>
                    <div className="row">
                        <button type="button" className="btn btn-primary" onClick={() => void connect('web')} disabled={!!connecting}>
                            <Icon name={connecting === 'web' ? 'spinner' : 'wallet'} />
                            {connecting === 'web' ? 'Waiting for the wallet...' : 'Connect Wallet for Web'}
                        </button>
                        {mobile && (
                            <button type="button" className="btn btn-secondary" onClick={() => void connect('mobile')} disabled={!!connecting}>
                                <Icon name={connecting === 'mobile' ? 'spinner' : 'phone'} />
                                {connecting === 'mobile' ? 'Waiting for the phone...' : 'Use the Concordium mobile wallet'}
                            </button>
                        )}
                    </div>
                    {(purpose || mobile) && (
                        <span className="muted small" style={{ display: 'block', marginTop: 8 }}>
                            {purpose}
                            {mobile && `${purpose ? ' ' : ''}The mobile wallet connects over WalletConnect: scan the QR code, or on a phone, open the wallet from the link.`}
                        </span>
                    )}
                </>
            )}
            {!!error && (
                <ErrorNotice
                    error={error.error}
                    title={error.kind === 'web' ? 'Could not connect Wallet for Web' : 'Could not connect the mobile wallet'}
                    action={
                        <span className="small">
                            {error.kind === 'web'
                                ? 'Install Concordium Wallet for Web in Chrome, switch it to Testnet, unlock it and try again.'
                                : 'Open the Concordium mobile wallet on testnet and try again.'}
                        </span>
                    }
                />
            )}
            {session && !session.onTestnet && (
                <Notice tone="bad" title="The wallet is not on Concordium testnet">
                    Open Wallet for Web, switch the network to Testnet, then reconnect. Fairseat never uses mainnet.
                </Notice>
            )}
            {session && session.onTestnet && expectedAccount && accountMatches === false && (
                <Notice tone="warn" title="This is not the expected account">
                    The connected account is not <Hash value={expectedAccount} href={explorer.account(expectedAccount)} copy={false} />.{' '}
                    {session.kind === 'web' ? "Select that account in Wallet for Web; the page follows the wallet's selection." : 'Disconnect and connect again with that account.'}
                </Notice>
            )}
        </div>
    );
}

export function ConnectedAccount({ session, onDisconnect }: { session: WalletSession; onDisconnect?: () => void }) {
    return (
        <div className="row">
            <Pill tone={session.onTestnet ? 'ok' : 'bad'} icon={session.onTestnet ? 'check' : 'alert'}>
                {session.onTestnet ? `${session.label} on testnet` : 'Wrong network'}
            </Pill>
            <Hash value={session.account} href={explorer.account(session.account)} />
            {onDisconnect && (
                <button type="button" className="btn btn-ghost btn-sm" onClick={onDisconnect}>
                    Disconnect
                </button>
            )}
        </div>
    );
}
