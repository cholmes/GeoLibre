/**
 * Write a [Cloud-Native Map](https://cholmes.github.io/cng-map-spec/) document
 * (`.map.json`) from a {@link GeoLibreProject}.
 *
 * The spec's exporter conformance rules are the shape of this module. A
 * conforming exporter writes a document that validates, embeds no credentials,
 * and **declares the three fates of every field**: *represented* (needs no
 * note), *dropped* (did not survive) and *carried* (written back byte for byte,
 * never drawn and never editable here). Those three lists come back from
 * {@link exportCngMap} so a caller can show them at export time.
 *
 * The GeoLibre-only parts ride under the `geolibre:` prefix, which is a vendor
 * extension: a document stripped of every `geolibre:` key stays a valid,
 * renderable map document.
 */

import {
  DEFAULT_LAYER_STYLE,
  dominantGeometry,
  redactCredentials,
  type DominantGeometry,
  type GeoLibreLayer,
  type GeoLibreProject,
  type LayerGroup,
  type LayerStyle,
} from "@geolibre/core";
import {
  CNG_MAP_VERSION,
  cngOfficialExtensionUri,
  GEOLIBRE_EXTENSION_URI,
  type CngGroup,
  type CngLayer,
  type CngLegend,
  type CngLegendEntry,
  type CngLink,
  type CngMapDocument,
  type CngSource,
  type CngStyle,
} from "./cng-map-document";

/** One note about a field that was not simply represented. */
export interface CngExportNote {
  /** The GeoLibre field or section the note is about. */
  field: string;
  /** How many layers (or sections) it covers, for the "3 layers used…" phrasing. */
  count: number;
  /** What a user can act on. */
  message: string;
}

export interface CngMapExportResult {
  /** The document to write. */
  document: CngMapDocument;
  /** What did not survive the export. */
  dropped: CngExportNote[];
  /**
   * Fields written back exactly as given, which this client never drew and
   * never let the user edit. Distinct from {@link dropped}: nothing was lost,
   * and yet the user edited a map while blind to them.
   */
  carried: CngExportNote[];
}

export interface CngMapExportOptions {
  /** The map's `id`; defaults to a slug of the project name. */
  id?: string;
  /** The URL the document will be published at, written as a `self` link. */
  selfHref?: string | null;
  /**
   * The document this map was opened from. A client that forks a map SHOULD
   * write a `derived_from` link whenever the parent's URL is known.
   */
  derivedFrom?: string | null;
  /** The time to write as `updated`; defaults to now. */
  updated?: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function nonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim() !== "";
}

function finiteNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

/** A URL-safe id from a project name, for a document that has none. */
function slug(name: string): string {
  return (
    name
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 64) || "map"
  );
}

/**
 * How much serialized GeoJSON a document will carry inline. Past this a map
 * document stops being a thing anyone diffs, posts in a link, or reads as text.
 */
const MAX_INLINE_GEOJSON_BYTES = 256 * 1024;

/** A `pmtiles://` address as the plain URL the spec's `href` holds. */
function withoutPmtilesScheme(value: string): string {
  return value.startsWith("pmtiles://") ? value.slice("pmtiles://".length) : value;
}

/* -------------------------------------------------------------------------- */
/* Sources                                                                     */
/* -------------------------------------------------------------------------- */

/**
 * The Source Object for a GeoLibre layer.
 *
 * A layer imported from a map document carries its original source under
 * `metadata.cngSource`, which is written back unchanged: it holds the
 * `alternates`, `purpose`, `size`, render parameters and `data_type` the core
 * source union defines and GeoLibre's own record has no room for. A layer the
 * user added in GeoLibre is described from its store record instead.
 */
