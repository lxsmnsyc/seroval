import { vi } from 'vitest';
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
export type AnyPlugin = any;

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
