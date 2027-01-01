import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import {
  createEmptyProject,
  DEFAULT_LAYER_STYLE,
  type GeoLibreLayer,
  type GeoLibreProject,
} from "../packages/core/src";
import {
  detectOfficialExtensions,
  exportCngMap,
  unpublishableLayers,
  type CngExportNote,
} from "../packages/plugins/src/cng-map-export";
import type { CngMapDocument } from "../packages/plugins/src/cng-map-document";
import { importCngMap } from "../packages/plugins/src/cng-map-import";

function sample(name: string): string {
  return readFileSync(
    fileURLToPath(new URL(`./helpers/cng-map-samples/${name}.map.json`, import.meta.url)),
    "utf8",
  );
}

function layer(
  overrides: Partial<GeoLibreLayer> & Pick<GeoLibreLayer, "id" | "type">,
): GeoLibreLayer {
  return {
    name: overrides.id,
    source: {},
    visible: true,
    opacity: 1,
    style: { ...DEFAULT_LAYER_STYLE },
    metadata: {},
    ...overrides,
  } as GeoLibreLayer;
}

function project(overrides: Partial<GeoLibreProject> = {}): GeoLibreProject {
  return { ...createEmptyProject("Test map"), ...overrides };
}

function noteFor(notes: CngExportNote[], field: string): CngExportNote | undefined {
  return notes.find((note) => note.field === field);
}

