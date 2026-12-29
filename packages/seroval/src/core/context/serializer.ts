import { FeatureFlag } from '../compat';
import {
  BIG_INT_TYPED_ARRAY_CONSTRUCTOR_STRING,
  CONSTANT_STRING,
  ERROR_CONSTRUCTOR_STRING,
  NIL,
  SYMBOL_STRING,
  SerovalNodeType,
  SerovalObjectFlags,
  TEMPORAL_TYPE_NAME,
  TYPED_ARRAY_CONSTRUCTOR_STRING,
} from '../constants';
import {
  SERIALIZED_ASYNC_ITERATOR_CONSTRUCTOR,
  SERIALIZED_ITERATOR_CONSTRUCTOR,
} from '../constructors';
import {
  SerovalMissingPluginError,
  SerovalSerializationError,
  SerovalUnsupportedNodeError,
} from '../errors';
import { createEffectfulFunction, createFunction } from '../function-string';
import { GLOBAL_CONTEXT_REFERENCES, REFERENCES_KEY } from '../keys';
import type { PluginAccessOptions } from '../plugin';
import { SerovalMode } from '../plugin';
import { SPECIAL_REF_STRING } from '../special-reference';
import { deserializeString, serializeString } from '../string';
import type {
  SerovalAggregateErrorNode,
  SerovalArrayBufferNode,
  SerovalArrayNode,
  SerovalAsyncIteratorFactoryInstanceNode,
  SerovalAsyncIteratorFactoryNode,
  SerovalBigIntTypedArrayNode,
  SerovalBoxedNode,
  SerovalDataViewNode,
  SerovalDateNode,
  SerovalErrorNode,
  SerovalIndexedValueNode,
  SerovalIteratorFactoryInstanceNode,
  SerovalIteratorFactoryNode,
  SerovalMapNode,
  SerovalNode,
  SerovalNodeWithID,
  SerovalNullConstructorNode,
  SerovalObjectNode,
  SerovalObjectRecordKey,
  SerovalObjectRecordNode,
  SerovalPluginNode,
  SerovalPromiseConstructorNode,
  SerovalPromiseNode,
  SerovalPromiseRejectNode,
  SerovalPromiseResolveNode,
  SerovalReferenceNode,
  SerovalRegExpNode,
  SerovalSequenceNode,
  SerovalSetNode,
  SerovalStreamConstructorNode,
  SerovalStreamNextNode,
  SerovalStreamReturnNode,
  SerovalStreamThrowNode,
  SerovalTemporalNode,
  SerovalTypedArrayNode,
} from '../types';
import getIdentifier from '../utils/get-identifier';
import { isValidIdentifier } from '../utils/is-valid-identifier';

const enum AssignmentType {
  Index = 0,
  Add = 1,
  Set = 2,
  Delete = 3,
  Define = 4,
  Call = 5,
}

interface IndexAssignment {
  t: AssignmentType.Index;
  s: string;
  k: undefined;
  v: string;
}

interface SetAssignment {
  t: AssignmentType.Set;
  s: string;
  k: string;
  v: string;
}

interface AddAssignment {
  t: AssignmentType.Add;
  s: string;
  k: undefined;
  v: string;
}

interface DeleteAssignment {
  t: AssignmentType.Delete;
  s: string;
  k: string;
  v: undefined;
}

// Defines an own `__proto__` data property (see `createObjectAssign`).
// `k` holds the serialized value; `v` is unused so this never participates
// in the value-based chaining done by `resolveAssignments`.
interface DefineAssignment {
  t: AssignmentType.Define;
  s: string;
  k: string;
  v: undefined;
}

// Calls a stream method once the value it passes is built. `k` is the method.
interface CallAssignment {
  t: AssignmentType.Call;
  s: string;
  k: string;
  v: string;
}

// Array of assignments to be done (used for recursion)
type Assignment =
  | IndexAssignment
  | AddAssignment
  | SetAssignment
  | DeleteAssignment
  | DefineAssignment
  | CallAssignment;

const enum KeyKind {
  // Needs a quoted string: `"a-b":` and `["a-b"]`
  Quoted = 0,
  // A valid identifier: `foo:` and `.foo`
  Identifier = 1,
  // A canonical non-negative number: `0:` and `[0]`
  Numeric = 2,
}

export interface FlaggedObject {
  type: SerovalObjectFlags;
  value: string;
}

// oxlint-disable-next-line consistent-return -- The switch covers every assignment type.
function getAssignmentExpression(assignment: Assignment): string {
  switch (assignment.t) {
    case AssignmentType.Index:
      return assignment.s + '=' + assignment.v;
    case AssignmentType.Set:
      return assignment.s + '.set(' + assignment.k + ',' + assignment.v + ')';
    case AssignmentType.Add:
      return assignment.s + '.add(' + assignment.v + ')';
    case AssignmentType.Delete:
      return assignment.s + '.delete(' + assignment.k + ')';
    case AssignmentType.Call:
      return assignment.s + '.' + assignment.k + '(' + assignment.v + ')';
    case AssignmentType.Define:
      return (
        'Object.defineProperty(' +
        assignment.s +
        ',"__proto__",{value:' +
        assignment.k +
        ',configurable:!0,enumerable:!0,writable:!0})'
      );
  }
}

const MAX_ASSIGNMENT_CHAIN_LENGTH = 100;

// `chainValues` joins index assignments with the same value text into
// `a=b=value`. That is only right when the value is a reference: an
// expression such as `new Set` would then build one object for both keys.
function resolveAssignments(assignments: Assignment[], chainValues = true): string | undefined {
  if (!assignments.length) {
    return NIL;
  }
  let previous = assignments[0];
  let expression = getAssignmentExpression(previous);
  let result = '';
  let chainLength = 1;
  for (let index = 1, length = assignments.length; index < length; index++) {
    const assignment = assignments[index];
    if (chainLength === MAX_ASSIGNMENT_CHAIN_LENGTH) {
      result += expression + ',';
      expression = getAssignmentExpression(assignment);
      chainLength = 0;
    } else if (
      chainValues &&
      assignment.t === AssignmentType.Index &&
      previous.t === AssignmentType.Index &&
      assignment.v === previous.v
    ) {
      expression = assignment.s + '=' + expression;
    } else if (
      assignment.t === AssignmentType.Set &&
      previous.t === AssignmentType.Set &&
      assignment.s === previous.s
    ) {
      expression += '.set(' + assignment.k + ',' + assignment.v + ')';
    } else if (
      assignment.t === AssignmentType.Add &&
      previous.t === AssignmentType.Add &&
      assignment.s === previous.s
    ) {
      expression += '.add(' + assignment.v + ')';
    } else if (
      assignment.t === AssignmentType.Delete &&
      previous.t === AssignmentType.Set &&
      assignment.s === previous.s
    ) {
      expression += '.delete(' + assignment.k + ')';
    } else {
      result += expression + ',';
      expression = getAssignmentExpression(assignment);
      chainLength = 0;
    }
    chainLength++;
    previous = assignment;
  }
  return result + expression + ',';
}

