// The card URL inside a Messages balloon row's payload_data: a binary plist
// holding an NSKeyedArchiver dictionary with a "URL" entry. Ported from
// cardlib._envelope. The payload comes from whoever sent the message, so the
// reader is bounds-checked and shallow: it looks objects up one at a time
// and never walks the graph, so cycles and deep nesting cost nothing.

export const MAX_PAYLOAD = 4 * 1024 * 1024;
// A card's payload has a few dozen objects. The limits keep the work small
// however the references are arranged (many naming one long string, say).
const MAX_OBJECTS = 10_000;
const MAX_ENTRIES = 1000; // pairs in a dictionary we look into
const MAX_STRING = 64 * 1024; // a card URL is far shorter (card.ts MAX_DECODE_URL)
const MAX_KEY = 64;

/** A reference to another object in the plist, by index. */
type Ref = { ref: number };
/** A keyed-archiver UID: an index into $objects. */
type Uid = { uid: number };
type Value = string | number | boolean | null | Ref[] | Map<string, Ref> | Uid | { pairs: [Ref, Ref][] };

class Plist {
  private readonly b: Buffer;
  private readonly offsetSize: number;
  private readonly refSize: number;
  private readonly count: number;
  private readonly table: number;
  readonly top: number;

  constructor(b: Buffer) {
    if (b.length < 40 || b.length > MAX_PAYLOAD || b.toString("latin1", 0, 6) !== "bplist") throw new Error("not a binary plist");
    const t = b.length - 32;
    this.b = b;
    this.offsetSize = b[t + 6]!;
    this.refSize = b[t + 7]!;
    this.count = Number(b.readBigUInt64BE(t + 8));
    this.top = Number(b.readBigUInt64BE(t + 16));
    this.table = Number(b.readBigUInt64BE(t + 24));
    const sane = (n: number) => n >= 1 && n <= 6;
    if (!sane(this.offsetSize) || !sane(this.refSize) || this.count > MAX_OBJECTS || this.table + this.count * this.offsetSize > t) {
      throw new Error("bad plist trailer");
    }
  }

  private uint(at: number, size: number): number {
    if (size < 1 || size > 6 || at < 0 || at + size > this.b.length) throw new Error("plist read out of bounds");
    return this.b.readUIntBE(at, size);
  }

  private slice(at: number, length: number): Buffer {
    if (at < 0 || length < 0 || at + length > this.b.length) throw new Error("plist read out of bounds");
    return this.b.subarray(at, at + length);
  }

  /** One object, with its children left as references; null if it's a string over `maxString`. */
  object(index: number, maxString = MAX_STRING): Value {
    if (!(index >= 0 && index < this.count)) throw new Error("plist reference out of range");
    const at = this.uint(this.table + index * this.offsetSize, this.offsetSize);
    const marker = this.uint(at, 1);
    const kind = marker >> 4;
    const low = marker & 0x0f;
    if (kind === 0x0) return low === 8 ? false : low === 9 ? true : null;
    if (kind === 0x1) return low <= 2 ? this.uint(at + 1, 2 ** low) : null;
    if (kind === 0x8) return { uid: this.uint(at + 1, low + 1) };

    // Sized kinds: the count is in the marker, or in an int that follows it.
    let length = low;
    let start = at + 1;
    if (low === 0x0f) {
      const size = 2 ** (this.uint(at + 1, 1) & 0x0f);
      length = this.uint(at + 2, size);
      start = at + 2 + size;
    }
    const refs = (from: number, n: number): Ref[] => {
      if (n > MAX_OBJECTS) throw new Error("plist collection too large");
      this.slice(from, n * this.refSize); // bounds first, before allocating
      return Array.from({ length: n }, (_, i) => ({ ref: this.uint(from + i * this.refSize, this.refSize) }));
    };
    if ((kind === 0x5 || kind === 0x6) && length > maxString) return null;
    if (kind === 0x5) return this.slice(start, length).toString("latin1");
    if (kind === 0x6) return Buffer.from(this.slice(start, length * 2)).swap16().toString("utf16le");
    if (kind === 0xa) return refs(start, length);
    if (kind === 0xd) {
      const keys = refs(start, length);
      const values = refs(start + length * this.refSize, length);
      return { pairs: keys.map((k, i) => [k, values[i]!]) };
    }
    return null; // data, dates, reals: nothing we read
  }

  dict(index: number): Map<string, Ref> {
    const v = this.object(index);
    const out = new Map<string, Ref>();
    if (v && typeof v === "object" && "pairs" in v) {
      if (v.pairs.length > MAX_ENTRIES) throw new Error("plist dictionary too large");
      for (const [k, ref] of v.pairs) {
        const key = this.object(k.ref, MAX_KEY);
        if (typeof key === "string") out.set(key, ref);
      }
    }
    return out;
  }
}

const isUid = (v: Value | undefined): v is Uid => typeof v === "object" && v !== null && "uid" in v;

/** The payload's URL, or null when it has none. Throws on a malformed plist. */
export function payloadUrl(payload: Uint8Array): string | null {
  const plist = new Plist(Buffer.from(payload.buffer, payload.byteOffset, payload.byteLength));
  const top = plist.dict(plist.top);
  const objectsRef = top.get("$objects");
  const topRef = top.get("$top");
  if (!objectsRef || !topRef) return null;
  const objects = plist.object(objectsRef.ref);
  if (!Array.isArray(objects)) return null;

  /** Plist index of what a value names: a UID goes through $objects. */
  const follow = (ref: Ref | undefined): number | null => {
    if (!ref) return null;
    const v = plist.object(ref.ref);
    return isUid(v) ? (objects[v.uid]?.ref ?? null) : ref.ref;
  };
  const root = follow(plist.dict(topRef.ref).get("root"));
  if (root === null) return null;
  const archived = plist.dict(root);
  const list = (name: string): Ref[] => {
    const ref = archived.get(name);
    const v = ref ? plist.object(ref.ref) : null;
    return Array.isArray(v) ? v : [];
  };
  const keys = list("NS.keys");
  const values = list("NS.objects");
  for (let i = 0; i < Math.min(keys.length, values.length, MAX_ENTRIES); i++) {
    const key = follow(keys[i]);
    if (key === null || plist.object(key, MAX_KEY) !== "URL") continue;
    const at = follow(values[i]);
    if (at === null) return null;
    const value = plist.object(at);
    if (typeof value === "string") return value;
    // An archived NSURL: its string is under NS.relative.
    const relative = follow(plist.dict(at).get("NS.relative"));
    const url = relative === null ? null : plist.object(relative);
    return typeof url === "string" ? url : null;
  }
  return null;
}
