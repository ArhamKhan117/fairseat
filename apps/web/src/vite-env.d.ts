/// <reference types="vite/client" />

interface ImportMetaEnv {
    /** Attestor base URL (enrolment, Fan Pass). Default http://localhost:7101. */
    readonly VITE_ATTESTOR_URL?: string;
    /** Box office base URL (drops, order, challenges, door). Default http://localhost:7102. */
    readonly VITE_BOX_OFFICE_URL?: string;
    /** Last-call seller base URL (follow-on drops for unsold seats). Default http://localhost:7104. */
    readonly VITE_LAST_CALL_URL?: string;
    /** Draw service base URL (commitments). Default http://localhost:7103. */
    readonly VITE_DRAW_URL?: string;
    /** CCDExplorer base for testnet. Default https://ccdexplorer.io/testnet. */
    readonly VITE_EXPLORER?: string;
    /** Drops contract index, as "13300", "13300,0" or "<13300,0>". */
    readonly VITE_DROPS_CONTRACT?: string;
    /** Optional base64 module schema of the drops contract; otherwise the embedded schema is read from the chain. */
    readonly VITE_DROPS_SCHEMA?: string;
    /** Optional box office operator account; otherwise the box office's /health, then its Agent Card. */
    readonly VITE_BOX_OFFICE_OPERATOR?: string;
    /** Optional public box office base URL; createDrop anchors terms_url = <this>/terms/<terms hash>. Defaults to the box office URL. */
    readonly VITE_TERMS_BASE_URL?: string;
    /** The public origin of this app (for example https://fairseat.example); defaults to the page's own origin. */
    readonly VITE_WEB_ORIGIN?: string;
    /** Host of the Agent Cards and credential metadata. Default https://fairseat-indol.vercel.app. */
    readonly VITE_SITE?: string;
    /** Concordium testnet gRPC-web endpoint. Default https://grpc.testnet.concordium.com:20000. */
    readonly VITE_GRPC_WEB_URL?: string;
    /** Concordium Agent Registry API. Default https://agent-registry-mcp.concordium.com. */
    readonly VITE_AGENT_REGISTRY_URL?: string;
    /** WalletConnect project id; defaults to Concordium's project id from @concordium/wallet-connectors. */
    readonly VITE_WALLETCONNECT_PROJECT_ID?: string;
    /** 'genesis' (default, ccd:4221332d...) or 'name' (ccd:testnet): the chain id the mobile wallet is asked for. */
    readonly VITE_WALLETCONNECT_CHAIN_FORMAT?: string;
}

interface ImportMeta {
    readonly env: ImportMetaEnv;
}
