// Runtime configuration. Everything here is Concordium testnet; mainnet endpoints are deliberately absent.
// Falls back to an empty object outside Vite (for example when a module is imported by a Node check script).
const env: Partial<ImportMetaEnv> = import.meta.env ?? {};

const base = (value: string | undefined, fallback: string) => (value && value.trim() ? value.trim() : fallback).replace(/\/+$/, '');

/** Accepts "13300", "13300,0", "<13300,0>" or "13300/0"; returns undefined when unset or malformed. */
export function parseContractIndex(value: string | undefined): { index: bigint; subindex: bigint } | undefined {
    const m = String(value ?? '')
        .trim()
        .match(/^<?\s*(\d+)\s*(?:[,/]\s*(\d+))?\s*>?$/);
    if (!m || m[1] === undefined) return undefined;
    return { index: BigInt(m[1]), subindex: BigInt(m[2] ?? '0') };
}

/** A gRPC-web endpoint as "https://host:port"; the port defaults to 20000 (Concordium nodes). */
function grpcEndpoint(value: string | undefined): { url: string; port: number } {
    try {
        const u = new URL(base(value, 'https://grpc.testnet.concordium.com:20000'));
        return { url: `${u.protocol}//${u.hostname}`, port: Number(u.port || 20000) };
    } catch {
        return { url: 'https://grpc.testnet.concordium.com', port: 20000 };
    }
}

const site = base(env.VITE_SITE, 'https://fairseat-indol.vercel.app');
const node = grpcEndpoint(env.VITE_GRPC_WEB_URL);
/** Where this app is served; the attestor and box office must allow it (FAIRSEAT_WEB_URL or FAIRSEAT_CORS). */
const webOrigin = base(env.VITE_WEB_ORIGIN, typeof window === 'undefined' ? 'http://localhost:5173' : window.location.origin);

export const config = {
    attestorUrl: base(env.VITE_ATTESTOR_URL, 'http://localhost:7101'),
    boxOfficeUrl: base(env.VITE_BOX_OFFICE_URL, 'http://localhost:7102'),
    /** The organiser's second seller, which runs follow-on drops for unsold seats. */
    lastCallUrl: base(env.VITE_LAST_CALL_URL, 'http://localhost:7104'),
    /** Where the source lives; files there resolve once the repository is pushed. */
    repo: 'https://github.com/ArhamKhan117/fairseat',
    /** The project's X account and the demo video. */
    x: 'https://x.com/UseFairseat',
    demoVideo: 'https://youtu.be/gzjCjedh86I',
    drawUrl: base(env.VITE_DRAW_URL, 'http://localhost:7103'),
    explorer: base(env.VITE_EXPLORER, 'https://ccdexplorer.io/testnet'),
    termsBaseUrl: base(env.VITE_TERMS_BASE_URL, base(env.VITE_BOX_OFFICE_URL, 'http://localhost:7102')),
    dropsContract: parseContractIndex(env.VITE_DROPS_CONTRACT),
    dropsContractRaw: env.VITE_DROPS_CONTRACT ?? '',
    dropsSchema: env.VITE_DROPS_SCHEMA?.trim() || undefined,
    boxOfficeOperator: env.VITE_BOX_OFFICE_OPERATOR?.trim() || undefined,
    contractName: 'fairseat_drops',
    grpcUrl: node.url,
    grpcPort: node.port,
    webOrigin,
    genesisHash: '4221332d34e1694168c2a0c0b3fd0f273809612cb13d000d5c2e00e85f50f796',
    site,
    ticketMetadataUrl: `${site}/credentials/ticket-metadata.json`,
    /** WalletConnect project; unset means Concordium's own project id from @concordium/wallet-connectors. */
    walletConnectProjectId: env.VITE_WALLETCONNECT_PROJECT_ID?.trim() || undefined,
    /** WalletConnect chain id for the mobile wallet: 'genesis' (ccd:4221332d...) as the Concordium apps use, or 'name' (ccd:testnet). */
    walletConnectChainFormat: env.VITE_WALLETCONNECT_CHAIN_FORMAT?.trim() === 'name' ? ('name' as const) : ('genesis' as const),
    /** The CAIP-2 chain id of Concordium testnet, as the ID App and verification-web-ui use it. */
    testnetChainId: 'ccd:4221332d34e1694168c2a0c0b3fd0f27',
    registryApi: base(env.VITE_AGENT_REGISTRY_URL, 'https://agent-registry-mcp.concordium.com'),
    token: { id: 'EUDemo', decimals: 6 },
    /** The box office keeps a door or entry challenge for this long (CHALLENGE_TTL_MS in the box office). */
    challengeTtlMs: 5 * 60_000,
    /** The registered agents of the demo (deployments/testnet.json); sellers first. */
    agents: [
        { role: 'Box office', detail: "The organiser's seller agent", token: 1659, badge: 'JyP9WD3uuaq55YXnzeWag', name: 'box-office', kind: 'seller', card: 'agents/box-office/card-v3.json' },
        { role: 'Last call', detail: "The organiser's seller for unsold seats", token: 1678, badge: 'JyP9WZr4c5Jhqv3gzSZpG', name: 'last-call', kind: 'seller', card: 'agents/last-call/card-v3.json' },
        { role: 'Fan agent', detail: "Freja's buyer agent", token: 1660, badge: 'JyP9WE9PqcKzufmZPuEYn', name: 'freja', kind: 'fan', card: 'agents/fan-a/card-v3.json' },
        { role: 'Fan agent', detail: "Freja's second agent (shares her allowance)", token: 1677, badge: 'JyP9WYkag3on1nor68wbz', name: 'freja-second', kind: 'fan', card: 'agents/fan-a-2/card-v2.json' },
        { role: 'Fan agent', detail: "Mads's buyer agent", token: 1676, badge: 'JyP9WXf6k2JrBfa6woZD4', name: 'mads', kind: 'fan', card: 'agents/fan-b/card-v2.json' },
    ],
} as const;

export type ContractIndex = NonNullable<ReturnType<typeof parseContractIndex>>;
