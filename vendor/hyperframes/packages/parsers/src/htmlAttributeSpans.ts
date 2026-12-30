// Modified by Cutroom to read tags a character code at a time, which large timelines do several times per edit.
import { decodeHTMLAttribute } from "entities/decode";

export type HtmlAttributeSpan = {
  name: string;
  start: number;
  end: number;
} & (
  | { kind: "boolean" }
  | { kind: "value"; value: string; valueStart: number; valueEnd: number; quote: string }
);

export interface HtmlOpeningTagSpan {
  name: string;
  start: number;
  end: number;
  bodyEnd: number;
  closed: boolean;
  rawTextEnd: number | null;
  attributes: HtmlAttributeSpan[];
}

const SLASH = 47;
const EQUALS = 61;
const CLOSE = 62;

/** Tab, line feed, form feed, carriage return or space. */
const isSpace = (code: number) =>
  code === 32 || code === 10 || code === 9 || code === 13 || code === 12;

function skipSpace(html: string, at: number): number {
  while (isSpace(html.charCodeAt(at))) at++;
  return at;
}

function readAttribute(html: string, start: number): HtmlAttributeSpan | null {
  let at = start;
  for (; at < html.length; at++) {
    const code = html.charCodeAt(at);
    if (code === EQUALS || code === CLOSE || code === SLASH || isSpace(code)) break;
  }
  if (at === start) return null;
  const name = html.slice(start, at).toLowerCase();
  const nameEnd = at;
  at = skipSpace(html, at);
  if (html.charCodeAt(at) !== EQUALS) return { kind: "boolean", name, start, end: nameEnd };
  at = skipSpace(html, at + 1);
  const first = html[at];
  const quote = first === '"' || first === "'" ? first : "";
  if (quote) {
    const valueStart = at + 1;
    const closing = html.indexOf(quote, valueStart);
    const valueEnd = closing === -1 ? html.length : closing;
    const value = html.slice(valueStart, valueEnd);
    const end = Math.min(valueEnd + 1, html.length);
    return { kind: "value", name, start, value, valueStart, valueEnd, quote, end };
  }
  const valueStart = at;
  while (at < html.length && html.charCodeAt(at) !== CLOSE && !isSpace(html.charCodeAt(at))) at++;
  const value = html.slice(valueStart, at);
  return { kind: "value", name, start, value, valueStart, valueEnd: at, quote, end: at };
}

function readOpeningTag(html: string, start: number, name: string, at: number): HtmlOpeningTagSpan {
  const attributes: HtmlAttributeSpan[] = [];
  while (at < html.length) {
    while (html.charCodeAt(at) === SLASH || isSpace(html.charCodeAt(at))) at++;
    if (at >= html.length || html.charCodeAt(at) === CLOSE) break;
    const attribute = readAttribute(html, at);
    if (attribute === null) {
      at++;
      continue;
    }
    attributes.push(attribute);
    at = attribute.end;
  }
  const closed = html[at] === ">";
  return {
    name: name.toLowerCase(),
    start,
    bodyEnd: at,
    end: closed ? at + 1 : at,
    closed,
    rawTextEnd: null,
    attributes,
  };
}

export function scanHtmlOpeningTags(html: string): HtmlOpeningTagSpan[] {
  const tags: HtmlOpeningTagSpan[] = [];
  const opening = /<!--[\s\S]*?(?:--!?>|$)|<([a-z][^\t\n\f\r />]*)/gi;
  let match: RegExpExecArray | null;
  while ((match = opening.exec(html)) !== null) {
    if (!match[1]) continue;
    const tag = readOpeningTag(html, match.index, match[1], opening.lastIndex);
    tags.push(tag);
    opening.lastIndex = tag.end;
    if (
      [
        "script",
        "style",
        "textarea",
        "title",
        "xmp",
        "iframe",
        "noembed",
        "noframes",
        "plaintext",
      ].includes(tag.name)
    ) {
      if (tag.name === "plaintext") {
        tag.rawTextEnd = html.length;
        break;
      }
      const closing = new RegExp(`</${tag.name}(?=[\\t\\n\\f\\r />])`, "gi");
      closing.lastIndex = tag.end;
      const end = closing.exec(html);
      tag.rawTextEnd = end?.index ?? html.length;
      opening.lastIndex = tag.rawTextEnd;
    }
  }
  return tags;
}

export const HTML_ATTRIBUTE_ENTITIES: Record<string, readonly string[]> = {
  "&": ["&amp;"],
  '"': ["&quot;"],
  "'": ["&#39;", "&apos;"],
  "<": ["&lt;"],
  ">": ["&gt;"],
};
export function decodeAuthoredAttribute(value: string): string {
  return decodeHTMLAttribute(value);
}