describe("Cloud-Native Map export", () => {
  it("writes a valid document skeleton with the geolibre extension declared", () => {
    const { document } = exportCngMap(
      project({
        layers: [
          layer({
            id: "a",
            type: "geojson",
            source: { type: "geojson", url: "https://e.com/a.geojson" },
          }),
        ],
      }),
      { id: "test-map", updated: "2026-12-31T00:00:00Z" },
    );

    assert.equal(document.type, "Map");
    assert.equal(document.map_version, "0.1.0");
    assert.equal(document.title, "Test map");
    assert.equal(document.id, "test-map");
    assert.equal(document.updated, "2026-12-31T00:00:00Z");
    // Every layer whose symbology the MapLibre subset covers is written as a
    // spec `style` too, so the document declares the styles extension with it.
    assert.deepEqual(document.extensions, [
      "https://cholmes.github.io/cng-map-spec/extensions/geolibre/v0.1.0/schema.json",
      "https://cholmes.github.io/cng-map-spec/extensions/styles/schema.json",
    ]);
    // Required whenever any other `geolibre:` key is present, so GeoLibre can
    // run its own migrations on the verbatim payloads.
    assert.equal(document["geolibre:version"], createEmptyProject("x").version);
    // A fork must never carry its parent's picture as its own.
    assert.equal(document.thumbnail, undefined);
  });

  it("detects the official extensions a document uses, by the fields each owns", () => {
    const document: CngMapDocument = {
      map_version: "0.1.0",
      type: "Map",
      title: "t",
      interaction: { scroll_zoom: false },
      links: [{ href: "https://e.com/parent.map.json", rel: "derived_from" }],
      layers: [
        {
          id: "a",
          source: {
            type: "wms",
            href: "https://e.com/wms",
            layers: ["x"],
            crs: "EPSG:27700",
            alternates: [{ type: "xyz", href: "https://e.com/{z}/{x}/{y}.png", purpose: "faster" }],
          },
          style: { layers: [{ id: "a", type: "fill" }] },
          legend: { entries: [{ label: "x", symbol: { type: "fill", color: "#000" } }] },
          popup: { attributes: ["name"] },
          group: "g",
        },
      ],
      groups: [{ id: "g" }],
    };
    assert.deepEqual(
      detectOfficialExtensions(document),
      [
        "alternates",
        "controls",
        "groups",
        "legends",
        "ogc-services",
        "popups",
        "projections",
        "provenance",
        "styles",
      ].map((name) => `https://cholmes.github.io/cng-map-spec/extensions/${name}/schema.json`),
    );
    // A core-only document declares nothing.
    assert.deepEqual(
      detectOfficialExtensions({
        map_version: "0.1.0",
        type: "Map",
        title: "t",
        layers: [{ id: "a", source: { type: "geojson", href: "https://e.com/a.geojson" } }],
      }),
      [],
    );
  });

  it("declares detected official extensions alongside the geolibre one", () => {
    const { document } = exportCngMap(
      project({
        layers: [
          layer({
            id: "roads",
            type: "wms",
            source: { type: "wms", url: "https://e.com/wms", layers: "roads" },
            popup: { click: true, fields: [{ field: "name" }] },
          } as Partial<GeoLibreLayer> & Pick<GeoLibreLayer, "id" | "type">),
        ],
        layerGroups: [{ id: "g", name: "Group", collapsed: false, visible: true, opacity: 1 }],
      }),
    );
    const names = (document.extensions ?? []).sort();
    assert.deepEqual(names, [
      "https://cholmes.github.io/cng-map-spec/extensions/geolibre/v0.1.0/schema.json",
      "https://cholmes.github.io/cng-map-spec/extensions/groups/schema.json",
      "https://cholmes.github.io/cng-map-spec/extensions/ogc-services/schema.json",
      "https://cholmes.github.io/cng-map-spec/extensions/popups/schema.json",
    ]);
  });

  it("writes the basemap as a maplibre-style layer and omits an offline sentinel", () => {
    const styled = exportCngMap(
      project({ basemapStyleUrl: "https://tiles.example.com/style.json", basemapOpacity: 0.8 }),
    );
    assert.deepEqual(styled.document.basemap?.source, {
      type: "maplibre-style",
      href: "https://tiles.example.com/style.json",
    });
    assert.equal(styled.document.basemap?.opacity, 0.8);

    // A blank background is no basemap, and a `geolibre://` sentinel names an
    // offline archive nothing else can resolve.
    assert.equal(exportCngMap(project({ basemapStyleUrl: "" })).document.basemap, undefined);
    assert.equal(
      exportCngMap(project({ basemapStyleUrl: "geolibre://basemap/offline" })).document.basemap,
      undefined,
    );
  });

  it("writes view.bbox when the project has one, else center and zoom", () => {
    const boxed = exportCngMap(
      project({ mapView: { center: [1, 2], zoom: 5, bearing: 0, pitch: 0, bbox: [0, 0, 2, 2] } }),
    );
    assert.deepEqual(boxed.document.view, { bbox: [0, 0, 2, 2] });

    const camera = exportCngMap(
      project({ mapView: { center: [1, 2], zoom: 5, bearing: 45, pitch: 30 } }),
    );
    assert.deepEqual(camera.document.view, { center: [1, 2], zoom: 5, bearing: 45, pitch: 30 });
  });

  it("writes extent.zoom_range, never the 0.1.0 spelling", () => {
    const base = project();
    base.preferences.map.restrictBounds = true;
    base.preferences.map.bounds = [-10, -10, 10, 10];
    base.preferences.map.minZoom = 3;
    base.preferences.map.maxZoom = 12;
    const { document } = exportCngMap(base);
    assert.deepEqual(document.extent, { bbox: [-10, -10, 10, 10], zoom_range: [3, 12] });
    assert.equal("minzoom" in (document.extent ?? {}), false);
    assert.equal("maxzoom" in (document.extent ?? {}), false);
  });

  it("writes each layer type onto the matching core source arm", () => {
    const { document } = exportCngMap(
      project({
        layers: [
          layer({
            id: "tiles",
            type: "pmtiles",
            source: {
              type: "vector",
              url: "pmtiles://https://e.com/a.pmtiles",
              sourceLayers: ["buildings"],
              tileType: "vector",
            },
          }),
          layer({
            id: "imagery",
            type: "xyz",
            source: { type: "raster", tiles: ["https://e.com/{z}/{x}/{y}.png"], maxzoom: 18 },
          }),
          layer({
            id: "service",
            type: "wms",
            source: {
              type: "raster",
              tiles: ["https://e.com/wms?BBOX={bbox-epsg-3857}"],
              url: "https://e.com/wms",
              layers: "topp:states",
            },
          }),
          layer({
            id: "scene",
            type: "cog",
            source: { type: "raster", url: "https://e.com/s.tif" },
            metadata: { rasterState: { bands: [1], rescale: [[0, 100]], colormap: "viridis" } },
          }),
        ],
      }),
    );

    assert.deepEqual(document.layers?.[0].source, {
      type: "pmtiles",
      // The `pmtiles://` protocol address is GeoLibre's; the spec holds the URL.
      href: "https://e.com/a.pmtiles",
      data_type: "vector",
      source_layers: ["buildings"],
    });
    assert.deepEqual(document.layers?.[1].source, {
      type: "xyz",
      href: "https://e.com/{z}/{x}/{y}.png",
      max_tile_zoom: 18,
    });
    assert.deepEqual(document.layers?.[2].source, {
      type: "wms",
      href: "https://e.com/wms",
      layers: ["topp:states"],
    });
    assert.deepEqual(document.layers?.[3].source, {
      type: "cog",
      href: "https://e.com/s.tif",
      bidx: [1],
      rescale: [[0, 100]],
      colormap_name: "viridis",
    });
  });

  it("declares what it dropped, in terms the user can act on", () => {
    const { dropped } = exportCngMap(
      project({
        layers: [
          layer({ id: "scan", type: "lidar", source: { url: "https://e.com/a.copc.laz" } }),
          layer({ id: "tiles", type: "3d-tiles", source: { url: "https://e.com/t.json" } }),
          layer({
            id: "bulky",
            type: "geojson",
            // A layer whose features live only in the project and are too large
            // to inline cannot be made resolvable from the document alone.
            geojson: {
              type: "FeatureCollection",
              features: Array.from({ length: 4000 }, (_unused, index) => ({
                type: "Feature" as const,
                properties: { name: `feature-${index}`, note: "x".repeat(64) },
                geometry: { type: "Point" as const, coordinates: [index / 100, index / 100] },
              })),
            },
          }),
        ],
        selectedLayerId: "tiles",
      }),
    );

    assert.equal(noteFor(dropped, "layer type `lidar`")?.count, 1);
    assert.match(noteFor(dropped, "layer type `3d-tiles`")!.message, /no equivalent/);
    assert.match(noteFor(dropped, "layer.geojson")!.message, /too large to inline/);
    // `active_layer` is reserved and undefined in 0.1.
    assert.match(noteFor(dropped, "selectedLayerId")!.message, /reserved/);
  });

  it("inlines a small GeoJSON layer so the document resolves on its own", () => {
    const { document, dropped } = exportCngMap(
      project({
        layers: [
          layer({
            id: "pins",
            type: "geojson",
            geojson: {
              type: "FeatureCollection",
              features: [
                {
                  type: "Feature",
                  properties: { name: "a" },
                  geometry: { type: "Point", coordinates: [1, 2] },
                },
              ],
            },
          }),
        ],
      }),
    );
    assert.equal(document.layers?.[0].source.type, "geojson");
    assert.equal((document.layers?.[0].source.data as { features: unknown[] }).features.length, 1);
    assert.equal(noteFor(dropped, "layer.geojson"), undefined);
  });

  it("declares what it carried, distinct from what it dropped", () => {
    const base = project({
      layers: [
        layer({
          id: "a",
          type: "geojson",
          source: { type: "geojson", url: "https://e.com/a.geojson" },
          joins: [{ id: "j", joinLayerId: "b", targetField: "k", joinField: "k" }],
          quickFilters: [
            { id: "q", field: "name", kind: "value" },
          ] as unknown as GeoLibreLayer["quickFilters"],
        }),
      ],
      storymap: { chapters: [] } as unknown as GeoLibreProject["storymap"],
      widgets: [{ id: "w", layerId: "a", type: "histogram" }],
    });
    const { document, carried, dropped } = exportCngMap(base);

    // Nothing was lost, and yet the user spent a session blind to these.
    assert.match(noteFor(carried, "layer.joins")!.message, /exactly as given/);
    assert.ok(noteFor(carried, "layer.quickFilters"));
    assert.ok(noteFor(carried, "project.storymap"));
    assert.ok(noteFor(carried, "project.widgets"));
    assert.equal(noteFor(dropped, "layer.joins"), undefined);

    assert.deepEqual(document["geolibre:widgets"], base.widgets);
    assert.deepEqual(
      (document.layers?.[0]["geolibre:layer"] as Record<string, unknown>).joins,
      base.layers[0].joins,
    );
  });

  it("redacts credentials before writing anything", () => {
    const base = project({
      layers: [
        layer({
          id: "a",
          type: "xyz",
          source: { type: "raster", tiles: ["https://e.com/{z}/{x}/{y}.png?api_key=SECRET"] },
        }),
      ],
    });
    const { document } = exportCngMap(base);
    assert.equal(String(document.layers?.[0].source.href).includes("SECRET"), false);
  });

  it("names the layers that block publishing a document", () => {
    const document = {
      map_version: "0.1.0",
      type: "Map" as const,
      title: "working",
      layers: [
        { id: "rivers", source: { type: "local", name: "rivers.shp" } },
        { id: "roads", source: { type: "geojson", href: "https://e.com/r.geojson" } },
      ],
    };
    assert.deepEqual(unpublishableLayers(document), ["rivers"]);
  });

  it("writes self, derived_from and one uses per distinct provenance record", () => {
    const { document } = exportCngMap(
      project({
        layers: [
          layer({
            id: "a",
            type: "geojson",
            source: { type: "geojson", url: "https://e.com/a.geojson" },
            metadata: { cngProvenance: { href: "https://e.com/c.json" } },
          }),
          layer({
            id: "b",
            type: "geojson",
            source: { type: "geojson", url: "https://e.com/b.geojson" },
            metadata: { cngProvenance: { href: "https://e.com/c.json" } },
          }),
        ],
      }),
      { selfHref: "https://e.com/mine.map.json", derivedFrom: "https://e.com/theirs.map.json" },
    );
    assert.deepEqual(document.links, [
      { href: "https://e.com/mine.map.json", rel: "self", type: "application/json" },
      { href: "https://e.com/theirs.map.json", rel: "derived_from", type: "application/json" },
      { href: "https://e.com/c.json", rel: "uses", type: "application/json" },
    ]);
  });

  it("records the opened document as derived_from when no parent is given", () => {
    // Lineage is cheap at the moment of the fork and unrecoverable afterwards.
    const imported = importCngMap(sample("us-county-income"), {
      baseUrl: "https://e.com/us-county-income.map.json",
    });
    const { document } = exportCngMap(imported.project);
    assert.deepEqual(
      document.links?.find((link) => link.rel === "derived_from")?.href,
      "https://e.com/us-county-income.map.json",
    );
  });
});

