const NAMED_ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
  ndash: "–",
  mdash: "—",
  hellip: "…",
  lsquo: "‘",
  rsquo: "’",
  ldquo: "“",
  rdquo: "”",
  middot: "·",
  bull: "•",
  copy: "©",
  reg: "®",
  trade: "™",
  deg: "°",
  pound: "£",
  euro: "€",
  cent: "¢",
  eacute: "é",
  egrave: "è",
  agrave: "à",
  ccedil: "ç",
  ntilde: "ñ",
  ouml: "ö",
  uuml: "ü",
  auml: "ä",
  szlig: "ß",
};

/**
 * Decode HTML entities in text that arrived from mail/HTML sources so the
 * UI shows "Hartwell & Coe" instead of "Hartwell &amp; Coe". Display only:
 * the result is rendered as React text, never as HTML, so decoding cannot
 * inject markup. Unknown entities are left exactly as written, and a bare
 * "&" in ordinary copy is untouched. Double-encoded input ("&amp;amp;")
 * decodes one level per pass, capped so it always terminates.
 */
export function decodeDisplayText(value: string | null | undefined): string {
  if (!value) return "";
  let text = value;
  for (let pass = 0; pass < 3; pass += 1) {
    const next = text.replace(
      /&(#x[0-9a-fA-F]+|#\d+|[a-zA-Z][a-zA-Z0-9]+);/g,
      (whole, entity: string) => {
        if (entity.startsWith("#x") || entity.startsWith("#X")) {
          const code = Number.parseInt(entity.slice(2), 16);
          return Number.isFinite(code) && code > 0 && code <= 0x10ffff
            ? String.fromCodePoint(code)
            : whole;
        }
        if (entity.startsWith("#")) {
          const code = Number.parseInt(entity.slice(1), 10);
          return Number.isFinite(code) && code > 0 && code <= 0x10ffff
            ? String.fromCodePoint(code)
            : whole;
        }
        return NAMED_ENTITIES[entity.toLowerCase()] ?? whole;
      },
    );
    if (next === text) break;
    text = next;
  }
  return text;
}
