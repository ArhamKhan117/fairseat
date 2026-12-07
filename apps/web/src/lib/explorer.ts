// CCDExplorer links for testnet. Every on-chain hash or address the app shows goes through here.
import { config } from './config';

const e = config.explorer;

export const explorer = {
    tx: (hash: string) => `${e}/transaction/${hash}`,
    account: (address: string) => `${e}/account/${address}`,
    instance: (index: bigint | number | string, subindex: bigint | number | string = 0) => `${e}/instance/${index}/${subindex}`,
    module: (ref: string) => `${e}/module/${ref}`,
    block: (hash: string) => `${e}/block/${hash}`,
};

/** The services return full explorer URLs for transactions; this pulls the hash back out for display. */
export function txHashFromUrl(url: string | null | undefined): string | undefined {
    const m = String(url ?? '').match(/([0-9a-f]{64})\/?$/i);
    return m?.[1]?.toLowerCase();
}