const NULL_CONSTRUCTOR = 'Object.create(null)';
const SET_CONSTRUCTOR = 'new Set';
const MAP_CONSTRUCTOR = 'new Map';

const PROMISE_RESOLVE = 'Promise.resolve';
const PROMISE_REJECT = 'Promise.reject';

const OBJECT_FLAG_CONSTRUCTOR: Record<SerovalObjectFlags, string | undefined> = {
  [SerovalObjectFlags.Frozen]: 'Object.freeze',
  [SerovalObjectFlags.Sealed]: 'Object.seal',
  [SerovalObjectFlags.NonExtensible]: 'Object.preventExtensions',
  [SerovalObjectFlags.None]: NIL,
};

type SerovalNodeWithProperties =
  | SerovalArrayNode
  | SerovalObjectNode
  | SerovalNullConstructorNode
  | SerovalAggregateErrorNode
  | SerovalErrorNode;

export interface BaseSerializerContextOptions extends PluginAccessOptions {
  features: number;
  markedRefs: number[] | Set<number>;
  // Cross mode only: assign only the references that the output reads.
  assignSharedRefsOnly?: boolean;
}

export interface BaseSerializerContext extends PluginAccessOptions {
  readonly mode: SerovalMode;

  features: number;
  /*
   * To check if an object is synchronously referencing itself
   */
  stack: number[];
  /**
   * Array of object mutations
   */
  flags: FlaggedObject[];
  /**
   * Array of assignments to be done (used for recursion)
   */
  assignments: Assignment[];
  /**
   * Refs that are...referenced
   */
  marked: Set<number>;
  /**
   * Assign every reference, even ones the output never reads. Cross mode
   * does this by default, since a later script may read them.
   */
  assignAll: boolean;
}

export interface CrossContextOptions {
  scopeId?: string;
}

export function createBaseSerializerContext(
  mode: SerovalMode,
  options: BaseSerializerContextOptions,
): BaseSerializerContext {
  return {
    mode,
    plugins: options.plugins,
    features: options.features,
    // A Set passed by a parser is shared, not copied: streaming serializers
    // create one context per emitted node, and copying the whole set each
    // time made every emitted node cost O(references).
    marked: Array.isArray(options.markedRefs) ? new Set(options.markedRefs) : options.markedRefs,
    stack: [],
    flags: [],
    assignments: [],
    assignAll: mode === SerovalMode.Cross && !options.assignSharedRefsOnly,
  };
}

export interface VanillaSerializerState {
  valid: Map<number, number>;
  vars: string[];
  // Indexes into `vars` of the Map sentinels. They are declared at the start
  // of the function body, so they exist before any expression uses them.
  sentinels: Set<number>;
}

function createVanillaSerializerState(): VanillaSerializerState {
  return {
    valid: new Map(),
    vars: [],
    sentinels: new Set(),
  };
}

export interface VanillaSerializerContext {
  mode: SerovalMode.Vanilla;
  base: BaseSerializerContext;
  state: VanillaSerializerState;
}

export type VanillaSerializerContextOptions = BaseSerializerContextOptions;

export function createVanillaSerializerContext(
  options: VanillaSerializerContextOptions,
): VanillaSerializerContext {
  return {
    mode: SerovalMode.Vanilla,
    base: createBaseSerializerContext(SerovalMode.Vanilla, options),
    state: createVanillaSerializerState(),
  };
}

export interface CrossSerializerContext {
  mode: SerovalMode.Cross;
  base: BaseSerializerContext;
  state: CrossContextOptions;
}

export interface CrossSerializerContextOptions
  extends BaseSerializerContextOptions, CrossContextOptions {
  // empty
}

export function createCrossSerializerContext(
  options: CrossSerializerContextOptions,
): CrossSerializerContext {
  return {
    mode: SerovalMode.Cross,
    base: createBaseSerializerContext(SerovalMode.Cross, options),
    state: options,
  };
}

type SerializerContext = VanillaSerializerContext | CrossSerializerContext;

export interface SerializePluginContext {
  serialize(node: SerovalNode): string;
}

/**
 * Creates the reference param (identifier) from the given reference ID
 * Calling this function means the value has been referenced somewhere
 */
function getVanillaRefParam(state: VanillaSerializerState, index: number): string {
  /**
   * Creates a new reference ID from a given reference ID
   * This new reference ID means that the reference itself
   * has been referenced at least once, and is used to generate
   * the variables
   */
  let actualIndex = state.valid.get(index);
  if (actualIndex == null) {
    actualIndex = state.valid.size;
    state.valid.set(index, actualIndex);
  }
  let identifier = state.vars[actualIndex] as string | undefined;
  if (identifier == null) {
    identifier = getIdentifier(actualIndex);
    state.vars[actualIndex] = identifier;
  }
  return identifier;
}

function getCrossRefParam(id: number): string {
  return GLOBAL_CONTEXT_REFERENCES + '[' + id + ']';
}

/**
 * Converts the ID of a reference into a identifier string
 * that is used to refer to the object instance in the
 * generated script.
 */
function getRefParam(ctx: SerializerContext, id: number): string {
  return ctx.mode === SerovalMode.Vanilla
    ? getVanillaRefParam(ctx.state, id)
    : getCrossRefParam(id);
}

function markSerializerRef(ctx: BaseSerializerContext, id: number): void {
  ctx.marked.add(id);
}

function isSerializerRefMarked(ctx: BaseSerializerContext, id: number): boolean {
  return ctx.marked.has(id);
}

function pushObjectFlag(ctx: SerializerContext, flag: SerovalObjectFlags, id: number): void {
  if (flag !== SerovalObjectFlags.None) {
    markSerializerRef(ctx.base, id);
    ctx.base.flags.push({
      type: flag,
      value: getRefParam(ctx, id),
    });
  }
}

function resolveFlags(ctx: BaseSerializerContext): string {
  let result = '';
  for (let i = 0, current = ctx.flags, len = current.length; i < len; i++) {
    const flag = current[i];
    result += OBJECT_FLAG_CONSTRUCTOR[flag.type] + '(' + flag.value + '),';
  }
  return result;
}

function resolvePatches(ctx: BaseSerializerContext): string | undefined {
  const assignments = resolveAssignments(ctx.assignments);
  const flags = resolveFlags(ctx);
  if (assignments) {
    if (flags) {
      return assignments + flags;
    }
    return assignments;
  }
  return flags;
}

/**
 * Generates the inlined assignment for the reference
 * This is different from the assignments array as this one
 * signifies creation rather than mutation
 */
function createAssignment(ctx: BaseSerializerContext, source: string, value: string): void {
  ctx.assignments.push({
    t: AssignmentType.Index,
    s: source,
    k: NIL,
    v: value,
  });
}

function createAddAssignment(ctx: SerializerContext, ref: number, value: string): void {
  ctx.base.assignments.push({
    t: AssignmentType.Add,
    s: getRefParam(ctx, ref),
    k: NIL,
    v: value,
  });
}

