import { defineConfig, type Plugin } from "vite";
import solid from "vite-plugin-solid";

// Inline the single CSS bundle into index.html so the first paint does not wait
// for a render-blocking stylesheet request (Lighthouse render-blocking insight).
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
      // Only inline the stylesheet actually referenced by index.html (the main
      // bundle). Lazy route CSS (player/admin) keeps its own <link>.
      const cssAsset = cssAssets.find((file) => html.includes(file.fileName));
      if (!cssAsset || cssAsset.type !== "asset") return;
      const rawCss =
        typeof cssAsset.source === "string" ? cssAsset.source : new TextDecoder().decode(cssAsset.source);
      const css = rawCss.replace(/\/\*# sourceMappingURL=.*?\*\//g, "").replace(/<\/style/gi, "<\\/style");
      const escapedName = cssAsset.fileName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const linkRe = new RegExp(`<link[^>]*href="[^"]*${escapedName}"[^>]*>`);
      if (!linkRe.test(html)) return;
      htmlAsset.source = html.replace(linkRe, `<style>${css}</style>`);
      delete bundle[cssAsset.fileName];
    },
  };
}

export default defineConfig({
  plugins: [solid(), inlineCss()],
  base: "/",
  build: {
    target: "es2022",
    cssCodeSplit: true,
    sourcemap: true,
    modulePreload: { polyfill: false },
  },
});
