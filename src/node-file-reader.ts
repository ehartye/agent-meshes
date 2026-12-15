import { deflateSync } from 'node:zlib';

const crcTable = new Uint32Array(256);
for (let n = 0; n < 256; n++) {
  let c = n;
  for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
  crcTable[n] = c >>> 0;
}
function crc32(buffer: Buffer): number {
  let c = 0xffffffff;
  for (let i = 0; i < buffer.length; i++) c = crcTable[(c ^ buffer[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
function pngChunk(type: string, data: Buffer): Buffer {
  const out = Buffer.alloc(12 + data.length);
  out.writeUInt32BE(data.length, 0);
  out.write(type, 4, 4, 'ascii');
  data.copy(out, 8);
  out.writeUInt32BE(crc32(out.subarray(4, 8 + data.length)), 8 + data.length);
  return out;
}
function encodeRgbaPng(width: number, height: number, rgba: Uint8ClampedArray): Buffer {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; ihdr[9] = 6; // 8-bit RGBA
  const stride = width * 4;
  const raw = Buffer.alloc(height * (1 + stride));
  for (let y = 0; y < height; y++) {
    raw[y * (1 + stride)] = 0;
    Buffer.from(rgba.buffer, rgba.byteOffset + y * stride, stride).copy(raw, y * (1 + stride) + 1);
  }
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', deflateSync(raw)),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

// GLTFExporter uses FileReader, OffscreenCanvas and ImageData for binary GLB and DataTexture PNG export.
// Install once, synchronously: exports can run concurrently without replacing each other's shim.
export function ensureFileReader(): void {
  if (typeof globalThis.FileReader === 'undefined') {
    class BlobReader {
      result: ArrayBuffer | string | null = null;
      error: unknown = null;
      onload: (() => void) | null = null;
      onloadend: (() => void) | null = null;
      onerror: (() => void) | null = null;
      readAsArrayBuffer(blob: Blob): void { void this.read(blob, false); }
      readAsDataURL(blob: Blob): void { void this.read(blob, true); }
      private async read(blob: Blob, dataURL: boolean): Promise<void> {
        try {
          const bytes = await blob.arrayBuffer();
          this.result = dataURL ? `data:${blob.type || 'application/octet-stream'};base64,${Buffer.from(bytes).toString('base64')}` : bytes;
          this.onload?.();
        } catch (error) { this.error = error; this.onerror?.(); }
        finally { this.onloadend?.(); }
      }
    }
    Object.defineProperty(globalThis, 'FileReader', { value: BlobReader, configurable: true, writable: true });
  }
  if (typeof globalThis.ImageData === 'undefined') {
    class NodeImageData {
      data: Uint8ClampedArray;
      width: number;
      height: number;
      constructor(data: Uint8ClampedArray, width: number, height?: number) {
        this.data = data;
        this.width = width;
        this.height = height ?? Math.floor(data.length / (width * 4));
      }
    }
    Object.defineProperty(globalThis, 'ImageData', { value: NodeImageData, configurable: true, writable: true });
  }
  if (typeof globalThis.OffscreenCanvas === 'undefined') {
    class NodeOffscreenCanvas {
      width: number;
      height: number;
      private pixels: Uint8ClampedArray<ArrayBuffer> | null = null;
      constructor(width: number, height: number) { this.width = width; this.height = height; }
      getContext() {
        return {
          translate: () => {},
          scale: () => {},
          putImageData: (img: { data: Uint8ClampedArray }) => { this.pixels = new Uint8ClampedArray(img.data); },
          getImageData: (_x: number, _y: number, w: number, h: number) => new ImageData(this.pixels ?? new Uint8ClampedArray(w * h * 4), w, h),
          drawImage: (img: { data?: Uint8Array | Uint8ClampedArray; width: number; height: number }) => {
            if (img.data) this.pixels = new Uint8ClampedArray(img.data);
          },
        };
      }
      async convertToBlob(): Promise<Blob> {
        const rgba = this.pixels ?? new Uint8ClampedArray(this.width * this.height * 4);
        return new Blob([new Uint8Array(encodeRgbaPng(this.width, this.height, rgba))], { type: 'image/png' });
      }
    }
    Object.defineProperty(globalThis, 'OffscreenCanvas', { value: NodeOffscreenCanvas, configurable: true, writable: true });
  }
  // Allow Three's GLTFLoader to parse embedded PNG textures in headless Node without a DOM.
  if (typeof globalThis.document === 'undefined') {
    if (typeof globalThis.self === 'undefined') {
      Object.defineProperty(globalThis, 'self', { value: globalThis, configurable: true, writable: true });
    }
    if (typeof globalThis.createImageBitmap === 'undefined') {
      Object.defineProperty(globalThis, 'createImageBitmap', {
        value: async () => ({ width: 1, height: 1, close: () => {} }),
        configurable: true, writable: true,
      });
    }
  }
}
