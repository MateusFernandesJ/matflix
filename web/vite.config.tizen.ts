import { defineConfig, type Plugin } from "vite";
import solid from "vite-plugin-solid";

// Same CSS-inlining plugin as vite.config.ts, so the first paint does not wait
// for a render-blocking stylesheet request (important on TV web engines).
function inlineCss(): Plugin {
  return {
    name: "inline-css",
    apply: "build",
    enforce: "post",
    generateBundle(_options, bundle) {
      const htmlAsset = bundle["index.html"];
      if (!htmlAsset || htmlAsset.type !== "asset") return;
      const html = String(htmlAsset.source);
      const cssAssets = Object.values(bundle).filter(
        (file) => file.type === "asset" && file.fileName.endsWith(".css"),
      );
      const cssAsset = cssAssets.find((file) => html.includes(file.fileName));
      if (!cssAsset || cssAsset.type !== "asset") return;
      const rawCss =
        typeof cssAsset.source === "string"
          ? cssAsset.source
          : new TextDecoder().decode(cssAsset.source);
      const css = rawCss
        .replace(/\/\*# sourceMappingURL=.*?\*\//g, "")
        .replace(/<\/style/gi, "<\\/style");
      const escapedName = cssAsset.fileName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const linkRe = new RegExp(`<link[^>]*href="[^"]*${escapedName}"[^>]*>`);
      if (!linkRe.test(html)) return;
      htmlAsset.source = html.replace(linkRe, `<style>${css}</style>`);
      delete bundle[cssAsset.fileName];
    },
  };
}

// Tizen (Samsung Smart TV) target build.
// - Target Chromium 69 (Tizen 5.5, 2020) so the bundle parses on older sets.
// - Relative base so assets load under the file:// origin used by Tizen.
// - No sourcemaps, smaller output; keep code splitting for lazy routes.
export default defineConfig({
  plugins: [solid(), inlineCss()],
  base: "./",
  build: {
    target: "chrome69",
    cssTarget: "chrome69",
    outDir: "dist-tizen",
    emptyOutDir: true,
    cssCodeSplit: true,
    sourcemap: false,
    minify: "esbuild",
    modulePreload: { polyfill: false },
  },
});
