import { resolve } from 'node:path'
import { defineConfig } from 'vitest/config'

export default defineConfig(({ mode }) => ({
  base: mode === 'hand-preview' ? './' : '/spatial-study-6-webxr/',
  publicDir: mode === 'hand-preview' ? false : 'public',
  build: {
    rollupOptions: {
      input: mode === 'hand-preview' ? resolve(import.meta.dirname, 'hand-preview.html') : {
        experiment: resolve(import.meta.dirname, 'index.html'),
        companion: resolve(import.meta.dirname, 'companion.html'),
        operator: resolve(import.meta.dirname, 'operator.html'),
        questionnairePreview: resolve(import.meta.dirname, 'questionnaire-preview.html'),
        handPreview: resolve(import.meta.dirname, 'hand-preview.html'),
      },
    },
  },
  test: {
    include: ['src/**/*.test.ts'],
    environment: 'jsdom',
    setupFiles: ['./src/test/setup.ts'],
    coverage: {
      reporter: ['text', 'html'],
    },
  },
}))
