/**
 * Audit (verify-sdk-proof): sdkPort behaviour in Real mode. Each test asserts the CORRECT behaviour, so it
 * fails on the code as audited and passes once the finding is fixed.
 *   OFFSDK-1  no withdraw path on ChainPort
 *   OFFSDK-2  session key is funded once (0.02 SOL) and runs dry after ~12 distinct calls
 *   OFFSDK-4  a rejected unwrap popup must not reject a sell that already confirmed
 *   OFFSDK-5  dispute wrap amount must match the program's bond (dispute_unit 0.01 SOL in Real)
 */
import { describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  sends: [] as { ixs: unknown[]; payer: string }[],
  failOnSend: -1,
  openDisputeArgs: undefined as undefined | { wrapLamports?: bigint },
  verdict: { mode: 1, pot: 1_000_000_000n } as { mode: number; pot: bigint },
  keyBalance: new Map<string, bigint>(),
  trade: {} as Record<string, unknown>,
}));

vi.mock("@onair/sdk", async (orig) => {
  const a = await orig<typeof import("@onair/sdk")>();
  const marker = (name: string) => ({ programAddress: "11111111111111111111111111111111", accounts: [], data: new Uint8Array(), name });
  class FakeOnair {
    read = {
      marketLink: async () => ({ pmMarket: "7xQeVVnZ8b4Gy9JLmMxnSRpFkV6Nt1Y3k8p2uZcN9Dm1", mode: 1 }),
      perpMarket: async () => ({ openFeeBps: 10, mode: 1, mint: "So11111111111111111111111111111111111111112" }),
      pmMarket: async () => ({ collateralMint: "So11111111111111111111111111111111111111112", yesMint: "FhVo3mqL8PW5pH5U2CN4XE33DokiyZnUwuGpH2hmHLuM", noMint: "FhVo3mqL8PW5pH5U2CN4XE33DokiyZnUwuGpH2hmHLuM" }),
      ownerOf: async () => null,
      verdict: async () => h.verdict,
      wallet: async () => ({ balance: 0n }),
    };
    list = {};
    rpc = {};
    client = { tokenBalance: async () => 0n, lamports: async () => 100_000_000_000n };
    /** A dry run that shows the output token account (u64 amount at byte 64) holding 5_000_000 after the swap; a poke dry run shows a 600_000 ppm mark (decode below). */
    async simulate(_ixs: unknown[], _payer: unknown, opts?: { accounts?: string[] }) {
      const d = new Uint8Array(165); new DataView(d.buffer).setBigUint64(64, 5_000_000n, true);
      return { err: null, logs: [], accounts: (opts?.accounts ?? []).map(() => d) };
    }
    now = async () => Math.floor(Date.now() / 1000);
    async send(ixs: unknown[], payer: { address: string }) {
      h.sends.push({ ixs, payer: payer.address });
      for (const ix of ixs as { data: Uint8Array; programAddress: string; name?: string }[]) {
        // create_session: 8 disc + 32 session_signer + i64 expires + u64 cap + u64 lamports
        if (ix.programAddress !== "11111111111111111111111111111111" && ix.data.length === 8 + 32 + 8 + 8 + 8) {
          h.keyBalance.set(getAddressDecoder().decode(ix.data.slice(8, 40)), new DataView(ix.data.buffer, ix.data.byteOffset).getBigUint64(ix.data.length - 8, true));
        }
      }
      if (h.keyBalance.has(payer.address)) {
        const placing = (ixs as { name?: string }[]).some((x) => x.name === "placeCall");
        const cost = 5000n + (placing ? 1_635_600n : 0n); // fee + rent of a 107-byte Position (init_if_needed, payer = signer)
        const bal = h.keyBalance.get(payer.address)!;
        if (bal < cost) throw new Error("insufficient lamports for rent / fee");
        h.keyBalance.set(payer.address, bal - cost);
      }
      if (h.failOnSend === h.sends.length) throw new Error("User rejected the request");
      return { signature: "sig" + h.sends.length, events: [], logs: [], slot: 1 };
    }
  }
  return {
    ...a,
    Onair: FakeOnair,
    decode: { ...a.decode, perpMarket: () => ({ lastMark: 600_000n }) },
    unwrapSolIxs: async () => [marker("unwrap")],
    wrapSolIxs: async () => [marker("wrap")],
    subjectCreator: async () => "FhVo3mqL8PW5pH5U2CN4XE33DokiyZnUwuGpH2hmHLuM",
    actions: {
      ...a.actions,
      trade: {
        ...a.actions.trade,
        marketSellIxs: async () => [marker("sell")],
        marketBuyIxs: async (_r: unknown, i: unknown) => { h.trade.marketBuy = i; return [marker("buy")]; },
        coinBuyIxs: async (_r: unknown, i: unknown) => { h.trade.coinBuy = i; return [marker("coinBuy")]; },
        openPerpIxs: async (_r: unknown, i: unknown) => { h.trade.openPerp = i; return { ixs: [marker("open")], position: "7xQeVVnZ8b4Gy9JLmMxnSRpFkV6Nt1Y3k8p2uZcN9Dm1" }; },
        pokeMarkIx: async () => marker("poke"),
      },
      proof: { ...a.actions.proof, openDisputeIxs: async (_r: unknown, i: { wrapLamports?: bigint }) => { h.openDisputeArgs = i; return [marker("dispute")]; } },
      calls: { ...a.actions.calls, placeCallIx: async () => marker("placeCall") },
    },
  };
});

