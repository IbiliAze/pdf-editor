import { defineConfig } from 'vitest/config'
import react from '@vitejs/plugin-react'

export default defineConfig({
  plugins: [react()],
  test: {
    globals: true,
    setupFiles: ['./src/test/setup.ts'],
    environment: 'node',
    include: ['src/**/*.test.{ts,tsx}'],
    // Its ES build imports JSON the way a bundler reads it, which Node refuses.
    server: { deps: { inline: ['@cantoo/pdf-lib'] } },
  },
})
