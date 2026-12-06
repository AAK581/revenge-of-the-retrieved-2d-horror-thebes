// Tiny className combiner — enough for this app, no tailwind-merge needed.
export function cn(...parts: Array<string | false | null | undefined>): string {
  return parts.filter(Boolean).join(' ');
}
