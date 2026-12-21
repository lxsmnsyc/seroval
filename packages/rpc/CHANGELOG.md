# @seroval/rpc

## 0.1.2

### Patch Changes

- 2313eef: Harden how endpoints handle values received from the other end.

## 0.1.1

### Patch Changes

- c1c7f1d: Publish the built files. The 0.1.0 package held only its README, license and `package.json`, so every import of it failed.

## 0.1.0

### Minor Changes

- 801f578: Add the `format` option to `createEndpoint` and the `@seroval/rpc/binary` entry point, whose `binaryFormat` sends values in seroval's binary mode.

  The peer ranges rise to `seroval` `^1.9.0` and `@seroval/transport` `^0.2.0`, because `@seroval/rpc/binary` needs both.
