// The app's icon as a Windows .ico for the helpers' executables (pnpm build:helpers), made at build
// time from apps/desktop/build/icon.png, so no second image file is kept. Each size is the source
// averaged over its area and stored as PNG inside the .ico, which Windows reads since Vista.
import * as NodeZlib from "node:zlib";

import * as Schema from "effect/Schema";

// The sizes Windows asks an executable for: Explorer, the taskbar, dialogs and high-DPI displays.
export const ICO_SIZES: ReadonlyArray<number> = [16, 20, 24, 32, 40, 48, 64, 256];

const SIGNATURE = Uint8Array.of(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a);

export class IconSourceError extends Schema.TaggedError<IconSourceError>()("IconSourceError", {
  reason: Schema.String,
}) {}

interface Rgba {
  readonly width: number;
  readonly height: number;
  // Straight RGBA, 8 bits a channel, row by row.
  readonly pixels: Uint8Array;
}

const byteAt = (bytes: Uint8Array, at: number): number => bytes[at] ?? 0;

// An 8-bit RGBA PNG without interlacing, as build/icon.png is; anything else is refused.
export const decodePng = (png: Uint8Array, requiredSize?: number): Rgba => {
  if (!SIGNATURE.every((byte, at) => png[at] === byte))
    throw new IconSourceError({ reason: "not a PNG" });
  const view = new DataView(png.buffer, png.byteOffset, png.byteLength);
  let width = 0;
  let height = 0;
  const data = Buffer.alloc(png.length);
  let used = 0;
  let ended = false;
  let phase: "before" | "data" | "after" = "before";
  let palette = false;
  for (let at = 8; at + 12 <= png.length;) {
    const length = view.getUint32(at);
    const end = at + 8 + length;
    if (end + 4 > png.length || NodeZlib.crc32(png.subarray(at + 4, end)) !== view.getUint32(end)) {
      throw new IconSourceError({ reason: "invalid PNG chunk length or checksum" });
    }
    const type = String.fromCharCode(...png.subarray(at + 4, at + 8));
    const body = png.subarray(at + 8, end);
    if ((at === 8) !== (type === "IHDR")) {
      throw new IconSourceError({ reason: "expected a single leading PNG header" });
    }
    if (type === "IHDR") {
      if (length !== 13) throw new IconSourceError({ reason: "invalid PNG header length" });
      width = view.getUint32(at + 8);
      height = view.getUint32(at + 12);
      if (
        !width ||
        !height ||
        (requiredSize !== undefined && (width !== requiredSize || height !== requiredSize))
      ) {
        throw new IconSourceError({ reason: "invalid PNG dimensions" });
      }
      const [depth, colour, compression, filter, interlace] = body.subarray(8);
      if (depth !== 8 || colour !== 6 || compression !== 0 || filter !== 0 || interlace !== 0) {
        throw new IconSourceError({
          reason: "the icon must be an 8-bit RGBA PNG without interlacing",
        });
      }
    } else if (type === "IDAT") {
      if (phase === "after") throw new IconSourceError({ reason: "nonconsecutive PNG data" });
      phase = "data";
      data.set(body, used);
      used += length;
    } else if (type === "IEND") {
      ended = length === 0 && end + 4 === png.length;
      break;
    } else if (type === "PLTE") {
      if (palette || phase !== "before" || !length || length > 768 || length % 3 !== 0) {
        throw new IconSourceError({ reason: "invalid PNG palette" });
      }
      palette = true;
    } else if (
      !/^[a-z][a-zA-Z][A-Z][a-zA-Z]$/.test(type) ||
      ["tRNS", "acTL", "fcTL", "fdAT"].includes(type)
    ) {
      throw new IconSourceError({ reason: "unsupported PNG chunk" });
    } else if (phase === "data") {
      phase = "after";
    }
    at = end + 4;
  }
  if (!ended || !used) throw new IconSourceError({ reason: "incomplete PNG" });
  const stride = width * 4;
  const expected = (stride + 1) * height;
  const options = { maxOutputLength: expected, rejectGarbageAfterEnd: true };
  const raw = NodeZlib.inflateSync(data.subarray(0, used), options);
  if (raw.length !== expected) throw new IconSourceError({ reason: "incomplete PNG scanlines" });
  const pixels = new Uint8Array(stride * height);
  for (let y = 0; y < height; y += 1) {
    const filter = byteAt(raw, y * (stride + 1));
    if (filter > 4) throw new IconSourceError({ reason: "invalid PNG scanline filter" });
    const row = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1));
    for (let x = 0; x < stride; x += 1) {
      const left = x >= 4 ? byteAt(pixels, y * stride + x - 4) : 0;
      const up = y > 0 ? byteAt(pixels, (y - 1) * stride + x) : 0;
      const upLeft = x >= 4 && y > 0 ? byteAt(pixels, (y - 1) * stride + x - 4) : 0;
      const predictor =
        filter === 1
          ? left
          : filter === 2
            ? up
            : filter === 3
              ? Math.floor((left + up) / 2)
              : filter === 4
                ? paeth(left, up, upLeft)
                : 0;
      pixels[y * stride + x] = (byteAt(row, x) + predictor) & 0xff;
    }
  }
  return { width, height, pixels };
};

