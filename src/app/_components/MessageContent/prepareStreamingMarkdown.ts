/**
 * markdown-to-jsx only treats well-formed HTML as elements. While a reply is
 * still streaming, tags arrive incomplete (`<ul`, unclosed `<li>`, …) and the
 * parser escapes them as literal text — so users see `<ul><li>…` until the
 * stream finishes. For display only, drop a trailing partial tag and close
 * any still-open elements so streaming looks like the final message.
 */

const VOID_TAGS = new Set([
  "area",
  "base",
  "br",
  "col",
  "embed",
  "hr",
  "img",
  "input",
  "link",
  "meta",
  "param",
  "source",
  "track",
  "wbr",
]);

export function prepareStreamingMarkdown(content: string): string {
  if (!content) return "";

  /// drop an unfinished tag at the end, e.g. "<li" or "<li class=\"x"
  let text = content.replace(/<[^>]*$/, "");

  if (!/<[a-zA-Z]/.test(text)) return text;

  const open: string[] = [];
  const tagRe = /<\/?([a-zA-Z][a-zA-Z0-9]*)\b[^>]*>/g;
  let match: RegExpExecArray | null;
  while ((match = tagRe.exec(text)) !== null) {
    const full = match[0];
    const name = match[1].toLowerCase();
    if (VOID_TAGS.has(name) || full.endsWith("/>")) continue;
    if (full.startsWith("</")) {
      for (let i = open.length - 1; i >= 0; i--) {
        if (open[i] === name) {
          open.splice(i, 1);
          break;
        }
      }
      continue;
    }
    open.push(name);
  }

  for (let i = open.length - 1; i >= 0; i--) {
    text += `</${open[i]}>`;
  }
  return text;
}
