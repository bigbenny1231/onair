/** Build a mapper for a game from its recorded options (live runs and `verify --replay` use the same code). */
import type { GameId } from "./protocol.ts";
import { Cs2Mapper } from "./sources/cs2.ts";
import { LichessMapper } from "./sources/lichess.ts";
import { RocketLeagueMapper } from "./sources/rocket-league.ts";
import type { Mapper } from "./sources/source.ts";

export function createMapper(game: GameId, o: Record<string, unknown> = {}): Mapper {
  switch (game) {
    case "lichess":
      return new LichessMapper({ delayPlies: o.delayPlies as number | undefined, userId: o.userId as string | undefined });
    case "rocket-league":
      return new RocketLeagueMapper({ playerName: o.playerName as string | undefined, maxGapMs: o.maxGapMs as number | undefined });
    case "cs2":
      return new Cs2Mapper({ maxGapMs: o.maxGapMs as number | undefined });
  }
}