function createSetAssignment(
  ctx: SerializerContext,
  ref: number,
  key: string,
  value: string,
): void {
  ctx.base.assignments.push({
    t: AssignmentType.Set,
    s: getRefParam(ctx, ref),
    k: key,
    v: value,
  });
}

function createDeleteAssignment(ctx: SerializerContext, ref: number, key: string): void {
  ctx.base.assignments.push({
    t: AssignmentType.Delete,
    s: getRefParam(ctx, ref),
    k: key,
    v: NIL,
  });
}

function createArrayAssign(
  ctx: SerializerContext,
  ref: number,
  index: number | string,
  value: string,
): void {
  createAssignment(ctx.base, getRefParam(ctx, ref) + '[' + index + ']', value);
}

function createObjectAssign(ctx: SerializerContext, ref: number, key: string, value: string): void {
  if (key === '__proto__') {
    // `obj.__proto__ = x`, including the bracket form `obj["__proto__"] = x`,
    // invokes the prototype setter rather than creating an own property.
    // Define the property instead so the round-trip preserves it as an actual
    // own property (matches the inline path in `serializeProperty`).
    ctx.base.assignments.push({
      t: AssignmentType.Define,
      s: getRefParam(ctx, ref),
      k: value,
      v: NIL,
    });
    return;
  }
  createAssignment(ctx.base, getRefParam(ctx, ref) + '.' + key, value);
}

function createSequenceAssign(
  ctx: SerializerContext,
  ref: number,
  index: number | string,
  value: string,
): void {
  createAssignment(ctx.base, getRefParam(ctx, ref) + '.v[' + index + ']', value);
}

function getKeyKind(key: string): KeyKind {
  const first = key.charCodeAt(0);
  // Canonical non-negative numbers start with a digit ('0'..'9') or are
  // "Infinity"; every other key skips the number parse.
  if (first >= 48 && first <= 57) {
    const check = Number(key);
    // Converting the number back must yield the original key, so that
    // `{ '0x1': 1 }` is not confused with `{ 0x1: 1 }`.
    return check >= 0 && check.toString() === key ? KeyKind.Numeric : KeyKind.Quoted;
  }
  if (key === 'Infinity') {
    return KeyKind.Numeric;
  }
  return isValidIdentifier(key) ? KeyKind.Identifier : KeyKind.Quoted;
}

/**
 * Checks if the value is in the stack. Stack here is a reference
 * structure to know if a object is to be accessed in a TDZ.
 */
function isIndexedValueInStack(ctx: BaseSerializerContext, node: SerovalNode): boolean {
  return node.t === SerovalNodeType.IndexedValue && ctx.stack.includes(node.i);
}

/**
 * Checks if the node, or any node inside it, is read from more than one
 * place. Such a node must not be created inside a deferred assignment,
 * because the places that read it may run before the assignment does.
 */
function hasMarkedNode(ctx: BaseSerializerContext, node: unknown): boolean {
  if (Array.isArray(node)) {
    for (let i = 0, len = node.length; i < len; i++) {
      if (hasMarkedNode(ctx, node[i])) {
        return true;
      }
    }
    return false;
  }
  if (node == null || typeof node !== 'object') {
    return false;
  }
  const current = node as Record<string, unknown>;
  if (
    current.t !== SerovalNodeType.IndexedValue &&
    typeof current.i === 'number' &&
    isSerializerRefMarked(ctx, current.i)
  ) {
    return true;
  }
  for (const key in current) {
    if (hasMarkedNode(ctx, current[key])) {
      return true;
    }
  }
  return false;
}

/**
 * Produces an assignment expression. `id` generates a reference
 * parameter (through `getRefParam`) and has the option to
 * return the reference parameter directly or assign a value to
 * it.
 */
function assignIndexedValue(ctx: SerializerContext, index: number, value: string): string {
  if (!ctx.base.assignAll && !isSerializerRefMarked(ctx.base, index)) {
    return value;
  }
  /**
   * In cross-reference, we have to assume that
   * every reference are going to be referenced
   * in the future, and so we need to store
   * all of it into the reference array.
   *
   * otherwise in vanilla, we only do this if it
   * is actually referenced. `assignSharedRefsOnly` gives cross-reference
   * output the vanilla behavior.
   */
  return getRefParam(ctx, index) + '=' + value;
}

function serializeReference(node: SerovalReferenceNode): string {
  return REFERENCES_KEY + '.get("' + node.s + '")';
}

function serializeArrayItem(
  ctx: SerializerContext,
  id: number,
  item: SerovalNode | 0,
  index: number,
): string {
  // Check if index is a hole
  if (item) {
    // Check if item is a parent
    if (isIndexedValueInStack(ctx.base, item)) {
      markSerializerRef(ctx.base, id);
      createArrayAssign(ctx, id, index, getRefParam(ctx, (item as SerovalIndexedValueNode).i));
      return '';
    }
    return serialize(ctx, item);
  }
  return '';
}

// The map runs after the whole literal. A reference to a row in the same
// record could read its slot before then, so keep those assignments inline.
function canMapArrayRefs(
  ctx: BaseSerializerContext,
  list: SerovalArrayNode['a'],
): list is SerovalObjectNode[] {
  // On short lists the callback can cost more than the assignments after Brotli.
  if (!ctx.assignAll || list.length < 64) {
    return false;
  }
  const first = list[0];
  const second = list[1];
  if (
    !first ||
    first.t !== SerovalNodeType.Object ||
    !second ||
    second.t !== SerovalNodeType.Object
  ) {
    return false;
  }
  const stride = second.i - first.i;
  for (let i = 0; i < list.length; i++) {
    const row = list[i];
    if (
      !row ||
      row.t !== SerovalNodeType.Object ||
      row.i !== first.i + i * stride ||
      isSerializerRefMarked(ctx, row.i)
    ) {
      return false;
    }
  }
  return true;
}

function serializeArray(ctx: SerializerContext, node: SerovalArrayNode): string {
  const id = node.i;
  const list = node.a;
  const len = list.length;
  if (canMapArrayRefs(ctx.base, list)) {
    const start = list[0].i;
    const stride = list[1].i - start;
    ctx.base.stack.push(id);
    let values = serializeObject(ctx, list[0]);
    for (let i = 1; i < len; i++) {
      values += ',' + serializeObject(ctx, list[i]);
    }
    ctx.base.stack.pop();
    pushObjectFlag(ctx, node.o, id);
    const index = (stride === 1 ? 'i' : 'i*' + stride) + '+' + start;
    const callback = createFunction(['v', 'i'], GLOBAL_CONTEXT_REFERENCES + '[' + index + ']=v');
    return serializeDictionary(ctx, node, '[' + values + '].map(' + callback + ')');
  }
  if (len > 0) {
    ctx.base.stack.push(id);
    let values = serializeArrayItem(ctx, id, list[0], 0);
    // This is different than Map and Set
    // because we also need to serialize
    // the holes of the Array
    let isHoley = values === '';
    for (let i = 1, item: string; i < len; i++) {
      item = serializeArrayItem(ctx, id, list[i], i);
      values += ',' + item;
      isHoley = item === '';
    }
    ctx.base.stack.pop();
    pushObjectFlag(ctx, node.o, node.i);
    return serializeDictionary(ctx, node, '[' + values + (isHoley ? ',]' : ']'));
  }
  pushObjectFlag(ctx, node.o, node.i);
  return serializeDictionary(ctx, node, '[]');
}

