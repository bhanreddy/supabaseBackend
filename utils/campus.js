const designs = new Set(['modern', 'courtyard', 'heritage']);

export const isCampusDesign = value => designs.has(value);
export function schoolPrimaryColor(value) {
  return typeof value === 'string' && /^#[0-9a-f]{6}$/i.test(value.trim()) ? value.trim() : null;
}
