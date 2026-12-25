// The build of the `propslab` command: one file of JavaScript with the engine
// in it, and pcre2.wasm beside it. A user runs it with Node and installs
// nothing else (ADR 0009). The library itself has no build output (ADR 0006).
import { copyFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { defineConfig } from 'vite';

export default defineConfig({
  build: {
    ssr: 'cli/main.ts',
    outDir: 'dist',
    target: 'node22',
    rolldownOptions: { output: { entryFileNames: 'propslab.js', banner: '#!/usr/bin/env node' } },
  },
  ssr: { noExternal: true },
  plugins: [
    {
      name: 'copy-regex-engine',
      writeBundle: () => {
        copyFileSync(createRequire(import.meta.url).resolve('pcre2-wasm-utf16/pcre2.wasm'), 'dist/pcre2.wasm');
      },
    },
  ],
});