function buildSource(layer: GeoLibreLayer, dropped: Map<string, CngExportNote>): CngSource | null {
  const carriedSource = layer.metadata.cngSource;
  if (isRecord(carriedSource) && nonEmptyString(carriedSource.type)) {
    return carriedSource as unknown as CngSource;
  }
  const url = nonEmptyString(layer.source.url) ? layer.source.url : undefined;
  const tiles = Array.isArray(layer.source.tiles) ? layer.source.tiles.filter(nonEmptyString) : [];
  const attributionless = <T extends CngSource>(source: T): T => source;

  switch (layer.type) {
    case "geojson": {
      if (url) return attributionless({ type: "geojson", href: url });
      if (layer.geojson) {
        // A `geojson` source may carry its document inline, which keeps a small
        // layer resolvable from the document alone. A large one would make a
        // file nobody can share as text, so it is dropped with a note instead.
        const inline = JSON.stringify(layer.geojson);
        if (inline.length <= MAX_INLINE_GEOJSON_BYTES) {
          return { type: "geojson", data: layer.geojson };
        }
        note(
          dropped,
          "layer.geojson",
          `features held only in the project were too large to inline (${Math.round(inline.length / 1024)} kB); publish the data and point the layer at its URL`,
        );
        return null;
      }
      // Features with no URL would need uploading before the document resolves.
      note(
        dropped,
        "layer.geojson",
        "the layer holds no features and names no URL, so nothing was written for it",
      );
      return null;
    }
    case "pmtiles": {
      if (!url) return null;
      const sourceLayers = Array.isArray(layer.source.sourceLayers)
        ? layer.source.sourceLayers.filter(nonEmptyString)
        : [];
      const tileType =
        layer.metadata.tileType === "raster" || layer.source.tileType === "raster"
          ? "raster"
          : "vector";
      return {
        type: "pmtiles",
        href: withoutPmtilesScheme(url),
        data_type: tileType,
        ...(tileType === "vector" && sourceLayers.length > 0
          ? { source_layers: sourceLayers }
          : {}),
      };
    }
    case "vector-tiles": {
      const sourceLayers = Array.isArray(layer.source.sourceLayers)
        ? layer.source.sourceLayers.filter(nonEmptyString)
        : [];
      if (url) return { type: "tilejson", href: url, data_type: "vector" };
      if (tiles.length > 0) {
        return {
          type: "xyz",
          href: tiles[0],
          format: "mvt",
          ...(sourceLayers.length > 0 ? { source_layers: sourceLayers } : {}),
        };
      }
      return null;
    }
    case "xyz":
    case "raster": {
      if (tiles.length === 0) return null;
      const min = finiteNumber(layer.source.minzoom);
      const max = finiteNumber(layer.source.maxzoom);
      return {
        type: "xyz",
        href: tiles[0],
        ...(layer.source.scheme === "tms" ? { scheme: "tms" as const } : {}),
        ...(min !== null ? { min_tile_zoom: min } : {}),
        ...(max !== null ? { max_tile_zoom: max } : {}),
      };
    }
    case "wms": {
      const layerNames = nonEmptyString(layer.source.layers)
        ? layer.source.layers.split(",").filter(nonEmptyString)
        : [];
      if (!url || layerNames.length === 0) return null;
      return {
        type: "wms",
        href: url,
        layers: layerNames,
        ...(nonEmptyString(layer.source.format) ? { format: layer.source.format } : {}),
        ...(layer.source.transparent === false ? { transparent: false } : {}),
      };
    }
    case "wmts": {
      if (tiles.length === 0) return null;
      // GeoLibre's own WMTS record holds the capabilities URL and the template.
      const capabilities = nonEmptyString(layer.source.capabilitiesUrl)
        ? layer.source.capabilitiesUrl
        : url;
      if (!nonEmptyString(capabilities) || !nonEmptyString(layer.source.wmtsLayer)) {
        return { type: "xyz", href: tiles[0] };
      }
      return {
        type: "wmts",
        href: capabilities,
        layer: layer.source.wmtsLayer,
        template: tiles[0],
        ...(nonEmptyString(layer.source.wmtsTileMatrixSet)
          ? { tile_matrix_set: layer.source.wmtsTileMatrixSet }
          : {}),
      };
    }
    case "cog": {
      if (!url) {
        note(
          dropped,
          "cog local file",
          "a GeoTIFF read from a local file has no URL to publish; the layer was written without a source a reader can fetch",
        );
        return null;
      }
      const state = isRecord(layer.metadata.rasterState) ? layer.metadata.rasterState : {};
      const bands = Array.isArray(state.bands)
        ? state.bands.filter((b) => finiteNumber(b) !== null)
        : [];
      return {
        type: "cog",
        href: url,
        ...(bands.length > 0 ? { bidx: bands as number[] } : {}),
        ...(Array.isArray(state.rescale) ? { rescale: state.rescale as number[][] } : {}),
        ...(nonEmptyString(state.colormap) && state.colormap !== "palette"
          ? { colormap_name: state.colormap }
          : {}),
        ...(nonEmptyString(state.resampling) ? { resampling: state.resampling } : {}),
      };
    }
    case "flatgeobuf":
      return url
        ? { type: layer.metadata.format === "geoparquet" ? "geoparquet" : "flatgeobuf", href: url }
        : null;
    case "geoparquet":
      return url ? { type: "geoparquet", href: url } : null;
    default:
      return null;
  }
}

