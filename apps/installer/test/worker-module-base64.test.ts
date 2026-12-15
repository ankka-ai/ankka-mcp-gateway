import { execFileSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';

import { bytesToBase64, decodeWorkerModuleBase64 } from '../src/worker-module-base64';

const MAXIMUM = 8 * 1024 * 1024;

describe('canonical Worker module base64', () => {
  it.each([
    ['YQ==', [97]],
    ['YWI=', [97, 98]],
    ['YWJj', [97, 98, 99]],
    ['+/8=', [251, 255]],
  ])('uses canonical padding and alphabet: %s', (value, bytes) => {
    expect(bytesToBase64(new Uint8Array(bytes))).toBe(value);
    expect(decodeWorkerModuleBase64(value, MAXIMUM)).toEqual(new Uint8Array(bytes));
  });

  it('encodes only the selected bytes across a chunk boundary', () => {
    const binary = '\x00\x01\xfe\xff'.repeat(8193);
    const bytes = Uint8Array.from(`x${binary}y`, (character) => character.charCodeAt(0));
    expect(bytesToBase64(bytes.subarray(1, -1))).toBe(btoa(binary));
  });

  it.each([
    '', 'YQ=', 'Y===', 'YQ==YQ==', 'Y Q==', '-_8=', 'YR==', 'YWJ=',
  ])('rejects malformed or noncanonical content: %j', (value) => {
    expect(decodeWorkerModuleBase64(value, MAXIMUM)).toBeNull();
  });

  it('decodes the maximum module in a process with a 64 MiB JavaScript heap', () => {
    const moduleUrl = new URL('../src/worker-module-base64.ts', import.meta.url).href;
    const script = `
      import { decodeWorkerModuleBase64 } from ${JSON.stringify(moduleUrl)};
      const size = 8 * 1024 * 1024;
      const bytes = decodeWorkerModuleBase64(btoa('a'.repeat(size)), size);
      if (bytes?.length !== size || !bytes.every(byte => byte === 97)) process.exit(1);
    `;
    expect(() => execFileSync(process.execPath, [
      '--max-old-space-size=64', '--experimental-strip-types', '--input-type=module', '-e', script,
    ], { timeout: 30_000, stdio: 'pipe' })).not.toThrow();
  });

  it('rejects byte and encoded length overflow, including within a padded quartet', () => {
    expect(decodeWorkerModuleBase64('YWI=', 1)).toBeNull();
    expect(decodeWorkerModuleBase64('YWJj', 2)).toBeNull();
    expect(decodeWorkerModuleBase64('YWJjYQ==', 3)).toBeNull();
    expect(decodeWorkerModuleBase64(btoa('a'.repeat(MAXIMUM + 1)), MAXIMUM)).toBeNull();
  });

  it('rejects long malformed input and partial-quartet truncation without throwing', () => {
    const value = btoa('a'.repeat(4 * 1024 * 1024));
    for (const malformed of [
      value.slice(0, -1), value.slice(0, -2), value.slice(0, -3),
      `${value.slice(0, -4)}Y===`, `${value.slice(0, -4)}YR==`,
      `${value.slice(0, -4)}Y Q=`, `${value.slice(0, -4)}Y?==`,
      `=${value.slice(1)}`, `${value.slice(0, -4)}éé==`,
    ]) {
      expect(decodeWorkerModuleBase64(malformed, MAXIMUM)).toBeNull();
    }
  });
});
