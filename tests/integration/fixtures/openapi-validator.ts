// A strict validator for the JSON Schema subset docs/openapi.yaml uses. It throws on any keyword it does not
// implement, so a schema can never carry a constraint this test silently ignores. Extend it before using a new one.

export type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
type JsonObject = { [key: string]: Json };

const ANNOTATIONS = new Set(['description', 'title', 'examples', 'example', 'deprecated', 'readOnly', 'writeOnly', 'default']);
const KEYWORDS = new Set(['$ref', 'type', 'const', 'enum', 'properties', 'required', 'additionalProperties',
  'propertyNames', 'minProperties', 'maxProperties', 'items', 'minItems', 'maxItems', 'minimum', 'maximum',
  'minLength', 'maxLength', 'pattern', 'format', 'oneOf']);
const DATE_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;

export function isObject(value: unknown): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function same(left: unknown, right: unknown): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}

function typeMatches(type: Json, value: unknown): boolean {
  switch (type) {
    case 'null': return value === null;
    case 'boolean': return typeof value === 'boolean';
    case 'string': return typeof value === 'string';
    case 'integer': return Number.isSafeInteger(value);
    case 'number': return typeof value === 'number' && Number.isFinite(value);
    case 'array': return Array.isArray(value);
    case 'object': return isObject(value);
    default: throw new Error(`Unsupported schema type ${JSON.stringify(type)}`);
  }
}

export function createValidator(document: Json) {
  function resolve(ref: string): Json {
    if (!ref.startsWith('#/')) throw new Error(`Only local references are supported: ${ref}`);
    let node: Json | undefined = document;
    for (const key of ref.slice(2).split('/')) node = isObject(node) ? node[key] : undefined;
    if (node === undefined) throw new Error(`Unresolved reference ${ref}`);
    return node;
  }

  function check(schema: Json, value: unknown, at: string): string[] {
    if (schema === true) return [];
    if (schema === false) return [`${at}: no value is allowed`];
    if (!isObject(schema)) throw new Error(`Invalid schema at ${at}`);
    for (const key of Object.keys(schema)) {
      if (!KEYWORDS.has(key) && !ANNOTATIONS.has(key) && !key.startsWith('x-')) {
        throw new Error(`Unsupported schema keyword "${key}" at ${at}. Extend tests/integration/fixtures/openapi-validator.ts first.`);
      }
    }
    const problems: string[] = [];
    if (typeof schema.$ref === 'string') problems.push(...check(resolve(schema.$ref), value, at));
    if (schema.type !== undefined) {
      const types = Array.isArray(schema.type) ? schema.type : [schema.type];
      if (!types.some(type => typeMatches(type, value))) return [...problems, `${at}: expected ${types.join(' or ')}`];
    }
    if ('const' in schema && !same(schema.const, value)) problems.push(`${at}: expected ${JSON.stringify(schema.const)}`);
    if (Array.isArray(schema.enum) && !schema.enum.some(option => same(option, value))) {
      problems.push(`${at}: ${JSON.stringify(value)} is not one of ${JSON.stringify(schema.enum)}`);
    }
    if (typeof value === 'string') {
      const length = [...value].length;
      if (typeof schema.minLength === 'number' && length < schema.minLength) problems.push(`${at}: shorter than ${schema.minLength}`);
      if (typeof schema.maxLength === 'number' && length > schema.maxLength) problems.push(`${at}: longer than ${schema.maxLength}`);
      if (typeof schema.pattern === 'string' && !new RegExp(schema.pattern, 'u').test(value)) {
        problems.push(`${at}: ${JSON.stringify(value)} does not match ${schema.pattern}`);
      }
      if (schema.format === 'date-time' && (!DATE_TIME.test(value) || Number.isNaN(Date.parse(value)))) {
        problems.push(`${at}: not a date-time`);
      } else if (schema.format !== undefined && schema.format !== 'date-time') {
        throw new Error(`Unsupported format ${JSON.stringify(schema.format)} at ${at}`);
      }
    }
    if (typeof value === 'number') {
      if (typeof schema.minimum === 'number' && value < schema.minimum) problems.push(`${at}: below ${schema.minimum}`);
      if (typeof schema.maximum === 'number' && value > schema.maximum) problems.push(`${at}: above ${schema.maximum}`);
    }
    if (Array.isArray(value)) {
      if (typeof schema.minItems === 'number' && value.length < schema.minItems) problems.push(`${at}: fewer than ${schema.minItems} items`);
      if (typeof schema.maxItems === 'number' && value.length > schema.maxItems) problems.push(`${at}: more than ${schema.maxItems} items`);
      if (schema.items !== undefined) value.forEach((item, index) => problems.push(...check(schema.items!, item, `${at}[${index}]`)));
    }
    if (isObject(value)) {
      const keys = Object.keys(value);
      const properties = isObject(schema.properties) ? schema.properties : {};
      if (Array.isArray(schema.required)) {
        for (const key of schema.required) if (typeof key === 'string' && !(key in value)) problems.push(`${at}: missing ${key}`);
      }
      for (const key of keys) {
        if (key in properties) problems.push(...check(properties[key]!, value[key], `${at}.${key}`));
        else if (schema.additionalProperties === false) problems.push(`${at}: undocumented property ${key}`);
        else if (schema.additionalProperties !== undefined) problems.push(...check(schema.additionalProperties, value[key], `${at}.${key}`));
        if (schema.propertyNames !== undefined) problems.push(...check(schema.propertyNames, key, `${at} key ${key}`));
      }
      if (typeof schema.minProperties === 'number' && keys.length < schema.minProperties) problems.push(`${at}: fewer than ${schema.minProperties} properties`);
      if (typeof schema.maxProperties === 'number' && keys.length > schema.maxProperties) problems.push(`${at}: more than ${schema.maxProperties} properties`);
    }
    if (Array.isArray(schema.oneOf)) {
      const results = schema.oneOf.map(option => check(option, value, at));
      const matches = results.filter(result => result.length === 0).length;
      if (matches !== 1) {
        const closest = results.reduce((best, result) => result.length < best.length ? result : best, results[0] ?? []);
        problems.push(`${at}: matched ${matches} oneOf options${matches === 0 ? ` (closest: ${closest.join('; ')})` : ''}`);
      }
    }
    return problems;
  }

  return {
    resolve,
    /** Returns every problem; an empty list means the value conforms. */
    validate(schema: Json, value: unknown, at = '$'): string[] {
      return check(schema, value, at);
    },
  };
}