describe("Cloud-Native Map round trip", () => {
  it("preserves layers, styles, groups and the view through export and import", () => {
    const base = project({
      name: "Round trip",
      mapView: { center: [10, 20], zoom: 6, bearing: 15, pitch: 40 },
      basemapStyleUrl: "https://tiles.example.com/style.json",
      layerGroups: [
        { id: "g1", name: "Outer", collapsed: false, visible: true, opacity: 1 },
        { id: "g2", name: "Inner", parentId: "g1", collapsed: false, visible: true, opacity: 1 },
      ],
      layers: [
        layer({
          id: "counties",
          name: "Counties",
          type: "pmtiles",
          groupId: "g2",
          opacity: 0.6,
          source: {
            type: "vector",
            url: "pmtiles://https://e.com/counties.pmtiles",
            sourceLayers: ["counties"],
            tileType: "vector",
          },
          style: {
            ...DEFAULT_LAYER_STYLE,
            fillColor: "#123456",
            strokeColor: "#abcdef",
            strokeWidth: 3,
            fillOpacity: 0.45,
            vectorStyleMode: "categorized",
            vectorStyleProperty: "state",
            vectorStyleStops: [
              { value: "CA", color: "#ff0000", label: "California" },
              { value: "OR", color: "#00ff00" },
            ],
            labels: { ...DEFAULT_LAYER_STYLE.labels, enabled: true, field: "name" },
          },
          popup: {
            click: true,
            hover: true,
            fields: [{ field: "name", hover: true }, { field: "population" }],
          },
        }),
        layer({
          id: "imagery",
          name: "Imagery",
          type: "xyz",
          visible: false,
          groupId: "g1",
          source: { type: "raster", tiles: ["https://e.com/{z}/{x}/{y}.png"] },
        }),
      ],
    });

    const { document } = exportCngMap(base);
    const back = importCngMap(document).project;

    assert.equal(back.name, "Round trip");
    assert.deepEqual(back.mapView.center, [10, 20]);
    assert.equal(back.mapView.zoom, 6);
    assert.equal(back.mapView.bearing, 15);
    assert.equal(back.mapView.pitch, 40);
    assert.equal(back.basemapStyleUrl, "https://tiles.example.com/style.json");

    assert.deepEqual(
      back.layers.map((entry) => entry.id),
      ["counties", "imagery"],
    );
    assert.deepEqual(
      back.layerGroups?.map((group) => [group.id, group.parentId]),
      [
        ["g1", undefined],
        ["g2", "g1"],
      ],
    );

    const counties = back.layers[0];
    assert.equal(counties.name, "Counties");
    assert.equal(counties.type, "pmtiles");
    assert.equal(counties.groupId, "g2");
    assert.equal(counties.opacity, 0.6);
    assert.equal(counties.source.url, "pmtiles://https://e.com/counties.pmtiles");
    assert.deepEqual(counties.metadata.sourceLayers, ["counties"]);
    // `geolibre:style` is a vendor payload, applied verbatim rather than
    // translated, so the whole flat style survives the trip unchanged.
    assert.deepEqual(counties.style, base.layers[0].style);
    assert.deepEqual(
      counties.popup?.fields?.map((field) => field.field),
      ["name", "population"],
    );
    assert.equal(counties.popup?.hover, true);

    assert.equal(back.layers[1].visible, false);
    assert.deepEqual(back.layers[1].source.tiles, ["https://e.com/{z}/{x}/{y}.png"]);
  });

  it("keeps a document's own sources and stylesheets when it is re-exported", () => {
    // An imported document's core `source` and `style` are written back as
    // given: the alternates, purposes and sizes GeoLibre's record has no room
    // for survive a round trip through the app.
    const imported = importCngMap(sample("hurricane-melissa"));
    const { document } = exportCngMap(imported.project);

    const cone = document.layers?.find((entry) => entry.id === "forecast-cone")!;
    assert.equal(cone.source.type, "pmtiles");
    assert.equal(cone.source.size, 331648514);
    assert.equal(cone.source.alternates?.[0].purpose, "faster");
    assert.equal(cone.style?.layers?.length, 2);
    assert.deepEqual(cone.popup?.attributes, ["STORMNAME", "ADVISNUM", "ADVDATE"]);

    const damage = document.layers?.find((entry) => entry.id === "damage-h3")!;
    assert.equal(damage.highlight, true);
    assert.deepEqual(damage.tooltip?.attributes, ["adm1_name"]);
    assert.equal(damage.legend?.entries.length, 1);

    const parishes = document.layers?.find((entry) => entry.id === "parishes")!;
    assert.equal(parishes.slot, "above-labels");
    assert.equal(parishes.provenance?.href.endsWith("/parishes/collection.json"), true);

    // The extension fields another writer put in the document come back too.
    assert.ok(document["annotations:features"]);
    assert.equal(document.license, "CC-BY-4.0");
  });

  it("writes back the canonical source when a fast-tile alternate was rendered", () => {
    // The fast-tiles preference is a rendering choice only: the document's
    // `source` and its `alternates` come back exactly as authored.
    const authored: CngMapDocument = {
      map_version: "0.1.0",
      type: "Map",
      title: "t",
      layers: [
        {
          id: "roads",
          source: {
            type: "pmtiles",
            href: "https://example.com/roads.pmtiles",
            data_type: "vector",
            source_layers: ["roads"],
            size: 123,
            alternates: [
              {
                type: "tilejson",
                href: "https://tiles.portolan-sdi.org/vector/roads/tilejson.json",
                data_type: "vector",
                purpose: "faster",
              },
            ],
          },
          style: { layers: [{ id: "roads-line", type: "line", "source-layer": "roads" }] },
        },
      ],
    };
    const imported = importCngMap(JSON.stringify(authored));
    // The alternate is what renders...
    assert.equal(imported.project.layers[0].type, "vector-tiles");

    // ...and the canonical pmtiles source is what exports, alternates intact.
    const { document } = exportCngMap(imported.project);
    const roads = document.layers?.find((entry) => entry.id === "roads")!;
    assert.deepEqual(roads.source, authored.layers![0].source);
  });

  it("survives a second round trip without drift", () => {
    const once = exportCngMap(importCngMap(sample("world-land-cover")).project, {
      updated: "2026-12-31T00:00:00Z",
    }).document;
    const twice = exportCngMap(importCngMap(once).project, {
      updated: "2026-12-31T00:00:00Z",
    }).document;
    assert.deepEqual(twice, once);
  });
});

