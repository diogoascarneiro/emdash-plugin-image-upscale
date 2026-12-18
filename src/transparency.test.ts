import { crc32, deflateSync } from "node:zlib";
import type { PluginContext } from "emdash";
import { describe, expect, it, vi } from "vitest";
import { hasTransparency, mightHaveTransparency, rememberTransparent } from "./transparency";

function pngChunk(type: string, data: Uint8Array): Buffer {
  const body = Buffer.concat([Buffer.from(type, "ascii"), data]);
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body));
  return Buffer.concat([length, body, crc]);
}

/** A one-row, 8-bit RGBA PNG (colour type 6), like most screenshots, whatever the alpha values. */
function png(alphas: number[]): Uint8Array {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(alphas.length, 0);
  header.writeUInt32BE(1, 4);
  header.set([8, 6, 0, 0, 0], 8);
  const row = Buffer.from([0, ...alphas.flatMap((alpha) => [200, 100, 50, alpha])]);
  return new Uint8Array(
    Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      pngChunk("IHDR", header),
      pngChunk("IDAT", deflateSync(row)),
      pngChunk("IEND", new Uint8Array()),
    ]),
  );
}

/** A PNG of any colour type and bit depth: `rows` are the raw scanlines without filter bytes. */
function rawPng(options: {
  width: number;
  ctype: number;
  depth: number;
  rows: number[][];
  chunks?: Array<[string, number[]]>;
}): Uint8Array {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(options.width, 0);
  header.writeUInt32BE(options.rows.length, 4);
  header.set([options.depth, options.ctype, 0, 0, 0], 8);
  const scanlines = Buffer.from(options.rows.flatMap((row) => [0, ...row]));
  return new Uint8Array(
    Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      pngChunk("IHDR", header),
      ...(options.chunks ?? []).map(([type, data]) => pngChunk(type, Uint8Array.from(data))),
      pngChunk("IDAT", deflateSync(scanlines)),
      pngChunk("IEND", new Uint8Array()),
    ]),
  );
}

const be16 = (value: number) => [value >> 8, value & 0xff];

function webp(chunk: string, headerBytes: number[]): Uint8Array {
  const ascii = (text: string) => [...text].map((char) => char.charCodeAt(0));
  return new Uint8Array([...ascii("RIFF"), 0, 0, 0, 0, ...ascii("WEBP"), ...ascii(chunk), 0, 0, 0, 0, ...headerBytes]);
}