/** Record a note once per field, counting the layers it covers. */
function note(into: Map<string, CngExportNote>, field: string, message: string): void {
  const existing = into.get(field);
  if (existing) existing.count += 1;
  else into.set(field, { field, count: 1, message });
}

/* -------------------------------------------------------------------------- */
/* Styles                                                                      */
/* -------------------------------------------------------------------------- */

/**
 * The core `style` for a layer: the compiled MapLibre style layers, so a client
 * that knows nothing about GeoLibre draws the same thing. A layer imported from
 * a map document keeps the stylesheet it arrived with, which is exact where the
 * compiler would be approximate.
 *
 * Three sources, in order: the document's own stylesheet, the compiler the
 * caller supplied, and {@link flatStyleLayers} for the subset this module can
 * write on its own. Only a symbology none of them covers falls through to the
 * confession.
 */
function buildStyle(
  layer: GeoLibreLayer,
  compile: CngMapExportCompiler | undefined,
  dropped: Map<string, CngExportNote>,
): CngStyle | undefined {
  const carried = layer.metadata.cngStyle;
  if (isRecord(carried) && Array.isArray(carried.layers) && carried.layers.length > 0) {
    return carried as CngStyle;
  }
  if (!DATA_SOURCE_TYPES.has(layer.type)) return undefined;
  const compiled = compile?.(layer) ?? flatStyleLayers(layer, dropped);
  if (compiled && compiled.length > 0) return { layers: compiled };
  note(
    dropped,
    "style",
    "GeoLibre's symbology was written only as `geolibre:style`; a client that does not read that extension falls back to the default portrayal",
  );
  return undefined;
}

/**
 * A layer's single symbology as spec style layers, for the subset MapLibre
 * paint expresses directly: one flat colour per channel, plus width, opacity
 * and dash.
 *
 * Without this a caller that supplies no compiler wrote symbology only under
 * `geolibre:style`, so every other client drew the default portrayal — a
 * document that looks right in GeoLibre and wrong everywhere else, which is
 * exactly what the spec's dual-representation rule exists to prevent. The full
 * compiler (`buildMapboxStyle`, which the app can pass as `compile`) still wins
 * where it is available: it covers the renderers this cannot.
 *
 * Anything past the subset — a data-driven renderer, extrusion, patterns,
 * decorations, generated geometry, a stroke measured in metres — returns null
 * and keeps the confession, rather than writing a flat colour that silently
 * misrepresents it.
 *
 * Which layers are written follows the layer's geometry, and a fill is written
 * only where that geometry is known to be polygonal. MapLibre closes a
 * LineString into a ring to fill it, so a fill written over a line delivery
 * draws a wedge across the map in any reader that honours the style — which a
 * line layer's own `fillOpacity`, a field GeoLibre never draws for it, is
 * enough to ask for. When the geometry cannot be established the fill is left
 * out and confessed instead: a missing fill is a layer drawn in outline, a
 * wrong one is a map with a red wedge over it.
 *
 * @param layer - The layer to portray.
 * @param dropped - The notes to confess an unwritable fill into.
 * @returns The style layers, or null when the symbology is past the subset.
 */
/**
 * The geometry family a layer draws, as far as the project record establishes
 * it: `"unknown"` when nothing here does.
 *
 * Features held in the project settle it outright. A tiled delivery holds none,
 * so the answer is whatever the app already sampled from the tiles it had
 * loaded and wrote back to the record — `metadata.geometryType`, which the
 * vector-tile backfill fills in once a layer's tiles settle (it is also what
 * the Layers panel draws its swatch from). A layer whose tiles never loaded in
 * this session has none, and that is the honest `"unknown"`.
 *
 * `"mixed"` counts as unknown for a fill: a delivery that holds lines as well
 * as polygons is exactly the case a plain fill layer misdraws.
 *
 * @param layer - The layer to classify.
 * @returns The geometry family, or `"unknown"`.
 */
