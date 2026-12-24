import { SerovalNodeType } from '../constants';
import { SerovalDepthLimitError } from '../errors';
import type { SerovalNode, SerovalNodeWithID, SerovalPluginNode } from '../types';

// A node, or a list or record that holds nodes.
type Holder = Record<string | number, unknown>;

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
  pluginNodes: WeakSet<object>;
  depthLimit: number;
  // Greater than 0 while the walk is inside a definition it moved.
  moving: number;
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

// The holders are the lists, records and nodes of the tree, which this module
// builds no other way. A plain index read keeps the walks cheap.
function asHolder(value: object): Holder {
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- See above.
  return value as Holder;
}

function visitList(state: OrderState, list: unknown[], depth: number): void {
  const holder = asHolder(list);
  for (let i = 0; i < list.length; i++) {
    visitSlot(state, holder, i, depth);
  }
}

function visitRecord(state: OrderState, record: NodeRecord, depth: number): void {
  const keys = record.k;
  const values = asHolder(record.v);
  const keyHolder = asHolder(keys);
  for (let i = 0; i < keys.length; i++) {
    // A key is a string, or a node for a well-known symbol.
    if (typeof keys[i] !== 'string') {
      visitSlot(state, keyHolder, i, depth);
    }
    visitSlot(state, values, i, depth);
  }
}

function visitMapEntries(state: OrderState, entries: NodeRecord, depth: number): void {
  const keys = asHolder(entries.k);
  const values = asHolder(entries.v);
  for (let i = 0; i < entries.k.length; i++) {
    visitSlot(state, keys, i, depth);
    visitSlot(state, values, i, depth);
  }
}

function isPlainContainer(value: unknown): value is object {
  if (typeof value !== 'object' || value === null) {
    return false;
  }
  if (Array.isArray(value)) {
    return true;
  }
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function visitPayload(
  state: OrderState,
  container: object,
  depth: number,
  guard: Set<object>,
): void {
  guard.add(container);
  const holder = asHolder(container);
  for (const key of Object.keys(container)) {
    // A getter is user code, so only own data properties are read.
    const descriptor = Object.getOwnPropertyDescriptor(container, key);
    if (!descriptor || !('value' in descriptor)) {
      continue;
    }
    const value: unknown = descriptor.value;
    if (typeof value !== 'object' || value === null) {
      continue;
    }
    if (state.pluginNodes.has(value)) {
      visitSlot(state, holder, key, depth);
    } else if (isPlainContainer(value) && !guard.has(value)) {
      visitPayload(state, value, depth, guard);
    }
  }
}

/**
 * The nodes of a plugin payload are the ones the plugin got back from its
 * parse context, found by identity: the payload itself, or a value in it. The
 * walk goes through plain objects and arrays, reads no getter, and meets the
 * nodes in key order. Anything else in the payload is plugin data, even when
 * it looks like a node. Two limits: a plugin that copies a node, such as
 * `{ ...node }`, hides it from the walk; and a plugin whose `serialize` writes
 * its fields in another order than the key order can still meet a reference
 * first.
 */
function visitPlugin(state: OrderState, node: SerovalPluginNode, depth: number): void {
  const info: unknown = node.s;
  if (typeof info !== 'object' || info === null) {
    return;
  }
  if (state.pluginNodes.has(info)) {
    visitSlot(state, asHolder(node), 's', depth);
  } else if (isPlainContainer(info)) {
    visitPayload(state, info, depth, new Set());
  }
}

/**
 * Visits the children of a node in the order the serializer writes them, which
 * is also the order the deserializer reads them. A child the deserializer
 * never reads, such as a constructor reference, counts at its parent's depth.
 */
function visitChildren(state: OrderState, node: SerovalNode, depth: number): void {
  const next = depth + 1;
  switch (node.t) {
    case SerovalNodeType.Set:
    case SerovalNodeType.Sequence:
    case SerovalNodeType.IteratorFactoryInstance:
    case SerovalNodeType.AsyncIteratorFactoryInstance:
    case SerovalNodeType.AsyncIteratorFactory:
      visitList(state, node.a, next);
      break;
    case SerovalNodeType.Object:
    case SerovalNodeType.NullConstructor:
      visitRecord(state, node.p, next);
      break;
    case SerovalNodeType.Array:
    case SerovalNodeType.Error:
    case SerovalNodeType.AggregateError:
      // An array's items come before its properties.
      if (node.t === SerovalNodeType.Array) {
        visitList(state, node.a, next);
      }
      if (node.p) {
        visitRecord(state, node.p, next);
      }
      break;
    case SerovalNodeType.Map:
      // The sentinel comes first: an outer Map declares it for the Maps inside.
      visitSlot(state, asHolder(node), 'f', depth);
      visitMapEntries(state, node.e, next);
      break;
    case SerovalNodeType.StreamConstructor:
      visitSlot(state, asHolder(node), 'f', depth);
      visitList(state, node.a, next);
      break;
    case SerovalNodeType.ArrayBuffer:
      visitSlot(state, asHolder(node), 'f', depth);
      break;
    case SerovalNodeType.Plugin:
      visitPlugin(state, node, next);
      break;
    case SerovalNodeType.Promise:
    case SerovalNodeType.Boxed:
    case SerovalNodeType.TypedArray:
    case SerovalNodeType.BigIntTypedArray:
    case SerovalNodeType.DataView:
    case SerovalNodeType.StreamNext:
    case SerovalNodeType.StreamThrow:
    case SerovalNodeType.StreamReturn:
    case SerovalNodeType.IteratorFactory:
      visitSlot(state, asHolder(node), 'f', next);
      break;
    default:
      break;
  }
}

function visitSlot(state: OrderState, holder: Holder, key: string | number, depth: number): void {
  const current = holder[key];
  if (!isNode(current)) {
    return;
  }
  let node: SerovalNode = current;
  let moved = false;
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
    const definition = slot.holder[slot.key];
    slot.holder[slot.key] = node;
    holder[key] = definition;
    if (!isNode(definition)) {
      return;
    }
    node = definition;
    moved = true;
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
  if (moved) {
    state.moving++;
  }
  // The deserializer rejects a tree this deep, so a definition moved below
  // that depth is rejected here instead of decoding to `undefined`.
  if (state.moving > 0 && depth > state.depthLimit) {
    throw new SerovalDepthLimitError(state.depthLimit);
  }
  // This and its helpers use about three frames per level of the tree. The
  // parser limits the depth, and a moved definition is checked above.
  visitChildren(state, node, depth);
  if (moved) {
    state.moving--;
  }
}

/**
 * Makes the first place in output order that uses a shared value the one that
 * defines it. Two overlapping parses, such as two stream events, can hand the
 * definition to a later place and a reference to an earlier one. The
 * serializers and the deserializers read the tree in order, so they would meet
 * the reference before the value. This swaps the definition with the first
 * reference to its id. The definition brings its subtree along. A reference
 * inside that subtree to a value not yet defined moves that definition too.
 *
 * A moved definition sits deeper than before. When that passes `depthLimit`,
 * the deserializers reject the tree, so this throws `SerovalDepthLimitError`.
 */
export default function orderNodes(
  root: SerovalNode,
  pluginNodes: WeakSet<object>,
  depthLimit: number,
): void {
  const state: OrderState = {
    indexing: true,
    seen: new Set(),
    defs: new Map(),
    pluginNodes,
    depthLimit,
    moving: 0,
  };
  const holder: Holder = { root };
  visitSlot(state, holder, 'root', 0);
  state.indexing = false;
  visitSlot(state, holder, 'root', 0);
}
