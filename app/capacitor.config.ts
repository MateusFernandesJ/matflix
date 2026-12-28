import type { CapacitorConfig } from "@capacitor/cli";

const config: CapacitorConfig = {
  appId: "digital.ascenda.msflix",
  appName: "MSflix",
  // O worker exige Origin do próprio site (CSRF) e usa cookie HttpOnly
  // SameSite=Lax. Por isso o shell nativo abre o app Solid já publicado,
  // mantendo UI, login, sessão e player iguais aos da web.
  webDir: "../web/dist",
  server: {
    url: "https://filme.ascenda.digital/",
    cleartext: false,
  },
  android: {
    allowMixedContent: false,
  },
};

export default config;
