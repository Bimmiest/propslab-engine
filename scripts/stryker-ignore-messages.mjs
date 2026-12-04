// @ts-check
import { PluginKind, declareValuePlugin } from '@stryker-mutator/api/plugin';

const REASON =
  'The words of a diagnostic message: a test asserts the code and the data, not the message (docs/code-style.md).';

/**
 * @param {any} property An ObjectProperty node.
 * @param {string} name
 */
const keyIs = (property, name) =>
  property.type === 'ObjectProperty' &&
  !property.computed &&
  (property.key.type === 'Identifier' ? property.key.name : property.key.value) === name;

/**
 * True for the value of `message` in an object literal that also has a `code`:
 * the text of a diagnostic. Stryker then ignores each mutant inside it.
 *
 * @param {{ node: any, parentPath?: { node: any, parentPath?: { node: any } | null } | null }} path A Babel NodePath.
 */
export function isDiagnosticMessage(path) {
  const property = path.parentPath?.node;
  const object = path.parentPath?.parentPath?.node;
  return (
    property !== undefined &&
    keyIs(property, 'message') &&
    property.value === path.node &&
    object?.type === 'ObjectExpression' &&
    object.properties.some((/** @type {any} */ p) => keyIs(p, 'code'))
  );
}

export const strykerPlugins = [
  declareValuePlugin(PluginKind.Ignore, 'diagnostic-message', {
    shouldIgnore: (path) => (isDiagnosticMessage(/** @type {any} */ (path)) ? REASON : undefined),
  }),
];