function layerGeometry(layer: GeoLibreLayer): DominantGeometry | "unknown" {
  if (layer.geojson) {
    const sampled = dominantGeometry(layer.geojson);
    return sampled === "mixed" ? "unknown" : sampled;
  }
  const hinted = layer.metadata.geometryType;
  return hinted === "point" || hinted === "line" || hinted === "polygon" ? hinted : "unknown";
}

function flatStyleLayers(
  layer: GeoLibreLayer,
  dropped: Map<string, CngExportNote>,
): Record<string, unknown>[] | null {
  const style = layer.style;
  if (
    style.vectorStyleMode !== "single" ||
    style.extrusionEnabled ||
    style.pointRenderer !== "single" ||
    style.markerEnabled ||
    style.fillPattern !== "none" ||
    style.lineDecoration !== "none" ||
    style.geometryGenerator !== "none" ||
    style.invertedFillEnabled ||
    style.strokeWidthUnit !== "pixels"
  ) {
    return null;
  }

  const geometry = layerGeometry(layer);
  const sourceLayers = Array.isArray(layer.source.sourceLayers)
    ? layer.source.sourceLayers.filter(nonEmptyString)
    : nonEmptyString(layer.source.sourceLayer)
      ? [layer.source.sourceLayer]
      : [];
  // One style layer per source layer of a tiled delivery, as the document's own
  // `source_layers` lists them; a layer with its own features names none.
  const scopes: (string | undefined)[] = sourceLayers.length > 0 ? sourceLayers : [undefined];
  const common = (suffix: string, type: string, scope: string | undefined) => ({
    id: `${layer.id}-${suffix}`,
    type,
    ...(scope ? { "source-layer": scope } : {}),
    // The filter belongs to the portrayal as much as the paint: without it a
    // reader of the style alone draws every feature the delivery holds.
    ...(Array.isArray(layer.filterExpression) && layer.filterExpression.length > 0
      ? { filter: layer.filterExpression }
      : {}),
  });

  const fillDrawn = style.fillOpacity > 0;
  const strokeDrawn = style.strokeWidth > 0 && style.strokeOpacity > 0;
  const linePaint = {
    "line-color": style.strokeColor,
    "line-width": style.strokeWidth,
    ...(style.strokeOpacity !== 1 ? { "line-opacity": style.strokeOpacity } : {}),
    ...(style.strokeDash.length > 0 ? { "line-dasharray": [...style.strokeDash] } : {}),
    ...(style.strokeBlur > 0 ? { "line-blur": style.strokeBlur } : {}),
  };

  const layers = scopes.flatMap((scope): Record<string, unknown>[] => {
    if (geometry === "point") {
      return fillDrawn || strokeDrawn
        ? [
            {
              ...common("circle", "circle", scope),
              paint: {
                "circle-color": style.fillColor,
                "circle-radius": style.circleRadius,
                "circle-opacity": style.fillOpacity,
                ...(strokeDrawn
                  ? {
                      "circle-stroke-color": style.strokeColor,
                      "circle-stroke-width": style.strokeWidth,
                    }
                  : {}),
              },
            },
          ]
        : [];
    }
    return [
      // Fill first: MapLibre draws in document order, so the outline sits over
      // the fill rather than under half of it.
      ...(fillDrawn && geometry === "polygon"
        ? [
            {
              ...common("fill", "fill", scope),
              paint: { "fill-color": style.fillColor, "fill-opacity": style.fillOpacity },
            },
          ]
        : []),
      ...(strokeDrawn ? [{ ...common("line", "line", scope), paint: linePaint }] : []),
    ];
  });

  // Only the unknown case is a loss. A line layer's `fillOpacity` is a default
  // GeoLibre does not draw either, so leaving it out drops nothing.
  if (fillDrawn && geometry === "unknown") {
    note(
      dropped,
      "style.fill",
      "the layer's fill was not written as a spec style layer: nothing in the project establishes that its features are polygons, and a fill over lines would close them into rings. Open the layer so its tiles load, then export again",
    );
  }

  return layers.length > 0 ? layers : null;
}

/** Layer types whose source delivers data, and so may carry a `style`. */
const DATA_SOURCE_TYPES = new Set<GeoLibreLayer["type"]>([
  "geojson",
  "vector-tiles",
  "pmtiles",
  "flatgeobuf",
  "geoparquet",
]);

