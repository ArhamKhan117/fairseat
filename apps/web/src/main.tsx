// base.css first: page styles (landing.css, app.css) come after it and override its defaults.
import './styles/base.css';
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './App';
import { applyTheme, storedTheme } from './lib/theme';

// Apply the remembered dashboard theme before the first paint, so a dark choice never flashes light.
applyTheme(storedTheme());

createRoot(document.getElementById('root')!).render(
    <StrictMode>
        <App />
    </StrictMode>,
);
