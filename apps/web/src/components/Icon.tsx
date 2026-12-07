// A small stroke icon set (24px grid), so the app needs no icon font or external assets.
export type IconName =
    | 'check'
    | 'x'
    | 'copy'
    | 'external'
    | 'arrow'
    | 'spinner'
    | 'alert'
    | 'info'
    | 'shield'
    | 'dice'
    | 'coins'
    | 'ticket'
    | 'users'
    | 'circle'
    | 'refresh'
    | 'wallet'
    | 'door'
    | 'pulse'
    | 'plus'
    | 'phone'
    | 'grid'
    | 'list'
    | 'bot'
    | 'menu'
    | 'sun'
    | 'moon'
    | 'scale'
    | 'chevron'
    | 'logout'
    | 'home';

const PATHS: Record<IconName, string> = {
    check: 'M5 12.5l4.2 4.2L19 7',
    x: 'M6 6l12 12M18 6L6 18',
    copy: 'M9 9h10v10H9zM5 15V5h10',
    external: 'M14 5h5v5M19 5l-8 8M18 14v5H5V6h5',
    arrow: 'M5 12h14M13 6l6 6-6 6',
    spinner: 'M12 3a9 9 0 1 0 9 9',
    alert: 'M12 4l9 16H3zM12 10v4M12 17.2v.3',
    info: 'M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18zM12 11v6M12 7.5v.3',
    shield: 'M12 3l8 3v6c0 4.5-3.4 8.2-8 9-4.6-.8-8-4.5-8-9V6zM8.5 12l2.5 2.5 4.5-5',
    dice: 'M5 5h14v14H5zM9 9h.01M15 9h.01M12 12h.01M9 15h.01M15 15h.01',
    coins: 'M4 7c0-1.7 3.1-3 7-3s7 1.3 7 3-3.1 3-7 3-7-1.3-7-3zM4 7v5c0 1.7 3.1 3 7 3s7-1.3 7-3V7M4 12v5c0 1.7 3.1 3 7 3s7-1.3 7-3v-5',
    ticket: 'M4 7h16v3a2 2 0 0 0 0 4v3H4v-3a2 2 0 0 0 0-4zM14 7v10',
    users: 'M9 11a3.5 3.5 0 1 0 0-7 3.5 3.5 0 0 0 0 7zM3 20c.6-3.4 3-5.5 6-5.5s5.4 2.1 6 5.5M16 4.5a3.5 3.5 0 0 1 0 6.5M18 14.8c1.6.8 2.7 2.6 3 5.2',
    circle: 'M12 4a8 8 0 1 0 0 16 8 8 0 0 0 0-16z',
    refresh: 'M20 11a8 8 0 0 0-14.6-4.5L4 8M4 4v4h4M4 13a8 8 0 0 0 14.6 4.5L20 16M20 20v-4h-4',
    wallet: 'M4 7h15v12H4zM4 7l11-3v3M15 13h.01',
    door: 'M6 20V4h12v16M3 20h18M14 12h.01',
    pulse: 'M3 12h4l3-7 4 14 3-7h4',
    plus: 'M12 5v14M5 12h14',
    phone: 'M8 3h8a1 1 0 0 1 1 1v16a1 1 0 0 1-1 1H8a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1zM11 18h2',
    grid: 'M4 4h7v7H4zM13 4h7v7h-7zM4 13h7v7H4zM13 13h7v7h-7z',
    list: 'M9 6h11M9 12h11M9 18h11M4.5 6h.01M4.5 12h.01M4.5 18h.01',
    bot: 'M6 8h12a2 2 0 0 1 2 2v7a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2v-7a2 2 0 0 1 2-2zM12 8V4.5M9.5 13h.01M14.5 13h.01M2 13v2M22 13v2',
    menu: 'M4 7h16M4 12h16M4 17h16',
    sun: 'M12 8a4 4 0 1 0 0 8 4 4 0 0 0 0-8zM12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4',
    moon: 'M20 14.5A8 8 0 0 1 9.5 4a8 8 0 1 0 10.5 10.5z',
    scale: 'M12 4v16M7 20h10M5 8h14M5 8l-3 6a3 3 0 0 0 6 0zM19 8l-3 6a3 3 0 0 0 6 0z',
    chevron: 'M9 6l6 6-6 6',
    logout: 'M14 4h5v16h-5M10 8l-4 4 4 4M6 12h10',
    home: 'M4 11l8-7 8 7v9h-5v-6H9v6H4z',
};

export function Icon({ name, className, title }: { name: IconName; className?: string; title?: string }) {
    return (
        <svg
            className={`icon${name === 'spinner' ? ' spin' : ''}${className ? ` ${className}` : ''}`}
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth={name === 'spinner' ? 2.4 : 2}
            strokeLinecap="round"
            strokeLinejoin="round"
            aria-hidden={title ? undefined : true}
            role={title ? 'img' : undefined}
        >
            {title && <title>{title}</title>}
            <path d={PATHS[name]} />
        </svg>
    );
}
