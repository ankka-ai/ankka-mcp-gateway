// workerd supports native base64. Node 22 needs the bounded fallbacks.
const byteArray: Uint8ArrayConstructor & { fromBase64?(value: string): Uint8Array } = Uint8Array;
const bytePrototype: Uint8Array & { toBase64?(): string } = Uint8Array.prototype;

export function bytesToBase64(bytes: Uint8Array): string {
  if (bytePrototype.toBase64) return bytePrototype.toBase64.call(bytes);
  let binary = '';
  const chunkSize = 0x8000;
  for (let offset = 0; offset < bytes.byteLength; offset += chunkSize) {
    const chunk = bytes.subarray(offset, Math.min(offset + chunkSize, bytes.byteLength));
    binary += String.fromCharCode(...chunk);
  }
  return btoa(binary);
}

/** Decode bounded, canonical module content without a release-sized regex stack. */
export function decodeWorkerModuleBase64(value: string, maximumByteLength: number): Uint8Array | null {
  if (value.length < 4 || value.length % 4 !== 0 ||
      value.length > 4 * Math.ceil(maximumByteLength / 3)) return null;
  try {
    if (byteArray.fromBase64 && bytePrototype.toBase64) {
      const bytes = byteArray.fromBase64(value);
      // Keep the exact round trip even when the runtime accepts loose input.
      return bytes.length > 0 && bytes.length <= maximumByteLength && bytesToBase64(bytes) === value ? bytes : null;
    }
    const binary = atob(value);
    // atob accepts whitespace and noncanonical pad bits. The linear round trip
    // rejects those forms as well as missing padding before allocating bytes.
    if (binary.length < 1 || binary.length > maximumByteLength || btoa(binary) !== value) return null;
    // String iteration in Uint8Array.from builds a release-sized temporary
    // array. Copy into the final buffer directly to stay within Workers memory.
    const bytes = new Uint8Array(binary.length);
    for (let index = 0; index < binary.length; index += 1) {
      bytes[index] = binary.charCodeAt(index);
    }
    return bytes;
  } catch {
    return null;
  }
}