/**
 * Finds the last key that is created where the object is created. A string
 * key whose value is a parent is assigned later, and a key before the last
 * held key needs a placeholder to keep its place.
 */
function findLastHeldKey(
  ctx: BaseSerializerContext,
  keys: SerovalObjectRecordKey[],
  values: SerovalNode[],
): number {
  let last = keys.length - 1;
  while (last > 0 && typeof keys[last] === 'string' && isIndexedValueInStack(ctx, values[last])) {
    last--;
  }
  return last;
}

function serializeProperty(
  ctx: SerializerContext,
  source: SerovalNodeWithProperties,
  key: SerovalObjectRecordKey,
  val: SerovalNode,
  hasLaterKey: boolean,
): string {
  if (typeof key === 'string') {
    const kind = getKeyKind(key);
    let serializedKey: string;
    if (key === '__proto__') {
      // `__proto__` as an identifier or string key in an object literal is the
      // prototype setter, not an own property; use a computed key so the
      // round-trip preserves it as an actual own property.
      serializedKey = '["' + key + '"]';
    } else {
      serializedKey = kind === KeyKind.Quoted ? '"' + key + '"' : key;
    }
    if (isIndexedValueInStack(ctx.base, val)) {
      const refParam = getRefParam(ctx, (val as SerovalIndexedValueNode).i);
      markSerializerRef(ctx.base, source.i);
      createKeyAssign(ctx, source.i, kind, key, refParam);
      // A key that stays in the literal comes after this one, so the literal
      // creates this key with a placeholder to keep its place. The assignment
      // sets the real value.
      return hasLaterKey ? serializedKey + ':0' : '';
    }
    return serializedKey + ':' + serialize(ctx, val);
  }
  return '[' + serialize(ctx, key) + ']:' + serialize(ctx, val);
}

function serializeProperties(
  ctx: SerializerContext,
  source: SerovalNodeWithProperties,
  record: SerovalObjectRecordNode,
): string {
  const keys = record.k;
  const len = keys.length;
  if (len > 0) {
    const values = record.v;
    ctx.base.stack.push(source.i);
    const last = findLastHeldKey(ctx.base, keys, values);
    let result = serializeProperty(ctx, source, keys[0], values[0], last > 0);
    for (let i = 1, item: string; i < len; i++) {
      item = serializeProperty(ctx, source, keys[i], values[i], i < last);
      result += (item && result && ',') + item;
    }
    ctx.base.stack.pop();
    return '{' + result + '}';
  }
  return '{}';
}

function serializeObject(ctx: SerializerContext, node: SerovalObjectNode): string {
  pushObjectFlag(ctx, node.o, node.i);
  return serializeProperties(ctx, node, node.p);
}

function serializeWithObjectAssign(
  ctx: SerializerContext,
  source: SerovalNodeWithProperties,
  value: SerovalObjectRecordNode,
  serialized: string,
): string {
  const fields = serializeProperties(ctx, source, value);
  if (fields !== '{}') {
    return 'Object.assign(' + serialized + ',' + fields + ')';
  }
  return serialized;
}

function serializeStringKeyAssignment(
  ctx: SerializerContext,
  source: SerovalNodeWithProperties,
  mainAssignments: Assignment[],
  key: string,
  value: SerovalNode,
  hasLaterKey: boolean,
): void {
  const base = ctx.base;
  const serialized = serialize(ctx, value);
  const parentAssignment = base.assignments;
  const kind = getKeyKind(key);
  // A value that references a parent must wait for the parent to exist,
  // so it stays in the outer assignment list.
  if (isIndexedValueInStack(base, value)) {
    if (hasLaterKey) {
      // The key is created with a placeholder in its place, so it keeps its
      // place among the keys that the main list creates after it.
      base.assignments = mainAssignments;
      createKeyAssign(ctx, source.i, kind, key, '0');
      base.assignments = parentAssignment;
    }
  } else {
    base.assignments = mainAssignments;
  }
  createKeyAssign(ctx, source.i, kind, key, serialized);
  base.assignments = parentAssignment;
}

function createKeyAssign(
  ctx: SerializerContext,
  ref: number,
  kind: KeyKind,
  key: string,
  value: string,
): void {
  if (kind === KeyKind.Identifier) {
    createObjectAssign(ctx, ref, key, value);
  } else {
    createArrayAssign(ctx, ref, kind === KeyKind.Numeric ? key : '"' + key + '"', value);
  }
}

function serializeAssignment(
  ctx: SerializerContext,
  source: SerovalNodeWithProperties,
  mainAssignments: Assignment[],
  key: SerovalObjectRecordKey,
  value: SerovalNode,
  hasLaterKey: boolean,
): void {
  if (typeof key === 'string') {
    serializeStringKeyAssignment(ctx, source, mainAssignments, key, value, hasLaterKey);
  } else {
    const base = ctx.base;
    const parent = base.stack;
    base.stack = [];
    const serialized = serialize(ctx, value);
    base.stack = parent;
    const parentAssignment = base.assignments;
    base.assignments = mainAssignments;
    createArrayAssign(ctx, source.i, serialize(ctx, key), serialized);
    base.assignments = parentAssignment;
  }
}

function serializeAssignments(
  ctx: SerializerContext,
  source: SerovalNodeWithProperties,
  node: SerovalObjectRecordNode,
): string | undefined {
  const keys = node.k;
  const len = keys.length;
  if (len > 0) {
    const mainAssignments: Assignment[] = [];
    const values = node.v;
    ctx.base.stack.push(source.i);
    const last = findLastHeldKey(ctx.base, keys, values);
    for (let i = 0; i < len; i++) {
      serializeAssignment(ctx, source, mainAssignments, keys[i], values[i], i < last);
    }
    ctx.base.stack.pop();
    // These assignments hold the serialized values themselves, not references.
    return resolveAssignments(mainAssignments, false);
  }
  return NIL;
}

function serializeDictionary(
  ctx: SerializerContext,
  node: SerovalNodeWithProperties,
  init: string,
): string {
  if (node.p) {
    const base = ctx.base;
    if (base.features & FeatureFlag.ObjectAssign && !node.p.k.includes('__proto__')) {
      init = serializeWithObjectAssign(ctx, node, node.p, init);
    } else {
      markSerializerRef(base, node.i);
      const assignments = serializeAssignments(ctx, node, node.p);
      if (assignments) {
        return (
          '(' +
          assignIndexedValue(ctx, node.i, init) +
          ',' +
          assignments +
          getRefParam(ctx, node.i) +
          ')'
        );
      }
    }
  }
  return init;
}

function serializeNullConstructor(
  ctx: SerializerContext,
  node: SerovalNullConstructorNode,
): string {
  pushObjectFlag(ctx, node.o, node.i);
  return serializeDictionary(ctx, node, NULL_CONSTRUCTOR);
}

