import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

// The attestor and box office allow the origin http://localhost:5173 by default (FAIRSEAT_WEB_URL),
// and enrolment links point there, so the dev server must not drift to another port.
export default defineConfig({
    plugins: [react()],
    server: { port: 5173, strictPort: true },
    preview: { port: 5173, strictPort: true },
    build: {
        target: 'es2022',
        // @concordium/web-sdk inlines its Rust bindings as WebAssembly (about 5 MB). The app imports the SDK only
        // dynamically, so that chunk loads on demand (wallet, chain reads), never with the first page.
        chunkSizeWarningLimit: 6000,
    },
});
