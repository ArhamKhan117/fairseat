// A staff link, kept in this browser after it is opened once. The link's codes sit after the "#", which is never sent to a server.
import { parseStaffLink, type StaffAccess } from './doorpass';

const KEY = 'fairseat.staff';

export function staffAccess(): StaffAccess | undefined {
    try {
        const v = JSON.parse(localStorage.getItem(KEY) ?? 'null') as StaffAccess | null;
        return v?.event && v.codes ? v : undefined;
    } catch {
        return undefined;
    }
}

/** Takes the access out of the address, so it does not stay in the history or show on the screen. */
export function takeStaffLink(): StaffAccess | undefined {
    const access = parseStaffLink(window.location.hash);
    if (window.location.hash) window.history.replaceState(null, '', window.location.pathname);
    if (access) {
        try {
            localStorage.setItem(KEY, JSON.stringify(access));
        } catch {
            // storage blocked: the link works until this page is closed
        }
    }
    return access ?? staffAccess();
}

export function forgetStaff() {
    try {
        localStorage.removeItem(KEY);
    } catch {
        // nothing was stored
    }
}
