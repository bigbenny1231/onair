/** Perp mark pokes are stored from their logsSubscribe logs, without a getTransaction (the keeper sends one every 2 s per perp). */
import { describe, expect, it } from "vitest";
import { decodeTransaction } from "../src/decode.ts";
import { OnairClient } from "../src/chain/onair-client.ts";
import { pokeFromLogs } from "../src/ingest.ts";

const PERPS = "D7WbCCyyMBotsKHwyCjoTfk4cNELMXqK25BpkxAFFUyC";
const CB = "ComputeBudget111111111111111111111111111111";
// A real poke_mark from devnet (slot 529517835, block time 1796419481).
const real = [
  `Program ${CB} invoke [1]`,
  `Program ${CB} success`,
  `Program ${PERPS} invoke [1]`,
  "Program log: Instruction: PokeMark",
  "Program data: ilEMnPV3Me2SlnA1SLfU++1dMuBQBcBNbsmzB1udRYIhs1LY7GkLX5gvE2sAAAAAH6EHAAAAAAAfoQcAAAAAAA==",
  `Program ${PERPS} consumed 13770 of 199998 compute units`,
  `Program ${PERPS} success`,
];

describe("pokeFromLogs", () => {
  const client = new OnairClient({ rpcUrl: "http://127.0.0.1:1" });
  const names = new Map(Object.entries(client.ids).map(([n, id]) => [id, n as never]));
  it("rebuilds a poke-only transaction with its MarkPoked event and the chain time it carries", () => {
    const raw = pokeFromLogs("Sig1", 529517835, real, client.ids.onair_perps);
    expect(raw).not.toBeNull();
    expect(raw!.blockTime).toBe(1796419480); // the clock poke_mark read (the block time said 1796419481)
    const d = decodeTransaction(raw!, client.codecs, names);
    expect(d.failed).toBe(false);
    expect(d.events).toHaveLength(1);
    expect(d.events[0]).toMatchObject({ program: "onair_perps", name: "MarkPoked", data: { perp: "AsDaC9fSRNEL59Bp3Bf4kPsr96hr68xX5Xzd5ZLkX2ge", ts: "1796419480", spot: "499999", mark: "499999" } });
  });
  it("leaves every other transaction to the usual fetch", () => {
    const withClose = [...real.slice(0, 5), `Program ${PERPS} invoke [1]`, "Program log: Instruction: CloseWithLimit", `Program ${PERPS} success`];
    const inner = [...real.slice(0, 4), "Program TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA invoke [2]", ...real.slice(4)];
    const other = ["Program 11111111111111111111111111111111 invoke [1]", "Program 11111111111111111111111111111111 success", ...real.slice(2)];
    for (const logs of [withClose, inner, other, [], [...real, "Log truncated"], real.filter((l) => !l.startsWith("Program data"))]) {
      expect(pokeFromLogs("Sig2", 1, logs, client.ids.onair_perps)).toBeNull();
    }
    expect(pokeFromLogs("Sig3", 1, real, "11111111111111111111111111111111")).toBeNull(); // another perps program id
  });
});
