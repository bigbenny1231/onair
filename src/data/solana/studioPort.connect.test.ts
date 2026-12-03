// The Studio connects through the viewer port, so a Play burner gets its devnet fee SOL and daily points before its first transaction.
import { describe, expect, it, vi } from "vitest";
import { sdkStudioPort } from "./studioPort";

describe("studio port connect", () => {
  it("goes through the viewer port's connect (burner funding), not the bare wallet", async () => {
    const wallet = { connect: vi.fn(async () => "bare"), owner: undefined, signer: undefined, on: () => () => undefined, signMessage: async () => new Uint8Array() } as never;
    const viewer = { onAccount: () => () => undefined, nowSecs: () => 0, connect: vi.fn(async () => "Funded1111111111111111111111111111111111111") };
    const port = sdkStudioPort({ rpcUrl: "http://127.0.0.1:1", cluster: "devnet" } as never, wallet, viewer);
    await expect(port.connect()).resolves.toBe("Funded1111111111111111111111111111111111111");
    expect(viewer.connect).toHaveBeenCalledOnce();
    expect((wallet as { connect: ReturnType<typeof vi.fn> }).connect).not.toHaveBeenCalled();
  });
});
