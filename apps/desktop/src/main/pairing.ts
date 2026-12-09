import { coreServerUrl, newDeviceKey, pairingStatus, requestPairing } from "@clanker/api";
import type { PairingState } from "@clanker/ui";

export interface Paired {
  url: string;
  name: string;
  key: string;
}

export interface PairingOptions {
  /** Cada cambio de estado, para la ventana. */
  onState(state: PairingState): void;
  /** Cuando el servidor aprobó: la app se conecta a ese core. */
  onPaired(paired: Paired): void;
  fetch?: typeof fetch;
  pollMs?: number;
}

export interface Pairing {
  state(): PairingState;
  start(input: { url: string; name: string }): void;
  cancel(): void;
}

/**
 * El emparejamiento con un core en modo servidor, del lado de la app (`devices.ts` de `@clanker/api`): genera la
 * llave, pide el código y consulta cada `pollMs` hasta que una persona lo aprueba, vence o se cancela. Un intento
 * nuevo reemplaza al anterior. La llave nunca sale del main: la ventana solo ve el código.
 */
export function createPairing(opts: PairingOptions): Pairing {
  let state: PairingState = { status: "idle" };
  let attempt = 0;
  const set = (next: PairingState) => {
    state = next;
    opts.onState(state);
  };
  const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

  async function run(id: number, input: { url: string; name: string }): Promise<void> {
    const live = () => id === attempt;
    try {
      const url = coreServerUrl(input.url);
      const name = input.name.trim();
      set({ status: "requesting", url });
      const { key, keyHash } = await newDeviceKey();
      const ticket = await requestPairing(url, { name, keyHash }, opts.fetch);
      if (!live()) return;
      set({ status: "waiting", url, code: ticket.code, expiresAt: ticket.expiresAt });
      for (;;) {
        await sleep(opts.pollMs ?? 2_000);
        if (!live()) return;
        const status = await pairingStatus(url, ticket.code, keyHash, opts.fetch);
        if (!live()) return;
        if (status === "approved") {
          set({ status: "idle" });
          opts.onPaired({ url, name, key });
          return;
        }
        if (status !== "pending") {
          set({ status: "failed", message: status === "expired" ? "El código venció sin que nadie lo aprobara. Pide uno nuevo." : "El servidor ya no conoce esta solicitud. Pide un código nuevo." });
          return;
        }
      }
    } catch (error) {
      if (!live()) return;
      const message = error instanceof Error ? error.message : String(error);
      set({ status: "failed", message: message === "fetch failed" ? `No pude conectar con ${input.url}. Revisa la URL y que Tailscale esté encendido.` : message });
    }
  }

  return {
    state: () => state,
    start(input) {
      attempt += 1;
      void run(attempt, input);
    },
    cancel() {
      attempt += 1;
      set({ status: "idle" });
    },
  };
}
