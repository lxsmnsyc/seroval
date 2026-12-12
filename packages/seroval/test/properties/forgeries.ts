// oxlint-disable no-unsafe-type-assertion -- The forgery edits untyped JSON nodes on purpose.
import fc from 'fast-check';
import { SerovalNodeType } from '../../src/core/constants';

type JSONNode = Record<string, unknown>;

/**
 * Settles a promise with an object that is still being built, then gives that
 * object a new key after the promise. Under `then`, with a registered function
 * as the value, the object becomes a thenable once the promise has passed
 * every check. Random mutations reach this shape too rarely, so it is built
 * directly.
 */
export interface SettlementForgery {
  // Which promise node, and which object around it, as indexes taken modulo
  // the number found.
  promise: number;
  owner: number;
  key: string;
  reference: string;
}

export function createSettlementForgeryArb(
  referenceIds: Iterable<string>,
): fc.Arbitrary<SettlementForgery> {
  return fc.record({
    promise: fc.nat(),
    owner: fc.nat(),
    key: fc.oneof({ weight: 3, arbitrary: fc.constant('then') }, fc.string({ maxLength: 3 })),
    reference: fc.constantFrom(...referenceIds),
  });
}

interface Found {
  node: JSONNode;
  // The objects around the node that carry a property record.
  owners: JSONNode[];
}

function isNode(value: unknown): value is JSONNode {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function hasRecord(node: JSONNode): boolean {
  const record = node.p;
  return isNode(record) && Array.isArray(record.k) && Array.isArray(record.v);
}

function isPromiseNode(node: JSONNode): boolean {
  return (
    (node.t === SerovalNodeType.Promise && 'f' in node) ||
    ((node.t === SerovalNodeType.PromiseSuccess || node.t === SerovalNodeType.PromiseFailure) &&
      Array.isArray(node.a))
  );
}

function findPromises(value: unknown, owners: JSONNode[], found: Found[], seen: Set<object>): void {
  if (typeof value !== 'object' || value === null || seen.has(value)) {
    return;
  }
  seen.add(value);
  if (Array.isArray(value)) {
    for (const item of value) {
      findPromises(item, owners, found, seen);
    }
    return;
  }
  const node = value as JSONNode;
  if (isPromiseNode(node) && owners.length > 0) {
    found.push({ node, owners });
  }
  const inner = hasRecord(node) && typeof node.i === 'number' ? [...owners, node] : owners;
  for (const key of Object.keys(node)) {
    findPromises(node[key], inner, found, seen);
  }
}

function findLargestId(value: unknown, seen: Set<object>): number {
  if (typeof value !== 'object' || value === null || seen.has(value)) {
    return -1;
  }
  seen.add(value);
  let largest =
    !Array.isArray(value) && typeof (value as JSONNode).i === 'number'
      ? ((value as JSONNode).i as number)
      : -1;
  for (const item of Object.values(value)) {
    largest = Math.max(largest, findLargestId(item, seen));
  }
  return largest;
}

/**
 * Applies the forgery to `root`, a tree from `toJSON` (pass its `t` as
 * `tree` and its `m` as `marked`) or a node from `toCrossJSON`. Returns false
 * when the tree has no promise inside an object.
 */
export function forgeSettlement(
  tree: unknown,
  forgery: SettlementForgery,
  marked?: number[],
): boolean {
  const found: Found[] = [];
  findPromises(tree, [], found, new Set());
  if (found.length === 0) {
    return false;
  }
  const { node, owners } = found[forgery.promise % found.length];
  const owner = owners[forgery.owner % owners.length];
  const ownerId = owner.i as number;
  const settled = { t: SerovalNodeType.IndexedValue, i: ownerId };
  if (node.t === SerovalNodeType.Promise) {
    node.f = settled;
  } else {
    (node.a as unknown[])[1] = settled;
  }
  const record = owner.p as { k: unknown[]; v: unknown[] };
  record.k.push(forgery.key);
  record.v.push({
    t: SerovalNodeType.Reference,
    i: findLargestId(tree, new Set()) + 1,
    s: forgery.reference,
  });
  // `fromJSON` stores only the ids that the payload marks as shared.
  if (marked && !marked.includes(ownerId)) {
    marked.push(ownerId);
  }
  return true;
}
