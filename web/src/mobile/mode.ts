import { createSignal } from "solid-js";
import { tvMode } from "../tv/mode";

/** Celular: User-Agent de telefone ou tela estreita (inclui telefone deitado). Tablets seguem na versão web. */
const query = window.matchMedia("(max-width: 767px), (pointer: coarse) and (max-height: 500px)");
const phoneUa = /Android.+Mobile|iPhone|iPod/i.test(navigator.userAgent);
const [small, setSmall] = createSignal(query.matches);
query.addEventListener?.("change", (e) => setSmall(e.matches));

export const mobileMode = () => !tvMode() && (phoneUa || small());
