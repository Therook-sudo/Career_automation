const MARKDOWN_SPECIAL = new Set(['_', '*', '[', ']', '`', '\\']);

/**
 * Escapes dynamic text for Telegram's legacy Markdown parse mode. Without this,
 * a job title or AI response containing '*' or '_' makes Telegram reject the
 * whole message with a "can't parse entities" error.
 */
export function escapeMarkdown(value: unknown): string {
  return String(value ?? '')
    .split('')
    .map((character) => (MARKDOWN_SPECIAL.has(character) ? `\\${character}` : character))
    .join('');
}

export function truncate(value: string, maxLength: number): string {
  if (value.length <= maxLength) return value;
  return `${value.slice(0, Math.max(0, maxLength - 1))}…`;
}
