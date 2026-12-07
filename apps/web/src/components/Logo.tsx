import { Link } from 'react-router-dom';

/**
 * The Fairseat mark: a classical arch with a smaller arch standing in its doorway. The door and the one person it lets
 * through: one ticket, one way in. Two flat tones (ink and steel), no gloss, so it reads the same on paper and on ink.
 * The paths are drawn for the 32-unit tile; the same paths live in public/favicon.svg, which scripts/make-icons.sh
 * rasterises.
 */
export const MARK_ARCH = 'M7 26V15A9 9 0 0 1 25 15V26H20.8V16.6A4.8 4.8 0 0 0 11.2 16.6V26Z';
export const MARK_FIGURE = 'M13 26V19.6A3 3 0 0 1 19 19.6V26Z';
/** Without a tile the arch grows to fill the square, keeping its proportions. */
const BARE = 'translate(16 16) scale(1.36) translate(-16 -16) translate(0 -0.2)';

export function Mark({ size = 24, tile = false, className = '' }: { size?: number; tile?: boolean; className?: string }) {
    return (
        <svg width={size} height={size} viewBox="0 0 32 32" aria-hidden="true" className={`mark${className ? ` ${className}` : ''}`}>
            {tile ? (
                <>
                    <rect width="32" height="32" rx="8" fill="var(--mark-tile)" />
                    <path d={MARK_ARCH} fill="var(--mark-tile-a)" />
                    <path d={MARK_FIGURE} fill="var(--mark-tile-b)" />
                </>
            ) : (
                <g transform={BARE}>
                    <path d={MARK_ARCH} fill="var(--mark-a)" />
                    <path d={MARK_FIGURE} fill="var(--mark-b)" />
                </g>
            )}
        </svg>
    );
}

/** Mark and name, linking home. */
export function Logo({ to = '/', size = 26, tile = true, className = '' }: { to?: string; size?: number; tile?: boolean; className?: string }) {
    return (
        <Link to={to} className={`logo${className ? ` ${className}` : ''}`} aria-label="Fairseat home">
            <Mark size={size} tile={tile} />
            <span className="logo-name">Fairseat</span>
        </Link>
    );
}