/**
 * Compile a layer's flat symbology into MapLibre style layers. Supplied by the
 * caller (the app has `buildMapboxStyle` in `@geolibre/map/style-export`) so
 * this module stays free of the renderer.
 */
export type CngMapExportCompiler = (layer: GeoLibreLayer) => Record<string, unknown>[] | null;

/** Only the style keys that differ from the schema defaults, so the payload stays small. */
function styleDelta(style: LayerStyle): Record<string, unknown> {
  const delta: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(style)) {
    const fallback = (DEFAULT_LAYER_STYLE as unknown as Record<string, unknown>)[key];
    if (JSON.stringify(value) !== JSON.stringify(fallback)) delta[key] = value;
  }
  return delta;
}

/* -------------------------------------------------------------------------- */
/* Legends, popups, groups                                                     */
/* -------------------------------------------------------------------------- */

/** A GeoLibre legend custom entry as an authored Legend Object. */
function buildLegend(entry: unknown): CngLegend | undefined {
  if (!isRecord(entry) || !Array.isArray(entry.items)) return undefined;
  const entries: CngLegendEntry[] = entry.items
    .filter(isRecord)
    .filter((item) => nonEmptyString(item.label) && nonEmptyString(item.color))
    .map((item) => ({
      label: item.label as string,
      symbol: {
        type:
          item.shape === "line"
            ? ("line" as const)
            : item.shape === "circle"
              ? ("circle" as const)
              : ("fill" as const),
        color: item.color as string,
      },
    }));
  if (entries.length === 0) return undefined;
  return { ...(nonEmptyString(entry.title) ? { title: entry.title } : {}), entries };
}

/** The Popup Object pair for a layer: what to show on click and on hover. */
function buildPopups(layer: GeoLibreLayer): {
  popup?: { attributes: string[] };
  tooltip?: { attributes: string[] };
} {
  const fields = layer.popup?.fields ?? [];
  if (fields.length === 0) return {};
  const click = fields.filter((field) => nonEmptyString(field.field)).map((field) => field.field);
  const hover = fields
    .filter((field) => field.hover === true && nonEmptyString(field.field))
    .map((field) => field.field);
  return {
    ...(layer.popup?.click !== false && click.length > 0 ? { popup: { attributes: click } } : {}),
    ...(layer.popup?.hover === true && hover.length > 0 ? { tooltip: { attributes: hover } } : {}),
  };
}

/** GeoLibre's folders as Group Objects, keeping the `parent` pointers. */
function buildGroups(folders: LayerGroup[]): CngGroup[] {
  return folders.map((folder) => ({
    id: folder.id,
    title: folder.name,
    ...(folder.parentId ? { parent: folder.parentId } : {}),
  }));
}

/* -------------------------------------------------------------------------- */
/* The exporter                                                                */
/* -------------------------------------------------------------------------- */

/** Project sections the core has no home for, written verbatim under `geolibre:`. */
const CARRIED_SECTIONS = [
  ["storymap", "geolibre:storymap"],
  ["widgets", "geolibre:widgets"],
  ["printLayout", "geolibre:print-layout"],
  ["appParameters", "geolibre:app-parameters"],
  ["bookmarks", "geolibre:bookmarks"],
  ["comments", "geolibre:comments"],
  ["interaction", "geolibre:interaction"],
  ["preferences", "geolibre:preferences"],
  ["styleLibrary", "geolibre:style-library"],
  ["plugins", "geolibre:plugins"],
] as const;

/** Per-layer GeoLibre state with no core equivalent, written under `geolibre:layer`. */
const CARRIED_LAYER_KEYS = [
  "joins",
  "quickFilters",
  "derivation",
  "capabilities",
  "connection",
  "editorTracking",
  "levelFilter",
  "descriptiveMetadata",
  "virtualFields",
  "attributeForm",
  "fieldVisibility",
  "filterExpression",
  "streaming",
] as const;

/** GeoLibre layer types the core source union has no arm for. */
const UNREPRESENTABLE_TYPES = new Set<GeoLibreLayer["type"]>([
  "arcgis",
  "mbtiles",
  "zarr",
  "lidar",
  "gaussian-splat",
  "3d-tiles",
  "duckdb-query",
  "deckgl-viz",
  "video",
  "image",
  "streaming",
]);