// `node.s` and the numbers below come from the parser, but `compileJSON`
// takes nodes from anywhere, so they are escaped or converted to numbers here
// as well.
function serializeDate(node: SerovalDateNode): string {
  return 'new Date("' + serializeString(node.s) + '")';
}

function serializeTemporal(ctx: SerializerContext, node: SerovalTemporalNode): string {
  if (ctx.base.features & FeatureFlag.Temporal) {
    return 'Temporal.' + TEMPORAL_TYPE_NAME[node.c] + '.from("' + serializeString(node.s) + '")';
  }
  throw new SerovalUnsupportedNodeError(node, 'Temporal is not enabled');
}

function serializeRegExp(ctx: SerializerContext, node: SerovalRegExpNode): string {
  if (ctx.base.features & FeatureFlag.RegExp) {
    // A literal would put the source's `<` back into the output, so `</script>`
    // could close the page's script element. Escaping it inside a literal
    // breaks named groups and lookbehinds, so the escaped source goes through
    // the constructor instead.
    if (node.c.includes('\\x3C')) {
      return 'new RegExp("' + node.c + '","' + node.m + '")';
    }
    return '/' + deserializeString(node.c) + '/' + node.m;
  }
  throw new SerovalUnsupportedNodeError(node, 'RegExp is not enabled');
}

/**
 * Checks if the node needs to be created in place. It, or a node inside it, is
 * read from more than one place, and those places may run before an
 * assignment does.
 */
function isSharedCreation(base: BaseSerializerContext, node: SerovalNode): boolean {
  return node.t !== SerovalNodeType.IndexedValue && node.i != null && hasMarkedNode(base, node);
}

function serializeSetItem(
  ctx: SerializerContext,
  id: number,
  item: SerovalNode,
  deferred: boolean,
): string {
  const base = ctx.base;
  if (isIndexedValueInStack(base, item)) {
    markSerializerRef(base, id);
    createAddAssignment(ctx, id, getRefParam(ctx, (item as SerovalIndexedValueNode).i));
    return '';
  }
  if (!deferred) {
    return serialize(ctx, item);
  }
  markSerializerRef(base, id);
  if (isSharedCreation(base, item)) {
    // The item is created in the constructor array, where the places that
    // share it can read it. It is removed from there and added again, so it
    // takes its place after the entries that came before it.
    markSerializerRef(base, item.i!);
    const serialized = serialize(ctx, item);
    createDeleteAssignment(ctx, id, getRefParam(ctx, item.i!));
    createAddAssignment(ctx, id, getRefParam(ctx, item.i!));
    return serialized;
  }
  // Reset the stack, as the item is no longer part of the expression tree
  const parent = base.stack;
  base.stack = [];
  createAddAssignment(ctx, id, serialize(ctx, item));
  base.stack = parent;
  return '';
}

function serializeSet(ctx: SerializerContext, node: SerovalSetNode): string {
  pushObjectFlag(ctx, node.o, node.i);
  let serialized = SET_CONSTRUCTOR;
  const items = node.a;
  const size = items.length;
  const id = node.i;
  if (size > 0) {
    // Once an item is deferred, the items after it are deferred too
    let deferred = false;
    ctx.base.stack.push(id);
    let result = serializeSetItem(ctx, id, items[0], deferred);
    deferred = isIndexedValueInStack(ctx.base, items[0]);
    for (let i = 1, item: string; i < size; i++) {
      item = serializeSetItem(ctx, id, items[i], deferred);
      deferred ||= isIndexedValueInStack(ctx.base, items[i]);
      result += (item && result && ',') + item;
    }
    ctx.base.stack.pop();
    if (result) {
      serialized += '([' + result + '])';
    }
  }
  return serialized;
}

function serializeMapEntry(
  ctx: SerializerContext,
  id: number,
  key: SerovalNode,
  val: SerovalNode,
  getSentinel: () => string,
  deferred: boolean,
): string {
  const base = ctx.base;
  if (isIndexedValueInStack(base, key)) {
    // Create reference for the map instance
    const keyRef = getRefParam(ctx, (key as SerovalIndexedValueNode).i);
    markSerializerRef(base, id);
    // Check if value is a parent
    if (isIndexedValueInStack(base, val)) {
      const valueRef = getRefParam(ctx, (val as SerovalIndexedValueNode).i);
      // Register an assignment since
      // both key and value are a parent of this
      // Map instance
      createSetAssignment(ctx, id, keyRef, valueRef);
      return '';
    }
    // Reset the stack
    // This is required because the serialized
    // value is no longer part of the expression
    // tree and has been moved to the deferred
    // assignment
    if (val.t !== SerovalNodeType.IndexedValue && val.i != null && hasMarkedNode(base, val)) {
      markSerializerRef(base, val.i);
      // We use a trick here using sequence (or comma) expressions
      // basically we serialize the intended object in place WITHOUT
      // actually returning it, this is by returning a placeholder
      // value that we will remove sometime after.
      const sentinel = getSentinel();
      const serialized = '(' + serialize(ctx, val) + ',[' + sentinel + ',' + sentinel + '])';
      createSetAssignment(ctx, id, keyRef, getRefParam(ctx, val.i));
      createDeleteAssignment(ctx, id, sentinel);
      return serialized;
    }
    const parent = base.stack;
    base.stack = [];
    createSetAssignment(ctx, id, keyRef, serialize(ctx, val));
    base.stack = parent;
    return '';
  }
  if (isIndexedValueInStack(base, val)) {
    // Create ref for the Map instance
    const valueRef = getRefParam(ctx, (val as SerovalIndexedValueNode).i);
    markSerializerRef(base, id);
    if (key.t !== SerovalNodeType.IndexedValue && key.i != null && hasMarkedNode(base, key)) {
      markSerializerRef(base, key.i);
      const sentinel = getSentinel();
      const serialized = '(' + serialize(ctx, key) + ',[' + sentinel + ',' + sentinel + '])';
      createSetAssignment(ctx, id, getRefParam(ctx, key.i), valueRef);
      createDeleteAssignment(ctx, id, sentinel);
      return serialized;
    }
    // Reset stack for the key serialization
    const parent = base.stack;
    base.stack = [];
    createSetAssignment(ctx, id, serialize(ctx, key), valueRef);
    base.stack = parent;
    return '';
  }
  if (deferred) {
    // An earlier entry moved to an assignment, so this one moves after it
    markSerializerRef(base, id);
    const keyShared = isSharedCreation(base, key);
    const valShared = isSharedCreation(base, val);
    // Parts that are shared are created in place, and the rest where the
    // assignment runs
    let created = '';
    let keyText: string | undefined;
    let valText: string | undefined;
    if (keyShared) {
      markSerializerRef(base, key.i!);
      created += serialize(ctx, key);
      keyText = getRefParam(ctx, key.i!);
    }
    if (valShared) {
      markSerializerRef(base, val.i!);
      created += (created && ',') + serialize(ctx, val);
      valText = getRefParam(ctx, val.i!);
    }
    const parent = base.stack;
    base.stack = [];
    keyText ??= serialize(ctx, key);
    valText ??= serialize(ctx, val);
    base.stack = parent;
    createSetAssignment(ctx, id, keyText, valText);
    if (created) {
      const sentinel = getSentinel();
      createDeleteAssignment(ctx, id, sentinel);
      return '(' + created + ',[' + sentinel + ',' + sentinel + '])';
    }
    return '';
  }

  return '[' + serialize(ctx, key) + ',' + serialize(ctx, val) + ']';
}