describe("hasTransparency", () => {
  it("finds a see-through pixel in a PNG", () => {
    expect(hasTransparency(png([255, 255, 0]))).toBe(true);
    expect(hasTransparency(png([255, 128]))).toBe(true);
  });

  it("treats an RGBA PNG whose pixels are all opaque as opaque", () => {
    expect(hasTransparency(png([255, 255, 255]))).toBe(false);
  });

  it("treats an RGB PNG without a tRNS chunk as opaque", () => {
    const rgb = rawPng({ width: 2, ctype: 2, depth: 8, rows: [[0, 0, 0, 255, 255, 255]] });
    expect(hasTransparency(rgb)).toBe(false);
  });

  it("finds a see-through colour key in an RGB PNG's tRNS chunk, only where a pixel uses it", () => {
    const chunks: Array<[string, number[]]> = [["tRNS", [...be16(255), ...be16(0), ...be16(0)]]];
    expect(hasTransparency(rawPng({ width: 2, ctype: 2, depth: 8, rows: [[255, 0, 0, 1, 2, 3]], chunks }))).toBe(true);
    expect(hasTransparency(rawPng({ width: 2, ctype: 2, depth: 8, rows: [[9, 9, 9, 1, 2, 3]], chunks }))).toBe(false);
  });

  describe("palette PNGs", () => {
    const palette: Array<[string, number[]]> = [
      ["PLTE", [255, 0, 0, 0, 0, 255]],
      // Entry 0 is fully see-through; entry 1 has no tRNS value, so it's opaque.
      ["tRNS", [0]],
    ];

    it("finds a transparent palette entry that a pixel uses", () => {
      expect(hasTransparency(rawPng({ width: 2, ctype: 3, depth: 8, rows: [[1, 0]], chunks: palette }))).toBe(true);
    });

    it("ignores a transparent palette entry that no pixel uses", () => {
      expect(hasTransparency(rawPng({ width: 2, ctype: 3, depth: 8, rows: [[1, 1]], chunks: palette }))).toBe(false);
    });

    it("treats a palette without tRNS as opaque", () => {
      const opaque = rawPng({ width: 2, ctype: 3, depth: 8, rows: [[0, 1]], chunks: [palette[0]!] });
      expect(hasTransparency(opaque)).toBe(false);
    });

    it("reads packed 1-bit palettes", () => {
      // Two pixels in one byte: indexes 1 then 0 (0b10......).
      expect(hasTransparency(rawPng({ width: 2, ctype: 3, depth: 1, rows: [[0b10000000]], chunks: palette }))).toBe(true);
      expect(hasTransparency(rawPng({ width: 2, ctype: 3, depth: 1, rows: [[0b11000000]], chunks: palette }))).toBe(false);
    });
  });

  describe("16-bit RGBA PNGs", () => {
    const pixel = (alpha: number) => [...be16(1000), ...be16(2000), ...be16(3000), ...be16(alpha)];
    const rgba16 = (alphas: number[]) => rawPng({ width: alphas.length, ctype: 6, depth: 16, rows: [alphas.flatMap(pixel)] });

    it("is opaque when every alpha is 65535", () => {
      expect(hasTransparency(rgba16([0xffff, 0xffff]))).toBe(false);
    });

    it("is transparent when one pixel's alpha is lower", () => {
      expect(hasTransparency(rgba16([0xffff, 0x8000]))).toBe(true);
      expect(hasTransparency(rgba16([0]))).toBe(true);
    });

    // Known gap: UPNG.toRGBA8 keeps only the high byte of 16-bit alpha, so 65280-65534 reads as 255 (opaque).
    it("ignores 16-bit alpha within 1/256 of opaque, which can't show a black background", () => {
      expect(hasTransparency(rgba16([0xffff, 0xfffe]))).toBe(false);
    });
  });

  it("reads greyscale + alpha PNGs", () => {
    const grey = (alpha: number) => rawPng({ width: 1, ctype: 4, depth: 8, rows: [[100, alpha]] });
    expect(hasTransparency(grey(255))).toBe(false);
    expect(hasTransparency(grey(10))).toBe(true);
  });

  it("reads the WebP alpha flags", () => {
    expect(hasTransparency(webp("VP8X", [0x10, 0, 0, 0]))).toBe(true);
    expect(hasTransparency(webp("VP8X", [0x00, 0, 0, 0]))).toBe(false);
    expect(hasTransparency(webp("VP8L", [0x2f, 0, 0, 0, 0x10]))).toBe(true);
    expect(hasTransparency(webp("VP8L", [0x2f, 0, 0, 0, 0x00]))).toBe(false);
    expect(hasTransparency(webp("VP8 ", [0, 0, 0, 0, 0]))).toBe(false);
  });

  it("returns false for WebP bytes that are too short or not RIFF, without throwing", () => {
    const ascii = (text: string) => [...text].map((char) => char.charCodeAt(0));
    const cases = [
      new Uint8Array(),
      new Uint8Array(10),
      new Uint8Array([...ascii("RIFF"), 0, 0, 0, 0, ...ascii("WEBP")]),
      // The right chunk name but cut off before the flags.
      new Uint8Array([...ascii("RIFF"), 0, 0, 0, 0, ...ascii("WEBPVP8X")]),
      new Uint8Array([...ascii("RIFF"), 0, 0, 0, 0, ...ascii("WEBPVP8L")]),
      webp("VP8X", [0x10]).subarray(0, 16),
      new Uint8Array([...ascii("RIFX"), 0, 0, 0, 0, ...ascii("WEBPVP8X"), 0, 0, 0, 0, 0x10]),
      new Uint8Array([...ascii("RIFF"), 0, 0, 0, 0, ...ascii("WAVEVP8X"), 0, 0, 0, 0, 0x10]),
      new Uint8Array([...ascii("RIFF"), 0, 0, 0, 0, ...ascii("WEBPVP8L"), 0, 0, 0, 0, 0x2e, 0, 0, 0, 0x10]),
    ];
    for (const bytes of cases) expect(hasTransparency(bytes)).toBe(false);
  });

  it("stops on a PNG it can't read, rather than risk a black background", () => {
    const header = png([255, 0]).subarray(0, 33);
    const corrupt = new Uint8Array(
      Buffer.concat([header, pngChunk("IDAT", new Uint8Array([1, 2, 3, 4])), pngChunk("IEND", new Uint8Array())]),
    );
    expect(() => hasTransparency(corrupt)).toThrow("Couldn't read this image to check it for transparency.");
  });

  it("refuses animated PNGs before decoding their frames", () => {
    const still = png([255, 0]);
    // Insert an acTL chunk right after IHDR (8-byte signature + 25-byte IHDR chunk).
    const animated = new Uint8Array(Buffer.concat([still.subarray(0, 33), pngChunk("acTL", new Uint8Array(8)), still.subarray(33)]));
    expect(() => hasTransparency(animated)).toThrow("Animated PNGs can't be upscaled.");
  });

  it("goes by the file's bytes, not its stored type", () => {
    expect(hasTransparency(png([255, 0]))).toBe(true);
  });

  it("never reports JPEGs", () => {
    expect(hasTransparency(new Uint8Array(8))).toBe(false);
  });
});

describe("mightHaveTransparency", () => {
  it("is true only for PNG and WebP", () => {
    expect(mightHaveTransparency("image/png")).toBe(true);
    expect(mightHaveTransparency("image/webp")).toBe(true);
    expect(mightHaveTransparency("image/jpeg")).toBe(false);
  });
});

describe("rememberTransparent", () => {
  it("stores the media id with a detection time", async () => {
    const put = vi.fn();
    const ctx = { storage: { transparent_images: { put } } } as unknown as PluginContext;
    await rememberTransparent(ctx, "M1");
    expect(put).toHaveBeenCalledWith("M1", { detectedAt: expect.any(String) });
  });

  it("does nothing when the storage collection isn't available", async () => {
    await expect(rememberTransparent({ storage: {} } as unknown as PluginContext, "M1")).resolves.toBeUndefined();
  });
});
