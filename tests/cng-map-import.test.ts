import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import {
  importCngMap,
  materializeCngMapStyles,
  type CngMapImportResult,
  type CngMapStatusNote,
} from "../packages/plugins/src/cng-map-import";
import { vectorFillColorValue } from "../packages/core/src/vector-color";
import { syncLayer } from "../packages/map/src/layer-sync";

/**
 * The spec's own samples, copied into the repository so the suite is hermetic.
 * Source: https://github.com/cholmes/cng-map-spec/tree/main/samples
 */
function sample(name: string): string {
  return readFileSync(
    fileURLToPath(new URL(`./helpers/cng-map-samples/${name}.map.json`, import.meta.url)),
    "utf8",
  );
}

/** A minimal inline GeoJSON source, so a fixture needs no network and no bulk. */
const inlineGeoJson = {
  type: "geojson",
  data: {
    type: "FeatureCollection",
    features: [
      {
        type: "Feature",
        properties: { name: "a" },
        geometry: {
          type: "Polygon",
          coordinates: [
            [
              [0, 0],
              [1, 0],
              [1, 1],
              [0, 1],
              [0, 0],
            ],
          ],
        },
      },
    ],
  },
};

function document(extra: Record<string, unknown>): Record<string, unknown> {
  return { map_version: "0.1.0", type: "Map", title: "fixture", ...extra };
}

function statusOf(result: CngMapImportResult, layerId: string): CngMapStatusNote[] {
  return result.statuses.filter((note) => note.layerId === layerId);
}

function hasStatus(
  result: CngMapImportResult,
  layerId: string | null,
  status: CngMapStatusNote["status"],
  reasonContains?: string,
): boolean {
  return result.statuses.some(
    (note) =>
      note.layerId === layerId &&
      note.status === status &&
      (reasonContains === undefined ||
        (note.reason ?? "").toLowerCase().includes(reasonContains.toLowerCase())),
  );
}