function serializeMap(ctx: SerializerContext, node: SerovalMapNode): string {
  pushObjectFlag(ctx, node.o, node.i);
  let serialized = MAP_CONSTRUCTOR;
  const keys = node.e.k;
  const size = keys.length;
  const id = node.i;
  const sentinel = node.f;
  // The sentinel is a placeholder entry for values that are assigned later.
  // Its reference is only created when an entry needs it.
  let sentinelRef: string | undefined;
  const getSentinel = (): string => {
    if (sentinelRef == null) {
      sentinelRef = getRefParam(ctx, sentinel.i);
      if (ctx.mode === SerovalMode.Vanilla) {
        ctx.state.sentinels.add(ctx.state.valid.get(sentinel.i)!);
      }
    }
    return sentinelRef;
  };
  const base = ctx.base;
  if (size > 0) {
    const vals = node.e.v;
    // Once an entry is deferred, the entries after it are deferred too
    let deferred = false;
    base.stack.push(id);
    let result = serializeMapEntry(ctx, id, keys[0], vals[0], getSentinel, deferred);
    deferred = isIndexedValueInStack(base, keys[0]) || isIndexedValueInStack(base, vals[0]);
    for (let i = 1, item: string; i < size; i++) {
      item = serializeMapEntry(ctx, id, keys[i], vals[i], getSentinel, deferred);
      deferred ||= isIndexedValueInStack(base, keys[i]) || isIndexedValueInStack(base, vals[i]);
      result += (item && result && ',') + item;
    }
    base.stack.pop();
    // Check if there are any values
    // so that the empty Map constructor
    // can be used instead
    if (result) {
      serialized += '([' + result + '])';
    }
  }
  // Cross-reference output declares the sentinel where it first appears,
  // because a later script that shares the same refs may use it. Vanilla
  // output declares it at the start of the function body instead (see
  // `serializeVanilla`), and only when an entry used it.
  if (ctx.mode === SerovalMode.Cross && sentinel.t === SerovalNodeType.SpecialReference) {
    markSerializerRef(base, sentinel.i);
    serialized = '(' + serialize(ctx, sentinel) + ',' + serialized + ')';
  }
  return serialized;
}

function serializeArrayBuffer(ctx: SerializerContext, node: SerovalArrayBufferNode): string {
  return getConstructor(ctx, node.f) + '("' + node.s + '")';
}

function serializeView(
  ctx: SerializerContext,
  node: SerovalTypedArrayNode | SerovalBigIntTypedArrayNode | SerovalDataViewNode,
): string {
  let construct: string;
  if (node.t === SerovalNodeType.DataView) {
    construct = 'DataView';
  } else if (node.t === SerovalNodeType.BigIntTypedArray) {
    construct = BIG_INT_TYPED_ARRAY_CONSTRUCTOR_STRING[node.s];
  } else {
    construct = TYPED_ARRAY_CONSTRUCTOR_STRING[node.s];
  }
  return (
    'new ' +
    construct +
    '(' +
    serialize(ctx, node.f) +
    ',' +
    // oxlint-disable-next-line no-unnecessary-type-conversion -- `compileJSON` nodes can hold any value here.
    +node.b +
    ',' +
    // oxlint-disable-next-line no-unnecessary-type-conversion -- Same as above.
    +node.l +
    ')'
  );
}

function serializeAggregateError(ctx: SerializerContext, node: SerovalAggregateErrorNode): string {
  const id = node.i;
  // `AggregateError` might've been extended
  // either through class or custom properties
  // Make sure to assign extra properties
  ctx.base.stack.push(id);
  const serialized = serializeDictionary(ctx, node, 'new AggregateError([],"' + node.m + '")');
  ctx.base.stack.pop();
  return serialized;
}

function serializeError(ctx: SerializerContext, node: SerovalErrorNode): string {
  return serializeDictionary(
    ctx,
    node,
    'new ' + ERROR_CONSTRUCTOR_STRING[node.s] + '("' + node.m + '")',
  );
}

// A rejected promise nobody reads would cause an unhandled rejection, which
// stops a Node process by default. The wrapper marks the promise as handled and
// returns the same promise, so code that awaits it still gets the rejection.
// The handler is a no-op function: `Object` would return a reason that has a
// `then`, and the derived promise would adopt it.
function wrapHandled(promise: string): string {
  const noop = createEffectfulFunction([], '');
  return '(' + createFunction(['p'], '(p.catch(' + noop + '),p)') + ')(' + promise + ')';
}

function serializePromise(ctx: SerializerContext, node: SerovalPromiseNode): string {
  let serialized: string;
  // Check if resolved value is a parent expression
  const fulfilled = node.f;
  const id = node.i;
  const promiseConstructor = node.s ? PROMISE_RESOLVE : PROMISE_REJECT;
  const base = ctx.base;
  if (isIndexedValueInStack(base, fulfilled)) {
    // A Promise trick, reference the value
    // inside the `then` expression so that
    // the Promise evaluates after the parent
    // has initialized
    const ref = getRefParam(ctx, (fulfilled as SerovalIndexedValueNode).i);
    serialized = node.s
      ? promiseConstructor + '().then(' + createFunction([], ref) + ')'
      : wrapHandled(
          promiseConstructor + '().catch(' + createEffectfulFunction([], 'throw ' + ref) + ')',
        );
  } else {
    base.stack.push(id);
    const result = serialize(ctx, fulfilled);
    base.stack.pop();
    // just inline the value/reference here
    serialized = promiseConstructor + '(' + result + ')';
    if (!node.s) {
      serialized = wrapHandled(serialized);
    }
  }
  return serialized;
}

function serializeBoxed(ctx: SerializerContext, node: SerovalBoxedNode): string {
  return 'Object(' + serialize(ctx, node.f) + ')';
}

function getConstructor(ctx: SerializerContext, node: SerovalNodeWithID): string {
  const current = serialize(ctx, node);
  return node.t === SerovalNodeType.IndexedValue ? current : '(' + current + ')';
}

function serializePromiseConstructor(
  ctx: SerializerContext,
  node: SerovalPromiseConstructorNode,
): string {
  if (ctx.mode === SerovalMode.Vanilla) {
    throw new SerovalUnsupportedNodeError(node, 'promise constructors need a cross mode');
  }
  const resolver = assignIndexedValue(ctx, node.s, getConstructor(ctx, node.f) + '()');
  return '(' + resolver + ').p';
}

