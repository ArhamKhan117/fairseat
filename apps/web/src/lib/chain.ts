// Direct, read-only access to Concordium testnet over gRPC-web (no service in between):
// the drops contract's embedded schema, a dry run of createDrop, finalization, and block facts for the draw check.
// The SDK is loaded lazily so pages that do not touch the chain stay light.
import type { ConcordiumGRPCWebClient } from '@concordium/web-sdk/grpc';
import { config, type ContractIndex } from './config';

let client: ConcordiumGRPCWebClient | undefined;

export async function grpc(): Promise<ConcordiumGRPCWebClient> {
    if (!client) {
        const { ConcordiumGRPCWebClient } = await import('@concordium/web-sdk/grpc');
        client = new ConcordiumGRPCWebClient(config.grpcUrl, config.grpcPort, { timeout: 20_000 });
    }
    return client;
}

const toBase64 = (buf: ArrayBuffer) => {
    const bytes = new Uint8Array(buf);
    let s = '';
    for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
    return btoa(s);
};
/** A Uint8Array view as a standalone ArrayBuffer (the schema functions take ArrayBuffer). */
const ab = (u: Uint8Array) => u.buffer.slice(u.byteOffset, u.byteOffset + u.byteLength) as ArrayBuffer;
const fromBase64 = (b64: string) => Uint8Array.from(atob(b64), (c) => c.charCodeAt(0)).buffer as ArrayBuffer;

/** gRPC-web errors arrive percent-encoded ("block%20or%20instance%20not%20found"). */
export function grpcMessage(e: unknown): string {
    const raw = e instanceof Error ? e.message : String(e);
    try {
        return decodeURIComponent(raw);
    } catch {
        return raw;
    }
}

export type DropsSchema = { base64: string; buffer: ArrayBuffer; source: 'env' | 'chain'; moduleRef?: string };

const schemaCache = new Map<string, Promise<DropsSchema>>();

/** The drops contract's module schema: VITE_DROPS_SCHEMA if set, else the schema embedded in the deployed module. */
export const dropsSchema = (contract: ContractIndex): Promise<DropsSchema> =>
    config.dropsSchema ? Promise.resolve({ base64: config.dropsSchema, buffer: fromBase64(config.dropsSchema), source: 'env' }) : contractSchema(contract);

/** The schema embedded in the module of any contract instance. */
export function contractSchema(contract: ContractIndex): Promise<DropsSchema> {
    const key = `${contract.index},${contract.subindex}`;
    let p = schemaCache.get(key);
    if (!p) {
        p = (async (): Promise<DropsSchema> => {
            const { ContractAddress, ModuleReference } = await import('@concordium/web-sdk');
            const g = await grpc();
            const info = await g.getInstanceInfo(ContractAddress.create(contract.index, contract.subindex)).catch((e: unknown) => {
                throw new Error(/not.found/i.test(grpcMessage(e)) ? `there is no contract instance <${contract.index},${contract.subindex}> on testnet` : grpcMessage(e));
            });
            const moduleRef = ModuleReference.toHexString(info.sourceModule);
            const raw = await g.getEmbeddedSchema(info.sourceModule);
            if (!raw) throw new Error(`the module ${moduleRef.slice(0, 12)}... has no embedded schema`);
            return { base64: toBase64(raw.buffer), buffer: raw.buffer, source: 'chain', moduleRef };
        })();
        p.catch(() => schemaCache.delete(key));
        schemaCache.set(key, p);
    }
    return p;
}

export type DryRun = { ok: true; returnValue: unknown; usedEnergy: bigint } | { ok: false; reason: string; usedEnergy: bigint };

