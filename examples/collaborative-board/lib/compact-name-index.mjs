const EMPTY_SLOT = -1;
const TOMBSTONE_SLOT = -2;

function nextPowerOfTwo(value) {
  let result = 1;
  while (result < value) {
    result <<= 1;
  }
  return result;
}

function fnv1a(bytes) {
  let hash = 0x811c9dc5;
  for (let index = 0; index < bytes.length; index += 1) {
    hash ^= bytes[index];
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}

export class CompactNameIndex {
  constructor(options = {}) {
    const initialCapacity = Math.max(16, Number(options.initialCapacity ?? 1024));
    this.capacity = nextPowerOfTwo(initialCapacity);
    this.maxLoad = Number(options.maxLoad ?? 0.65);
    this.slotNameId = new Int32Array(this.capacity);
    this.slotNameId.fill(EMPTY_SLOT);
    this.nameOffset = new Uint32Array(256);
    this.nameLength = new Uint16Array(256);
    this.nameBytes = Buffer.alloc(1 << 16);
    this.bytesUsed = 0;
    this.nameCount = 0;
    this.liveCount = 0;
    this.tombstoneCount = 0;
  }

  get indexBytes() {
    return (
      this.slotNameId.byteLength +
      this.nameOffset.byteLength +
      this.nameLength.byteLength +
      this.nameBytes.byteLength
    );
  }

  _ensureNameCapacity(nameId) {
    if (nameId < this.nameOffset.length) {
      return;
    }
    const nextCapacity = this.nameOffset.length * 2;
    const offsets = new Uint32Array(nextCapacity);
    offsets.set(this.nameOffset);
    this.nameOffset = offsets;
    const lengths = new Uint16Array(nextCapacity);
    lengths.set(this.nameLength);
    this.nameLength = lengths;
  }

  _ensureByteCapacity(required) {
    if (this.bytesUsed + required <= this.nameBytes.length) {
      return;
    }
    let nextSize = this.nameBytes.length;
    while (nextSize < this.bytesUsed + required) {
      nextSize *= 2;
    }
    const nextBytes = Buffer.alloc(nextSize);
    this.nameBytes.copy(nextBytes, 0, 0, this.bytesUsed);
    this.nameBytes = nextBytes;
  }

  _rehash(nextCapacity) {
    const previousSlots = this.slotNameId;
    const previousCapacity = this.capacity;
    const nextSlots = new Int32Array(nextCapacity);
    nextSlots.fill(EMPTY_SLOT);
    this.slotNameId = nextSlots;
    this.capacity = nextCapacity;
    this.tombstoneCount = 0;
    const mask = nextCapacity - 1;

    for (let slot = 0; slot < previousCapacity; slot += 1) {
      const nameId = previousSlots[slot];
      if (nameId < 0) {
        continue;
      }
      const offset = this.nameOffset[nameId];
      const length = this.nameLength[nameId];
      const bytes = this.nameBytes.subarray(offset, offset + length);
      let target = fnv1a(bytes) & mask;
      while (nextSlots[target] !== EMPTY_SLOT) {
        target = (target + 1) & mask;
      }
      nextSlots[target] = nameId;
    }
  }

  _maybeRehash() {
    const loadLimit = this.capacity * this.maxLoad;
    if (this.liveCount <= loadLimit && this.tombstoneCount <= this.capacity / 4) {
      return;
    }
    const requiredCapacity = Math.max(16, (this.liveCount + 1) / this.maxLoad);
    this._rehash(nextPowerOfTwo(requiredCapacity));
  }

  _find(name, bytes) {
    const hash = fnv1a(bytes);
    const mask = this.capacity - 1;
    let slot = hash & mask;
    let firstTombstone = -1;

    for (let probes = 0; probes < this.capacity; probes += 1) {
      const storedNameId = this.slotNameId[slot];
      if (storedNameId === EMPTY_SLOT) {
        return { slot, nameId: -1, firstTombstone };
      }
      if (storedNameId === TOMBSTONE_SLOT) {
        if (firstTombstone === -1) {
          firstTombstone = slot;
        }
      } else {
        const offset = this.nameOffset[storedNameId];
        const length = this.nameLength[storedNameId];
        if (
          length === bytes.length &&
          this.nameBytes.subarray(offset, offset + length).equals(bytes)
        ) {
          return { slot, nameId: storedNameId, firstTombstone: -1 };
        }
      }
      slot = (slot + 1) & mask;
    }

    throw new Error("CompactNameIndex probe cycle exceeded capacity");
  }

  add(name) {
    const bytes = Buffer.from(String(name), "utf8");
    const found = this._find(name, bytes);
    if (found.nameId >= 0) {
      return found.nameId;
    }

    const targetSlot = found.firstTombstone !== -1 ? found.firstTombstone : found.slot;
    if (found.firstTombstone !== -1) {
      this.tombstoneCount -= 1;
    }

    const nameId = this.nameCount;
    this.nameCount += 1;
    this._ensureNameCapacity(nameId);
    this._ensureByteCapacity(bytes.length);

    const offset = this.bytesUsed;
    bytes.copy(this.nameBytes, offset);
    this.bytesUsed += bytes.length;
    this.nameOffset[nameId] = offset;
    this.nameLength[nameId] = bytes.length;
    this.slotNameId[targetSlot] = nameId;
    this.liveCount += 1;
    this._maybeRehash();
    return nameId;
  }

  get(name) {
    const bytes = Buffer.from(String(name), "utf8");
    return this._find(name, bytes).nameId;
  }

  getName(nameId) {
    const offset = this.nameOffset[nameId];
    const length = this.nameLength[nameId];
    if (length === undefined || length === 0) {
      return "";
    }
    return this.nameBytes.subarray(offset, offset + length).toString("utf8");
  }

  has(name) {
    return this.get(name) >= 0;
  }

  delete(name) {
    const bytes = Buffer.from(String(name), "utf8");
    const found = this._find(name, bytes);
    if (found.nameId < 0) {
      return false;
    }
    this.slotNameId[found.slot] = TOMBSTONE_SLOT;
    this.liveCount -= 1;
    this.tombstoneCount += 1;
    this._maybeRehash();
    return true;
  }

  compact() {
    this._rehash(nextPowerOfTwo(Math.max(16, (this.liveCount + 1) / this.maxLoad)));
  }

  clear() {
    this.capacity = nextPowerOfTwo(16);
    this.maxLoad = this.maxLoad;
    this.slotNameId = new Int32Array(this.capacity);
    this.slotNameId.fill(EMPTY_SLOT);
    this.nameOffset = new Uint32Array(256);
    this.nameLength = new Uint16Array(256);
    this.nameBytes = Buffer.alloc(1 << 16);
    this.bytesUsed = 0;
    this.nameCount = 0;
    this.liveCount = 0;
    this.tombstoneCount = 0;
  }

  stats() {
    return {
      names: this.nameCount,
      liveNames: this.liveCount,
      capacity: this.capacity,
      tombstones: this.tombstoneCount,
      bytesUsed: this.bytesUsed,
      indexBytes: this.indexBytes,
      indexMb: Number((this.indexBytes / (1024 * 1024)).toFixed(3)),
    };
  }
}

export class BoardNameDirectory {
  constructor(options = {}) {
    this.index = new CompactNameIndex(options);
    this.records = new Map();
  }

  register(name, record = {}) {
    const normalizedName = String(name);
    const nameId = this.index.add(normalizedName);
    let entry = this.records.get(nameId);
    if (!entry) {
      entry = { nameId, name: normalizedName, record, referenceCount: 0 };
      this.records.set(nameId, entry);
    }
    entry.referenceCount += 1;
    return entry;
  }

  resolve(name) {
    const nameId = this.index.get(name);
    return nameId >= 0 ? this.records.get(nameId) ?? null : null;
  }

  release(name) {
    const nameId = this.index.get(name);
    if (nameId < 0) {
      return false;
    }
    const entry = this.records.get(nameId);
    if (entry && entry.referenceCount > 1) {
      entry.referenceCount -= 1;
      return true;
    }
    this.index.delete(name);
    this.records.delete(nameId);
    return true;
  }

  compact() {
    this.index.compact();
  }

  clear() {
    this.index.clear();
    this.records.clear();
  }

  stats() {
    return { ...this.index.stats(), records: this.records.size };
  }
}
