import "./helpers/dom";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import type {
  GeoLibreAppAPI,
  GeoLibreDroppedFile,
  GeoLibreDroppedFileInfo,
  GeoLibreFileHandler,
  GeoLibreRightPanelRegistration,
  GeoLibreToolbarMenu,
} from "../packages/plugins/src/types";

const { useAppStore } = await import("../packages/core/src");
const { cngMapPlugin, CNG_MAP_PLUGIN_ID } = await import("../packages/plugins/src/plugins/cng-map");

function sample(name: string): string {
  return readFileSync(
    fileURLToPath(new URL(`./helpers/cng-map-samples/${name}.map.json`, import.meta.url)),
    "utf8",
  );
}

/** A dropped file backed by a string, as the host hands one to a handler. */
function droppedFile(name: string, text: string): GeoLibreDroppedFile {
  return {
    name,
    size: text.length,
    text: async () => text,
    arrayBuffer: async () => new TextEncoder().encode(text).buffer as ArrayBuffer,
  };
}

interface Host {
  app: GeoLibreAppAPI;
  handlers: GeoLibreFileHandler[];
  menus: GeoLibreToolbarMenu[];
  panels: GeoLibreRightPanelRegistration[];
  opened: string[];
  exported: { filename: string; content: string }[];
}

/** The slice of the app API this plugin touches, recording what it was given. */
function host(overrides: Partial<GeoLibreAppAPI> = {}): Host {
  const handlers: GeoLibreFileHandler[] = [];
  const menus: GeoLibreToolbarMenu[] = [];
  const panels: GeoLibreRightPanelRegistration[] = [];
  const opened: string[] = [];
  const exported: { filename: string; content: string }[] = [];
  const app = {
    translate: (_key: string, fallback: string) => fallback,
    registerFileHandler: (handler: GeoLibreFileHandler) => {
      handlers.push(handler);
      return () => {
        handlers.splice(handlers.indexOf(handler), 1);
      };
    },
    registerToolbarMenu: (menu: GeoLibreToolbarMenu) => {
      menus.push(menu);
      return () => {
        menus.splice(menus.indexOf(menu), 1);
      };
    },
    registerRightPanel: (panel: GeoLibreRightPanelRegistration) => {
      panels.push(panel);
      return () => {
        panels.splice(panels.indexOf(panel), 1);
      };
    },
    openRightPanel: (id: string) => {
      opened.push(id);
      return true;
    },
    closeRightPanel: () => true,
    exportTextFile: (filename: string, content: string) => {
      exported.push({ filename, content });
    },
    ...overrides,
  } as unknown as GeoLibreAppAPI;
  return { app, handlers, menus, panels, opened, exported };
}

describe("the cng-map built-in plugin", () => {
  it("registers a file handler, a toolbar menu and a report panel, and undoes them", () => {
    const created = host();
    cngMapPlugin.activate?.(created.app);

    assert.equal(created.handlers.length, 1);
    const handler = created.handlers[0];
    assert.deepEqual(handler.dataTypes, ["cng-map"]);
    assert.deepEqual(handler.extensions, [".json", ".map.json"]);

    assert.deepEqual(
      created.menus[0].items.map((item) => item.id),
      ["cng-map-open", "cng-map-export", "cng-map-separator", "cng-map-report"],
    );
    assert.equal(created.panels.length, 1);

    cngMapPlugin.deactivate?.(created.app);
    assert.deepEqual(
      [created.handlers.length, created.menus.length, created.panels.length],
      [0, 0, 0],
    );
  });

  it("claims a .map.json and leaves a plain .json alone", async () => {
    const created = host();
    cngMapPlugin.activate?.(created.app);
    const files: GeoLibreDroppedFileInfo[] = [
      { name: "a.map.json", size: 10 },
      { name: "b.json", size: 10 },
    ];
    assert.deepEqual(
      (await created.handlers[0].claim(files)).map((file) => file.name),
      ["a.map.json"],
    );
    cngMapPlugin.deactivate?.(created.app);
  });

  it("loads a dropped document into the store and opens the report", async () => {
    const created = host();
    cngMapPlugin.activate?.(created.app);
    await created.handlers[0].open([
      droppedFile("us-county-income.map.json", sample("us-county-income")),
    ]);

    const state = useAppStore.getState();
    assert.equal(state.projectName, "What a household makes, county by county");
    assert.deepEqual(
      state.layers.map((layer) => layer.id),
      ["county-income"],
    );
    // The import degraded to an alternate delivery, which is a reportable loss,
    // so the panel is opened rather than the loss going unmentioned.
    assert.deepEqual(created.opened, ["cng-map-panel"]);
    cngMapPlugin.deactivate?.(created.app);
  });

  it("validates bytes in open(), since a dataType hint skips claim()", async () => {
    const created = host();
    cngMapPlugin.activate?.(created.app);
    await assert.rejects(
      () => Promise.resolve(created.handlers[0].open([droppedFile("x.map.json", "not json")])),
      /not JSON/,
    );
    await assert.rejects(
      () =>
        Promise.resolve(
          created.handlers[0].open([droppedFile("x.map.json", '{"type":"FeatureCollection"}')]),
        ),
      /not a Cloud-Native Map/,
    );
    cngMapPlugin.deactivate?.(created.app);
  });

  it("exports the current project as a .map.json through the host's save path", () => {
    const created = host({
      getProjectSnapshot: () => {
        const state = useAppStore.getState();
        return {
          version: "0.2.0",
          name: state.projectName,
          mapView: state.mapView,
          basemapStyleUrl: state.basemapStyleUrl,
          basemapVisible: state.basemapVisible,
          basemapOpacity: state.basemapOpacity,
          layers: state.layers,
          layerGroups: state.layerGroups,
          styles: {},
          preferences: state.preferences,
          metadata: {},
        };
      },
    });
    cngMapPlugin.activate?.(created.app);
    const exportItem = created.menus[0].items.find((item) => item.id === "cng-map-export");
    assert.ok(exportItem && "onSelect" in exportItem);
    exportItem.onSelect();

    assert.equal(created.exported.length, 1);
    assert.match(created.exported[0].filename, /\.map\.json$/);
    const document = JSON.parse(created.exported[0].content) as Record<string, unknown>;
    assert.equal(document.type, "Map");
    assert.equal(document.map_version, "0.1.0");
    assert.equal(document["geolibre:version"], "0.2.0");
    cngMapPlugin.deactivate?.(created.app);
  });

  it("refuses to export on a host that cannot read the project", () => {
    const created = host({ getProjectSnapshot: undefined });
    cngMapPlugin.activate?.(created.app);
    const exportItem = created.menus[0].items.find((item) => item.id === "cng-map-export");
    assert.ok(exportItem && "onSelect" in exportItem);
    assert.throws(() => exportItem.onSelect(), /cannot read the project/);
    cngMapPlugin.deactivate?.(created.app);
  });

  it("keeps its id in step with the catalog", () => {
    assert.equal(CNG_MAP_PLUGIN_ID, "cng-map");
    assert.equal(cngMapPlugin.id, "cng-map");
  });
});
