import { afterAll, beforeAll } from 'vitest';

// A property that settles a value must leave no rejection that nothing handles.
// Call `watchUnhandled` once in a test file, and `expectNoUnhandled` at the end of a run.

let unhandled: unknown[] = [];

function recordUnhandled(reason: unknown): void {
  unhandled.push(reason);
}

export function watchUnhandled(): void {
  beforeAll(() => {
    process.on('unhandledRejection', recordUnhandled);
  });
  afterAll(() => {
    process.off('unhandledRejection', recordUnhandled);
  });
}

export function resetUnhandled(): void {
  unhandled = [];
}

export async function expectNoUnhandled(): Promise<void> {
  // Let rejections that nothing handles reach `unhandledRejection`.
  await new Promise((resolve) => {
    setTimeout(resolve, 0);
  });
  if (unhandled.length > 0) {
    throw new Error(`left an unhandled rejection: ${String(unhandled[0])}`, {
      cause: unhandled[0],
    });
  }
}
