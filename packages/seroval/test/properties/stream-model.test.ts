// oxlint-disable class-methods-use-this -- fast-check calls the methods of each command.
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { type Stream, createStream } from '../../src';
import { FUZZ_PARAMETERS } from './arbitraries';

// A model test of `createStream`. The documented contract: a stream keeps
// every event it receives, a listener first gets the events sent so far and
// then new ones, `on` returns a function that removes the listener, and a
// stream ends after `throw` or `return`, after which later calls do nothing.
// The model is an array of events and an ended flag. Each listener must have
// received exactly the model's events for the span it was subscribed.

// Two behaviors of `createStream` are not in the model, because the docs do not
// describe them and a fix is in a separate PR (`fix/stream-listener-dispatch`).
// That PR adds them to the model:
// - a listener that throws on `return` or `throw` leaves the stream open, so
//   a later `next` is still accepted and the other listeners get no end;
// - a listener added from inside a `next` callback gets that value twice.

interface StreamEvent {
  type: 'next' | 'throw' | 'return';
  value: number;
}

interface ModelListener {
  // What the listener must have received so far.
  received: StreamEvent[];
  // Whether a later event still reaches it.
  active: boolean;
}

interface Model {
  events: StreamEvent[];
  ended: boolean;
  listeners: ModelListener[];
}

interface Real {
  stream: Stream<number>;
  logs: StreamEvent[][];
  offs: (() => void)[];
}

type StreamCommand = fc.Command<Model, Real>;

function send(model: Model, event: StreamEvent): void {
  if (model.ended) {
    return;
  }
  model.events.push(event);
  for (const listener of model.listeners) {
    if (listener.active) {
      listener.received.push(event);
    }
  }
  if (event.type !== 'next') {
    model.ended = true;
    for (const listener of model.listeners) {
      listener.active = false;
    }
  }
}

function checkListeners(model: Model, real: Real): void {
  expect(real.logs).toHaveLength(model.listeners.length);
  for (let i = 0; i < model.listeners.length; i++) {
    expect(real.logs[i], `listener ${i}`).toEqual(model.listeners[i].received);
  }
}

class Send implements StreamCommand {
  constructor(private readonly event: StreamEvent) {}

  check(): boolean {
    return true;
  }

  run(model: Model, real: Real): void {
    send(model, this.event);
    real.stream[this.event.type](this.event.value);
    checkListeners(model, real);
  }

  toString(): string {
    return `${this.event.type}(${this.event.value})`;
  }
}

class Subscribe implements StreamCommand {
  check(): boolean {
    return true;
  }

  run(model: Model, real: Real): void {
    const log: StreamEvent[] = [];
    real.logs.push(log);
    real.offs.push(
      real.stream.on({
        next(value) {
          log.push({ type: 'next', value });
        },
        throw(value) {
          log.push({ type: 'throw', value: Number(value) });
        },
        return(value) {
          log.push({ type: 'return', value });
        },
      }),
    );
    // A late listener replays every event, with the end last.
    model.listeners.push({ received: model.events.slice(), active: !model.ended });
    checkListeners(model, real);
  }

  toString(): string {
    return 'on()';
  }
}

class Unsubscribe implements StreamCommand {
  constructor(private readonly pick: number) {}

  check(model: Model): boolean {
    return model.listeners.length > 0;
  }

  run(model: Model, real: Real): void {
    const index = this.pick % model.listeners.length;
    // Calling it again, or after the end, does nothing.
    model.listeners[index].active = false;
    real.offs[index]();
    checkListeners(model, real);
  }

  toString(): string {
    return `off(${this.pick})`;
  }
}

const eventArb = fc
  .tuple(
    fc.constantFrom('next', 'next', 'next', 'throw', 'return'),
    fc.integer({ min: 0, max: 99 }),
  )
  .map(([type, value]) => new Send({ type, value }));

const commandsArb = fc.commands(
  [
    eventArb,
    fc.constant(new Subscribe()),
    fc.constant(new Subscribe()),
    fc.nat(20).map((pick) => new Unsubscribe(pick)),
  ],
  { maxCommands: 40 },
);

describe('stream model', () => {
  it('delivers each listener the events the model says', () => {
    fc.assert(
      fc.property(commandsArb, (commands) => {
        fc.modelRun(
          () => ({
            model: { events: [], ended: false, listeners: [] },
            real: { stream: createStream<number>(), logs: [], offs: [] },
          }),
          commands,
        );
      }),
      FUZZ_PARAMETERS,
    );
  });
});
