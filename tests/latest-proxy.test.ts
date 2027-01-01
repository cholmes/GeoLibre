import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createLatestProxy } from "../apps/geolibre-desktop/src/lib/latest-proxy";
import {
  buildToolbarCommands,
  type ToolbarCommandContext,
} from "../apps/geolibre-desktop/src/components/layout/toolbar/toolbar-commands";
import { PluginManager } from "../packages/plugins/src/plugin-manager";
import type { GeoLibreAppAPI } from "../packages/plugins/src/types";

interface Shape {
  label: string;
  run: () => string;
  nested: { method: () => string; flag: boolean };
  ref: { current: { zoomIn: () => string } | null };
  ids: ReadonlySet<string>;
  list: readonly number[];
}

function version(tag: string, engine: Shape["ref"]["current"]): Shape {
  return {
    label: tag,
    run: () => `run:${tag}`,
    nested: { method: () => `nested:${tag}`, flag: tag === "b" },
    ref: { current: engine },
    ids: new Set([tag]),
    list: tag === "a" ? [1] : [1, 2],
  };
}

describe("createLatestProxy", () => {
  it("calls the newest function behind a handler captured earlier", () => {
    let latest = version("a", null);
    const view = createLatestProxy(() => latest);
    const run = view.run;
    const method = view.nested.method;
    latest = version("b", null);
    assert.equal(run(), "run:b");
    assert.equal(method(), "nested:b");
  });

  it("reads primitives at access time", () => {
    let latest = version("a", null);
    const view = createLatestProxy(() => latest);
    assert.equal(view.label, "a");
    assert.equal(view.nested.flag, false);
    latest = version("b", null);
    assert.equal(view.label, "b");
    assert.equal(view.nested.flag, true);
  });

  it("keeps optional chaining on a ref that empties or fills later", () => {
    let latest = version("a", null);
    const view = createLatestProxy(() => latest);
    const zoom = () => view.ref.current?.zoomIn();
    assert.equal(zoom(), undefined);
    latest = version("b", { zoomIn: () => "zoomed" });
    assert.equal(zoom(), "zoomed");
  });

  it("calls collection methods on the real collection", () => {
    let latest = version("a", null);
    const view = createLatestProxy(() => latest);
    assert.equal(view.ids.has("a"), true);
    assert.deepEqual(
      view.list.map((n) => n * 2),
      [2],
    );
    latest = version("b", null);
    assert.equal(view.ids.has("b"), true);
    assert.deepEqual(
      view.list.filter((n) => n > 1),
      [2],
    );
  });

  it("lets a memoized command list run the current toolbar handlers", () => {
    const calls: string[] = [];
    const contextFor = (tag: string) =>
      new Proxy(
        {
          t: ((key: string) => key) as unknown as ToolbarCommandContext["t"],
          themeMode: "light",
          collaboration: { enabled: false },
          capabilities: { nativeMapInstance: true },
          primaryRenderer: "maplibre",
          plugins: [],
          paletteExcludedPluginIds: new Set<string>(),
          isPluginEngineSupported: () => true,
          isActive: () => false,
          mapControllerRef: { current: null },
          addLayer: new Proxy({}, { get: () => () => calls.push(`addVector:${tag}`) }),
          panels: new Proxy({}, { get: () => ({ visible: false, toggle: () => {} }) }),
          setNewProjectDialogOpen: () => calls.push(`newProject:${tag}`),
        } as Record<PropertyKey, unknown>,
        { get: (target, key) => (key in target ? target[key] : () => {}) },
      ) as unknown as ToolbarCommandContext;
    let latest = contextFor("first");
    const commands = buildToolbarCommands(createLatestProxy(() => latest));
    latest = contextFor("second");
    commands.find((command) => command.id === "project.new")?.run();
    commands.find((command) => command.id === "add.vector")?.run();
    assert.deepEqual(calls, ["newProject:second", "addVector:second"]);
  });
});

describe("spreading a latest view", () => {
  it("copies the object it views, not an empty one", () => {
    let latest = version("a", null);
    const view = createLatestProxy(() => latest);
    const copy = { ...view };
    assert.deepEqual(Object.keys(copy).sort(), ["ids", "label", "list", "nested", "ref", "run"]);
    assert.equal("label" in view, true);
    assert.equal("missing" in view, false);
    // A copied function is still the re-resolving wrapper, so a consumer that
    // rebuilds an object by spreading the view keeps reaching the newest one.
    latest = version("b", null);
    assert.equal(copy.run(), "run:b");
    assert.equal(copy.label, "a", "a primitive is copied by value, as a spread does");
  });

  it("keeps a plugin's whole app API when the manager scopes a view of it", () => {
    // The command palette memoizes its commands against a view of the toolbar
    // context and hands `context.appApi` to the plugin toggle, so the plugin
    // manager scopes a view rather than the app API itself. Its scope rebuilds
    // the object by spreading it, which used to drop every method it does not
    // wrap by name — leaving the Cloud-Native Map plugin's Export with no
    // `getProjectSnapshot` and a "this host cannot read the project" failure.
    const manager = new PluginManager();
    const appApi = {
      registerToolbarMenu: () => () => {},
      exportTextFile: () => {},
      getProjectSnapshot: () => ({ name: "Project" }) as never,
    } as unknown as GeoLibreAppAPI;
    let scoped!: GeoLibreAppAPI;
    manager.register({
      id: "view-scoped",
      name: "View Scoped",
      version: "0.1.0",
      activate: (api) => {
        scoped = api;
      },
      deactivate: () => undefined,
    });

    assert.equal(manager.activate("view-scoped", createLatestProxy(() => appApi)), true);
    assert.equal(typeof scoped.registerToolbarMenu, "function", "the wrapped registration");
    assert.equal(typeof scoped.exportTextFile, "function", "a plain pass-through");
    assert.equal(scoped.getProjectSnapshot?.().name, "Project");
  });
});
