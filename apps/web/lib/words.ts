/** "service" for one, "services" for any other number. */
export const noun = (n: number, one: string, many = `${one}s`): string => (n === 1 ? one : many);

/** "1 service", "3 services". */
export const count = (n: number, one: string, many?: string): string => `${n} ${noun(n, one, many)}`;

/** A text from elsewhere (the API, a tool) as one sentence, with one full stop. */
export function sentence(text: string): string {
  const t = text.trim();
  return /[.!?…]$/.test(t) ? t : `${t}.`;
}
