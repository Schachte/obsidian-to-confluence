import { defineConfig } from 'vite';
import { resolve } from 'path';
import builtins from 'builtin-modules';

export default defineConfig({
  build: {
    target: 'es2018',
    lib: {
      entry: resolve(__dirname, 'src/main.ts'),
      name: 'ObsidianConfluencePublish',
      fileName: 'main',
      formats: ['cjs']
    },
    rollupOptions: {
      external: [
        'obsidian',
        'electron',
        '@codemirror/autocomplete',
        '@codemirror/collab',
        '@codemirror/commands',
        '@codemirror/language',
        '@codemirror/lint',
        '@codemirror/search',
        '@codemirror/state',
        '@codemirror/view',
        '@lezer/common',
        '@lezer/highlight',
        '@lezer/lr',
        ...builtins
      ],
      output: {
        entryFileNames: 'main.js',
        assetFileNames: 'styles.css'
      }
    },
    outDir: 'dist',
    emptyOutDir: true,
    sourcemap: process.env.NODE_ENV === 'development' ? 'inline' : false,
    minify: process.env.NODE_ENV === 'production'
  },
  resolve: {
    alias: {
      '@': resolve(__dirname, 'src')
    }
  }
});