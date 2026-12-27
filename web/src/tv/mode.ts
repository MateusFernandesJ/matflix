import { createSignal } from "solid-js";

const STORAGE_KEY = "msflix:tv";

/** Xbox, PlayStation e navegadores de Smart TV se identificam no User-Agent (o mesmo enviado nas requisições). */
const TV_USER_AGENT =
  /Xbox|PlayStation|SMART-?TV|SmartTv|HbbTV|NetCast|NetTV|Web0S|webOS\.TV|Tizen|\bAFT[A-Z]{1,4}\b|BRAVIA|Android ?TV|GoogleTV|CrKey|Roku|AppleTV|VIDAA|Viera/i;

export const isTvUserAgent = (ua: string) => TV_USER_AGENT.test(ua);

function initialMode(): boolean {
  if (typeof window === "undefined") return false;
  // ?tv=1 ou ?tv=0 força e memoriza a escolha.
  const forced = new URLSearchParams(window.location.search).get("tv");
  try {
    if (forced === "1" || forced === "0") localStorage.setItem(STORAGE_KEY, forced);
    const saved = forced ?? localStorage.getItem(STORAGE_KEY);
    if (saved === "1") return true;
    if (saved === "0") return false;
  } catch {
    if (forced) return forced === "1";
  }
  return isTvUserAgent(navigator.userAgent);
}

const [tvMode, setSignal] = createSignal(initialMode());

export { tvMode };

export function setTvMode(on: boolean): void {
  try {
    localStorage.setItem(STORAGE_KEY, on ? "1" : "0");
  } catch {
    // Sem armazenamento: vale só para esta sessão.
  }
  setSignal(on);
}
