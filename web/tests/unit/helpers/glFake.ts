/**
 * A recording WebGL2 stand-in for the tree/house template tests.
 *
 * Every call is recorded; `state.failCreateAt` makes the Nth `create*` call
 * return null (a driver refusing an object) and `state.throwBufferData` makes
 * any `bufferData` throw (an upload failure).
 */
export type Call = [string, unknown[]];

export interface FakeGl {
  gl: WebGL2RenderingContext;
  calls: Call[];
  count(name: string): number;
  state: {
    nextId: number;
    createCount: number;
    failCreateAt: number;
    throwBufferData: boolean;
  };
}

export function fakeGl(): FakeGl {
  const calls: Call[] = [];
  const constants = new Map<string, number>();
  const state = { nextId: 1, createCount: 0, failCreateAt: 0, throwBufferData: false };
  const gl = new Proxy(
    {},
    {
      get(_target, prop: string) {
        if (typeof prop !== 'string') return undefined;
        if (/^[A-Z0-9_]+$/.test(prop)) {
          if (!constants.has(prop)) constants.set(prop, constants.size + 1);
          return constants.get(prop);
        }
        return (...args: unknown[]) => {
          calls.push([prop, args]);
          if (prop.startsWith('create')) {
            state.createCount += 1;
            if (state.failCreateAt === state.createCount) return null;
            return { id: state.nextId++, kind: prop };
          }
          if (prop === 'bufferData' && state.throwBufferData) {
            throw new Error('bufferData refused');
          }
          return undefined;
        };
      },
    },
  ) as unknown as WebGL2RenderingContext;
  const count = (name: string) => calls.filter(([n]) => n === name).length;
  return { gl, calls, count, state };
}
