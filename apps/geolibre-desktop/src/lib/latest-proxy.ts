type Indexable = Record<PropertyKey, unknown>;

function isIndexable(value: unknown): value is Indexable {
  return (typeof value === "object" && value !== null) || typeof value === "function";
}

function resolvePath(root: unknown, path: readonly PropertyKey[]): unknown {
  let value = root;
  for (const key of path) {
    if (!isIndexable(value)) return undefined;
    value = value[key];
  }
  return value;
}

function proxyAt(getLatest: () => unknown, path: readonly PropertyKey[]): Indexable {
  /** One property of whatever the view resolves to now, as the `get` trap hands it out. */
  const read = (key: PropertyKey): unknown => {
    const parent = resolvePath(getLatest(), path);
    if (!isIndexable(parent)) return undefined;
    const value = parent[key];
    if (typeof value === "function") {
      // Re-resolve on every call so a handler captured once (say, a command's
      // `run`) always reaches the newest function at that path, invoked on its
      // own parent so methods keep their `this`.
      return (...args: unknown[]) => {
        const latestParent = resolvePath(getLatest(), path);
        if (!isIndexable(latestParent)) return undefined;
        const latest = latestParent[key];
        return typeof latest === "function"
          ? (latest as (...a: unknown[]) => unknown).apply(latestParent, args)
          : undefined;
      };
    }
    if (typeof value === "object" && value !== null) return proxyAt(getLatest, [...path, key]);
    return value;
  };

  return new Proxy({} as Indexable, {
    // The keys and descriptors come from whatever the view currently resolves
    // to, so spreading a view copies the object it views rather than nothing.
    // Without these a `{ ...view }` silently produced `{}` — the proxy's own
    // target is an empty object — and a consumer that rebuilds an object by
    // spreading it (the plugin manager's per-plugin app API scope does) lost
    // every property it did not name. The descriptors are reported
    // configurable and writable because the target holds no own property to
    // match, which a non-configurable report would violate; the values
    // themselves still come from `get`, so a copied function is the
    // re-resolving wrapper below rather than a frozen snapshot.
    ownKeys() {
      const parent = resolvePath(getLatest(), path);
      return isIndexable(parent) ? Reflect.ownKeys(parent) : [];
    },
    getOwnPropertyDescriptor(_target, key) {
      const parent = resolvePath(getLatest(), path);
      if (!isIndexable(parent)) return undefined;
      const descriptor = Reflect.getOwnPropertyDescriptor(parent, key);
      if (!descriptor) return undefined;
      return {
        configurable: true,
        enumerable: descriptor.enumerable,
        writable: true,
        value: read(key),
      };
    },
    has(_target, key) {
      const parent = resolvePath(getLatest(), path);
      return isIndexable(parent) ? key in parent : false;
    },
    get(_target, key) {
      return read(key);
    },
  });
}

/**
 * A read-through view of an object that always resolves against its newest
 * version.
 *
 * Primitives are read from `getLatest()` when accessed. Functions come back as
 * wrappers that look the function up again when called, and nested objects as
 * further views, so something captured from the view once — a handler stored in
 * a memoized list, `obj.nested.method`, `ref.current?.method()` — still calls
 * the version current at call time rather than the one current when captured.
 *
 * Use it to memoize work that captures many unstable callbacks but only
 * depends on a few values: memoize on those values and hand the builder this
 * view instead of the raw object.
 *
 * Enumeration (`Object.keys`, spread) and `in` read the newest version too, so
 * `{ ...view }` copies that object's own enumerable properties — its functions
 * as the re-resolving wrappers, its nested objects as further views — rather
 * than coming back empty. Writes are still not supported.
 *
 * Args:
 *   getLatest: Returns the current version of the object.
 *
 * Returns:
 *   A view typed as the object itself. Property reads, calls, enumeration and
 *   `in` are supported; writes see an empty object.
 */
export function createLatestProxy<T extends object>(getLatest: () => T): T {
  return proxyAt(getLatest, []) as T;
}