/** Runs an update as `invoker` without sending it: catches contract rejections before the wallet prompt. */
export async function dryRunUpdate(contract: ContractIndex, schema: DropsSchema, entrypoint: string, params: unknown, invoker: string): Promise<DryRun> {
    const sdk = await import('@concordium/web-sdk');
    const { serializeUpdateContractParameters, deserializeReceiveReturnValue, deserializeReceiveError } = await import('@concordium/web-sdk/schema');
    const contractName = sdk.ContractName.fromString(config.contractName);
    const ep = sdk.EntrypointName.fromString(entrypoint);
    const parameter = serializeUpdateContractParameters(contractName, ep, params, schema.buffer, undefined, true);
    const g = await grpc();
    const r = await g.invokeContract({
        contract: sdk.ContractAddress.create(contract.index, contract.subindex),
        invoker: sdk.AccountAddress.fromBase58(invoker),
        method: sdk.ReceiveName.fromString(`${config.contractName}.${entrypoint}`),
        parameter,
        energy: sdk.Energy.create(500_000n),
    });
    const usedEnergy = r.usedEnergy.value;
    if (r.tag === 'success') {
        let returnValue: unknown;
        try {
            if (r.returnValue) returnValue = deserializeReceiveReturnValue(ab(sdk.ReturnValue.toBuffer(r.returnValue)), schema.buffer, contractName, ep);
        } catch {
            returnValue = undefined;
        }
        return { ok: true, returnValue, usedEnergy };
    }
    let reason = 'rejected';
    try {
        const rv = r.returnValue ? deserializeReceiveError(ab(sdk.ReturnValue.toBuffer(r.returnValue)), schema.buffer, contractName, ep) : undefined;
        reason = rv !== undefined ? JSON.stringify(rv, (_k, v) => (typeof v === 'bigint' ? v.toString() : v)) : JSON.stringify(r.reason, (_k, v) => (typeof v === 'bigint' ? v.toString() : v));
    } catch {
        reason = JSON.stringify(r.reason ?? 'rejected', (_k, v) => (typeof v === 'bigint' ? v.toString() : v));
    }
    return { ok: false, reason, usedEnergy };
}

export type Finalized = { blockHash: string; rejected: boolean; rejectReason?: string; events: unknown[] };

/** Waits until a transaction is finalized and returns its outcome, with the drops contract's logged events. */
export async function waitForFinalization(txHash: string, contract?: ContractIndex): Promise<Finalized> {
    const { TransactionHash, BlockHash } = await import('@concordium/web-sdk');
    const g = await grpc();
    const out = await g.waitForTransactionFinalization(TransactionHash.fromHexString(txHash));
    const s = out.summary as unknown as { transactionType?: string; rejectReason?: unknown; events?: { tag?: string; address?: { index: bigint; subindex: bigint }; events?: unknown[] }[] };
    const rejected = s.transactionType === 'failed' || !!s.rejectReason;
    const events: unknown[] = [];
    for (const ev of s.events ?? []) {
        if (ev.tag !== 'Updated' || !Array.isArray(ev.events)) continue;
        if (contract && ev.address && (ev.address.index !== contract.index || ev.address.subindex !== contract.subindex)) continue;
        events.push(...ev.events);
    }
    return {
        blockHash: BlockHash.toHexString(out.blockHash),
        rejected,
        rejectReason: rejected ? JSON.stringify(s.rejectReason ?? 'failed', (_k, v) => (typeof v === 'bigint' ? v.toString() : v)) : undefined,
        events,
    };
}

/** Finds `drop_id` in a DropCreated event, decoded with the contract's event schema. */
export async function dropIdFromEvents(schema: DropsSchema, events: unknown[]): Promise<string | undefined> {
    try {
        const { ContractEvent } = await import('@concordium/web-sdk');
        const { parseRawModuleSchema } = await import('@concordium/web-sdk/schema');
        const parsed = parseRawModuleSchema({ type: 'versioned', buffer: schema.buffer }) as unknown as {
            module: { contracts: Map<string, { event?: unknown }> | Record<string, { event?: unknown }> };
        };
        const contracts = parsed.module.contracts;
        const c = contracts instanceof Map ? contracts.get(config.contractName) : contracts[config.contractName];
        if (!c?.event) return undefined;
        type EventType = Parameters<typeof ContractEvent.parseWithSchemaType>;
        for (const ev of events) {
            let value: unknown;
            try {
                value = ContractEvent.parseWithSchemaType(ev as EventType[0], c.event as EventType[1]);
            } catch {
                continue;
            }
            const json = JSON.stringify(value, (_k, v) => (typeof v === 'bigint' ? v.toString() : v));
            if (!/DropCreated/.test(json)) continue;
            const m = json.match(/"drop_id":"?(\d+)"?/);
            if (m?.[1]) return m[1];
        }
    } catch {
        /* fall back to the dry run's prediction */
    }
    return undefined;
}

export type BlockFacts = { hash: string; height: bigint; slotTime: Date; finalized: boolean; parentHash: string; parentSlotTime: Date };

/** Height, slot time and finality of a block and the slot time of its parent, for the draw's block check. */
export async function blockFacts(hash: string): Promise<BlockFacts> {
    const { BlockHash } = await import('@concordium/web-sdk');
    const g = await grpc();
    const info = await g.getBlockInfo(BlockHash.fromHexString(hash));
    const parent = await g.getBlockInfo(info.blockParent);
    return {
        hash,
        height: info.blockHeight,
        slotTime: info.blockSlotTime,
        finalized: info.finalized,
        parentHash: BlockHash.toHexString(info.blockParent),
        parentSlotTime: parent.blockSlotTime,
    };
}

