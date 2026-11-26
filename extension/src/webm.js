// WebM fix-up for SABR downloads. YouTube's WebM init segment carries the `Cues` index of the whole
// file; a clip holds only some of its clusters, so ffmpeg's seek would follow cue offsets past the end
// of the data and find nothing. Overwriting Cues with a Void element of the same length keeps every
// other offset intact and makes ffmpeg read the clusters as they are.

const ID_SEGMENT = 0x18538067;
const ID_CUES = 0x1c53bb6b;
const ID_CLUSTER = 0x1f43b675;
const ID_VOID = 0xec;

function readVint(bytes, pos, keepMarker) {
  let length = 1;
  let mask = 0x80;
  while (length <= 8 && !(bytes[pos] & mask)) {
    length += 1;
    mask >>= 1;
  }
  if (length > 8) throw new Error("Malformed EBML variable-length integer.");
  let value = keepMarker ? bytes[pos] : bytes[pos] & (mask - 1);
  let allOnes = (bytes[pos] & (mask - 1)) === mask - 1;
  for (let i = 1; i < length; i += 1) {
    value = value * 256 + bytes[pos + i];
    if (bytes[pos + i] !== 0xff) allOnes = false;
  }
  return { value, length, unknown: !keepMarker && allOnes };
}

/** Replace the Cues element in front of the first Cluster with a Void element, in place. Returns `bytes`. */
export function voidCues(bytes) {
  let pos = 0;
  while (pos < bytes.length) {
    const id = readVint(bytes, pos, true);
    const size = readVint(bytes, pos + id.length, false);
    const dataStart = pos + id.length + size.length;
    if (id.value !== ID_SEGMENT) {
      pos = dataStart + size.value;
      continue;
    }
    // Walk the Segment's children up to the first Cluster (Cues sit in front of it, if anywhere).
    let child = dataStart;
    while (child < bytes.length) {
      const childId = readVint(bytes, child, true);
      if (childId.value === ID_CLUSTER) return bytes;
      const childSize = readVint(bytes, child + childId.length, false);
      if (childSize.unknown) return bytes;
      const end = child + childId.length + childSize.length + childSize.value;
      if (childId.value === ID_CUES) {
        const total = end - child; // Void: 1-byte ID + 8-byte size + payload
        if (total < 9) return bytes;
        bytes[child] = ID_VOID;
        bytes[child + 1] = 0x01;
        let rest = total - 9;
        for (let i = 8; i >= 2; i -= 1) {
          bytes[child + i] = rest % 256;
          rest = Math.floor(rest / 256);
        }
        return bytes;
      }
      child = end;
    }
    return bytes;
  }
  return bytes;
}