function serializePromiseResult(
  ctx: SerializerContext,
  node: SerovalPromiseResolveNode | SerovalPromiseRejectNode,
): string {
  if (ctx.mode === SerovalMode.Vanilla) {
    throw new SerovalUnsupportedNodeError(node, 'promise results need a cross mode');
  }
  return (
    getConstructor(ctx, node.a[0]) +
    '(' +
    getRefParam(ctx, node.i) +
    ',' +
    serialize(ctx, node.a[1]) +
    ')'
  );
}

function serializePlugin(ctx: SerializerContext, node: SerovalPluginNode): string {
  const currentPlugins = ctx.base.plugins;
  if (currentPlugins) {
    for (let i = 0, len = currentPlugins.length; i < len; i++) {
      const plugin = currentPlugins[i];
      if (plugin.tag === node.c) {
        return plugin.serialize(
          node.s,
          { serialize: (current) => serialize(ctx, current) },
          {
            id: node.i,
          },
        );
      }
    }
  }
  throw new SerovalMissingPluginError(node.c);
}

function serializeIteratorFactory(
  ctx: SerializerContext,
  node: SerovalIteratorFactoryNode,
): string {
  let result = '';
  let initialized = false;
  if (node.f.t !== SerovalNodeType.IndexedValue) {
    markSerializerRef(ctx.base, node.f.i);
    result = '(' + serialize(ctx, node.f) + ',';
    initialized = true;
  }
  result += assignIndexedValue(
    ctx,
    node.i,
    '(' + SERIALIZED_ITERATOR_CONSTRUCTOR + ')(' + getRefParam(ctx, node.f.i) + ')',
  );
  if (initialized) {
    result += ')';
  }
  return result;
}

function serializeIteratorFactoryInstance(
  ctx: SerializerContext,
  node: SerovalIteratorFactoryInstanceNode | SerovalAsyncIteratorFactoryInstanceNode,
): string {
  return getConstructor(ctx, node.a[0]) + '(' + serialize(ctx, node.a[1]) + ')';
}

function serializeAsyncIteratorFactory(
  ctx: SerializerContext,
  node: SerovalAsyncIteratorFactoryNode,
): string {
  const promise = node.a[0];
  const symbol = node.a[1];
  const base = ctx.base;

  let result = '';

  if (promise.t !== SerovalNodeType.IndexedValue) {
    markSerializerRef(base, promise.i);
    result += '(' + serialize(ctx, promise);
  }
  if (symbol.t !== SerovalNodeType.IndexedValue) {
    markSerializerRef(base, symbol.i);
    result += (result ? ',' : '(') + serialize(ctx, symbol);
  }
  if (result) {
    result += ',';
  }

  const iterator = assignIndexedValue(
    ctx,
    node.i,
    '(' +
      SERIALIZED_ASYNC_ITERATOR_CONSTRUCTOR +
      ')(' +
      getRefParam(ctx, symbol.i) +
      ',' +
      getRefParam(ctx, promise.i) +
      ')',
  );

  if (result) {
    return result + iterator + ')';
  }

  return iterator;
}

function serializeStreamConstructor(
  ctx: SerializerContext,
  node: SerovalStreamConstructorNode,
): string {
  const result = assignIndexedValue(
    ctx,
    node.i,
    getConstructor(ctx, node.f) + (node.l === 1 ? '(1)' : '()'),
  );
  const items = node.a;
  let values = '';
  // A call that passes a value still being built, such as the object that
  // holds the stream, runs once that value is done. Every later call waits
  // too, so the stream gets its items in order.
  let deferred = false;
  for (const item of items) {
    const call = isStreamCallNode(item) ? item : NIL;
    if (call && !deferred && isIndexedValueInStack(ctx.base, call.f)) {
      deferred = true;
      markSerializerRef(ctx.base, node.i);
    }
    const inline = call && deferred ? deferStreamCall(ctx, call) : serialize(ctx, item);
    if (inline) {
      values += (values ? ',' : '') + inline;
    }
  }
  if (values) {
    return '(' + result + ',' + values + ',' + getRefParam(ctx, node.i) + ')';
  }
  return result;
}

type SerovalStreamCallNode =
  | SerovalStreamNextNode
  | SerovalStreamThrowNode
  | SerovalStreamReturnNode;

function isStreamCallNode(node: SerovalNode): node is SerovalStreamCallNode {
  return (
    node.t === SerovalNodeType.StreamNext ||
    node.t === SerovalNodeType.StreamThrow ||
    node.t === SerovalNodeType.StreamReturn
  );
}

function getStreamMethod(node: SerovalStreamCallNode): string {
  switch (node.t) {
    case SerovalNodeType.StreamThrow:
      return 'throw';
    case SerovalNodeType.StreamReturn:
      return 'return';
    default:
      return 'next';
  }
}

// Queues a stream call to run after the values being built are done. Returns
// what must still run in place, or an empty string.
function deferStreamCall(ctx: SerializerContext, node: SerovalStreamCallNode): string {
  const base = ctx.base;
  const value = node.f;
  const call: CallAssignment = {
    t: AssignmentType.Call,
    s: getRefParam(ctx, node.i),
    k: getStreamMethod(node),
    v: '',
  };
  if (value.t === SerovalNodeType.IndexedValue && base.stack.includes(value.i)) {
    call.v = getRefParam(ctx, value.i);
    base.assignments.push(call);
    return '';
  }
  // A value that other places read is created in place, because they may
  // run before the call does. The call passes its reference.
  const id = value.i;
  if (id != null && isSharedCreation(base, value)) {
    markSerializerRef(base, id);
    const created = serialize(ctx, value);
    call.v = getRefParam(ctx, id);
    base.assignments.push(call);
    return created;
  }
  // Queue the call before its value is serialized: the value can queue
  // assignments of its own, and those must run after the call creates it.
  // The value runs after every value now being built is done, so none of
  // them counts as unfinished for it: serialize it with an empty stack.
  base.assignments.push(call);
  const parent = base.stack;
  base.stack = [];
  call.v = serialize(ctx, value);
  base.stack = parent;
  return '';
}

function serializeStreamCall(
  ctx: SerializerContext,
  node: SerovalStreamNextNode | SerovalStreamThrowNode | SerovalStreamReturnNode,
  method: string,
): string {
  return getRefParam(ctx, node.i) + '.' + method + '(' + serialize(ctx, node.f) + ')';
}

function serializeSequenceItem(
  ctx: SerializerContext,
  id: number,
  index: number,
  item: SerovalNode,
): string {
  const base = ctx.base;
  if (isIndexedValueInStack(base, item)) {
    markSerializerRef(base, id);
    createSequenceAssign(ctx, id, index, getRefParam(ctx, (item as SerovalIndexedValueNode).i));
    return '';
  }
  return serialize(ctx, item);
}

