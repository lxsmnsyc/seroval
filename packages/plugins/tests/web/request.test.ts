import { crossSerializeAsync } from 'seroval';
import { assert, describe, expect, it, onTestFinished } from 'vitest';
import RequestPlugin from '../../web/request';
import { evaluateCross, streamCross } from '../utils/cross';

// The property tests run where `Request.body` exists. These are the tests for
// Firefox, which has no such getter.

const EXAMPLE_URL = 'http://localhost:3000';
const EXAMPLE_BODY = 'Hello World!';

// Hides `Request.body` the way Firefox does, which has no such getter. It
// patches the prototype so that `clone()` copies lack the getter too. Returns
// a function that restores the getter, which also runs when the test ends.
function hideRequestBody(): () => void {
  const descriptor = Object.getOwnPropertyDescriptor(Request.prototype, 'body');
  Object.defineProperty(Request.prototype, 'body', {
    configurable: true,
    get() {
      return undefined;
    },
  });
  function restoreRequestBody(): void {
    if (descriptor) {
      Object.defineProperty(Request.prototype, 'body', descriptor);
    }
  }
  onTestFinished(restoreRequestBody);
  return restoreRequestBody;
}

describe('Request without the body getter', () => {
  it('crossSerializeAsync keeps the body', async () => {
    const restoreRequestBody = hideRequestBody();
    const example = new Request(EXAMPLE_URL, {
      method: 'POST',
      body: EXAMPLE_BODY,
    });
    const result = await crossSerializeAsync(example, {
      plugins: [RequestPlugin],
    });
    restoreRequestBody();
    const back = evaluateCross<typeof example>(result);
    expect(back).toBeInstanceOf(Request);
    expect(await back.text()).toBe(EXAMPLE_BODY);
  });

  it('crossSerializeAsync sends a GET request without a body', async () => {
    const restoreRequestBody = hideRequestBody();
    const example = new Request(EXAMPLE_URL);
    const result = await crossSerializeAsync(example, {
      plugins: [RequestPlugin],
    });
    restoreRequestBody();
    const back = evaluateCross<typeof example>(result);
    expect(back).toBeInstanceOf(Request);
    expect(back.body).toBe(null);
  });

  it('crossSerializeStream keeps the body', async () => {
    const restoreRequestBody = hideRequestBody();
    const example = new Request(EXAMPLE_URL, {
      method: 'POST',
      body: EXAMPLE_BODY,
    });
    const back = await streamCross<typeof example>(example, {
      plugins: [RequestPlugin],
    });
    restoreRequestBody();
    assert(back instanceof Request);
    expect(await back.text()).toBe(EXAMPLE_BODY);
    expect(back.url).toBe(example.url);
    expect(back.method).toBe(example.method);
  });
});
