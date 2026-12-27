// Gera um único HTML (sem PWA), usado só para a prévia online.
import { defineConfig } from 'vite'
import solid from 'vite-plugin-solid'
import { viteSingleFile } from 'vite-plugin-singlefile'

export default defineConfig({ plugins: [solid(), viteSingleFile(), { name: 'no-public-links', transformIndexHtml: (h: string) => h.replace(/\s*<link rel="(?:icon|apple-touch-icon)"[^>]*>/g, '') }], publicDir: false, build: { outDir: 'dist-single' } })
