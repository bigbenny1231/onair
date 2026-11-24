import { canonicalQuestionText } from "../../packages/onair-sdk/src/questions";

/**
 * R2: whether a Bridge question picker must offer "any" for param `key`. When leaving the param out reads differently from its first
 * value (a capture of ANY piece vs of a pawn), the picker starts on "any", so what it shows is exactly what the hashed sentence says.
 */
export function paramNeedsAny(template: string, params: Record<string, string>, key: string, values: readonly string[]): boolean {
  const { [key]: _dropped, ...rest } = params;
  return canonicalQuestionText(template, rest) !== canonicalQuestionText(template, { ...rest, [key]: values[0]! });
}