import { generateKeyPairSigner, getAddressDecoder } from "@solana/kit";
import { sdkPort } from "./sdkPort";
import { solanaConfig } from "./config";
import { WalletManager } from "./wallet";

async function build(sessionKeys = false) {
  const cfg = solanaConfig({ rpcUrl: "http://127.0.0.1:1", wsUrl: "ws://127.0.0.1:2", cluster: "localnet", sessionKeys });
  const wallet = new WalletManager(cfg, () => []);
  wallet.signer = await generateKeyPairSigner();
  wallet.kind = sessionKeys ? "standard" : "burner";
  h.sends.length = 0; h.failOnSend = -1; h.openDisputeArgs = undefined;
  return { port: sdkPort(cfg, wallet), wallet };
}

describe("OFFSDK-1: Real-mode funds that enter the onair_calls Wallet have a way out", () => {
  it("ChainPort exposes a withdraw / cash-out-to-wallet method", async () => {
    const { port } = await build();
    expect(Object.keys(port).filter((k) => /withdraw|sweep|cashOutWallet/i.test(k)).length).toBeGreaterThan(0);
  });
});

describe("OFFSDK-4: unwrap failure after a confirmed sell", () => {
  it("does not report the sale as failed when only the follow-up unwrap popup is rejected", async () => {
    const { port } = await build();
    h.failOnSend = 2; // tx 1 (swap) confirms, tx 2 (CloseAccount) is rejected in the wallet popup
    const r = await port.marketSell({ link: "7xQeVVnZ8b4Gy9JLmMxnSRpFkV6Nt1Y3k8p2uZcN9Dm1", side: "YES", shares: 1n, mode: "real" });
    expect(h.sends.length).toBe(2);
    expect(r.signature).toBe("sig1");
  });
});

describe("OFFSDK-5: dispute bond wrap amount", () => {
  it("Real mode wraps no more than the program's bond (10% of pot clamped to 5..50 x 0.01 SOL)", async () => {
    const { port } = await build();
    h.verdict = { mode: 1, pot: 1_000_000_000n };
    await port.openDispute({ subject: "7xQeVVnZ8b4Gy9JLmMxnSRpFkV6Nt1Y3k8p2uZcN9Dm1", claimedOutcome: 2 });
    const programBond = 100_000_000n; // pot 1 SOL: tenth = 0.1 SOL, clamp [0.05, 0.5] SOL
    expect(h.openDisputeArgs?.wrapLamports).toBeDefined();
    expect(h.openDisputeArgs!.wrapLamports!).toBeLessThanOrEqual(programBond);
  });
});

describe("OFFSDK-2: session key funding", () => {
  it("30 distinct quick calls in one session all land (key never runs dry, or the owner takes over)", async () => {
    const { port } = await build(true);
    const calls = [];
    for (let i = 0; i < 30; i++) calls.push(await generateKeyPairSigner().then((k) => k.address));
    let landed = 0, firstError = "";
    for (const call of calls) {
      try { await port.placeCall({ stream: calls[0]!, call, side: "YES", amount: 1_000_000n, mode: "real" }); landed++; } catch (e) { firstError = (e as Error).message; break; }
    }
    expect(`landed ${landed}: ${firstError}`).toBe("landed 30: ");
    expect(landed).toBe(30);
  });
});

describe("OFFSDK-7: user swaps and perp opens carry slippage limits", () => {
  const L = "7xQeVVnZ8b4Gy9JLmMxnSRpFkV6Nt1Y3k8p2uZcN9Dm1";
  it("marketBuy passes a non-zero minOut", async () => {
    const { port } = await build();
    await port.marketBuy({ link: L, side: "YES", amount: 1_000_000_000n, mode: "real" });
    expect((h.trade.marketBuy as { minOut?: bigint }).minOut ?? 0n).toBeGreaterThan(0n);
  });
  it("coinBuy passes a non-zero minOut", async () => {
    const { port } = await build();
    await port.coinBuy({ mint: L, amount: 1_000_000_000n, mode: "real" });
    expect((h.trade.coinBuy as { minOut?: bigint }).minOut ?? 0n).toBeGreaterThan(0n);
  });
  it("perpOpen passes an explicit limitMark", async () => {
    const { port } = await build();
    await port.perpOpen({ perp: L, side: "LONG", collateral: 1_000_000_000n, leverage: 2, mode: "real" });
    expect((h.trade.openPerp as { limitMark?: bigint }).limitMark).toBeDefined();
  });
});
