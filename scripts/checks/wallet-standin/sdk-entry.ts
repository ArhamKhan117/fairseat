// Browser bundle for the stand-in wallet: serialises a signable transaction the way Wallet for Web does (Transaction.toJSON).
import { Transaction } from '@concordium/web-sdk';

(globalThis as any).fairseatStandInSdk = { toJSON: (tx: any) => Transaction.toJSON(tx) };
