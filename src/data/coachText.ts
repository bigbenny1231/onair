/**
 * Botball coach picks in words. The coaches (an LLM) name tactics by their card ids ("park_the_bus"); a person reads the card's name
 * ("Park the bus"), so ids in a card or a reason are shown by name, and any other snake_case word with spaces.
 */
export const CARD_LABELS: Record<string, string> = { press: "Press", overload_left: "Overload left", overload_right: "Overload right", park_the_bus: "Park the bus", counter: "Counter", long_ball: "Long ball" };

/** A card id as its name ("park_the_bus" → "Park the bus"); an unknown id with its underscores as spaces. */
export const cardLabel = (id: string) => CARD_LABELS[id] ?? id.replace(/_+/g, " ").trim();

/** Tactic ids inside free text by name: capitalised where a sentence starts, lower case mid-sentence. */
export function readableTactics(text: string): string {
  return text.replace(/\b[A-Za-z0-9]+(?:_+[A-Za-z0-9]+)+\b/g, (id, at: number) => {
    const name = cardLabel(id.toLowerCase());
    const start = /^\s*$|[.!?:]\s*$/.test(text.slice(0, at));
    return start ? name.charAt(0).toUpperCase() + name.slice(1) : name.toLowerCase();
  });
}
