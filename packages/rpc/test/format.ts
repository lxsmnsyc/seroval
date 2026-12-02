import { createEndpoint as createBaseEndpoint } from '../src/index';
import { binaryFormat } from '../src/binary';
import type { Endpoint, EndpointOptions, Port } from '../src/index';

/** The format the test project runs with: `json` or `binary`. */
export const FORMAT = process.env.RPC_FORMAT === 'binary' ? 'binary' : 'json';

/** `createEndpoint` with the format of the test project, unless a test sets one. */
export function createEndpoint(port: Port, options: EndpointOptions = {}): Endpoint {
  return createBaseEndpoint(port, {
    ...(FORMAT === 'binary' ? { format: binaryFormat } : {}),
    ...options,
  });
}
