import { type Plugin, createReference } from 'seroval';
import { vi } from 'vitest';
import { getReferenceID } from '../../../seroval/src/core/reference';
import { REFERENCES } from '../../../seroval/test/properties/arbitraries';
import {
  AbortSignalPlugin,
  BlobPlugin,
  CustomEventPlugin,
  DOMExceptionPlugin,
  EventPlugin,
  FilePlugin,
  FormDataPlugin,
  HeadersPlugin,
  ImageDataPlugin,
  ReadableStreamPlugin,
  RequestPlugin,
  ResponsePlugin,
  URLPlugin,
  URLSearchParamsPlugin,
} from '../../web';

// The core generator registers its references with its own copy of seroval's
// source. The plugins use the built copy, which has its own registry, so each
// reference is registered again under the same id.
for (const reference of REFERENCES) {
  const id = getReferenceID(reference);
  if (id !== undefined) {
    createReference(id, reference);
  }
}

// `ImageData` is not available under Node, so a minimal stand-in has the
// fields that the plugin reads and the constructor it calls.
class StubImageData {
  data: Uint8ClampedArray;
  width: number;
  height: number;
  colorSpace: string;
  constructor(
    data: Uint8ClampedArray,
    width: number,
    height: number,
    settings?: { colorSpace?: string },
  ) {
    this.data = data;
    this.width = width;
    this.height = height;
    this.colorSpace = settings?.colorSpace ?? 'srgb';
  }
}

vi.stubGlobal('ImageData', StubImageData);

// oxlint-disable-next-line typescript/no-explicit-any -- The plugins differ in the type they handle.
export type AnyPlugin = Plugin<any, any, any>;

// A subclass goes before its base class, because the first plugin that
// matches the value is the one that handles it.
// oxlint-disable-next-line import/prefer-default-export -- The module also exports a type.
export const PLUGINS: AnyPlugin[] = [
  CustomEventPlugin,
  EventPlugin,
  FilePlugin,
  BlobPlugin,
  FormDataPlugin,
  HeadersPlugin,
  URLPlugin,
  URLSearchParamsPlugin,
  DOMExceptionPlugin,
  ImageDataPlugin,
  AbortSignalPlugin,
  ReadableStreamPlugin,
  RequestPlugin,
  ResponsePlugin,
];
