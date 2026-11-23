// A small schema-driven client for one contract instance: parameters and return values go through the module's embedded schema.
import {
    CcdAmount,
    ContractAddress,
    ContractName,
    deserializeReceiveReturnValue,
    Energy,
    EntrypointName,
    InstanceInfo,
    ModuleReference,
    ReceiveName,
    serializeUpdateContractParameters,
    Transaction,
    TransactionExpiry,
    TransactionHash,
} from '@concordium/web-sdk';
import { explorer, grpc, jsonReplacer, sleep, withNodeRetry } from './chain.js';
import { signerFor } from './tx.js';

export type TxResult = { hash: string; url: string; summary: any; events: any[] };

export class ContractClient {
    readonly address: ContractAddress.Type;
    private schemaPromise?: Promise<ArrayBuffer>;

    constructor(
        readonly contractName: string,
        index: bigint | number,
        subindex: bigint | number = 0n,
    ) {
        this.address = ContractAddress.create(BigInt(index), BigInt(subindex));
    }

    /** The module's embedded schema, read once from the chain. */
    schema(): Promise<ArrayBuffer> {
        this.schemaPromise ??= (async () => {
            const info: InstanceInfo = await withNodeRetry(() => grpc().getInstanceInfo(this.address));
            const raw: any = await withNodeRetry(() => grpc().getEmbeddedSchema(ModuleReference.fromHexString(info.sourceModule.moduleRef)));
            if (!raw || raw.type !== 'versioned') throw new Error(`${this.contractName}: module has no versioned embedded schema`);
            return raw.buffer as ArrayBuffer;
        })();
        return this.schemaPromise;
    }

    async parameter(entrypoint: string, params: unknown) {
        return serializeUpdateContractParameters(ContractName.fromString(this.contractName), EntrypointName.fromString(entrypoint), params, await this.schema());
    }

    /** Calls `entrypoint` from `role`'s account, waits for finalization and throws on a reject. */
    /** The sender must hold enough CCD for the whole energy limit up front, so limits stay close to measured use. */
    async update(role: string, entrypoint: string, params: unknown, energy = 4_000n): Promise<TxResult> {
        const { address, signer } = signerFor(role);
        const message = await this.parameter(entrypoint, params);
        // Dry run first, as the sender: a call the contract would reject is refused here and costs no transaction.
        const receiveName = ReceiveName.fromString(`${this.contractName}.${entrypoint}`);
        const dry: any = await withNodeRetry(() =>
            grpc().invokeContract({ contract: this.address, method: receiveName, parameter: message, invoker: address, energy: Energy.create(DRY_RUN_ENERGY) } as any),
        );
        if (dry.tag !== 'success') throw new ContractRejected(this.contractName, entrypoint, '', JSON.parse(JSON.stringify(dry.reason ?? dry, jsonReplacer)));
        // The limit follows the dry run with a margin (testnet has run above simulated figures), and never below the caller's
        // floor: the sender must hold CCD for the whole limit up front, so it should stay near what the call really uses.
        const used = BigInt(dry.usedEnergy?.value ?? dry.usedEnergy ?? 0);
        energy = [energy, (used * 13n) / 10n + 2_000n + TX_OVERHEAD_ENERGY].reduce((a, b) => (a > b ? a : b));
        // One transaction at a time per account in this process, so concurrent requests never read the same nonce; another
        // process signing with the same key (the draw service) can still race, so a nonce clash re-signs with a fresh one.
        const hash = await serialPerAccount(address.address, async () => {
            for (let attempt = 1; ; attempt++) {
                const { nonce } = await withNodeRetry(() => grpc().getNextAccountNonce(address));
                const tx = Transaction.updateContract(
                    {
                        amount: CcdAmount.zero(),
                        address: this.address,
                        receiveName: ReceiveName.fromString(`${this.contractName}.${entrypoint}`),
                        message,
                    } as any,
                    Energy.create(energy),
                )
                    .addMetadata({ sender: address, nonce, expiry: TransactionExpiry.futureMinutes(10) })
                    .build();
                try {
                    return await grpc().sendTransaction(await Transaction.signAndFinalize(tx, signer));
                } catch (e: any) {
                    if (attempt >= 4 || !/nonce|duplicate/i.test(String(e?.message ?? e))) throw e;
                    await sleep(1_500 * attempt);
                }
            }
        });
        // Once sent, the transaction is on its way: keep waiting through node hiccups instead of failing the caller.
        const out: any = await withNodeRetry(() => grpc().waitForTransactionFinalization(hash), 10);
        const hex = TransactionHash.toHexString(hash);
        const s = out.summary;
        if (s?.transactionType === 'failed' || s?.rejectReason) {
            throw new ContractRejected(this.contractName, entrypoint, hex, JSON.parse(JSON.stringify(s.rejectReason ?? s, jsonReplacer)));
        }
        return { hash: hex, url: explorer.tx(hex), summary: s, events: s.events ?? s.updateContract?.events ?? [] };
    }

    /** Read-only call; returns the decoded return value. */
    async view<T = any>(entrypoint: string, params?: unknown): Promise<T> {
        const parameter = params === undefined ? undefined : await this.parameter(entrypoint, params);
        const r: any = await withNodeRetry(() =>
            grpc().invokeContract({
                contract: this.address,
                method: ReceiveName.fromString(`${this.contractName}.${entrypoint}`),
                parameter,
            }),
        );
        if (r.tag !== 'success') throw new ContractRejected(this.contractName, entrypoint, '', JSON.parse(JSON.stringify(r, jsonReplacer)));
        const value = deserializeReceiveReturnValue(
            r.returnValue.buffer ?? r.returnValue,
            await this.schema(),
            ContractName.fromString(this.contractName),
            EntrypointName.fromString(entrypoint),
        );
        return JSON.parse(JSON.stringify(value, jsonReplacer));
    }
}

/** The dry run's own cap: far above any single call, well under the 3,000,000 block limit. */
const DRY_RUN_ENERGY = 2_500_000n;
/** Header and signature energy a dry run does not count (a transaction pays it on top of execution). */
const TX_OVERHEAD_ENERGY = 1_000n;

const accountQueues = new Map<string, Promise<unknown>>();
/** Runs `fn` after every earlier call for the same account has finished submitting (not finalizing). */
function serialPerAccount<T>(account: string, fn: () => Promise<T>): Promise<T> {
    const prev = accountQueues.get(account) ?? Promise.resolve();
    const run = prev.then(fn, fn);
    accountQueues.set(account, run.catch(() => undefined));
    return run;
}

export class ContractRejected extends Error {
    /** The contract's reject code (for example -33), when the chain reports one. */
    readonly code?: number;
    constructor(
        readonly contract: string,
        readonly entrypoint: string,
        readonly txHash: string,
        readonly reason: unknown,
    ) {
        super(`${contract}.${entrypoint} rejected${txHash ? ` (${explorer.tx(txHash)})` : ''}: ${JSON.stringify(reason).slice(0, 300)}`);
        const m = JSON.stringify(reason ?? '').match(/"rejectReason":(-?\d+)/);
        if (m) this.code = Number(m[1]);
    }
}
