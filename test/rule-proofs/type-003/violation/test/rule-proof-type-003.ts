export function parseState(text: string): { entity_id: string; state: string } {
  const state: { entity_id: string; state: string } = JSON.parse(text);
  return state;
}
