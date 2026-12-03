/** "Channel paused until 14:05" while the indexer's void-rate gate (unix s) is in the future; undefined otherwise. */
export function pausedNote(voidGateUntil: number | undefined, nowMs = Date.now()): string | undefined {
  if (!voidGateUntil || voidGateUntil * 1000 <= nowMs) return undefined;
  const t = new Date(voidGateUntil * 1000);
  return `Channel paused until ${String(t.getHours()).padStart(2, "0")}:${String(t.getMinutes()).padStart(2, "0")}`;
}
