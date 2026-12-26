import { describe, expect, it } from 'vitest';
import { BlobPlugin, FilePlugin } from '../../../web';

// Both plugins wait for the contents after their fields were checked. They
// must use the fields as they were checked, whatever happens to the payload.
describe('fields read before the contents arrive', () => {
  it('builds a File from the name and options it was given', async () => {
    const options = { type: 'text/plain', lastModified: 1 };
    const data = { name: 'a.txt', options, buffer: Promise.resolve(new ArrayBuffer(1)) };
    const result = FilePlugin.binary.deserialize(data);
    data.name = 'b.txt';
    options.type = 'text/html';
    options.lastModified = 2;
    const file = await result;
    expect([file.name, file.type, file.lastModified]).toEqual(['a.txt', 'text/plain', 1]);
  });

  it('builds a Blob from the type it was given', async () => {
    const data = { type: 'text/plain', bytes: Promise.resolve(new ArrayBuffer(1)) };
    const result = BlobPlugin.binary.deserialize(data);
    data.type = 'text/html';
    expect((await result).type).toBe('text/plain');
  });
});
