// Proofs from a phone: Concordium's own verification modal (@concordium/verification-web-ui) pairs over WalletConnect
// with the Concordium ID App (QR code on desktop, deep link on phones) or the Concordium mobile wallet. It sends
// `request_verifiable_presentation_v1` with the anchored request JSON (and falls back to v0 for the mobile wallet).
import { plainJson } from './json';
import { appMetadata, walletConnectProjectId, WalletError } from './wallet';

const ROOT_ID = 'cvw-root';
const EVENT = 'verification-web-ui-event';

/**
 * The modal's stylesheet ships Tailwind's global reset. Loaded as is it would restyle the whole app, so every rule is
 * scoped to the modal's own container: :root/html become #cvw-root, and every other selector gets the #cvw-root prefix.
 */
async function ensureScopedStyles() {
    if ((document as { __cvwStyled?: boolean }).__cvwStyled) return;
    const { default: css } = await import('@concordium/verification-web-ui/dist/verification-web-ui.css?inline');
    const sheet = new CSSStyleSheet();
    sheet.replaceSync(css);
    const scope = (selectorText: string) =>
        splitSelectors(selectorText)
            .map((sel) => {
                const t = sel.trim();
                if (/^(:root|:host|html|body)$/.test(t)) return `#${ROOT_ID}`;
                return `#${ROOT_ID} ${t}`;
            })
            .join(', ');
    const walk = (rules: CSSRuleList) => {
        for (const rule of Array.from(rules)) {
            if (rule instanceof CSSStyleRule) rule.selectorText = scope(rule.selectorText);
            else if ('cssRules' in rule && !(rule instanceof CSSKeyframesRule)) walk((rule as CSSGroupingRule).cssRules);
        }
    };
    walk(sheet.cssRules);
    document.adoptedStyleSheets = [...document.adoptedStyleSheets, sheet];
    (document as { __cvwStyled?: boolean }).__cvwStyled = true;
}

/** Splits a selector list at top-level commas (not inside parentheses). */
function splitSelectors(list: string): string[] {
    const out: string[] = [];
    let depth = 0;
    let cur = '';
    for (const ch of list) {
        if (ch === '(') depth++;
        if (ch === ')') depth--;
        if (ch === ',' && depth === 0) {
            out.push(cur);
            cur = '';
        } else cur += ch;
    }
    out.push(cur);
    return out;
}

function ensureRoot() {
    let root = document.getElementById(ROOT_ID);
    if (!root) {
        root = document.createElement('div');
        root.id = ROOT_ID;
        document.body.appendChild(root);
    }
    return root;
}

/** The ID App may wrap the presentation as a JSON string in `verifiablePresentationJson`; unwrap it to plain JSON. */
export function unwrapPresentation(response: unknown): unknown {
    let r: unknown = response;
    for (let i = 0; i < 3; i++) {
        if (typeof r === 'string') {
            try {
                r = JSON.parse(r);
                continue;
            } catch {
                break;
            }
        }
        if (r && typeof r === 'object' && 'verifiablePresentationJson' in r) {
            r = (r as { verifiablePresentationJson: unknown }).verifiablePresentationJson;
            continue;
        }
        if (r && typeof r === 'object' && 'verifiablePresentation' in r && !('verifiableCredential' in r)) {
            r = (r as { verifiablePresentation: unknown }).verifiablePresentation;
            continue;
        }
        break;
    }
    return plainJson(r);
}

export type IdAppStage = 'pairing' | 'anchoring' | 'proving' | 'verifying';

export type IdAppProof = {
    /** Shows the modal and resolves with the wallet's presentation; `getRequest` runs once the wallet is paired. */
    run(getRequest: () => Promise<unknown>, onStage: (s: IdAppStage) => void): Promise<{ presentation: unknown; wallet?: string }>;
    done(ok: boolean): Promise<void>;
    close(): void;
};

/** Opens Concordium's verification modal; call `done` after the attestor accepted or refused the proof. */
export async function openIdAppProof(description: string): Promise<IdAppProof> {
    ensureRoot();
    await ensureScopedStyles();
    const { ConcordiumVerificationWebUI } = await import('@concordium/verification-web-ui');
    const projectId = await walletConnectProjectId();
    const ui = new ConcordiumVerificationWebUI({
        network: 'testnet',
        projectId,
        defaultContainer: `#${ROOT_ID}`,
        metadata: { ...appMetadata(), description },
    });
    return {
        run: (getRequest, onStage) =>
            new Promise((resolve, reject) => {
                let started = false;
                const cleanup = () => {
                    window.removeEventListener(EVENT, onEvent);
                    document.removeEventListener('concordium-modal-closed', onClosed);
                };
                const onClosed = () => {
                    if (started) return;
                    cleanup();
                    reject(new WalletError('WALLET_REJECTED', 'The connection window was closed.'));
                };
                const onEvent = (ev: Event) => {
                    const { type, data } = (ev as CustomEvent<{ type: string; data: { topic?: string; walletName?: string; message?: string; error?: unknown } }>).detail ?? {};
                    if ((type === 'session_approved' || type === 'active_session') && data?.topic && !started) {
                        started = true;
                        const topic = data.topic;
                        void (async () => {
                            try {
                                onStage('anchoring');
                                const request = await getRequest();
                                onStage('proving');
                                let received: unknown;
                                const capture = (e: Event) => {
                                    const d = (e as CustomEvent<{ type: string; data: unknown }>).detail;
                                    if (d?.type === 'presentation_received') received = d.data;
                                };
                                window.addEventListener(EVENT, capture);
                                try {
                                    await ui.sendPresentationRequest(request as Parameters<typeof ui.sendPresentationRequest>[0], topic);
                                } finally {
                                    window.removeEventListener(EVENT, capture);
                                }
                                if (received === undefined) throw new WalletError('WALLET_ERROR', 'The wallet sent no presentation.');
                                onStage('verifying');
                                cleanup();
                                resolve({ presentation: unwrapPresentation(received), wallet: data.walletName });
                            } catch (e) {
                                cleanup();
                                reject(e instanceof WalletError ? e : new WalletError('WALLET_ERROR', describe(e)));
                            }
                        })();
                    }
                };
                window.addEventListener(EVENT, onEvent);
                document.addEventListener('concordium-modal-closed', onClosed);
                onStage('pairing');
                ui.renderUIModals(onClosed).catch((e: unknown) => {
                    cleanup();
                    reject(new WalletError('WALLET_ERROR', `The verification window could not open: ${describe(e)}`));
                });
            }),
        // Shows the modal's own success or failure screen briefly, then closes it: the page carries on from there.
        done: async (ok) => {
            if (ok) await ui.showSuccessState().catch(() => undefined);
            else await ui.showErrorState().catch(() => undefined);
            setTimeout(() => void closeAll(ui), ok ? 1800 : 2600);
        },
        close: () => void closeAll(ui),
    };
}

/** Closes every modal layer the verification UI left open (its own closeModal removes only the first). */
async function closeAll(ui: { closeProcessingModal(): Promise<void> }) {
    await ui.closeProcessingModal().catch(() => undefined);
    document.querySelectorAll(`#${ROOT_ID} .mobile--modal-overlay, #${ROOT_ID} .desktop--modal-overlay`).forEach((el) => el.remove());
    document.body.style.overflow = '';
    document.body.style.overflowX = '';
}

function describe(e: unknown): string {
    if (e instanceof Error) return e.message;
    if (e && typeof e === 'object' && 'message' in e) return String((e as { message: unknown }).message);
    return String(e ?? 'unknown error');
}

