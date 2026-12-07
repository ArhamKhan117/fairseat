import { useCallback, useEffect, useState } from 'react';
import { connectMobileWallet, connectWalletForWeb, currentSession, disconnectWallet, subscribe, type WalletKind, type WalletSession } from './wallet';

/** The shared wallet session (Wallet for Web or a mobile wallet over WalletConnect), with connect actions. */
export function useWallet() {
    const [session, setSession] = useState<WalletSession | undefined>(currentSession());
    const [connecting, setConnecting] = useState<WalletKind | undefined>();
    const [error, setError] = useState<{ kind: WalletKind; error: unknown } | undefined>();
    useEffect(() => {
        const off = subscribe(setSession);
        return () => {
            off();
        };
    }, []);
    const connect = useCallback(async (kind: WalletKind = 'web') => {
        setConnecting(kind);
        setError(undefined);
        try {
            return kind === 'web' ? await connectWalletForWeb() : await connectMobileWallet();
        } catch (e) {
            setError({ kind, error: e });
            return undefined;
        } finally {
            setConnecting(undefined);
        }
    }, []);
    const disconnect = useCallback(() => void disconnectWallet(), []);
    return { session, connecting, error, connect, disconnect };
}
