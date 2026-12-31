const typeOf = (value) => (value === null ? 'null' : Array.isArray(value) ? 'array' : typeof value);

/** Problems of a value, as sentences for the caller. Knows the JSON Schema keywords that tools.js uses. */
export function problems(schema, value, at = '') {
  const name = at || 'The arguments';
  const types = [schema.type].flat();
  const type = typeOf(value);
  if (!types.includes(type) && !(type === 'number' && types.includes('integer') && Number.isInteger(value))) {
    return [`${name} must be ${types.join(' or ')}, not ${type}.`];
  }
  if (schema.enum && !schema.enum.includes(value)) return [`${name} must be one of: ${schema.enum.join(', ')}.`];
  const found = [];
  if (type === 'number') {
    if (value < schema.minimum) found.push(`${name} must be at least ${schema.minimum}, not ${value}.`);
    if (value > schema.maximum) found.push(`${name} must be at most ${schema.maximum}, not ${value}.`);
  } else if (type === 'string') {
    if (value.length < schema.minLength) found.push(`${name} must not be empty.`);
    if (value.length > schema.maxLength) found.push(`${name} can have at most ${schema.maxLength} characters.`);
    if (schema.pattern && !new RegExp(schema.pattern).test(value)) found.push(`${name} must match ${schema.pattern}.`);
  } else if (type === 'array') {
    if (value.length > schema.maxItems) return [`${name} can have at most ${schema.maxItems} items, not ${value.length}.`];
    value.forEach((item, i) => found.push(...problems(schema.items, item, `${at}[${i}]`)));
  } else if (type === 'object') {
    const { properties = {}, required = [] } = schema;
    const path = (key) => (at ? `${at}.${key}` : key);
    for (const key of required) if (!Object.hasOwn(value, key)) found.push(`${path(key)} is required.`);
    const known = Object.keys(properties);
    for (const key of Object.keys(value)) {
      if (Object.hasOwn(properties, key)) found.push(...problems(properties[key], value[key], path(key)));
      else found.push(`Unknown argument "${path(key).slice(0, 80)}". ${known.length ? `Known: ${known.join(', ')}.` : 'None are allowed.'}`);
    }
  }
  return found;
}
