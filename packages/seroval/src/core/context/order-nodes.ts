import { SerovalNodeType } from '../constants';
import type { SerovalNode, SerovalNodeWithID } from '../types';

type Holder = object;

interface DefinitionSlot {
  holder: Holder;
  key: string | number;
}

interface OrderState {
  // The first walk only records where each definition sits.
  indexing: boolean;
  // Ids whose definition the second walk has already passed, in output order.
  seen: Set<number>;
  defs: Map<number, DefinitionSlot>;
}

interface NodeRecord {
  k: unknown[];
  v: unknown[];
}

function isNode(value: unknown): value is SerovalNode {
  return typeof value === 'object' && value !== null && 't' in value && typeof value.t === 'number';
}

/**
 * A node with an id defines that id, except a stream event: its id is the one
 * of the stream it belongs to, which the stream constructor already defined.
 */
function isDefinition(node: SerovalNode): node is SerovalNodeWithID {
  return (
    node.t !== SerovalNodeType.IndexedValue &&
    node.t !== SerovalNodeType.StreamNext &&
    node.t !== SerovalNodeType.StreamThrow &&
    node.t !== SerovalNodeType.StreamReturn &&
    typeof node.i === 'number'
  );
}

function visitList(state: OrderState, list: unknown[]): void {
  for (let i = 0; i < list.length; i++) {
    visitSlot(state, list, i);
  }
}

function visitRecord(state: OrderState, record: NodeRecord): void {
  const keys = record.k;
  const values = record.v;
  for (let i = 0; i < keys.length; i++) {
    // A key is a string, or a node for a well-known symbol.
    if (typeof keys[i] !== 'string') {
      visitSlot(state, keys, i);
    }
    visitSlot(state, values, i);
  }
}

function visitMapEntries(state: OrderState, entries: NodeRecord): void {
  const keys = entries.k;
  const values = entries.v;
  for (let i = 0; i < keys.length; i++) {
    visitSlot(state, keys, i);
    visitSlot(state, values, i);
  }
}

/**
 * Visits the children of a node in the order the serializer writes them, which
 * is also the order the deserializer reads them.
 */
function visitChildren(state: OrderState, node: SerovalNode): void {
  switch (node.t) {
    case SerovalNodeType.Array:
    case SerovalNodeType.Set:
    case SerovalNodeType.Sequence:
    case SerovalNodeType.IteratorFactoryInstance:
    case SerovalNodeType.AsyncIteratorFactoryInstance:
    case SerovalNodeType.AsyncIteratorFactory:
      visitList(state, node.a);
      break;
    case SerovalNodeType.Object:
    case SerovalNodeType.NullConstructor:
      visitRecord(state, node.p);
      break;
    case SerovalNodeType.Error:
    case SerovalNodeType.AggregateError:
      if (node.p) {
        visitRecord(state, node.p);
      }
      break;
    case SerovalNodeType.Map:
      // The sentinel comes first: an outer Map declares it for the Maps inside.
      visitSlot(state, node, 'f');
      visitMapEntries(state, node.e);
      break;
    case SerovalNodeType.StreamConstructor:
      visitSlot(state, node, 'f');
      visitList(state, node.a);
      break;
    case SerovalNodeType.Plugin:
      for (const key of Object.keys(node.s)) {
        visitSlot(state, node.s, key);
      }
      break;
    case SerovalNodeType.Promise:
    case SerovalNodeType.Boxed:
    case SerovalNodeType.ArrayBuffer:
    case SerovalNodeType.TypedArray:
    case SerovalNodeType.BigIntTypedArray:
    case SerovalNodeType.DataView:
    case SerovalNodeType.StreamNext:
    case SerovalNodeType.StreamThrow:
    case SerovalNodeType.StreamReturn:
    case SerovalNodeType.IteratorFactory:
      visitSlot(state, node, 'f');
      break;
    default:
      break;
  }
}

function visitSlot(state: OrderState, holder: Holder, key: string | number): void {
  const current: unknown = Reflect.get(holder, key);
  if (!isNode(current)) {
    return;
  }
  let node: SerovalNode = current;
  if (node.t === SerovalNodeType.IndexedValue) {
    if (state.indexing || state.seen.has(node.i)) {
      return;
    }
    const slot = state.defs.get(node.i);
    if (!slot) {
      // Defined outside this tree.
      return;
    }
    state.defs.delete(node.i);
    // The reference comes first in output order, so it takes the definition
    // and the definition's old place holds the reference.
    const moved: unknown = Reflect.get(slot.holder, slot.key);
    Reflect.set(slot.holder, slot.key, node);
    Reflect.set(holder, key, moved);
    if (!isNode(moved)) {
      return;
    }
    node = moved;
  }
  if (isDefinition(node)) {
    if (state.indexing) {
      if (!state.defs.has(node.i)) {
        state.defs.set(node.i, { holder, key });
      }
    } else {
      state.seen.add(node.i);
    }
  }
  visitChildren(state, node);
}

/**
 * Makes the first place in output order that uses a shared value the one that
 * defines it. Two overlapping parses, such as two stream events, can hand the
 * definition to a later place and a reference to an earlier one. The
 * serializers and the deserializers read the tree in order, so they would meet
 * the reference before the value. This swaps the definition with the first
 * reference to its id. The definition brings its subtree along. A reference
 * inside that subtree to a value not yet defined moves that definition too.
 */
export default function orderNodes(root: SerovalNode): void {
  const state: OrderState = { indexing: true, seen: new Set(), defs: new Map() };
  const holder: Holder = { root };
  visitSlot(state, holder, 'root');
  state.indexing = false;
  visitSlot(state, holder, 'root');
}
