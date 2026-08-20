import { defineConfig } from 'vitest/config'
import tsconfigPaths from 'vite-tsconfig-paths'

export default defineConfig({
  plugins: [tsconfigPaths({ tsconfig: './tsconfig.base.json' })],
  test: {
    include: ['packages/loop-doctor/**/tests/*.spec.ts'],
  },
})