describe("Cloud-Native Map import: the spec's samples", () => {
  it("imports hurricane-melissa with every layer, its nested groups, and its basemap", () => {
    const result = importCngMap(sample("hurricane-melissa"));

    assert.equal(result.project.name, "Hurricane Melissa over Jamaica");
    // The cog, the tilejson, the four pmtiles layers: six, none skipped.
    assert.equal(result.project.layers.length, 6);
    // Both `impact` members end up together: GeoLibre's layer panel needs a
    // group's members contiguous (`applyProjectToStore` normalizes it anyway),
    // and the spec's draw order is the array, so the move is reported.
    assert.deepEqual(
      result.project.layers.map((layer) => layer.id),
      ["children-density", "damage-h3", "wind-swath", "forecast-cone", "best-track", "parishes"],
    );
    assert.equal(hasStatus(result, null, "approximated", "members sit together"), true);
    // A `maplibre-style` basemap is GeoLibre's own basemap shape.
    assert.equal(
      result.project.basemapStyleUrl,
      "https://tiles.portolan-sdi.org/basemaps/styles/portolan-dark.json",
    );
    // `view.bbox` is the authored intent; the camera centres on it.
    assert.deepEqual(result.project.mapView.bbox, [-79.6, 16.9, -74.6, 19.8]);
    // `extent.zoom_range` is inclusive at both ends.
    assert.equal(result.project.preferences.map.minZoom, 4);
    assert.equal(result.project.preferences.map.maxZoom, 15);
    assert.equal(result.project.preferences.map.restrictBounds, true);
    assert.deepEqual(result.project.preferences.map.bounds, [-86, 12, -58, 34]);

    // Nested groups keep their `parent` pointers as folder parents.
    const groups = result.project.layerGroups ?? [];
    assert.deepEqual(groups.map((group) => group.id).sort(), ["footprint", "impact", "storm"]);
    assert.equal(groups.find((group) => group.id === "footprint")?.parentId, "storm");

    // The exclusive subgroup has one visible member, so nothing is given away.
    assert.equal(hasStatus(result, "wind-swath", "hidden"), true);
    assert.equal(
      result.statuses.some((note) => note.status === "hidden-by-group"),
      false,
    );

    // The `faster` tilejson alternate on tiles.portolan-sdi.org wins over the
    // readable canonical pmtiles: this client prefers the registry's tile
    // services. The choice is reported as `loaded`, never `approximated`.
    const cone = result.project.layers.find((layer) => layer.id === "forecast-cone")!;
    assert.equal(cone.type, "vector-tiles");
    assert.deepEqual(cone.metadata.sourceLayers, ["forecast-cone"]);
    assert.equal(
      cone.source.url,
      "https://tiles.portolan-sdi.org/vector/nhc-hurricane-melissa-2025/forecast/cone/tilejson.json",
    );
    assert.equal(hasStatus(result, "forecast-cone", "loaded", "alternate delivery 1"), true);
    assert.equal(hasStatus(result, "forecast-cone", "approximated", "alternate delivery"), false);

    // The COG's render parameters land on the raster control's restore record.
    const children = result.project.layers.find((layer) => layer.id === "children-density")!;
    assert.equal(children.type, "cog");
    assert.equal(children.metadata.sourceKind, "maplibre-gl-raster");
    assert.deepEqual((children.metadata.rasterState as Record<string, unknown>).bands, [1]);
    assert.deepEqual((children.metadata.rasterState as Record<string, unknown>).rescale, [[0, 30]]);
    assert.equal((children.metadata.rasterState as Record<string, unknown>).colormap, "viridis");
    assert.equal(children.opacity, 0.75);

    // Popups and tooltips become one GeoLibre popup config with hover fields.
    const damage = result.project.layers.find((layer) => layer.id === "damage-h3")!;
    assert.equal(damage.popup?.click, true);
    assert.equal(damage.popup?.hover, true);
    assert.deepEqual(
      damage.popup?.fields?.map((field) => field.field),
      ["adm1_name", "n_buildings", "n_damaged", "share_damaged", "imagery_date"],
    );
    assert.equal(damage.popup?.fields?.[0].hover, true);
    // `highlight` has no GeoLibre field, so the layer is reported approximated.
    assert.equal(hasStatus(result, "damage-h3", "approximated", "highlight"), true);

    // Authored legends are carried into the project legend's custom entries.
    assert.equal(result.project.legend?.customEntries?.["best-track"]?.items.length, 4);
    assert.equal(
      result.project.legend?.customEntries?.["best-track"]?.title,
      "Saffir–Simpson category",
    );

    // Styles come through the shared MapLibre-style reader. The best track is drawn twice, a
    // wide flat casing under the colour-by-intensity line, so the top line is what imports: its
    // width read at the document's opening zoom, not the casing's.
    const track = result.project.layers.find((layer) => layer.id === "best-track")!;
    assert.equal(track.style.strokeWidthUnit, "pixels");
    assert.ok(track.style.strokeWidth > 2 && track.style.strokeWidth < 3.5);
    assert.equal(track.style.vectorStyleMode, "expression");
    assert.match(track.style.vectorStyleExpression, /"SS"/);
    assert.equal(
      hasStatus(result, "best-track", "approximated", "casing below it was dropped"),
      true,
    );
    assert.equal(hasStatus(result, "best-track", "approximated", "could not be read"), false);

    assert.equal(cone.style.fillColor, "#8ecae6");
    assert.equal(
      result.project.layers.find((layer) => layer.id === "parishes")!.style.labels.enabled,
      true,
    );

    // The annotations extension has no core home and is carried, not dropped.
    const carried = result.project.metadata.cngMap as Record<string, unknown>;
    assert.ok(carried["annotations:features"]);
    assert.equal(carried.license, "CC-BY-4.0");
  });

  it("imports hurricane-melissa's damage cells with their authored ramp", () => {
    const result = importCngMap(sample("hurricane-melissa"));
    const damage = result.project.layers.find((layer) => layer.id === "damage-h3")!;

    // The `interpolate` on `share_damaged` is a classification GeoLibre holds,
    // so it lands as a graduated renderer rather than the flat default.
    assert.equal(damage.style.vectorStyleMode, "graduated");
    assert.equal(damage.style.vectorStyleProperty, "share_damaged");
    assert.deepEqual(
      damage.style.vectorStyleStops.map((stop) => [stop.value, stop.color]),
      [
        [0, "#fff5eb"],
        [0.25, "#fdae6b"],
        [0.5, "#f16913"],
        [0.75, "#d94801"],
        [1, "#7f2704"],
      ],
    );
    assert.equal(damage.style.fillOpacity, 0.8);
    // The document stated the classes, so no scheme of GeoLibre's produced
    // them. Recording that keeps the Style panel from reclassifying the layer
    // into its stored colormap the moment a tile sample arrives.
    assert.equal(damage.style.vectorStyleClassificationScheme, "manual");
    // What the renderers actually paint: the ramp, not the default blue. The
    // classes are what every GeoLibre graduated layer draws, one colour per
    // class rather than a continuous blend (see vectorColorExpression).
    assert.deepEqual(vectorFillColorValue(damage.style), [
      "step",
      ["to-number", ["get", "share_damaged"], 0],
      "#fff5eb",
      0.25,
      "#fdae6b",
      0.5,
      "#f16913",
      0.75,
      "#d94801",
      1,
      "#7f2704",
    ]);
    // The authored style fills the cells and never strokes them. The default 2px #1e40af stroke
    // would outline every H3 cell, and at the cells' size on screen those outlines cover the ramp
    // they frame: the layer reads as solid default blue with the fill paint perfectly correct.
    assert.equal(damage.style.strokeWidth, 0);
    assert.equal(damage.style.strokeOpacity, 0, "nor the fill's own hairline in the stroke colour");
  });

  it("imports hurricane-melissa's forecast cone behind its advisory filter", () => {
    const result = importCngMap(sample("hurricane-melissa"));
    const cone = result.project.layers.find((layer) => layer.id === "forecast-cone")!;

    // The archive holds every advisory's cone; the document draws advisory 80.
    assert.deepEqual(cone.filterExpression, ["==", ["get", "advisory_seq"], 80]);
    // Both style layers carry that one filter, so nothing was approximated.
    assert.equal(hasStatus(result, "forecast-cone", "approximated", "filter"), false);
  });

  it("imports hurricane-melissa's parish boundaries outline-only", () => {
    const result = importCngMap(sample("hurricane-melissa"));
    const parishes = result.project.layers.find((layer) => layer.id === "parishes")!;

    // The authored style strokes the parishes and labels them; it never fills them, and the layer
    // sits in `above-labels` over the damage cells, so a fill would hide the data beneath it.
    assert.equal(parishes.style.fillOpacity, 0);
    assert.equal(parishes.style.strokeColor, "#ffffff");
    assert.equal(parishes.style.strokeWidth, 0.8);
    assert.equal(parishes.style.strokeWidthUnit, "pixels");
    assert.equal(parishes.style.strokeOpacity, 0.5);
    // Nothing went unread: the hollow fill is the authored portrayal, not a loss.
    assert.equal(hasStatus(result, "parishes", "approximated"), false);
  });

  it("renders us-county-income through its portolan tilejson alternate and says so", () => {
    const result = importCngMap(sample("us-county-income"));

    assert.equal(result.project.layers.length, 1);
    const layer = result.project.layers[0];
    // The canonical `geoparquet` source has no project-import path, and the
    // tilejson alternate sits on tiles.portolan-sdi.org, so the fast-tiles
    // preference takes it over the `faster` pmtiles alternate before it.
    assert.equal(layer.type, "vector-tiles");
    assert.equal(
      layer.source.url,
      "https://tiles.portolan-sdi.org/vector/us-census-catalog/counties/counties/tilejson.json",
    );
    assert.deepEqual(layer.metadata.sourceLayers, ["counties"]);
    assert.equal(hasStatus(result, "county-income", "loaded", "alternate delivery 2"), true);
    assert.equal(hasStatus(result, "county-income", "approximated", "alternate delivery"), false);

    // The `step` choropleth's input is `["coalesce", ["to-number", ["get", …]], 0]`
    // rather than a bare `get`, so it comes through as an expression renderer —
    // still the authored classification, held as the MapLibre expression.
    assert.equal(layer.style.vectorStyleMode, "expression");
    assert.match(layer.style.vectorStyleExpression, /median_hh_income/);
    assert.equal(layer.opacity, 0.85);
    assert.equal(result.project.legend?.customEntries?.["county-income"]?.items.length, 6);
  });

  it("imports world-land-cover's COG and keeps the rendered alternate unused", () => {
    const result = importCngMap(sample("world-land-cover"));

    assert.equal(result.project.layers.length, 1);
    const layer = result.project.layers[0];
    assert.equal(layer.type, "cog");
    assert.equal(
      layer.source.url,
      "https://data.source.coop/portolan-mirrors/esa-worldcover/worldcover-2021-v200/overview.tif",
    );
    // The canonical source is readable natively, so the `rendered` alternate —
    // a picture of the data rather than the data — is never preferred.
    assert.equal(hasStatus(result, "worldcover", "approximated", "alternate delivery"), false);
    assert.equal((layer.metadata.rasterState as Record<string, unknown>).resampling, "nearest");
    assert.equal(result.project.legend?.customEntries?.worldcover?.items.length, 11);
    // `interaction.scroll_zoom: false` has no GeoLibre equivalent.
    assert.equal(hasStatus(result, null, "approximated", "scroll_zoom"), true);
  });

  it("imports gibs-daily-earth's WMTS layers through their RESTful templates", () => {
    const result = importCngMap(sample("gibs-daily-earth"));

    // The WMTS basemap has no GeoLibre basemap slot, so it becomes the bottom
    // layer over a blank background: three document layers plus the basemap.
    assert.equal(result.project.basemapStyleUrl, "");
    assert.equal(result.project.layers.length, 4);
    assert.deepEqual(
      result.project.layers.map((layer) => layer.id),
      ["blue-marble", "viirs-noaa20", "viirs-snpp", "countries"],
    );
    assert.equal(hasStatus(result, null, "approximated", "`wmts` source"), true);

    const snpp = result.project.layers.find((layer) => layer.id === "viirs-snpp")!;
    assert.equal(snpp.type, "xyz");
    // `{TileMatrix}/{TileRow}/{TileCol}` reads as `{z}/{y}/{x}`, and the `Time`
    // dimension value is substituted; a WebMercatorQuad-like matrix set only.
    assert.deepEqual(snpp.source.tiles, [
      "https://gibs.earthdata.nasa.gov/wmts/epsg3857/best/VIIRS_SNPP_CorrectedReflectance_TrueColor/default/default/GoogleMapsCompatible_Level9/{z}/{y}/{x}.jpg",
    ]);
    // "Support is not binary": the `xyz` entry is read natively while the
    // canonical `wmts` one could only be degraded, so the walk takes the
    // alternate and names its purpose.
    assert.equal(hasStatus(result, "viirs-snpp", "approximated", "purpose `fallback`"), true);

    // The exclusive group has one visible member already, so nothing is hidden
    // by the group; the other opens off because the document says so.
    assert.equal(hasStatus(result, "viirs-noaa20", "hidden"), true);

    const countries = result.project.layers.find((layer) => layer.id === "countries")!;
    assert.equal(countries.type, "geojson");
    assert.equal(
      countries.source.url,
      "https://raw.githubusercontent.com/nvkelso/natural-earth-vector/master/geojson/ne_110m_admin_0_countries.geojson",
    );
    // The remote-GeoJSON restore pass is gated on there being no `sourceKind`.
    assert.equal(countries.metadata.sourceKind, undefined);
    assert.equal(countries.style.strokeColor, "#ffffff");
    assert.deepEqual(
      countries.popup?.fields?.map((field) => field.field),
      ["NAME"],
    );
    // A map-level legend becomes a standalone custom section.
    assert.equal(result.project.legend?.customEntries?.["custom:cng-map"]?.items.length, 2);
  });
});

