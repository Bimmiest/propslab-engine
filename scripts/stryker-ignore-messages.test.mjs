import { describe, it, expect } from 'vitest';
import { isDiagnosticMessage, strykerPlugins } from './stryker-ignore-messages.mjs';

// The plugin reads only `node` and `parentPath` of Babel's NodePath, so plain
// objects in the shape of Babel's AST stand in for a parse.
const id = (name) => ({ type: 'Identifier', name });
const text = { type: 'TemplateLiteral' };
const prop = (key, value, computed = false) => ({ type: 'ObjectProperty', key, value, computed });

function pathTo(value, siblings, key = id('message')) {
  const property = prop(key, value);
  const object = { type: 'ObjectExpression', properties: [...siblings, property] };
  return { node: value, parentPath: { node: property, parentPath: { node: object } } };
}

describe('stryker-ignore-messages', () => {
  it('ignores the message of an object that has a code', () => {
    expect(isDiagnosticMessage(pathTo(text, [prop(id('code'), {})]))).toBe(true);
    expect(isDiagnosticMessage(pathTo(text, [prop({ type: 'StringLiteral', value: 'code' }, {})]))).toBe(true);
  });

  it('keeps a message with no code beside it, such as the reason of regexError', () => {
    expect(isDiagnosticMessage(pathTo(text, [prop(id('offset'), {})]))).toBe(false);
  });

  it('keeps every other property of a diagnostic, and the key of the message', () => {
    expect(isDiagnosticMessage(pathTo(text, [prop(id('code'), {})], id('reason')))).toBe(false);
    const path = pathTo(text, [prop(id('code'), {})]);
    expect(isDiagnosticMessage({ node: path.parentPath.node.key, parentPath: path.parentPath })).toBe(false);
  });

  it('keeps a computed key, whose name is not known', () => {
    const computedMessage = pathTo(text, [prop(id('code'), {})]);
    computedMessage.parentPath.node.computed = true;
    expect(isDiagnosticMessage(computedMessage)).toBe(false);
    expect(isDiagnosticMessage(pathTo(text, [prop(id('code'), {}, true)]))).toBe(false);
  });

  it('keeps a node with no parent, such as the program', () => {
    expect(isDiagnosticMessage({ node: text })).toBe(false);
  });

  it('gives Stryker the reason for each mutant that it ignores', () => {
    const [plugin] = strykerPlugins;
    expect(plugin.name).toBe('diagnostic-message');
    expect(plugin.value.shouldIgnore(pathTo(text, [prop(id('code'), {})]))).toMatch(/code-style\.md/);
    expect(plugin.value.shouldIgnore({ node: text })).toBeUndefined();
  });
});
