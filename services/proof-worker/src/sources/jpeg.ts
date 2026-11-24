/**
 * Splits a byte stream of back-to-back JPEGs (ffmpeg `-f image2pipe -c:v mjpeg`) into whole images,
 * byte for byte. It walks the marker segments instead of searching for FFD9, so an FFD9 inside a
 * segment payload (for example an EXIF thumbnail) never cuts an image short.
 */
export class JpegSplitter {
  private buf: Buffer = Buffer.alloc(0);
  /** Bytes before the first SOI are dropped (and counted) so a bad prefix cannot stall the parser. */
  dropped = 0;

  constructor(private readonly maxImageBytes = 16 * 1024 * 1024) {}

  push(chunk: Uint8Array): Uint8Array[] {
    this.buf = this.buf.length ? Buffer.concat([this.buf, chunk]) : Buffer.from(chunk);
    const out: Uint8Array[] = [];
    for (;;) {
      const soi = this.findSoi();
      if (soi < 0) {
        // Keep a trailing 0xFF in case it starts the next SOI.
        const keep = this.buf.length && this.buf[this.buf.length - 1] === 0xff ? 1 : 0;
        this.dropped += this.buf.length - keep;
        this.buf = this.buf.subarray(this.buf.length - keep);
        return out;
      }
      if (soi > 0) {
        this.dropped += soi;
        this.buf = this.buf.subarray(soi);
      }
      const end = this.imageEnd();
      if (end === -1) {
        if (this.buf.length > this.maxImageBytes) throw new Error("JPEG larger than the limit or corrupt stream");
        return out;
      }
      if (end === -2) {
        // Not a parsable image: skip this SOI and search again.
        this.dropped += 2;
        this.buf = this.buf.subarray(2);
        continue;
      }
      // Copy so the image owns its bytes (the buffer is reused for the next push).
      out.push(new Uint8Array(this.buf.subarray(0, end)));
      this.buf = this.buf.subarray(end);
    }
  }

  private findSoi(): number {
    for (let i = 0; i + 1 < this.buf.length; i++) if (this.buf[i] === 0xff && this.buf[i + 1] === 0xd8) return i;
    return -1;
  }

  /** Offset just past EOI, -1 if more bytes are needed, -2 if the data is not a JPEG. */
  private imageEnd(): number {
    const b = this.buf;
    let p = 2;
    let inScan = false;
    while (p < b.length) {
      if (!inScan) {
        if (p + 1 >= b.length) return -1;
        if (b[p] !== 0xff) return -2;
        const m = b[p + 1]!;
        if (m === 0xff) {
          p += 1; // fill byte
          continue;
        }
        if (m === 0xd9) return p + 2;
        if (m === 0x01 || (m >= 0xd0 && m <= 0xd7)) {
          p += 2; // standalone markers
          continue;
        }
        if (p + 3 >= b.length) return -1;
        const len = b.readUInt16BE(p + 2);
        if (len < 2) return -2;
        p += 2 + len;
        if (m === 0xda) inScan = true; // SOS: entropy-coded data follows
        continue;
      }
      // Entropy-coded data: 0xFF00 is a stuffed byte, 0xFFD0-D7 are restart markers.
      if (b[p] !== 0xff) {
        p++;
        continue;
      }
      if (p + 1 >= b.length) return -1;
      const m = b[p + 1]!;
      if (m === 0x00 || (m >= 0xd0 && m <= 0xd7) || m === 0xff) {
        p += m === 0xff ? 1 : 2;
        continue;
      }
      inScan = false; // a real marker (EOI, or another SOS in a progressive JPEG)
    }
    return -1;
  }
}
