// Test fixtures for domain icon discovery: minimal real image headers and a
// transport that answers from a table.
import type { IconFetchResult, IconTransport } from "./domain-icons";

export function png(width: number, salt = 0): Uint8Array {
  const bytes = new Uint8Array(33);
  bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
  new DataView(bytes.buffer).setUint32(16, width);
  new DataView(bytes.buffer).setUint32(20, width);
  bytes[32] = salt;
  return bytes;
}

export function ico(widths: number[]): Uint8Array {
  const bytes = new Uint8Array(6 + widths.length * 16 + 4);
  bytes.set([0, 0, 1, 0, widths.length, 0], 0);
  widths.forEach((w, i) => {
    bytes[6 + i * 16] = w >= 256 ? 0 : w;
  });
  return bytes;
}

export const text = (value: string): Uint8Array => new TextEncoder().encode(value);
export const SVG = text('<?xml version="1.0"?>\n<svg xmlns="http://www.w3.org/2000/svg"><rect/></svg>');

/** Answers from a table; a URL missing from it is a network failure. */
export function tableTransport(table: Record<string, Partial<IconFetchResult> & { bytes: Uint8Array }>): IconTransport & { asked: string[] } {
  const asked: string[] = [];
  return {
    asked,
    get: async (url) => {
      asked.push(url);
      const hit = table[url];
      if (hit === undefined) throw new Error(`offline: ${url}`);
      return { url: hit.url ?? url, status: hit.status ?? 200, bytes: hit.bytes };
    }
  };
}
