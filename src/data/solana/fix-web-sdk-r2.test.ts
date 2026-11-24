/**
 * Round-2 web / SDK fixes (judge panel): market swaps price against the owner's token account, a failed dry run refuses the trade,
 * perp limits come from a fresh mark, Withdraw recovers wrapped SOL and sweeps the session key to zero, the session key survives a
 * reload, and the call sheet preview (both modes) equals the Rust payout.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  sends: [] as { ixs: { name?: string; programAddress: string; data: Uint8Array; accounts: { address?: string }[] }[]; payer: string }[],
  simCalls: [] as string[][],
  simData: undefined as Uint8Array | undefined,
  simErr: false, simThrows: false,
  internal: 0n, tokBal: 0n,
  keyLamports: 80_000_000n,
  sessionToken: undefined as undefined | { expiresAt: bigint; spendCap: bigint; spent: bigint },
  trade: {} as Record<string, unknown>,
  failSweeps: 0, failSend: 0,
}));
const tokenAcct = (amount: bigint) => { const d = new Uint8Array(165); new DataView(d.buffer).setBigUint64(64, amount, true); return d; };

vi.mock("@onair/sdk", async (orig) => {
  const a = await orig<typeof import("@onair/sdk")>();
  const marker = (name: string) => ({ programAddress: "Marker1111111111111111111111111111111111111", accounts: [], data: new Uint8Array(), name });
  class FakeOnair {
    read = {
      marketLink: async () => ({ pmMarket: "7xQeVVnZ8b4Gy9JLmMxnSRpFkV6Nt1Y3k8p2uZcN9Dm1", mode: 1 }),
      perpMarket: async () => ({ openFeeBps: 10, mode: 1, mint: "So11111111111111111111111111111111111111112", lastMark: 111n }),
      pmMarket: async () => ({ collateralMint: "So11111111111111111111111111111111111111112", yesMint: "FhVo3mqL8PW5pH5U2CN4XE33DokiyZnUwuGpH2hmHLuM", noMint: "9xQeVVnZ8b4Gy9JLmMxnSRpFkV6Nt1Y3k8p2uZcN9Dm1" }),
      ownerOf: async () => null,
      wallet: async () => ({ balance: h.internal }),
      session: async () => h.sessionToken ?? null,
    };
    list = {}; rpc = {};
    client = { tokenBalance: async () => h.tokBal, lamports: async (addr: string) => (addr.length > 0 && h.keyLamports >= 0n ? h.keyLamports : 0n) };
    now = async () => Math.floor(Date.now() / 1000);
    async simulate(_ixs: unknown[], _payer: unknown, opts?: { accounts?: string[] }) {
      h.simCalls.push([...(opts?.accounts ?? [])]);
      if (h.simThrows) throw new Error("RPC cannot simulate");
      return { err: h.simErr ? { InstructionError: [0, "Custom"] } : null, logs: [], accounts: (opts?.accounts ?? []).map(() => h.simData ?? null) };
    }
    async send(ixs: never[], payer: { address: string }) {
      if (h.failSend > 0) { h.failSend--; throw new Error("OpenBeyondLimit"); }
      if (h.failSweeps > 0 && (ixs as { programAddress: string }[]).some((x) => x.programAddress === "11111111111111111111111111111111")) { h.failSweeps--; throw new Error("InsufficientFundsForRent"); }
      h.sends.push({ ixs, payer: payer.address }); return { signature: "sig" + h.sends.length, events: [], logs: [], slot: 1 }; }
  }
  return {
    ...a, Onair: FakeOnair,
    decode: { ...a.decode, perpMarket: (b: Uint8Array) => ({ lastMark: new DataView(b.buffer, b.byteOffset).getBigUint64(64, true) }) },
    unwrapSolIxs: async () => [marker("unwrap")], wrapSolIxs: async () => [marker("wrap")],
    actions: {
      ...a.actions,
      trade: {
        ...a.actions.trade,
        marketSellIxs: async (_r: unknown, i: unknown) => { h.trade.marketSell = i; return [marker("sell")]; },
        marketBuyIxs: async (_r: unknown, i: unknown) => { h.trade.marketBuy = i; return [marker("buy")]; },
        coinBuyIxs: async (_r: unknown, i: unknown) => { h.trade.coinBuy = i; return [marker("coinBuy")]; },
        coinSellIxs: async (_r: unknown, i: unknown) => { h.trade.coinSell = i; return [marker("coinSell")]; },
        openPerpIxs: async (_r: unknown, i: unknown) => { h.trade.openPerp = i; return { ixs: [marker("open")], position: "7xQeVVnZ8b4Gy9JLmMxnSRpFkV6Nt1Y3k8p2uZcN9Dm1" }; },
        pokeMarkIx: async () => marker("poke"),
      },
      calls: { ...a.actions.calls, placeCallIx: async () => marker("placeCall"), withdrawIx: async () => marker("withdraw"), depositIxs: async () => [marker("deposit")] },
    },
  };
});

import { createNoopSigner, generateKeyPairSigner, type Address } from "@solana/kit";
import { math, modeMint, pda, toBase } from "@onair/sdk";
import { callPayoutPreview } from "../math";
import { setSlippageBps } from "../settings";
import { sdkPort } from "./sdkPort";
import { solanaConfig } from "./config";
import { WalletManager } from "./wallet";
import { loadHint } from "./sessionStore";

const L = "7xQeVVnZ8b4Gy9JLmMxnSRpFkV6Nt1Y3k8p2uZcN9Dm1";
const YES = "FhVo3mqL8PW5pH5U2CN4XE33DokiyZnUwuGpH2hmHLuM", NO = "9xQeVVnZ8b4Gy9JLmMxnSRpFkV6Nt1Y3k8p2uZcN9Dm1", WSOL = "So11111111111111111111111111111111111111112";

const store = () => { const m = new Map<string, string>(); return { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, v), removeItem: (k: string) => void m.delete(k), clear: () => m.clear(), key: () => null, length: 0 }; };
let local: ReturnType<typeof store>, sess: ReturnType<typeof store>;
beforeEach(() => {
  local = store(); sess = store(); vi.stubGlobal("localStorage", local); vi.stubGlobal("sessionStorage", sess);
  h.sends.length = 0; h.simCalls.length = 0; h.simData = tokenAcct(5_000_000n); h.simErr = false; h.simThrows = false; h.internal = 0n; h.tokBal = 0n; h.keyLamports = 80_000_000n; h.sessionToken = undefined; h.trade = {}; h.failSweeps = 0; h.failSend = 0;
  setSlippageBps(100);
});
afterEach(() => vi.unstubAllGlobals());

/** A Wallet Standard-like wallet with a deterministic ed25519-style signMessage (the real ones sign deterministically too). */
async function build(opts: { burner?: boolean; signMessage?: boolean; owner?: Awaited<ReturnType<typeof generateKeyPairSigner>> } = {}) {
  const cfg = solanaConfig({ rpcUrl: "http://127.0.0.1:1", wsUrl: "ws://127.0.0.1:2", cluster: "localnet", sessionKeys: !opts.burner });
  const wallet = new WalletManager(cfg, () => []);
  const owner = opts.owner ?? await generateKeyPairSigner();
  // an extension wallet's signer has no local keyPair (it signs through the wallet), a burner does
  wallet.signer = opts.burner ? owner : createNoopSigner(owner.address); wallet.kind = opts.burner ? "burner" : "standard";
  if (!opts.burner && opts.signMessage !== false) {
    const sign = async ({ message }: { message: Uint8Array }) => {
      const d = new Uint8Array(await crypto.subtle.digest("SHA-256", message as BufferSource));
      const sig = new Uint8Array(64); sig.set(d); sig.set(d, 32);
      return [{ signature: sig }];
    };
    (wallet as unknown as { std: unknown }).std = { wallet: { features: { "solana:signMessage": { signMessage: sign } } }, account: {} };
  }
  return { port: sdkPort(cfg, wallet), wallet, owner };
}
const names = (i: number) => h.sends[i]!.ixs.map((x) => x.name ?? (x.programAddress === "11111111111111111111111111111111" ? "system" : "ix"));

