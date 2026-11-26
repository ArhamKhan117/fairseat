// Fairseat x402 facilitator: verifies and settles exact-scheme payments on Concordium testnet.
// The sponsor account pays the CCD fee, so fans and their agents never hold CCD for payments.
// Every submitted transaction hash is journaled (GET /submitted) so a payment can be found even if settle reports failure.
import { facilitatorApp } from '@fairseat/core/x402';

const PORT = Number(process.env.FACILITATOR_PORT ?? 7100);
facilitatorApp(process.env.FAIRSEAT_SPONSOR_ROLE ?? 'sponsor').listen(PORT, () => console.log(`facilitator on http://localhost:${PORT}`));
