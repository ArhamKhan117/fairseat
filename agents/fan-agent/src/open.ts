import { spawn } from 'node:child_process';

/** Opens a page or file in the fan's own browser; where there is none, the caller has already said where to look. */
export function openOnScreen(target: string) {
    if (process.env.FAIRSEAT_NO_BROWSER === '1') return;
    const [cmd, ...args] = process.platform === 'darwin' ? ['open', target] : process.platform === 'win32' ? ['cmd', '/c', 'start', '', target] : ['xdg-open', target];
    try {
        spawn(cmd!, args, { stdio: 'ignore', detached: true }).on('error', () => undefined).unref();
    } catch {
        // nothing to open it with
    }
}
