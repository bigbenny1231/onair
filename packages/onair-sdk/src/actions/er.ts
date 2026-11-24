/**
 * onair_calls MagicBlock ephemeral-rollup instructions (P1-13). They exist only in the `er` build of the program
 * (`cargo build-sbf --features er`), so they are not in the IDL and have no generated client: these builders hand-encode
 * them (discriminator = sha256("global:<name>")[..8], accounts in the order the program's account structs declare).
 * See docs/build/ER.md. The upgrade authority pins the validator first (calls.setExtraConfigIx), else delegation is refused.
 */
import { AccountRole, address, type Address, type Instruction, type TransactionSigner } from "@solana/kit";
import * as pda from "../pda";
import { SYSTEM_PROGRAM } from "../constants";

export const DELEGATION_PROGRAM = address("DELeGGvXpWV2fqJUhqcF5ZSYMS4JTLjteaAMARRSaeSh");
export const MAGIC_PROGRAM = address("Magic11111111111111111111111111111111111111");
export const MAGIC_CONTEXT = address("MagicContext1111111111111111111111111111111");

/** account_kind of delegate_state. */
export const DELEGATE_KIND = { STREAM: 0, CALL: 1, RIDE: 2, WALLET: 3, POSITION: 4, RIDER: 5 } as const;
/** How long a Call may sit on the ER before anyone can pull it back with undelegate_stale_call (onair_calls ER_MAX_SECS). */
export const ER_MAX_SECS = 6 * 3600;

export const ER_DISCRIMINATORS = {
  delegateState: Uint8Array.from([47, 115, 98, 67, 249, 81, 123, 119]),
  commitState: Uint8Array.from([201, 80, 148, 145, 9, 196, 225, 56]),
  undelegateState: Uint8Array.from([255, 189, 95, 106, 242, 8, 94, 171]),
  undelegateStaleCall: Uint8Array.from([115, 212, 152, 194, 127, 215, 89, 104]),
} as const;

const meta = (a: Address, role: AccountRole) => ({ address: a, role });
const W = AccountRole.WRITABLE, R = AccountRole.READONLY, WS = AccountRole.WRITABLE_SIGNER;

/**
 * Base layer: delegate one account (kind: DELEGATE_KIND). The runner delegates Stream / Call / RideRound; an owner their own
 * Wallet / Position / RidePosition, or (Position / RidePosition) a session key of the owner via `session`.
 */
export async function delegateStateIx(i: { signer: TransactionSigner; stream: Address; pda: Address; kind: number; session?: Address }): Promise<Instruction> {
  const programAddress = pda.programIds().calls;
  const buffer = await pda.pda(programAddress, ["buffer", i.pda]);
  const record = await pda.pda(DELEGATION_PROGRAM, ["delegation", i.pda]);
  const metadata = await pda.pda(DELEGATION_PROGRAM, ["delegation-metadata", i.pda]);
  const data = new Uint8Array(9);
  data.set(ER_DISCRIMINATORS.delegateState, 0);
  data[8] = i.kind;
  return {
    programAddress,
    accounts: [
      { address: i.signer.address, role: WS, signer: i.signer } as never,
      meta(await pda.calls.config(), R), meta(i.stream, R), meta(i.pda, W), meta(buffer, W), meta(record, W), meta(metadata, W),
      // the optional session: the program id stands in for "none"
      meta(i.session ?? programAddress, R),
      meta(programAddress, R), meta(DELEGATION_PROGRAM, R), meta(SYSTEM_PROGRAM, R),
    ],
    data,
  };
}

function magicAccounts(signer: TransactionSigner, head: ReturnType<typeof meta>[]) {
  return [{ address: signer.address, role: WS, signer } as never, ...head, meta(MAGIC_PROGRAM, R), meta(MAGIC_CONTEXT, W)];
}

/** Inside the ER: commit the stream (runner only) and `accounts` back to the base layer. */
export async function commitStateIx(i: { signer: TransactionSigner; stream: Address; accounts: Address[] }): Promise<Instruction> {
  return {
    programAddress: pda.programIds().calls,
    accounts: [...magicAccounts(i.signer, [meta(await pda.calls.config(), R), meta(i.stream, R)]), ...i.accounts.map((a) => meta(a, W))],
    data: ER_DISCRIMINATORS.commitState,
  };
}

/** Inside the ER: commit `accounts` and hand them back to the base layer. */
export async function undelegateStateIx(i: { signer: TransactionSigner; stream: Address; accounts: Address[] }): Promise<Instruction> {
  return {
    programAddress: pda.programIds().calls,
    accounts: [...magicAccounts(i.signer, [meta(await pda.calls.config(), R), meta(i.stream, R)]), ...i.accounts.map((a) => meta(a, W))],
    data: ER_DISCRIMINATORS.undelegateState,
  };
}

/** Inside the ER, anyone, once a call has been delegated for more than ER_MAX_SECS (NotStale before): commit and undelegate that call. */
export async function undelegateStaleCallIx(i: { signer: TransactionSigner; call: Address }): Promise<Instruction> {
  return {
    programAddress: pda.programIds().calls,
    accounts: [{ address: i.signer.address, role: WS, signer: i.signer } as never, meta(i.call, W), meta(MAGIC_PROGRAM, R), meta(MAGIC_CONTEXT, W)],
    data: ER_DISCRIMINATORS.undelegateStaleCall,
  };
}
