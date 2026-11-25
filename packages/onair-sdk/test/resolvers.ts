/**
 * Stakes resolvers on a local validator the way a real wallet would: claim_daily for the 10,000-point stake (ten
 * wallets' daily points, sent on to the resolver), an eligibility pass and Silver rep from the admin, then
 * stake_resolver. Real-mode opens need REAL_MIN_RESOLVERS of them (wave 1f), a dispute MIN_PANEL drawable ones.
 */
import { generateKeyPairSigner, lamports, type Instruction, type KeyPairSigner } from "@solana/kit";
import { getTransferSolInstruction } from "@solana-program/system";
import { getTransferInstruction } from "@solana-program/token";
import { actions, admin, pda, toBase, wrapSolIxs, type Onair } from "../src/index";

const DAILY = toBase("play", 1000);
const chunks = <T>(xs: T[], n: number) => Array.from({ length: Math.ceil(xs.length / n) }, (_, i) => xs.slice(i * n, i * n + n));

export async function stakeResolvers(o: Onair, adminK: KeyPairSigner, n: number): Promise<KeyPairSigner[]> {
  const cfg = (await o.read.proofConfig(await pda.proof.config()))!;
  const perResolver = Number(cfg.resolverStake / DAILY) - 1; // the resolver claims its own day too
  const resolvers = await Promise.all(Array.from({ length: n }, () => generateKeyPairSigner()));
  const helpers = await Promise.all(Array.from({ length: n * perResolver }, () => generateKeyPairSigner()));
  const send = (ixs: Instruction[], payer: KeyPairSigner) => o.send(ixs, payer, { computeUnits: 400_000 });

  // SOL for fees and rent (profile + token account), from the admin in a few transfers.
  for (const batch of chunks([...resolvers, ...helpers], 18)) {
    await send(batch.map((k) => getTransferSolInstruction({ source: adminK, destination: k.address, amount: lamports(resolvers.includes(k) ? 100_000_000n : 20_000_000n) })), adminK);
  }
  await Promise.all(resolvers.map(async (r) => send([await actions.core.claimDailyIx(r)], r)));
  const ptsMint = await pda.core.ptsMint();
  const jobs = helpers.map((h, i) => async () => {
    const r = resolvers[Math.floor(i / perResolver)]!;
    await send([await actions.core.claimDailyIx(h), getTransferInstruction({ source: await pda.ata(h.address, ptsMint), destination: await pda.ata(r.address, ptsMint), authority: h, amount: DAILY })], h);
  });
  for (const batch of chunks(jobs, 12)) await Promise.all(batch.map((j) => j()));
  for (const batch of chunks(resolvers, 2)) {
    const ixs: Instruction[] = [];
    for (const r of batch) ixs.push(await admin.issuePassIx(adminK, r.address), await admin.updateReputationIx(adminK, r.address, 500));
    await send(ixs, adminK);
  }
  await Promise.all(resolvers.map(async (r) => send([await actions.proof.stakeResolverIx(r)], r)));
  return resolvers;
}

/**
 * P1-01: stakes `n` resolvers into the Real (wSOL) pool: each claims a day (that makes its Profile), takes a pass and Silver rep from
 * the admin, wraps ProofConfig.realResolverStake of SOL and calls stake_resolver_real.
 */
export async function stakeResolversReal(o: Onair, adminK: KeyPairSigner, n: number): Promise<KeyPairSigner[]> {
  const cfg = (await o.read.proofConfig(await pda.proof.config()))!;
  const resolvers = await Promise.all(Array.from({ length: n }, () => generateKeyPairSigner()));
  const send = (ixs: Instruction[], payer: KeyPairSigner) => o.send(ixs, payer, { computeUnits: 400_000 });
  for (const batch of chunks(resolvers, 18)) {
    await send(batch.map((k) => getTransferSolInstruction({ source: adminK, destination: k.address, amount: lamports(cfg.realResolverStake + 100_000_000n) })), adminK);
  }
  await Promise.all(resolvers.map(async (r) => send([await actions.core.claimDailyIx(r)], r)));
  for (const batch of chunks(resolvers, 2)) {
    const ixs: Instruction[] = [];
    for (const r of batch) ixs.push(await admin.issuePassIx(adminK, r.address), await admin.updateReputationIx(adminK, r.address, 500));
    await send(ixs, adminK);
  }
  await Promise.all(resolvers.map(async (r) => send([...(await wrapSolIxs(r, cfg.realResolverStake)), await actions.proof.stakeResolverRealIx(r)], r)));
  return resolvers;
}