const paeth = (left: number, up: number, upLeft: number): number => {
  const estimate = left + up - upLeft;
  const toLeft = Math.abs(estimate - left);
  const toUp = Math.abs(estimate - up);
  const toUpLeft = Math.abs(estimate - upLeft);
  if (toLeft <= toUp && toLeft <= toUpLeft) return left;
  return toUp <= toUpLeft ? up : upLeft;
};

// The source averaged over each target pixel's area, weighting colour by alpha so transparent
// pixels give the edge no dark fringe.
export const resize = (source: Rgba, size: number): Rgba => {
  const pixels = new Uint8Array(size * size * 4);
  const scaleX = source.width / size;
  const scaleY = source.height / size;
  for (let ty = 0; ty < size; ty += 1) {
    for (let tx = 0; tx < size; tx += 1) {
      const sum = [0, 0, 0, 0];
      let area = 0;
      for (let sy = Math.floor(ty * scaleY); sy < Math.ceil((ty + 1) * scaleY); sy += 1) {
        const coverY = Math.min(sy + 1, (ty + 1) * scaleY) - Math.max(sy, ty * scaleY);
        for (let sx = Math.floor(tx * scaleX); sx < Math.ceil((tx + 1) * scaleX); sx += 1) {
          const weight = coverY * (Math.min(sx + 1, (tx + 1) * scaleX) - Math.max(sx, tx * scaleX));
          const at = (sy * source.width + sx) * 4;
          const alpha = byteAt(source.pixels, at + 3);
          for (let channel = 0; channel < 3; channel += 1) {
            sum[channel] =
              (sum[channel] ?? 0) + byteAt(source.pixels, at + channel) * alpha * weight;
          }
          sum[3] = (sum[3] ?? 0) + alpha * weight;
          area += weight;
        }
      }
      const at = (ty * size + tx) * 4;
      const alphaSum = sum[3] ?? 0;
      for (let channel = 0; channel < 3; channel += 1) {
        pixels[at + channel] = alphaSum === 0 ? 0 : Math.round((sum[channel] ?? 0) / alphaSum);
      }
      pixels[at + 3] = Math.round(alphaSum / area);
    }
  }
  return { width: size, height: size, pixels };
};

const chunk = (type: string, body: Uint8Array): Buffer => {
  const head = Buffer.alloc(8);
  head.writeUInt32BE(body.length, 0);
  head.write(type, 4, "latin1");
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(NodeZlib.crc32(Buffer.concat([head.subarray(4), body])), 0);
  return Buffer.concat([head, body, crc]);
};

export const encodePng = (image: Rgba): Uint8Array => {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(image.width, 0);
  header.writeUInt32BE(image.height, 4);
  header.set([8, 6, 0, 0, 0], 8);
  const stride = image.width * 4;
  const raw = Buffer.alloc((stride + 1) * image.height);
  for (let y = 0; y < image.height; y += 1) {
    raw.set(image.pixels.subarray(y * stride, (y + 1) * stride), y * (stride + 1) + 1);
  }
  return Buffer.concat([
    SIGNATURE,
    chunk("IHDR", header),
    chunk("IDAT", NodeZlib.deflateSync(raw, { level: 9 })),
    chunk("IEND", Buffer.alloc(0)),
  ]);
};

// An .ico holding the source at each of ICO_SIZES, every entry a PNG.
export const pngToIco = (png: Uint8Array): Uint8Array => {
  const source = decodePng(png);
  const entries = ICO_SIZES.map((size) => encodePng(resize(source, size)));
  const header = Buffer.alloc(6 + 16 * entries.length);
  header.writeUInt16LE(0, 0);
  header.writeUInt16LE(1, 2);
  header.writeUInt16LE(entries.length, 4);
  let offset = header.length;
  entries.forEach((entry, index) => {
    const size = ICO_SIZES[index] ?? 0;
    const at = 6 + 16 * index;
    header.writeUInt8(size >= 256 ? 0 : size, at);
    header.writeUInt8(size >= 256 ? 0 : size, at + 1);
    header.writeUInt16LE(1, at + 4);
    header.writeUInt16LE(32, at + 6);
    header.writeUInt32LE(entry.length, at + 8);
    header.writeUInt32LE(offset, at + 12);
    offset += entry.length;
  });
  return Buffer.concat([header, ...entries]);
};
