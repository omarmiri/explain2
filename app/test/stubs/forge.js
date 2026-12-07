// Stand-ins for the @forge/* packages so pure logic can run under `node --test`.
// Tests swap behaviour through globalThis.__forge (chat responses, kvs contents).

const state = (globalThis.__forge ??= { store: new Map(), chat: async () => ({}) });

export const kvs = {
  get: async (key) => state.store.get(key),
  set: async (key, value) => void state.store.set(key, value),
  delete: async (key) => void state.store.delete(key),
};
export const storage = kvs;
export const chat = (params) => state.chat(params);
export const route = (strings, ...values) => strings.reduce((out, s, i) => out + s + (i < values.length ? values[i] : ''), '');
export class Queue {
  async push() {}
}
export class Resolver {
  define() {}
  getDefinitions() {
    return {};
  }
}
const api = { asApp: () => ({}), asUser: () => ({}) };
export const getAppContext = () => ({ appAri: { appId: 'app-1' }, environmentAri: { environmentId: 'env-1' } });
export default api;
