import { fileURLToPath } from 'node:url'
import { defineConfig } from 'vitest/config'

const fromRoot = (path: string): string => fileURLToPath(new URL(path, import.meta.url))

export default defineConfig({
  resolve: {
    alias: {
      '@main': fromRoot('./src/main'),
      '@preload': fromRoot('./src/preload'),
      '@renderer': fromRoot('./src/renderer'),
      '@shared': fromRoot('./src/shared')
    }
  },
  // The renderer's JSX runtime (tsconfig.web.json `react-jsx`), so a test can render a component.
  esbuild: { jsx: 'automatic' },
  test: {
    environment: 'node',
    include: ['src/**/*.test.ts']
  }
})
