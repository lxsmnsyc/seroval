declare const T: unknown;

const RETURN = (): unknown => T;
const SERIALIZED_RETURN = /* @__PURE__ */ RETURN.toString();

// Needs no fallback for stripped source (see `getFunctionSource` in
// `constructors.ts`): a stripped `toString()` keeps the arrow or `function`
// head, and either branch below outputs valid code.
const IS_MODERN = /* @__PURE__ */ SERIALIZED_RETURN.includes('=>');

export function createFunction(parameters: string[], body: string): string {
  if (IS_MODERN) {
    const joined = parameters.length === 1 ? parameters[0] : '(' + parameters.join(',') + ')';
    return joined + '=>' + (body.startsWith('{') ? '(' + body + ')' : body);
  }
  return 'function(' + parameters.join(',') + '){return ' + body + '}';
}

export function createEffectfulFunction(parameters: string[], body: string): string {
  if (IS_MODERN) {
    const joined = parameters.length === 1 ? parameters[0] : '(' + parameters.join(',') + ')';
    return joined + '=>{' + body + '}';
  }
  return 'function(' + parameters.join(',') + '){' + body + '}';
}
