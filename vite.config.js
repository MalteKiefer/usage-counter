import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import { readFileSync } from 'node:fs';

const { version } = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8'));

export default defineConfig({
  plugins: [react()],
  define: {
    __APP_VERSION__: JSON.stringify(version),
  },
  server: {
    proxy: Object.fromEntries(['/api', '/auth', '/docs', '/swagger', '/openapi.json']
      .map(path => [path, 'http://127.0.0.1:3001'])),
  },
});