describe("Cloud-Native Map export: the spec style beside the vendor payload", () => {
  /** A tiled polygon layer with one flat fill and one flat outline. */
  const parcels = (style: Partial<GeoLibreLayer["style"]> = {}) =>
    layer({
      id: "parcels",
      type: "pmtiles",
      name: "Parcels",
      source: {
        type: "pmtiles",
        url: "pmtiles://https://e.com/parcels.pmtiles",
        sourceLayers: ["parcels"],
      },
      // What the vector-tile backfill writes back once the layer's tiles
      // settle, and the only thing that establishes a tiled layer's geometry.
      metadata: { geometryType: "polygon" },
      style: { ...DEFAULT_LAYER_STYLE, fillColor: "#e8c88f", strokeColor: "#9a6b3f", ...style },
    });

  /** The document with its vendor payloads stripped, as another client sees it. */
  const withoutVendorKeys = (document: CngMapDocument) =>
    JSON.stringify({
      ...document,
      layers: document.layers?.map((entry) => {
        const stripped: Record<string, unknown> = { ...entry };
        for (const key of Object.keys(stripped)) {
          if (key.startsWith("geolibre:")) delete stripped[key];
        }
        return stripped;
      }),
    });

  it("writes a flat fill and outline as spec style layers, on the right source layer", () => {
    const { document, dropped } = exportCngMap(project({ layers: [parcels()] }));
    const written = document.layers?.[0];

    assert.deepEqual(written?.style?.layers, [
      {
        id: "parcels-fill",
        type: "fill",
        "source-layer": "parcels",
        paint: { "fill-color": "#e8c88f", "fill-opacity": DEFAULT_LAYER_STYLE.fillOpacity },
      },
      {
        id: "parcels-line",
        type: "line",
        "source-layer": "parcels",
        paint: { "line-color": "#9a6b3f", "line-width": DEFAULT_LAYER_STYLE.strokeWidth },
      },
    ]);
    // The vendor payload still carries what GeoLibre itself reopens.
    assert.equal(written?.["geolibre:style"]?.fillColor, "#e8c88f");
    // And the confession about symbology living only there no longer fires.
    assert.equal(noteFor(dropped, "style"), undefined);
  });

  it("lets a client that reads only the spec style draw the same colours", () => {
    const { document } = exportCngMap(project({ layers: [parcels()] }));
    const back = importCngMap(withoutVendorKeys(document)).project.layers[0];

    assert.equal(back.style.fillColor, "#e8c88f");
    assert.equal(back.style.fillOpacity, DEFAULT_LAYER_STYLE.fillOpacity);
    assert.equal(back.style.strokeColor, "#9a6b3f");
    assert.equal(back.style.strokeWidth, DEFAULT_LAYER_STYLE.strokeWidth);
  });

  it("writes a line layer alone for line features", () => {
    const { document } = exportCngMap(
      project({
        layers: [
          layer({
            id: "roads",
            type: "geojson",
            source: { type: "geojson", url: "https://e.com/roads.geojson" },
            style: { ...DEFAULT_LAYER_STYLE, strokeColor: "#c0392b", fillOpacity: 1 },
            geojson: {
              type: "FeatureCollection",
              features: [
                {
                  type: "Feature",
                  properties: {},
                  geometry: {
                    type: "LineString",
                    coordinates: [
                      [0, 0],
                      [1, 1],
                    ],
                  },
                },
              ],
            },
          }),
        ],
      }),
    );

    assert.deepEqual(document.layers?.[0].style?.layers, [
      {
        id: "roads-line",
        type: "line",
        paint: { "line-color": "#c0392b", "line-width": DEFAULT_LAYER_STYLE.strokeWidth },
      },
    ]);
  });

  it("leaves the fill out when it is invisible, and the outline when it is", () => {
    const hollow = exportCngMap(project({ layers: [parcels({ fillOpacity: 0 })] }));
    assert.deepEqual(
      hollow.document.layers?.[0].style?.layers?.map((entry) => entry.type),
      ["line"],
    );

    const unoutlined = exportCngMap(project({ layers: [parcels({ strokeWidth: 0 })] }));
    assert.deepEqual(
      unoutlined.document.layers?.[0].style?.layers?.map((entry) => entry.type),
      ["fill"],
    );
  });

  it("carries the layer's filter into the style layers it writes", () => {
    const { document } = exportCngMap(
      project({
        layers: [{ ...parcels(), filterExpression: ["==", ["get", "zone"], "R1"] }],
      }),
    );

    for (const entry of document.layers?.[0].style?.layers ?? []) {
      assert.deepEqual(entry.filter, ["==", ["get", "zone"], "R1"]);
    }
  });

  it("writes no fill for a tiled line layer whose tiles said so", () => {
    // The best track: a line delivery whose `fillOpacity` is the 1 GeoLibre
    // gives line geometry and never draws. MapLibre closes a LineString into a
    // ring to fill it, so a fill layer here draws a wedge across the map.
    const { document, dropped } = exportCngMap(
      project({
        layers: [
          layer({
            id: "track",
            type: "pmtiles",
            source: {
              type: "pmtiles",
              url: "pmtiles://https://e.com/track.pmtiles",
              sourceLayers: ["track"],
            },
            metadata: { geometryType: "line" },
            style: {
              ...DEFAULT_LAYER_STYLE,
              strokeColor: "#c0392b",
              fillColor: "#c0392b",
              fillOpacity: 1,
            },
          }),
        ],
      }),
    );

    assert.deepEqual(
      document.layers?.[0].style?.layers?.map((entry) => entry.type),
      ["line"],
    );
    // Nothing was lost: GeoLibre draws no fill for line features either.
    assert.equal(noteFor(dropped, "style.fill"), undefined);
  });

  it("writes no fill for a tiled layer whose geometry nothing establishes, and says so", () => {
    const { document, dropped } = exportCngMap(
      project({ layers: [layer({ ...parcels(), metadata: {} })] }),
    );

    assert.deepEqual(
      document.layers?.[0].style?.layers?.map((entry) => entry.type),
      ["line"],
    );
    assert.match(noteFor(dropped, "style.fill")?.message ?? "", /establishes that its features are/);
  });

  it("still confesses a symbology the spec style cannot hold", () => {
    const { document, dropped } = exportCngMap(
      project({
        layers: [
          parcels({
            vectorStyleMode: "graduated",
            vectorStyleProperty: "value",
            vectorStyleStops: [
              { value: 0, color: "#ffffff" },
              { value: 1, color: "#000000" },
            ],
          }),
        ],
      }),
    );

    assert.equal(document.layers?.[0].style, undefined);
    assert.match(noteFor(dropped, "style")?.message ?? "", /only as `geolibre:style`/);
  });
});