/** The node's last finalized block, for the status page. */
export async function lastFinalized(): Promise<{ hash: string; height: bigint }> {
    const { BlockHash } = await import('@concordium/web-sdk');
    const s = await (await grpc()).getConsensusStatus();
    return { hash: BlockHash.toHexString(s.lastFinalizedBlock), height: s.lastFinalizedBlockHeight };
}


const plain = (v: unknown): unknown => JSON.parse(JSON.stringify(v, (_k, x) => (typeof x === 'bigint' ? x.toString() : x)));

export type ViewResult = { ok: true; value: unknown } | { ok: false; rejectReason?: number; reason: string };

/** Calls a read-only entrypoint of the drops contract and decodes the result with its schema. */
export async function viewContract(contract: ContractIndex, schema: DropsSchema, entrypoint: string, params: unknown): Promise<ViewResult> {
    const sdk = await import('@concordium/web-sdk');
    const { serializeUpdateContractParameters, deserializeReceiveReturnValue } = await import('@concordium/web-sdk/schema');
    const contractName = sdk.ContractName.fromString(config.contractName);
    const ep = sdk.EntrypointName.fromString(entrypoint);
    const parameter = serializeUpdateContractParameters(contractName, ep, params, schema.buffer, undefined, true);
    const r = await (await grpc()).invokeContract({
        contract: sdk.ContractAddress.create(contract.index, contract.subindex),
        method: sdk.ReceiveName.fromString(`${config.contractName}.${entrypoint}`),
        parameter,
    });
    if (r.tag === 'success') {
        const value = r.returnValue ? deserializeReceiveReturnValue(ab(sdk.ReturnValue.toBuffer(r.returnValue)), schema.buffer, contractName, ep) : undefined;
        return { ok: true, value: plain(value) };
    }
    const reason = plain(r.reason) as { rejectReason?: number | string } | null;
    const code = reason && reason.rejectReason !== undefined ? Number(reason.rejectReason) : undefined;
    return { ok: false, rejectReason: code, reason: JSON.stringify(reason) };
}

export type TokenTransfer = { tokenId: string; from: string; to: string; amount: bigint };
export type NodePayment = { txHash: string; found: boolean; finalized: boolean; rejected: boolean; blockHash?: string; transfers: TokenTransfer[] };

/** Reads a payment transaction from a testnet node, as packages/core/src/x402.ts `readPayment` does (without waiting). */
export async function readPayment(txHash: string): Promise<NodePayment> {
    const { TransactionHash } = await import('@concordium/web-sdk');
    let st: { status?: string; outcome?: { blockHash?: unknown; summary?: unknown } };
    try {
        st = (await (await grpc()).getBlockItemStatus(TransactionHash.fromHexString(txHash))) as typeof st;
    } catch (e) {
        if (/not.found/i.test(grpcMessage(e))) return { txHash, found: false, finalized: false, rejected: false, transfers: [] };
        throw e;
    }
    if (st.status !== 'finalized' || !st.outcome) return { txHash, found: true, finalized: false, rejected: false, transfers: [] };
    const s = plain(st.outcome.summary) as {
        rejectReason?: unknown;
        transactionType?: string;
        events?: { tag?: string; tokenId?: unknown; from?: { address?: string }; to?: { address?: string }; amount?: { value?: string } }[];
    };
    const transfers = (s.events ?? [])
        .filter((e) => e.tag === 'TokenTransfer')
        .map((e) => ({ tokenId: String(e.tokenId ?? ''), from: String(e.from?.address ?? ''), to: String(e.to?.address ?? ''), amount: BigInt(e.amount?.value ?? 0) }));
    return {
        txHash,
        found: true,
        finalized: true,
        blockHash: String(plain(st.outcome.blockHash) ?? ''),
        rejected: !!s.rejectReason || s.transactionType === 'failed',
        transfers,
    };
}

/** Two addresses are aliases of one account when their first 29 bytes match. */
export async function isAlias(a: string, b: string): Promise<boolean> {
    try {
        const { AccountAddress } = await import('@concordium/web-sdk');
        const x = AccountAddress.fromBase58(a).decodedAddress;
        const y = AccountAddress.fromBase58(b).decodedAddress;
        for (let i = 0; i < 29; i++) if (x[i] !== y[i]) return false;
        return true;
    } catch {
        return false;
    }
}