describe("Cloud-Native Map import: behaviours no schema can check", () => {
  it("takes view.bbox when the document also carries center and zoom", () => {
    // conformance case `view-bbox-wins`: the decoy centre is a continent away.
    const result = importCngMap(
      document({
        view: { bbox: [4, 44, 6, 46], center: [-120, 35], zoom: 12 },
        layers: [{ id: "features", source: inlineGeoJson }],
      }),
    );
    assert.deepEqual(result.project.mapView.center, [5, 45]);
    assert.deepEqual(result.project.mapView.bbox, [4, 44, 6, 46]);
    assert.equal(hasStatus(result, null, "approximated", "authored intent"), true);
  });

  it("fits extent.bbox when the document states no view", () => {
    // conformance case `view-default-extent-bbox`.
    const result = importCngMap(
      document({
        extent: { bbox: [10, 20, 12, 22] },
        layers: [{ id: "features", source: inlineGeoJson }],
      }),
    );
    assert.deepEqual(result.project.mapView.center, [11, 21]);
  });

  it("falls back to the union of layer bboxes, then to the world", () => {
    // conformance cases `view-default-layer-union` and `view-default-world`.
    const union = importCngMap(
      document({
        layers: [
          { id: "a", bbox: [0, 0, 2, 2], source: inlineGeoJson },
          { id: "b", bbox: [4, 4, 6, 6], source: inlineGeoJson },
        ],
      }),
    );
    assert.deepEqual(union.project.mapView.center, [3, 3]);

    const world = importCngMap(document({ layers: [{ id: "a", source: inlineGeoJson }] }));
    assert.deepEqual(world.project.mapView.center, [0, 0]);
    assert.equal(world.project.mapView.zoom, 0);
  });

  it("gives an exclusive group's slot to the last visible member in layers order", () => {
    // conformance case `group-exclusive`.
    const result = importCngMap(
      document({
        groups: [{ id: "scenario", title: "Scenario", visibility_mode: "exclusive" }],
        layers: [
          { id: "baseline", source: inlineGeoJson, group: "scenario", visible: true },
          { id: "projected", source: inlineGeoJson, group: "scenario", visible: true },
        ],
      }),
    );
    const byId = new Map(result.project.layers.map((layer) => [layer.id, layer]));
    assert.equal(byId.get("baseline")?.visible, false);
    assert.equal(byId.get("projected")?.visible, true);
    assert.equal(hasStatus(result, "baseline", "hidden-by-group", "`projected`"), true);
  });

  it("reads a WMTS source through its template, and skips one without", () => {
    const templated = importCngMap(
      document({
        layers: [
          {
            id: "imagery",
            source: {
              type: "wmts",
              href: "https://example.com/WMTSCapabilities.xml",
              layer: "Imagery",
              tile_matrix_set: "GoogleMapsCompatible",
              dimensions: { Time: "2026-01-01" },
              template:
                "https://example.com/wmts/Imagery/default/{Time}/GoogleMapsCompatible/{TileMatrix}/{TileRow}/{TileCol}.png",
            },
          },
        ],
      }),
    );
    assert.deepEqual(templated.project.layers[0].source.tiles, [
      "https://example.com/wmts/Imagery/default/2026-01-01/GoogleMapsCompatible/{z}/{y}/{x}.png",
    ]);
    assert.equal(hasStatus(templated, "imagery", "approximated", "RESTful template"), true);

    // Without one, a client either fetches capabilities or reports skipped.
    const bare = importCngMap(
      document({
        layers: [
          {
            id: "imagery",
            source: {
              type: "wmts",
              href: "https://example.com/WMTSCapabilities.xml",
              layer: "Imagery",
            },
          },
        ],
      }),
    );
    assert.equal(bare.project.layers.length, 0);
    assert.equal(hasStatus(bare, "imagery", "skipped", "capabilities document"), true);
  });

  it("builds a WMS GetMap template from the protocol's own layer names", () => {
    const result = importCngMap(
      document({
        layers: [
          {
            id: "states",
            source: {
              type: "wms",
              href: "https://example.com/geoserver/wms?SERVICE=WMS",
              layers: ["topp:states"],
              format: "image/png",
            },
          },
        ],
      }),
    );
    const layer = result.project.layers[0];
    assert.equal(layer.type, "wms");
    const [template] = (layer.source.tiles ?? []) as string[];
    assert.match(template, /LAYERS=topp%3Astates/);
    assert.match(template, /BBOX=\{bbox-epsg-3857\}$/);
    assert.equal(layer.metadata.service, "wms");
  });

  it("skips a local source and names the file the reader must supply", () => {
    // conformance case `source-local`.
    const result = importCngMap(
      document({
        layers: [
          { id: "rivers", source: { type: "local", name: "rivers.shp", size: 2847104 } },
          { id: "features", source: inlineGeoJson },
        ],
      }),
    );
    assert.equal(result.project.layers.length, 1);
    assert.equal(hasStatus(result, "rivers", "skipped", "rivers.shp"), true);
  });

  it("skips an unsupported source type, names it, and keeps the rest of the map", () => {
    // conformance case `source-unknown-type`.
    const result = importCngMap(
      document({
        layers: [
          { id: "mystery", source: { type: "zarr", href: "https://example.com/store.zarr" } },
          { id: "features", source: inlineGeoJson },
        ],
      }),
    );
    assert.equal(result.project.layers.length, 1);
    assert.equal(hasStatus(result, "mystery", "skipped", "`zarr`"), true);
  });

  it("skips a tiled vector source with no style and no source_layers", () => {
    // conformance case `default-portrayal-tiled-skipped`: the document never
    // names the layers inside the archive, so there is nothing to default to.
    const result = importCngMap(
      document({
        layers: [
          {
            id: "tiles",
            source: { type: "pmtiles", href: "https://example.com/a.pmtiles", data_type: "vector" },
          },
        ],
      }),
    );
    assert.equal(result.project.layers.length, 0);
    assert.equal(hasStatus(result, "tiles", "skipped", "source_layers"), true);
  });

  it("prefers a portolan-sdi.org tilejson alternate over a readable canonical pmtiles", () => {
    const result = importCngMap(
      document({
        layers: [
          {
            id: "roads",
            source: {
              type: "pmtiles",
              href: "https://example.com/roads.pmtiles",
              data_type: "vector",
              source_layers: ["roads"],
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
      }),
    );
    const layer = result.project.layers[0];
    assert.equal(layer.type, "vector-tiles");
    assert.equal(layer.source.url, "https://tiles.portolan-sdi.org/vector/roads/tilejson.json");
    assert.deepEqual(layer.metadata.sourceLayers, ["roads"]);
    // The choice is a gain, not a loss: `loaded` with a reason, nothing approximated.
    assert.equal(hasStatus(result, "roads", "loaded", "alternate delivery 1"), true);
    assert.equal(hasStatus(result, "roads", "approximated"), false);
    assert.equal(result.warnings.length, 0);
    // The canonical source survives on the record for a later re-export.
    assert.equal((layer.metadata.cngSource as Record<string, unknown>).type, "pmtiles");
  });

  it("does not prefer a tile alternate on any other host", () => {
    const result = importCngMap(
      document({
        layers: [
          {
            id: "roads",
            source: {
              type: "pmtiles",
              href: "https://example.com/roads.pmtiles",
              data_type: "vector",
              source_layers: ["roads"],
              alternates: [
                {
                  type: "tilejson",
                  href: "https://tiles.example.com/vector/roads/tilejson.json",
                  data_type: "vector",
                  purpose: "faster",
                },
                {
                  // A lookalike host must not match the suffix rule.
                  type: "xyz",
                  href: "https://evil-portolan-sdi.org/{z}/{x}/{y}.png",
                  purpose: "fallback",
                },
              ],
            },
          },
        ],
      }),
    );
    // The canonical pmtiles reads natively, so the walk keeps it.
    const layer = result.project.layers[0];
    assert.equal(layer.type, "pmtiles");
    assert.equal(layer.source.url, "pmtiles://https://example.com/roads.pmtiles");
    assert.equal(layer.metadata.sourceKind, "pmtiles-url");
    assert.equal(layer.metadata.externalNativeLayer, true);
    assert.deepEqual(layer.metadata.nativeLayerIds, [
      "roads-roads-fill",
      "roads-roads-line",
      "roads-roads-circle",
    ]);
    assert.equal(hasStatus(result, "roads", "loaded"), true);
    assert.equal(
      result.statuses.some((note) => (note.reason ?? "").includes("alternate delivery")),
      false,
    );
  });

  it("prefers zoom_range over the 0.1.0 alias and reports the alias when alone", () => {
    // conformance cases `extent-zoom-range-beats-alias` and `extent-zoom-legacy-alias`.
    const both = importCngMap(
      document({ extent: { zoom_range: [4, 10], minzoom: 7, maxzoom: 9 }, layers: [] }),
    );
    assert.equal(both.project.preferences.map.minZoom, 4);
    assert.equal(both.project.preferences.map.maxZoom, 10);

    const aliasOnly = importCngMap(document({ extent: { minzoom: 7, maxzoom: 9 }, layers: [] }));
    assert.equal(aliasOnly.project.preferences.map.minZoom, 7);
    assert.equal(aliasOnly.project.preferences.map.maxZoom, 9);
    assert.equal(hasStatus(aliasOnly, null, "approximated", "legacy alias"), true);
  });

  it("reads 102100 as EPSG:3857 with nothing to report", () => {
    // conformance cases `projection-102100-string` and `projection-102100-object`.
    for (const projection of ["102100", { code: "102100" }]) {
      const result = importCngMap(document({ projection, layers: [] }));
      assert.equal(
        result.statuses.some((note) => (note.reason ?? "").includes("projection")),
        false,
      );
    }
    const dutch = importCngMap(document({ projection: { code: "EPSG:28992" }, layers: [] }));
    assert.equal(hasStatus(dutch, null, "approximated", "28992"), true);
  });

  it("notes declared official extensions it does not handle, and only those", () => {
    const result = importCngMap(
      document({
        extensions: [
          // Handled, so not named in the note.
          "https://cholmes.github.io/cng-map-spec/extensions/styles/schema.json",
          "https://cholmes.github.io/cng-map-spec/extensions/ogc-services/schema.json",
          // Not handled here.
          "https://cholmes.github.io/cng-map-spec/extensions/filters/schema.json",
          "https://cholmes.github.io/cng-map-spec/extensions/controls/schema.json",
          // A vendor extension is not an official one and is not this note's business.
          "https://cholmes.github.io/cng-map-spec/extensions/geolibre/v0.1.0/schema.json",
        ],
        layers: [],
      }),
    );
    const note = result.statuses.find(
      (entry) => entry.layerId === null && (entry.reason ?? "").includes("does not handle"),
    );
    assert.ok(note);
    assert.equal(note.status, "approximated");
    assert.ok(note.reason?.includes("filters"));
    assert.ok(note.reason?.includes("controls"));
    assert.equal(note.reason?.includes("styles"), false);
    assert.equal(note.reason?.includes("ogc-services"), false);
    assert.equal(note.reason?.includes("geolibre"), false);

    const clean = importCngMap(
      document({
        extensions: ["https://cholmes.github.io/cng-map-spec/extensions/legends/schema.json"],
        layers: [],
      }),
    );
    assert.equal(
      clean.statuses.some((entry) => (entry.reason ?? "").includes("does not handle")),
      false,
    );
  });

  it("reports a credential-shaped parameter in a source URL without losing the layer", () => {
    const result = importCngMap(
      document({
        layers: [
          {
            id: "tiles",
            source: { type: "xyz", href: "https://tiles.example.com/{z}/{x}/{y}.webp?api_key=abc" },
          },
        ],
      }),
    );
    assert.equal(result.project.layers.length, 1);
    assert.equal(hasStatus(result, "tiles", "approximated", "credential-shaped"), true);
  });

  it("reports an auth scheme it cannot satisfy", () => {
    const result = importCngMap(
      document({
        layers: [
          {
            id: "tiles",
            source: {
              type: "xyz",
              href: "https://tiles.example.com/{z}/{x}/{y}.webp",
              auth: { scheme: "query-param", name: "api_key" },
            },
          },
        ],
      }),
    );
    assert.equal(hasStatus(result, "tiles", "approximated", "api_key"), true);
  });

  it("resolves relative references against the retrieval base and keeps template braces", () => {
    // conformance case `relative-tile-template`: percent-encoding the braces
    // breaks the template, so they are restored after resolution.
    const result = importCngMap(
      document({
        layers: [{ id: "tiles", source: { type: "xyz", href: "tiles/{z}/{x}/{y}.png" } }],
      }),
      { baseUrl: "https://example.com/maps/a.map.json" },
    );
    assert.deepEqual(result.project.layers[0].source.tiles, [
      "https://example.com/maps/tiles/{z}/{x}/{y}.png",
    ]);
  });

  it("prefers a self link to the retrieval URL as the reference base", () => {
    const result = importCngMap(
      document({
        links: [{ href: "https://canonical.example.com/m.map.json", rel: "self" }],
        layers: [{ id: "tiles", source: { type: "xyz", href: "t/{z}/{x}/{y}.png" } }],
      }),
      { baseUrl: "https://mirror.example.net/copy.map.json" },
    );
    assert.deepEqual(result.project.layers[0].source.tiles, [
      "https://canonical.example.com/t/{z}/{x}/{y}.png",
    ]);
  });

  it("reports an inline geojson layer loaded and carries the features on the layer", () => {
    const result = importCngMap(document({ layers: [{ id: "features", source: inlineGeoJson }] }));
    assert.equal(result.project.layers[0].geojson?.features.length, 1);
    assert.equal(result.project.layers[0].source.url, undefined);
    assert.deepEqual(statusOf(result, "features"), [{ layerId: "features", status: "loaded" }]);
  });

  it("reports `below-labels` degraded only when the document has a basemap", () => {
    // Degraded placement: with no basemap there are no labels to be below, so
    // reporting every overlay would train readers to ignore the report.
    const withBasemap = importCngMap(
      document({
        basemap: {
          id: "basemap",
          source: { type: "maplibre-style", href: "https://example.com/s.json" },
        },
        layers: [{ id: "features", source: inlineGeoJson }],
      }),
    );
    assert.equal(hasStatus(withBasemap, "features", "approximated", "below-labels"), true);

    const without = importCngMap(document({ layers: [{ id: "features", source: inlineGeoJson }] }));
    assert.equal(hasStatus(without, "features", "approximated", "below-labels"), false);
  });

  it("rejects anything that is not a map document", () => {
    assert.throws(() => importCngMap('{"type":"FeatureCollection"}'), /Cloud-Native Map/);
    assert.throws(() => importCngMap('{"type":"Map"}'), /map_version/);
  });

  it("imports the top line of a casing pair at the document's opening zoom", () => {
    // A casing pair: a wide flat line under the one carrying the data's colour. Importing the
    // lower one would draw the track far wider and darker than every other client.
    const result = importCngMap(
      document({
        view: { center: [0, 0], zoom: 6 },
        layers: [
          {
            id: "track",
            source: inlineGeoJson,
            style: {
              layers: [
                {
                  id: "track-casing",
                  type: "line",
                  "source-layer": "track",
                  paint: {
                    "line-color": "#0b1020",
                    "line-width": ["interpolate", ["linear"], ["zoom"], 4, 3.5, 10, 8],
                    "line-opacity": 0.6,
                  },
                },
                {
                  id: "track-line",
                  type: "line",
                  "source-layer": "track",
                  paint: {
                    "line-color": [
                      "step",
                      ["to-number", ["get", "SS"], 0],
                      "#9ecae1",
                      3,
                      "#fd8d3c",
                    ],
                    "line-width": ["interpolate", ["linear"], ["zoom"], 4, 2, 10, 5],
                  },
                },
              ],
            },
          },
        ],
      }),
    );

    const track = result.project.layers[0];
    // The top layer's paint wins: its graduated colour, its width, and not the casing's opacity.
    assert.equal(track.style.vectorStyleMode, "graduated");
    assert.equal(track.style.vectorStyleProperty, "SS");
    assert.equal(track.style.strokeOpacity, 1);
    // MapLibre draws the top line 3 px at zoom 6, where the document opens.
    assert.equal(track.style.strokeWidth, 3);
    assert.equal(track.style.strokeWidthUnit, "pixels");
    assert.equal(
      hasStatus(result, "track", "approximated", "the casing below it was dropped"),
      true,
    );
    assert.equal(
      hasStatus(result, "track", "approximated", "it was read at zoom 6 as 3 px"),
      true,
    );
    // The old reading, a width expression it gave up on, is gone.
    assert.equal(
      hasStatus(result, "track", "approximated", "keeps its current stroke width"),
      false,
    );
  });

  it("applies a geolibre:style payload verbatim rather than translating it", () => {
    const result = importCngMap(
      document({
        "geolibre:version": "0.2.0",
        layers: [
          {
            id: "features",
            source: inlineGeoJson,
            style: { layers: [{ id: "f", type: "fill", paint: { "fill-color": "#111111" } }] },
            "geolibre:style": { fillColor: "#abcdef", vectorStyleMode: "categorized" },
          },
        ],
      }),
    );
    // Both are present, and the vendor payload wins for a GeoLibre reader.
    assert.equal(result.project.layers[0].style.fillColor, "#abcdef");
    assert.equal(result.project.layers[0].style.vectorStyleMode, "categorized");
  });

  it("restores per-layer geolibre:layer state onto the layer record", () => {
    const result = importCngMap(
      document({
        "geolibre:version": "0.2.0",
        layers: [
          {
            id: "features",
            source: inlineGeoJson,
            "geolibre:layer": { quickFilters: [{ id: "q", field: "name", kind: "value" }] },
          },
        ],
      }),
    );
    assert.equal(result.project.layers[0].quickFilters?.length, 1);
  });
});

describe("Cloud-Native Map import: deferred stylesheets", () => {
  const styled = () =>
    document({
      layers: [
        {
          id: "features",
          source: inlineGeoJson,
          style: {
            href: "https://example.com/style.json",
            layers: [{ id: "body", paint: { "fill-color": "#ff0000" } }],
          },
        },
      ],
    });

  it("records the stylesheet and reports the layer approximated until it is read", () => {
    const result = importCngMap(styled());
    assert.deepEqual(result.pendingStyles, [
      {
        layerId: "features",
        href: "https://example.com/style.json",
        patch: [{ id: "body", paint: { "fill-color": "#ff0000" } }],
      },
    ]);
    assert.equal(hasStatus(result, "features", "approximated", "was not fetched"), true);
  });

  it("merges inline layers into the referenced style by id, property by property", async () => {
    // conformance case `style-patch-preserves`: an override changes the colour
    // and keeps every other property the publisher wrote.
    const sheet = {
      layers: [
        {
          id: "body",
          type: "fill",
          paint: { "fill-color": "#00ff00", "fill-opacity": 0.4 },
          layout: { visibility: "visible" },
        },
      ],
    };
    const result = await materializeCngMapStyles(
      importCngMap(styled()),
      async () => new Response(JSON.stringify(sheet), { status: 200 }),
    );
    assert.equal(result.project.layers[0].style.fillColor, "#ff0000");
    assert.equal(result.project.layers[0].style.fillOpacity, 0.4);
    assert.deepEqual(result.pendingStyles, []);
  });

  it("reports a stylesheet it could not read as failed", async () => {
    const result = await materializeCngMapStyles(
      importCngMap(styled()),
      async () => new Response("nope", { status: 404 }),
    );
    assert.equal(hasStatus(result, "features", "failed", "could not be read"), true);
  });
});

describe("Cloud-Native Map import: style-layer filters", () => {
  /** A one-layer document whose style layers are the given ones. */
  const filtered = (styleLayers: Record<string, unknown>[]) =>
    document({
      layers: [{ id: "features", source: inlineGeoJson, style: { layers: styleLayers } }],
    });

  const fill = (filter?: unknown[]) => ({
    id: "body",
    type: "fill",
    paint: { "fill-color": "#ff0000" },
    ...(filter ? { filter } : {}),
  });
  const line = (filter?: unknown[]) => ({
    id: "edge",
    type: "line",
    paint: { "line-color": "#00ff00" },
    ...(filter ? { filter } : {}),
  });

  it("carries one filter every drawn style layer shares, silently", () => {
    const result = importCngMap(
      filtered([fill(["==", ["get", "kind"], "a"]), line(["==", ["get", "kind"], "a"])]),
    );
    assert.deepEqual(result.project.layers[0].filterExpression, ["==", ["get", "kind"], "a"]);
    assert.equal(hasStatus(result, "features", "approximated", "filter"), false);
  });

  it("narrows the whole layer when only some style layers carry the filter, and says so", () => {
    const result = importCngMap(filtered([fill(["==", ["get", "kind"], "a"]), line()]));
    assert.deepEqual(result.project.layers[0].filterExpression, ["==", ["get", "kind"], "a"]);
    assert.equal(hasStatus(result, "features", "approximated", "1 of the 2"), true);
  });

  it("applies none of two different filters, and says so", () => {
    const result = importCngMap(
      filtered([fill(["==", ["get", "kind"], "a"]), line(["==", ["get", "kind"], "b"])]),
    );
    assert.equal(result.project.layers[0].filterExpression, undefined);
    assert.equal(
      hasStatus(result, "features", "approximated", "2 different `filter` expressions"),
      true,
    );
  });

  it("ignores the filter on a style layer the author switched off", () => {
    const result = importCngMap(
      filtered([
        fill(["==", ["get", "kind"], "a"]),
        { ...line(["==", ["get", "kind"], "b"]), layout: { visibility: "none" } },
      ]),
    );
    assert.deepEqual(result.project.layers[0].filterExpression, ["==", ["get", "kind"], "a"]);
    assert.equal(hasStatus(result, "features", "approximated", "filter"), false);
  });

  it("reads the filters of a stylesheet it had to fetch", async () => {
    const result = await materializeCngMapStyles(
      importCngMap(
        document({
          layers: [
            { id: "features", source: inlineGeoJson, style: { href: "https://example.com/s.json" } },
          ],
        }),
      ),
      async () =>
        new Response(
          JSON.stringify({ layers: [fill(["==", ["get", "kind"], "a"])] }),
          { status: 200 },
        ),
    );
    assert.deepEqual(result.project.layers[0].filterExpression, ["==", ["get", "kind"], "a"]);
  });
});

/**
 * What the live map is actually told to paint.
 *
 * The import's own assertions pass on a layer the map still draws solid blue: the graduated ramp
 * reaches `fill-color` while the layer's default stroke outlines every polygon on top of it. Only
 * the style layers a sync builds show both at once, so this drives the real `syncLayer` against a
 * recording stub, the way `tests/add-tile-layer.test.ts` does.
 */
describe("Cloud-Native Map import: what the map is told to paint", () => {
  function recordingMap() {
    const added: { id: string; type: string; paint?: Record<string, unknown> }[] = [];
    const map = {
      getStyle: () => ({ layers: [] }),
      getLayer: () => undefined,
      getSource: () => undefined,
      setLayoutProperty: () => undefined,
      setPaintProperty: () => undefined,
      setLayerZoomRange: () => undefined,
      setFilter: () => undefined,
      moveLayer: () => undefined,
      removeLayer: () => undefined,
      removeSource: () => undefined,
      addSource: () => undefined,
      triggerRepaint: () => undefined,
      addLayer: (spec: { id: string; type: string; paint?: Record<string, unknown> }) => {
        added.push(spec);
      },
    };
    return { map, added };
  }

  it("paints hurricane-melissa's damage cells as the ramp and nothing over it", () => {
    const damage = importCngMap(sample("hurricane-melissa")).project.layers.find(
      (layer) => layer.id === "damage-h3",
    )!;
    const { map, added } = recordingMap();

    syncLayer(map as never, damage);

    const fill = added.find((spec) => spec.type === "fill");
    assert.ok(fill, "the cells are drawn by a fill style layer");
    assert.deepEqual(
      fill.paint?.["fill-color"],
      vectorFillColorValue(damage.style),
      "the fill paints the authored ramp",
    );
    // The bug this pins: every number above was right and the map still drew solid default blue,
    // because the line style layer stacked a 2px #1e40af edge on every H3 cell.
    const line = added.find((spec) => spec.type === "line");
    assert.equal(line?.paint?.["line-width"], 0, "nothing outlines the cells");
    // Nor the fill's own 1px hairline, which a zero-width stroke leaves as the cells' whole
    // outline: thousands of #1e40af rings at a country-wide zoom, over a correct ramp.
    assert.equal(fill.paint?.["fill-outline-color"], undefined, "no hairline either");
    // The circle sub-layer draws only the source's point features, and paints them from the same
    // ramp with no outline of their own, so nothing it draws is the layer's default blue.
    const circle = added.find((spec) => spec.type === "circle");
    assert.deepEqual(circle?.paint?.["circle-color"], vectorFillColorValue(damage.style));
    assert.equal(circle?.paint?.["circle-stroke-width"], 0);
  });
});