/**
 * Write a Cloud-Native Map document from a GeoLibre project.
 *
 * @param input - The project to export; credentials are redacted first.
 * @param options - The map's id, its publication URL, and its parent document.
 * @param compile - Optional compiler from GeoLibre symbology to MapLibre style layers.
 * @returns The document, plus what was dropped and what was carried.
 */
export function exportCngMap(
  input: GeoLibreProject,
  options: CngMapExportOptions = {},
  compile?: CngMapExportCompiler,
): CngMapExportResult {
  // A map document is made to be shared, forked and cataloged; a token in one
  // is a leak the format invited.
  const project = redactCredentials(input);
  const dropped = new Map<string, CngExportNote>();
  const carried = new Map<string, CngExportNote>();

  const layers: CngLayer[] = [];
  for (const layer of project.layers) {
    const source = buildSource(layer, dropped);
    if (!source) {
      if (UNREPRESENTABLE_TYPES.has(layer.type)) {
        note(
          dropped,
          `layer type \`${layer.type}\``,
          `GeoLibre's \`${layer.type}\` layers have no equivalent in the core source union; the layer was left out and other clients will not see it`,
        );
      } else {
        note(
          dropped,
          `layer \`${layer.name}\``,
          "the layer names no source a reader could fetch and was left out",
        );
      }
      continue;
    }
    const legendEntry = project.legend?.customEntries?.[layer.id];
    const style = buildStyle(layer, compile, dropped);
    const vendorLayer: Record<string, unknown> = {};
    for (const key of CARRIED_LAYER_KEYS) {
      if (layer[key] !== undefined) {
        vendorLayer[key] = layer[key];
        note(
          carried,
          `layer.${key}`,
          `written back exactly as given; the core has no field for it and this export does not translate it`,
        );
      }
    }
    const bbox = Array.isArray(layer.metadata.bounds) ? layer.metadata.bounds : undefined;
    const cngLayer: CngLayer = {
      id: layer.id,
      title: layer.name,
      source,
      visible: layer.visible,
      ...(layer.opacity !== 1 ? { opacity: layer.opacity } : {}),
      ...(nonEmptyString(layer.source.attribution)
        ? { attribution: layer.source.attribution }
        : nonEmptyString(layer.descriptiveMetadata?.attribution)
          ? { attribution: layer.descriptiveMetadata.attribution }
          : {}),
      ...(nonEmptyString(layer.descriptiveMetadata?.abstract)
        ? { description: layer.descriptiveMetadata.abstract }
        : {}),
      ...(bbox && bbox.length === 4 ? { bbox: bbox as number[] } : {}),
      ...(layer.groupId ? { group: layer.groupId } : {}),
      ...(style ? { style } : {}),
      ...buildPopups(layer),
      ...(layer.metadata.cngHighlight === true ? { highlight: true } : {}),
      ...(nonEmptyString(layer.metadata.cngSlot)
        ? { slot: layer.metadata.cngSlot as "below-labels" | "above-labels" }
        : {}),
      ...(isRecord(layer.metadata.cngProvenance)
        ? { provenance: layer.metadata.cngProvenance as unknown as CngLayer["provenance"] }
        : {}),
      ...(legendEntry ? { legend: buildLegend(legendEntry) } : {}),
      // The dual-representation rule: the layer's core `style` carries the
      // compiled MapLibre layers so other clients draw the same thing, and
      // `geolibre:style` carries the symbology GeoLibre itself reopens.
      "geolibre:style": styleDelta(layer.style),
      ...(Object.keys(vendorLayer).length > 0 ? { "geolibre:layer": vendorLayer } : {}),
    };
    if (
      finiteNumber(layer.style.minZoom) !== null &&
      layer.style.minZoom !== DEFAULT_LAYER_STYLE.minZoom
    ) {
      cngLayer.minzoom = layer.style.minZoom;
    }
    if (
      finiteNumber(layer.style.maxZoom) !== null &&
      layer.style.maxZoom !== DEFAULT_LAYER_STYLE.maxZoom
    ) {
      cngLayer.maxzoom = layer.style.maxZoom;
    }
    layers.push(cngLayer);
  }

  const carriedDocument = isRecord(project.metadata.cngMap) ? project.metadata.cngMap : {};
  const links = buildLinks(project, options, carriedDocument);
  const extensions = new Set<string>([GEOLIBRE_EXTENSION_URI]);
  for (const uri of Array.isArray(carriedDocument.extensions) ? carriedDocument.extensions : []) {
    if (nonEmptyString(uri)) extensions.add(uri);
  }

  const document: CngMapDocument = {
    map_version: CNG_MAP_VERSION,
    type: "Map",
    id:
      options.id ?? (nonEmptyString(carriedDocument.id) ? carriedDocument.id : slug(project.name)),
    title: project.name,
    ...(nonEmptyString(carriedDocument.description)
      ? { description: carriedDocument.description }
      : {}),
    ...(nonEmptyString(carriedDocument.attribution)
      ? { attribution: carriedDocument.attribution }
      : {}),
    ...(nonEmptyString(carriedDocument.license) ? { license: carriedDocument.license } : {}),
    ...(nonEmptyString(carriedDocument.created) ? { created: carriedDocument.created } : {}),
    updated: options.updated ?? new Date().toISOString(),
    ...(Array.isArray(carriedDocument.keywords) ? { keywords: carriedDocument.keywords } : {}),
    view: buildView(project),
    ...(buildExtent(project) ? { extent: buildExtent(project)! } : {}),
    ...(buildBasemap(project) ? { basemap: buildBasemap(project)! } : {}),
    ...(project.layerGroups && project.layerGroups.length > 0
      ? { groups: buildGroups(project.layerGroups) }
      : {}),
    layers,
    ...(links.length > 0 ? { links } : {}),
    extensions: [...extensions],
    "geolibre:version": project.version,
  };

  // Exporter conformance: declare every extension the document uses. The
  // official ones are detected from the finished document's own fields; the
  // declarations the document arrived with are kept.
  for (const uri of detectOfficialExtensions(document)) extensions.add(uri);
  document.extensions = [...extensions];

  for (const [section, key] of CARRIED_SECTIONS) {
    const value = project[section];
    if (value === undefined || value === null) continue;
    if (Array.isArray(value) && value.length === 0) continue;
    document[key] = value;
    note(
      carried,
      `project.${section}`,
      "written back exactly as given under its `geolibre:` key; no core field describes it",
    );
  }

  // The document's own fields that arrived from another writer and are not
  // represented here either — a `maplibre:` extension block, say.
  for (const [key, value] of Object.entries(carriedDocument)) {
    if (!key.includes(":") || key.startsWith("geolibre:")) continue;
    document[key] = value;
    note(
      carried,
      key,
      "an extension field from the document this map was opened from, written back unchanged",
    );
  }

  if (project.selectedLayerId !== undefined) {
    note(
      dropped,
      "selectedLayerId",
      "the layer selected in the panel was not written: `active_layer` is reserved and undefined in this spec version",
    );
  }
  if (
    project.legend &&
    (project.legend.order.length > 0 || Object.keys(project.legend.overrides).length > 0)
  ) {
    note(
      dropped,
      "legend overrides",
      "legend ordering and per-class overrides were not written: the core Legend Object is authored entries only",
    );
  }

  return { document, dropped: [...dropped.values()], carried: [...carried.values()] };
}

