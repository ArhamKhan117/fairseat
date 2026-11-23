// Browser bundle for the wallet test page: only what the page needs from the SDK.
import { Transaction } from '@concordium/web-sdk';

(globalThis as any).fairseatSdk = { signableFromJSON: Transaction.signableFromJSON };