function serializeSequence(ctx: SerializerContext, node: SerovalSequenceNode): string {
  const items = node.a;
  const size = items.length;
  const id = node.i;
  if (size > 0) {
    ctx.base.stack.push(id);
    let result = serializeSequenceItem(ctx, id, 0, items[0]);
    // A deferred item is an empty string. It still has an index: the
    // assignment writes that slot, so a later value must not slide into it.
    let lastDeferred = result === '';
    for (let i = 1, item: string; i < size; i++) {
      item = serializeSequenceItem(ctx, id, i, items[i]);
      result += ',' + item;
      lastDeferred = item === '';
    }
    ctx.base.stack.pop();
    if (lastDeferred) {
      result += ',';
    }
    // A `Sequence` takes `throwAt` and `doneAt` unchecked from its caller.
    // oxlint-disable-next-line no-unnecessary-type-conversion -- They may not be numbers.
    return '{__SEROVAL_SEQUENCE__:!0,v:[' + result + '],t:' + +node.s + ',d:' + +node.l + '}';
  }
  return '{__SEROVAL_SEQUENCE__:!0,v:[],t:-1,d:0}';
}

function serializeAssignable(ctx: SerializerContext, node: SerovalNode): string {
  switch (node.t) {
    case SerovalNodeType.WKSymbol:
      return SYMBOL_STRING[node.s];
    case SerovalNodeType.Reference:
      return serializeReference(node);
    case SerovalNodeType.Array:
      return serializeArray(ctx, node);
    case SerovalNodeType.Object:
      return serializeObject(ctx, node);
    case SerovalNodeType.NullConstructor:
      return serializeNullConstructor(ctx, node);
    case SerovalNodeType.Date:
      return serializeDate(node);
    case SerovalNodeType.RegExp:
      return serializeRegExp(ctx, node);
    case SerovalNodeType.Set:
      return serializeSet(ctx, node);
    case SerovalNodeType.Map:
      return serializeMap(ctx, node);
    case SerovalNodeType.ArrayBuffer:
      return serializeArrayBuffer(ctx, node);
    case SerovalNodeType.BigIntTypedArray:
    case SerovalNodeType.TypedArray:
    case SerovalNodeType.DataView:
      return serializeView(ctx, node);
    case SerovalNodeType.AggregateError:
      return serializeAggregateError(ctx, node);
    case SerovalNodeType.Error:
      return serializeError(ctx, node);
    case SerovalNodeType.Promise:
      return serializePromise(ctx, node);
    case SerovalNodeType.Boxed:
      return serializeBoxed(ctx, node);
    case SerovalNodeType.PromiseConstructor:
      return serializePromiseConstructor(ctx, node);
    case SerovalNodeType.Plugin:
      return serializePlugin(ctx, node);
    case SerovalNodeType.SpecialReference:
      return SPECIAL_REF_STRING[node.s];
    case SerovalNodeType.Sequence:
      return serializeSequence(ctx, node);
    case SerovalNodeType.Temporal:
      return serializeTemporal(ctx, node);
    default:
      throw new SerovalUnsupportedNodeError(node, 'unknown node type');
  }
}

function serialize(ctx: SerializerContext, node: SerovalNode): string {
  switch (node.t) {
    case SerovalNodeType.Constant:
      return CONSTANT_STRING[node.s];
    case SerovalNodeType.Number:
      return '' + node.s;
    case SerovalNodeType.String:
      return '"' + node.s + '"';
    case SerovalNodeType.BigInt:
      return node.s + 'n';
    case SerovalNodeType.IndexedValue:
      return getRefParam(ctx, node.i);
    case SerovalNodeType.PromiseSuccess:
    case SerovalNodeType.PromiseFailure:
      return serializePromiseResult(ctx, node);
    case SerovalNodeType.IteratorFactory:
      return serializeIteratorFactory(ctx, node);
    case SerovalNodeType.IteratorFactoryInstance:
    case SerovalNodeType.AsyncIteratorFactoryInstance:
      return serializeIteratorFactoryInstance(ctx, node);
    case SerovalNodeType.AsyncIteratorFactory:
      return serializeAsyncIteratorFactory(ctx, node);
    case SerovalNodeType.StreamConstructor:
      return serializeStreamConstructor(ctx, node);
    case SerovalNodeType.StreamNext:
      return serializeStreamCall(ctx, node, 'next');
    case SerovalNodeType.StreamThrow:
      return serializeStreamCall(ctx, node, 'throw');
    case SerovalNodeType.StreamReturn:
      return serializeStreamCall(ctx, node, 'return');
    default:
      return assignIndexedValue(ctx, node.i, serializeAssignable(ctx, node));
  }
}

function serializeVanilla(ctx: VanillaSerializerContext, tree: SerovalNode): string {
  const result = serialize(ctx, tree);
  // Shared references detected
  if (tree.i != null && ctx.state.vars.length) {
    const patches = resolvePatches(ctx.base);
    let body = result;
    if (patches) {
      // Get (or create) a ref from the source
      const index = getRefParam(ctx, tree.i);
      body = result + ',' + patches + index;
      if (!result.startsWith(index + '=')) {
        body = index + '=' + body;
      }
      body = '(' + body + ')';
    }
    const sentinels = ctx.state.sentinels;
    if (sentinels.size) {
      let declarations = '';
      for (const index of sentinels) {
        declarations += ctx.state.vars[index] + '=[],';
      }
      body = '(' + declarations + body + ')';
    }
    return '(' + createFunction(ctx.state.vars, body) + ')()';
  }
  if (tree.t === SerovalNodeType.Object) {
    return '(' + result + ')';
  }
  return result;
}

function serializeCross(ctx: CrossSerializerContext, tree: SerovalNode): string {
  // Get the serialized result
  const result = serialize(ctx, tree);
  // If the node is a non-reference, return
  // the result immediately
  const id = tree.i;
  if (id == null) {
    return result;
  }
  // Get the patches
  const patches = resolvePatches(ctx.base);
  // Get the variable that represents the root
  const ref = getRefParam(ctx, id);
  // If there are patches, append it after the result
  let body = result;
  if (patches) {
    // The patches read the root, so it needs a reference even when the
    // result left it out (see `assignSharedRefsOnly`).
    if (!ctx.base.assignAll && !result.startsWith(ref + '=')) {
      body = ref + '=' + result;
    }
    body = '(' + body + ',' + patches + ref + ')';
  }
  const scopeId = ctx.state.scopeId;
  // Without a scope, there's no need to generate a function
  if (scopeId == null) {
    if (tree.t === SerovalNodeType.Object && !patches) {
      return '(' + body + ')';
    }
    return body;
  }
  // Create the IIFE that receives the scoped references
  return (
    '(' +
    createFunction([GLOBAL_CONTEXT_REFERENCES], body) +
    ')(' +
    GLOBAL_CONTEXT_REFERENCES +
    '["' +
    serializeString(scopeId) +
    '"])'
  );
}

function wrapSerializationError(error: unknown): SerovalSerializationError {
  return error instanceof SerovalSerializationError ? error : new SerovalSerializationError(error);
}

export function serializeTopVanilla(ctx: VanillaSerializerContext, tree: SerovalNode): string {
  try {
    return serializeVanilla(ctx, tree);
  } catch (error) {
    throw wrapSerializationError(error);
  }
}

export function serializeTopCross(ctx: CrossSerializerContext, tree: SerovalNode): string {
  try {
    return serializeCross(ctx, tree);
  } catch (error) {
    throw wrapSerializationError(error);
  }
}