/** The opening camera. `bbox` is the viewport-independent spelling and wins both ways. */
function buildView(project: GeoLibreProject): CngMapDocument["view"] {
  const view = project.mapView;
  const bearing = view.bearing ? { bearing: view.bearing } : {};
  const pitch = view.pitch ? { pitch: view.pitch } : {};
  if (view.bbox && view.bbox.length === 4) {
    return { bbox: [...view.bbox], ...bearing, ...pitch };
  }
  return { center: [...view.center], zoom: view.zoom, ...bearing, ...pitch };
}

/** GeoLibre's navigation limits as an Extent Object. */
function buildExtent(project: GeoLibreProject): CngMapDocument["extent"] | null {
  const map = project.preferences.map;
  const extent: NonNullable<CngMapDocument["extent"]> = {};
  if (map.restrictBounds && Array.isArray(map.bounds) && map.bounds.length === 4) {
    extent.bbox = [...map.bounds];
  }
  const min = finiteNumber(map.minZoom);
  const max = finiteNumber(map.maxZoom);
  // Both ends inclusive, matching MapLibre's map minZoom/maxZoom options — never
  // the 0.1.0 `minzoom`/`maxzoom` spelling, which publishers must not write.
  if (min !== null && max !== null && max >= min) extent.zoom_range = [min, max];
  return Object.keys(extent).length > 0 ? extent : null;
}

