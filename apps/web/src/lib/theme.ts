// The dashboard theme: the viewer's choice (light or dark) or the system setting, remembered per browser.
import { useCallback, useEffect, useState } from 'react';

export type ThemeChoice = 'system' | 'light' | 'dark';
const KEY = 'fairseat.theme';

export function storedTheme(): ThemeChoice {
    try {
        const v = localStorage.getItem(KEY);
        return v === 'light' || v === 'dark' ? v : 'system';
    } catch {
        return 'system';
    }
}

export function applyTheme(choice: ThemeChoice) {
    const root = document.documentElement;
    if (choice === 'system') delete root.dataset.theme;
    else root.dataset.theme = choice;
}

export function useTheme() {
    const [choice, setChoice] = useState<ThemeChoice>(storedTheme);
    useEffect(() => applyTheme(choice), [choice]);
    const set = useCallback((next: ThemeChoice) => {
        try {
            if (next === 'system') localStorage.removeItem(KEY);
            else localStorage.setItem(KEY, next);
        } catch {
            // storage blocked: the choice lasts for this page only
        }
        setChoice(next);
    }, []);
    return [choice, set] as const;
}
