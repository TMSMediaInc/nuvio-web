// The JavaScript engine plugins run in: the same QuickJS as Desktop, compiled to WebAssembly. Plugin
// code only reaches what the app hands it; it cannot touch the page, its storage or the network.
import { newQuickJSWASMModuleFromVariant, newVariant } from 'quickjs-emscripten-core';
import variant from '@jitl/quickjs-wasmfile-release-sync';

const MEMORY_LIMIT = 256 * 1024 * 1024;
const STACK_LIMIT = 1024 * 1024;
// Plugins share the page's thread, so one that never yields is stopped instead of freezing the app.
const SLICE_MS = 10000;

let loading = null;
const defaultWasm = () => new URL('quickjs.wasm', import.meta.url).href;

export function load(options = { wasmLocation: defaultWasm() }) {
  loading ??= newQuickJSWASMModuleFromVariant(newVariant(variant, options)).catch((error) => { loading = null; throw error; });
  return loading;
}

export async function createEngine(options) {
  const quickjs = await load(options);
  const runtime = quickjs.newRuntime();
  runtime.setMemoryLimit(MEMORY_LIMIT);
  runtime.setMaxStackSize(STACK_LIMIT);
  let deadline = Infinity;
  runtime.setInterruptHandler(() => Date.now() > deadline);
  const vm = runtime.newContext();
  const pending = new Set();
  let closed = false;

  const toHost = (handle) => {
    const type = vm.typeof(handle);
    if (type === 'object' || type === 'function' || type === 'symbol') {
      if (vm.eq(handle, vm.null)) return null;
      try { return vm.getString(handle); } catch (e) { return '[object]'; }
    }
    if (type === 'undefined') return null;
    const value = vm.dump(handle);
    return typeof value === 'bigint' ? String(value) : value;
  };
  const toGuest = (value) => {
    if (value == null) return vm.null;
    if (typeof value === 'string') return vm.newString(value);
    if (typeof value === 'number') return vm.newNumber(value);
    if (typeof value === 'boolean') return value ? vm.true : vm.false;
    return vm.newString(String(value));
  };
  const describe = (handle) => {
    const error = vm.dump(handle);
    handle.dispose();
    return error && error.message ? `${error.name || 'Error'}: ${error.message}` : String(error);
  };
  const slice = (work) => { deadline = Date.now() + SLICE_MS; try { return work(); } finally { deadline = Infinity; } };
  const drain = () => {
    const result = slice(() => runtime.executePendingJobs());
    if (result.error) console.warn('Plugin:', describe(result.error)); else result.dispose();
  };

  const define = (owner, name, body) => {
    const parent = owner ? vm.getProp(vm.global, owner) : vm.global;
    const fn = vm.newFunction(name, body);
    vm.setProp(parent, name, fn);
    fn.dispose();
    if (owner) parent.dispose();
  };

  return {
    defineObject(name) {
      const object = vm.newObject();
      vm.setProp(vm.global, name, object);
      object.dispose();
    },
    // callback(args) returns the value, or an Error for the plugin to catch.
    defineFunction(owner, name, callback) {
      define(owner, name, (...args) => {
        const value = callback(args.map(toHost));
        if (value instanceof Error) throw value;
        return toGuest(value);
      });
    },
    // callback(args, settle) answers later with settle(value or Error).
    defineAsync(name, callback) {
      define(null, name, (...args) => {
        const promise = vm.newPromise();
        pending.add(promise);
        callback(args.map(toHost), (value) => {
          if (closed || !pending.delete(promise)) return;
          if (value instanceof Error) {
            const error = vm.newError(value.message);
            promise.reject(error);
            error.dispose();
          } else {
            const result = toGuest(value);
            promise.resolve(result);
            result.dispose();
          }
          promise.dispose();
          drain();
        });
        return promise.handle.dup();
      });
    },
    evaluate(code, filename) {
      const result = slice(() => vm.evalCode(code, filename));
      if (result.error) throw new Error(describe(result.error));
      result.value.dispose();
      drain();
    },
    close() {
      if (closed) return;
      closed = true;
      try {
        pending.forEach((promise) => promise.dispose());
        vm.dispose();
        runtime.dispose();
      } catch (error) {
        // The engine refuses to work after a failed clean-up; the next plugin gets a new one.
        loading = null;
      }
    },
  };
}