/** The basemap, as the `maplibre-style` Layer Object GeoLibre's own basemap is. */
function buildBasemap(project: GeoLibreProject): CngLayer | null {
  const url = project.basemapStyleUrl;
  // A blank background is no basemap, and a `geolibre://` sentinel names an
  // offline archive no other client can resolve.
  if (!nonEmptyString(url) || url.startsWith("geolibre://")) return null;
  return {
    id: "basemap",
    title: "Basemap",
    source: { type: "maplibre-style", href: url },
    visible: project.basemapVisible,
    ...(project.basemapOpacity !== 1 ? { opacity: project.basemapOpacity } : {}),
  };
}

/** `self`, `derived_from` and one `uses` per distinct provenance record. */
function buildLinks(
  project: GeoLibreProject,
  options: CngMapExportOptions,
  carriedDocument: Record<string, unknown>,
): CngLink[] {
  const links: CngLink[] = [];
  if (nonEmptyString(options.selfHref)) {
    links.push({ href: options.selfHref, rel: "self", type: "application/json" });
  }
  // Lineage is cheap to write at the moment of the fork and unrecoverable
  // afterwards, so the parent's URL is taken from the option or from the
  // document this project was opened from.
  const parent = nonEmptyString(options.derivedFrom)
    ? options.derivedFrom
    : nonEmptyString(carriedDocument.self)
      ? carriedDocument.self
      : null;
  if (parent && parent !== options.selfHref) {
    links.push({ href: parent, rel: "derived_from", type: "application/json" });
  }
  const uses = new Set<string>();
  for (const layer of project.layers) {
    const provenance = layer.metadata.cngProvenance;
    if (isRecord(provenance) && nonEmptyString(provenance.href)) uses.add(provenance.href);
  }
  for (const href of uses) {
    links.push({ href, rel: "uses", type: "application/json" });
  }
  return links;
}

/**
 * The identifiers of the official extensions a finished document uses, by the
 * fields each one owns. Pure: reads the document, changes nothing. The spec's
 * exporter conformance asks that every extension used be declared in
 * `extensions`, and the official ones own unprefixed reserved names, so their
 * use is detectable from the document alone.
 *
 * @param document - The document about to be written.
 * @returns Official extension identifiers, sorted by extension name.
 */
export function detectOfficialExtensions(document: CngMapDocument): string[] {
  const used = new Set<string>();
  if (document.style_spec) used.add("styles");
  if (document.legend) used.add("legends");
  if (Array.isArray(document.groups) && document.groups.length > 0) used.add("groups");
  if (document.projection !== undefined) used.add("projections");
  if (document.interaction) used.add("controls");
  if (document.links?.some((link) => link.rel === "derived_from" || link.rel === "uses")) {
    used.add("provenance");
  }
  const layers: CngLayer[] = [
    ...(document.basemap ? [document.basemap] : []),
    ...(document.layers ?? []),
  ];
  for (const layer of layers) {
    if (layer.style) used.add("styles");
    if (layer.legend) used.add("legends");
    if (layer.popup || layer.tooltip || layer.highlight !== undefined) used.add("popups");
    if (layer.group) used.add("groups");
    if (layer.provenance) used.add("provenance");
    const sources = layer.source ? [layer.source, ...(layer.source.alternates ?? [])] : [];
    for (const source of sources) {
      if (source.crs) used.add("projections");
      if (source.purpose || (source.alternates && source.alternates.length > 0)) {
        used.add("alternates");
      }
      if (source.type === "wms" || source.type === "wmts") used.add("ogc-services");
    }
  }
  return [...used].sort().map(cngOfficialExtensionUri);
}

/**
 * Whether a document is safe to publish: a published document must contain no
 * `local` source, because that is the one source type that breaks "resolvable
 * from the document alone".
 *
 * @param document - The document to check.
 * @returns The ids of the layers that block publication.
 */
export function unpublishableLayers(document: CngMapDocument): string[] {
  return (document.layers ?? [])
    .filter((layer) => layer.source?.type === "local")
    .map((layer) => layer.id);
}
