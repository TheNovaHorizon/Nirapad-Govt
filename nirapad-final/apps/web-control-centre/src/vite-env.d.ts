/// <reference types="vite/client" />

interface ImportMetaEnv {
  readonly VITE_NIRAPAD_API_ORIGIN?: string;
}

interface ImportMeta {
  readonly env: ImportMetaEnv;
}
