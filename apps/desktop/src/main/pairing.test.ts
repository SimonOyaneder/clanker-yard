import { describe, expect, test, vi } from "vitest";
import type { PairingState } from "@clanker/ui";
import { createPairing } from "./pairing";

/** Un core en modo servidor de mentira: guarda el hash que le pidieron y contesta el estado que diga el test. */
function fakeServer(statuses: string[]) {
  const requests: { url: string; body?: unknown }[] = [];
  const fetchImpl = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    requests.push({ url, body: init?.body ? JSON.parse(String(init.body)) : undefined });
    if (init?.method === "POST") return Response.json({ code: "ABCD2345", expiresAt: 1_000 }, { status: 201 });
    return Response.json({ status: statuses.shift() ?? "pending" });
  }) as unknown as typeof fetch;
  return { fetchImpl, requests };
}

describe("createPairing", () => {
  test("pide el código, espera la aprobación y entrega la llave cuyo hash mandó", async () => {
    const { fetchImpl, requests } = fakeServer(["pending", "approved"]);
    const states: PairingState[] = [];
    const paired = new Promise<{ url: string; name: string; key: string }>((resolve) => {
      const pairing = createPairing({ onState: (s) => states.push(s), onPaired: resolve, fetch: fetchImpl, pollMs: 1 });
      pairing.start({ url: "clanker.example.ts.net/", name: " Mac " });
    });

    const result = await paired;
    expect(result).toMatchObject({ url: "https://clanker.example.ts.net", name: "Mac", key: expect.stringMatching(/^[\w-]{43}$/) });
    const body = requests[0]!.body as { name: string; keyHash: string };
    expect(requests[0]!.url).toBe("https://clanker.example.ts.net/pair");
    expect(body.name).toBe("Mac");
    const hash = Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(result.key))), (b) => b.toString(16).padStart(2, "0")).join("");
    expect(body.keyHash).toBe(hash);
    expect(requests.slice(1).every((r) => r.url === `https://clanker.example.ts.net/pair/ABCD2345?keyHash=${hash}`)).toBe(true);
    expect(states.map((s) => s.status)).toEqual(["requesting", "waiting", "idle"]);
  });

  test("un código vencido o una URL inválida terminan en failed con el motivo", async () => {
    const { fetchImpl } = fakeServer(["expired"]);
    const failed = (start: (p: ReturnType<typeof createPairing>) => void) =>
      new Promise<PairingState>((resolve) => {
        const pairing = createPairing({ onState: (s) => s.status === "failed" && resolve(s), onPaired: () => {}, fetch: fetchImpl, pollMs: 1 });
        start(pairing);
      });

    expect(await failed((p) => p.start({ url: "https://clanker.example.ts.net", name: "Mac" }))).toMatchObject({ message: expect.stringMatching(/venció/) });
    expect(await failed((p) => p.start({ url: "ftp://x", name: "Mac" }))).toMatchObject({ message: expect.stringMatching(/https/) });
  });

  test("cancelar deja de consultar y nunca empareja", async () => {
    const { fetchImpl, requests } = fakeServer([]);
    const onPaired = vi.fn();
    const pairing = createPairing({ onState: () => {}, onPaired, fetch: fetchImpl, pollMs: 5 });
    pairing.start({ url: "https://clanker.example.ts.net", name: "Mac" });
    await vi.waitFor(() => expect(pairing.state().status).toBe("waiting"));

    pairing.cancel();
    const count = requests.length;
    await new Promise((r) => setTimeout(r, 30));

    expect(pairing.state()).toEqual({ status: "idle" });
    expect(requests.length).toBeLessThanOrEqual(count + 1);
    expect(onPaired).not.toHaveBeenCalled();
  });
});