describe("market swaps price against the owner's token account", () => {
  it("marketBuy watches the YES ATA (not the mint) and floors at the simulated gain less slippage", async () => {
    const { port, owner } = await build({ burner: true });
    await port.marketBuy({ link: L, side: "YES", amount: 1_000_000_000n, mode: "real" });
    const ata = await pda.ata(owner.address, YES as Address, (await import("@onair/sdk")).TOKEN_PROGRAM);
    expect(h.simCalls[0]).toEqual([ata]);
    expect(h.simCalls[0]).not.toContain(YES);
    expect((h.trade.marketBuy as { minOut: bigint }).minOut).toBe((5_000_000n * 9_900n) / 10_000n); // 4_950_000, within 1% of the simulated 5_000_000
  });
  it("marketBuy NO watches the NO ATA; slippage setting moves the floor", async () => {
    setSlippageBps(300);
    const { port, owner } = await build({ burner: true });
    await port.marketBuy({ link: L, side: "NO", amount: 1_000_000_000n, mode: "real" });
    expect(h.simCalls[0]).toEqual([await pda.ata(owner.address, NO as Address, (await import("@onair/sdk")).TOKEN_PROGRAM)]);
    expect((h.trade.marketBuy as { minOut: bigint }).minOut).toBe(4_850_000n);
  });
  it("marketSell watches the collateral ATA and floors at the simulated proceeds less slippage", async () => {
    const { port, owner } = await build({ burner: true });
    await port.marketSell({ link: L, side: "YES", shares: 1_000_000n, mode: "play" });
    expect(h.simCalls[0]).toEqual([await pda.ata(owner.address, WSOL as Address, (await import("@onair/sdk")).TOKEN_PROGRAM)]);
    expect((h.trade.marketSell as { minOut: bigint }).minOut).toBe(4_950_000n);
  });
  it("the gain is measured over what the account held before", async () => {
    h.tokBal = 2_000_000n; // 5,000,000 after - 2,000,000 before = 3,000,000
    const { port } = await build({ burner: true });
    await port.marketBuy({ link: L, side: "YES", amount: 1n, mode: "play" });
    expect((h.trade.marketBuy as { minOut: bigint }).minOut).toBe(2_970_000n);
  });
});

describe("a dry run that cannot price the trade refuses it (no silent minOut = 1)", () => {
  for (const [name, set] of [["the RPC cannot simulate", () => { h.simThrows = true; }], ["the program errs", () => { h.simErr = true; }], ["the account is missing", () => { h.simData = undefined; }], ["the data is too short", () => { h.simData = new Uint8Array(40); }], ["the swap would return nothing", () => { h.simData = tokenAcct(0n); }]] as const) {
    it(`refuses a market buy when ${name}`, async () => {
      set(); const { port } = await build({ burner: true });
      await expect(port.marketBuy({ link: L, side: "YES", amount: 1n, mode: "play" })).rejects.toThrow(/Nothing was sent/);
      expect(h.sends.length).toBe(0);
    });
  }
  it("refuses coin trades and market sells the same way", async () => {
    h.simErr = true; const { port } = await build({ burner: true });
    await expect(port.coinBuy({ mint: L, amount: 1n, mode: "play" })).rejects.toThrow(/Couldn't price/);
    await expect(port.coinSell({ mint: L, tokens: 1n, mode: "play" })).rejects.toThrow(/Couldn't price/);
    await expect(port.marketSell({ link: L, side: "YES", shares: 1n, mode: "play" })).rejects.toThrow(/Couldn't price/);
    expect(h.sends.length).toBe(0);
  });
});

describe("perp limits come from a fresh mark", () => {
  it("LONG / SHORT limits are the simulated poke's mark moved by the slippage, not the stored mark", async () => {
    h.simData = tokenAcct(600_000n); // the dry-run poke shows a 600,000 ppm mark; the stored one is 111
    const { port } = await build({ burner: true });
    await port.perpOpen({ perp: L, side: "LONG", collateral: 1n, leverage: 2, mode: "play" });
    expect((h.trade.openPerp as { limitMark: bigint }).limitMark).toBe(606_000n);
    await port.perpOpen({ perp: L, side: "SHORT", collateral: 1n, leverage: 2, mode: "play" });
    expect((h.trade.openPerp as { limitMark: bigint }).limitMark).toBe(594_000n);
    expect(h.simCalls[0]).toEqual([L]);
  });
  it("a LONG limit never exceeds 100c", async () => {
    h.simData = tokenAcct(995_000n);
    const { port } = await build({ burner: true });
    await port.perpOpen({ perp: L, side: "LONG", collateral: 1n, leverage: 2, mode: "play" });
    expect((h.trade.openPerp as { limitMark: bigint }).limitMark).toBe(1_000_000n);
  });
  it("R2: a refused open drops the reference price, so a retry is measured from the current mark, not the one first seen", async () => {
    const { port } = await build({ burner: true });
    h.simData = tokenAcct(600_000n);
    await port.quoteRef!({ kind: "perpOpen", perp: L, mode: "play" } as never);            // the user saw 600,000
    h.simData = tokenAcct(700_000n); h.failSend = 1;                                       // the market moved and the program refused the open
    await expect(port.perpOpen({ perp: L, side: "LONG", collateral: 1n, leverage: 2, mode: "play" })).rejects.toThrow(/OpenBeyondLimit/);
    await port.perpOpen({ perp: L, side: "LONG", collateral: 1n, leverage: 2, mode: "play" }); // retry
    expect((h.trade.openPerp as { limitMark: bigint }).limitMark).toBe(707_000n);             // 700,000 + 1% (before: 606,000, refused again)
  });
  it("refuses when the fresh mark cannot be read", async () => {
    h.simErr = true; const { port } = await build({ burner: true });
    await expect(port.perpOpen({ perp: L, side: "LONG", collateral: 1n, leverage: 2, mode: "play" })).rejects.toThrow(/current price/);
    expect(h.sends.length).toBe(0);
  });
});

describe("Withdraw", () => {
  it("recovers leftover wrapped SOL even when the app wallet is empty", async () => {
    h.internal = 0n; h.tokBal = 123_000_000n; // wSOL left by a failed unwrap
    const { port } = await build({ burner: true });
    const r = await port.withdraw({ mode: "real" });
    expect(names(0)).toEqual(["unwrap"]);
    expect(r.amount).toBe(123_000_000n);
  });
  it("with nothing anywhere it still says there is nothing to withdraw", async () => {
    const { port } = await build({ burner: true });
    await expect(port.withdraw({ mode: "real" })).rejects.toThrow(/Nothing to withdraw/);
  });
  it("Real mode with app-wallet funds withdraws then unwraps in one transaction", async () => {
    h.internal = 500_000_000n;
    const { port } = await build({ burner: true });
    await port.withdraw({ mode: "real" });
    expect(h.sends.length).toBe(1);
    expect(names(0).slice(-1)).toEqual(["unwrap"]);
    expect(names(0)).toContain("withdraw");
  });
  it("Play mode never touches wrapped SOL", async () => {
    h.internal = 5_000_000n; h.tokBal = 9n;
    const { port } = await build({ burner: true });
    await port.withdraw({ mode: "play" });
    expect(names(0)).not.toContain("unwrap");
  });
  it("with a session key it sweeps the key's WHOLE balance (a 5000 lamport remainder fails the rent check)", async () => {
    h.internal = 100n;
    const { port, wallet } = await build();
    await port.placeCall({ stream: L, call: L, side: "YES", amount: 1n, mode: "play" }); // creates the session
    expect(wallet.session).toBeDefined();
    h.keyLamports = 12_345_678n; h.sends.length = 0;
    await port.withdraw({ mode: "play" });
    // RT-E-9: the sweep is its own transaction, after the one that moves the funds
    expect(h.sends[0]!.ixs.map((x) => x.name ?? x.programAddress).join()).toMatch(/withdraw/);
    expect(h.sends[0]!.ixs.some((x) => x.programAddress === "11111111111111111111111111111111")).toBe(false);
    const sweep = h.sends[1]!.ixs.find((x) => x.programAddress === "11111111111111111111111111111111")!;
    expect(new DataView(sweep.data.buffer, sweep.data.byteOffset).getBigUint64(4, true)).toBe(12_345_678n);
    expect(wallet.session).toBeUndefined();
    expect(loadHint(wallet.owner!)).toBeUndefined();
  });
});

describe("the session key survives a reload", () => {
  it("is derived from a signed message, stored as a public hint only, and resumed after a reload", async () => {
    h.internal = 10_000_000_000n;
    const first = await build();
    await first.port.placeCall({ stream: L, call: L, side: "YES", amount: 1n, mode: "play" });
    const hint = loadHint(first.owner.address)!;
    expect(hint).toMatchObject({ signer: first.wallet.session!.key.address, derived: true });
    expect(JSON.stringify([...Object.entries(local), ...Object.entries(sess)])).not.toMatch(/secret/); // nothing secret at rest
    expect(sess.getItem("onair.session.secret." + first.owner.address)).toBeNull();
    // reload: a new page, the same wallet
    h.sessionToken = { expiresAt: BigInt(Math.floor(Date.now() / 1000) + 3000), spendCap: 10_000_000_000n, spent: 7n };
    const again = await build({ owner: first.owner });
    expect(await again.port.recoverSession!()).toBe("resumed");
    expect(again.wallet.session!.key.address).toBe(hint.signer);
    expect(again.wallet.session!.spent).toBe(7n);
  });
  it("sweeps an expired session's lamports (and revokes the token) to the owner on the next connect", async () => {
    h.internal = 10_000_000_000n;
    const first = await build();
    await first.port.placeCall({ stream: L, call: L, side: "YES", amount: 1n, mode: "play" });
    h.sessionToken = { expiresAt: BigInt(Math.floor(Date.now() / 1000) - 10), spendCap: 10n ** 10n, spent: 0n };
    h.sends.length = 0;
    const again = await build({ owner: first.owner });
    expect(await again.port.recoverSession!()).toBe("swept");
    expect(again.wallet.session).toBeUndefined();
    const sweep = h.sends[0]!.ixs.find((x) => x.programAddress === "11111111111111111111111111111111")!;
    expect(new DataView(sweep.data.buffer, sweep.data.byteOffset).getBigUint64(4, true)).toBe(80_000_000n);
    expect(h.sends[0]!.ixs.length).toBe(2); // revoke + sweep
    expect(loadHint(first.owner.address)).toBeUndefined();
  });
  it("sweeps only (no revoke) when the token is already gone but the key still holds lamports", async () => {
    h.internal = 10_000_000_000n;
    const first = await build();
    await first.port.placeCall({ stream: L, call: L, side: "YES", amount: 1n, mode: "play" });
    h.sessionToken = undefined; h.sends.length = 0;
    const again = await build({ owner: first.owner });
    expect(await again.port.recoverSession!()).toBe("swept");
    expect(h.sends[0]!.ixs.length).toBe(1);
  });
  it("a wallet without signMessage falls back to a random key held in sessionStorage for this tab", async () => {
    h.internal = 10_000_000_000n;
    const first = await build({ signMessage: false });
    await first.port.placeCall({ stream: L, call: L, side: "YES", amount: 1n, mode: "play" });
    expect(loadHint(first.owner.address)!.derived).toBe(false);
    expect(sess.getItem("onair.session.secret." + first.owner.address)).toMatch(/^[0-9a-f]{64}$/);
    h.sessionToken = { expiresAt: BigInt(Math.floor(Date.now() / 1000) + 3000), spendCap: 10n ** 10n, spent: 0n };
    const again = await build({ owner: first.owner, signMessage: false });
    expect(await again.port.recoverSession!()).toBe("resumed");
    expect(again.wallet.session!.key.address).toBe(first.wallet.session!.key.address);
  });
  it("is asked once per page load (a declined prompt is not repeated)", async () => {
    h.internal = 10_000_000_000n;
    const first = await build();
    await first.port.placeCall({ stream: L, call: L, side: "YES", amount: 1n, mode: "play" });
    const again = await build({ owner: first.owner });
    await again.port.recoverSession!();
    expect(await again.port.recoverSession!()).toBe("none");
  });
});

describe("the call sheet preview equals the Rust payout in both modes", () => {
  const rust = (stake: bigint, yes: bigint, no: bigint, side: "YES" | "NO") => math.payout(stake, (side === "YES" ? yes : no) + stake, side === "YES" ? no : yes);
  it("Real: 0.25 SOL into YES 2 / NO 1", () => {
    const base = (sol: number) => toBase("real", sol);
    const want = Number(rust(base(0.25), base(2), base(1), "YES")) / 1e9;
    expect(callPayoutPreview(0.25, 2, 1, "YES", "real")).toBeCloseTo(want, 6);
  });
  it("Play: 25 pts (= 0.25 SOL-eq) into the same pools pays the same value in points", () => {
    const base = (solEq: number) => toBase("play", solEq * 100);
    const want = Number(rust(base(0.25), base(2), base(1), "YES")) / 1e6; // points, floored to base units like the program
    expect(callPayoutPreview(25, 2, 1, "YES", "play")).toBeCloseTo(want, 4);
    expect(callPayoutPreview(25, 2, 1, "YES", "play")).toBeCloseTo(100 * callPayoutPreview(0.25, 2, 1, "YES", "real"), 6);
    expect(callPayoutPreview(25, 2, 1, "YES", "play")).toBeGreaterThan(35.8); // the unit-mixing bug showed 25.9
  });
  it("NO side and zero stake", () => {
    const base = (sol: number) => toBase("real", sol);
    expect(callPayoutPreview(1, 3, 5, "NO", "real")).toBeCloseTo(Number(rust(base(1), base(3), base(5), "NO")) / 1e9, 6);
    expect(callPayoutPreview(0, 3, 5, "NO", "play")).toBe(0);
  });
});
void modeMint;


describe("RT-E-6 / 7 / 8 / 9 (red team): sessions, disclosure, quote-referenced floors, sweep retries", () => {
  it("RT-E-6: a SessionToken already on chain for the derived key is revoked in the same approval that creates the session", async () => {
    h.internal = 10_000_000_000n;
    const fresh = await build(); await fresh.port.placeCall({ stream: L, call: L, side: "YES", amount: 1n, mode: "play" });
    const plain = h.sends[0]!.ixs.length;
    local.clear(); h.sends.length = 0;
    h.sessionToken = { expiresAt: BigInt(Math.floor(Date.now() / 1000) + 3000), spendCap: 10n ** 10n, spent: 0n };
    const dev2 = await build(); await dev2.port.placeCall({ stream: L, call: L, side: "YES", amount: 1n, mode: "play" });
    expect(h.sends[0]!.ixs.length).toBeGreaterThan(plain); // revoke (+ sweep of the key) in front of create_session
    expect(dev2.wallet.session).toBeDefined();
  });
  it("RT-E-6: each device derives its own key (own salt), so a second device never collides with the first", async () => {
    h.internal = 10_000_000_000n;
    const a = await build(); await a.port.placeCall({ stream: L, call: L, side: "YES", amount: 1n, mode: "play" });
    const keyA = a.wallet.session!.key.address;
    local.clear();
    const b = await build({ owner: a.owner }); await b.port.placeCall({ stream: L, call: L, side: "YES", amount: 1n, mode: "play" });
    expect(b.wallet.session!.key.address).not.toBe(keyA);
  });
  it("RT-E-7: the session's spend cap is its deposit, not 10 SOL, and the call sheet is told what the first approval does", async () => {
    h.internal = 10_000_000_000n;
    const { port, wallet } = await build();
    const note = await port.approvalNote!({ amount: 50_000_000n, mode: "play" });
    expect(note).toMatch(/one approval moves/); expect(note).toMatch(/0\.08 SOL/); expect(note).toMatch(/up to 10,000 pts|up to [\d,]+ pts/); expect(note).toMatch(/4 h/);
    await port.placeCall({ stream: L, call: L, side: "YES", amount: 50_000_000n, mode: "play" });
    expect(wallet.session!.cap).toBeLessThan(10_000_000_000n + 1n);
    expect(wallet.session!.cap).toBe(5_000_000_000n); // SESSION_DEPOSIT (play), not the 10,000 pts config ceiling
    expect(await port.approvalNote!({ amount: 1n, mode: "play" })).toBeUndefined(); // live session, key funded: nothing extra to say
  });
  it("RT-E-8: a price that moved against the user after the quote was shown is refused; the floor never rests on a better price than the one seen", async () => {
    const { port } = await build({ burner: true });
    await port.quoteRef!({ kind: "marketBuy", link: L, side: "YES", amount: 1_000_000_000n, mode: "real" }); // the user sees 5,000,000
    h.simData = tokenAcct(3_000_000n); h.sends.length = 0;                                                  // a front-run moves it to 3,000,000
    await expect(port.marketBuy({ link: L, side: "YES", amount: 1_000_000_000n, mode: "real" })).rejects.toThrow(/moved against you/);
    expect(h.sends).toHaveLength(0);
    // a small move inside the tolerance still trades, with the floor from the price SEEN
    h.simData = tokenAcct(5_000_000n); await port.quoteRef!({ kind: "marketBuy", link: L, side: "NO", amount: 7n, mode: "real" });
    h.simData = tokenAcct(4_980_000n);
    await port.marketBuy({ link: L, side: "NO", amount: 7n, mode: "real" });
    expect((h.trade.marketBuy as { minOut: bigint }).minOut).toBe((4_980_000n * 9_900n) / 10_000n);
    // an improved price does not raise the floor above what the user saw
    h.simData = tokenAcct(5_000_000n); await port.quoteRef!({ kind: "marketBuy", link: L, side: "YES", amount: 9n, mode: "real" });
    h.simData = tokenAcct(6_000_000n); await port.marketBuy({ link: L, side: "YES", amount: 9n, mode: "real" });
    expect((h.trade.marketBuy as { minOut: bigint }).minOut).toBe((5_000_000n * 9_900n) / 10_000n);
  });
  it("RT-E-9: the Withdraw lands even when the sweep fails (dust on the key), and the sweep is retried with a fresh balance", async () => {
    h.internal = 100n;
    const { port, wallet } = await build();
    await port.placeCall({ stream: L, call: L, side: "YES", amount: 1n, mode: "play" });
    h.keyLamports = 12_345_679n; h.sends.length = 0; h.failSweeps = 2; // the first two sweeps fail as if 1 lamport of dust arrived
    const r = await port.withdraw({ mode: "play" });
    expect(r.signature).toBeTruthy();
    expect(names(0)).toContain("withdraw");
    expect(wallet.session).toBeUndefined();
    const sweep = h.sends.at(-1)!.ixs.find((x) => x.programAddress === "11111111111111111111111111111111")!;
    expect(new DataView(sweep.data.buffer, sweep.data.byteOffset).getBigUint64(4, true)).toBe(12_345_679n);
  });
  it("RT-E-9: a sweep that keeps failing never fails the Withdraw; the hint stays so the next connect sweeps", async () => {
    h.internal = 100n;
    const { port, wallet, owner } = await build();
    await port.placeCall({ stream: L, call: L, side: "YES", amount: 1n, mode: "play" });
    h.failSweeps = 99; h.sends.length = 0;
    const r = await port.withdraw({ mode: "play" });
    expect(r.signature).toBeTruthy();
    expect(wallet.session).toBeDefined();
    expect(loadHint(owner.address)).toBeDefined();
  });
});
