/**
 * Read a [Cloud-Native Map](https://cholmes.github.io/cng-map-spec/) document
 * (`.map.json`) into a {@link GeoLibreProject}.
 *
 * Shaped after `apps/geolibre-desktop/src/lib/qgis-project-import.ts`: one
 * synchronous entry point that converts a parsed document into a project plus a
 * list of what did not survive, with an optional asynchronous pass for the
 * references a converter cannot resolve without the network.
 *
 * It lives in `@geolibre/plugins` rather than beside the QGIS and ArcGIS
 * importers because the built-in `cng-map` plugin needs it and packages must
 * not import from `apps/`. Everything it depends on — `@geolibre/core` for the
 * project model and `@geolibre/map` for the MapLibre-style reader — is already
 * a dependency of this package.
 *
 * The spec asks a consumer to **report every loss** using its own status
 * vocabulary rather than approximate silently, so every decision this module
 * makes that a reader could notice is recorded in {@link CngMapImportResult.statuses}
 * and rendered into {@link CngMapImportResult.warnings}.
 */

import {
  createEmptyProject,
  DEFAULT_LAYER_STYLE,
  DEFAULT_LEGEND_CONFIG,
  normalizeGroupContiguity,
  type GeoLibreLayer,
  type LayerGroup,
  type LayerPopupConfig,
  type LayerStyle,
  type LegendConfig,
  type LegendCustomEntry,
  type LegendCustomItem,
  type MapViewState,
  type GeoLibreProject,
} from "@geolibre/core";
import { importStyleText } from "@geolibre/map/style-import";
import {
  CNG_MAP_VERSION,
  cngOfficialExtensionName,
  isCngMapDocument,
  type CngGroup,
  type CngLayer,
  type CngLegend,
  type CngMapDocument,
  type CngSource,
} from "./cng-map-document";

/** The `sourceKind` the raster control restores URL-backed COGs from. Mirrors `RASTER_SOURCE_KIND`. */
const RASTER_SOURCE_KIND = "maplibre-gl-raster";

/**
 * Official extensions this importer reads: `style` objects (styles), authored
 * legends, `popup`/`tooltip` (popups; `highlight` itself is dropped with a
 * note), `groups`/`group`, layer `provenance` and lineage links, source
 * `alternates`/`purpose`, and the `wms`/`wmts` source types (ogc-services).
 * Not here: `projections` (this client renders Web Mercator only) and
 * `controls` (`interaction` is dropped) — both reported per field when
 * present, and as a declaration note below.
 */
const HANDLED_OFFICIAL_EXTENSIONS = new Set([
  "styles",
  "legends",
  "popups",
  "groups",
  "provenance",
  "alternates",
  "ogc-services",
]);

/**
 * One layer's (or the map's) outcome, in the spec's closed
 * [status vocabulary](https://cholmes.github.io/cng-map-spec/#layer-status).
 * `loading` is a runtime state and never produced here.
 */
export interface CngMapStatusNote {
  /** The document layer's `id`, or `null` for a map-level report. */
  layerId: string | null;
  status: "loaded" | "approximated" | "hidden" | "hidden-by-group" | "skipped" | "failed";
  /** Prose reason. Required by the spec for `approximated`, `skipped` and `failed`. */
  reason?: string;
}

/** A stylesheet the import recorded but did not fetch. See {@link materializeCngMapStyles}. */
export interface CngPendingStyle {
  /** The GeoLibre layer the stylesheet belongs to. */
  layerId: string;
  /** Absolute URL of the MapLibre style document. */
  href: string;
  /** Inline layers that patch the referenced style, when the document gave both. */
  patch?: Record<string, unknown>[];
}

export interface CngMapImportResult {
  project: GeoLibreProject;
  /** Human-readable notes for the host's import notice, one per reportable loss. */
  warnings: string[];
  /** The same information in the spec's status vocabulary, for a conformance runner. */
  statuses: CngMapStatusNote[];
  /** Stylesheets referenced by URL, for {@link materializeCngMapStyles}. */
  pendingStyles: CngPendingStyle[];
}

/** Query parameters whose presence in a source URL suggests an embedded credential. */
const CREDENTIAL_PARAMETERS = [
  "key",
  "api_key",
  "apikey",
  "token",
  "access_token",
  "sig",
  "signature",
  "sv",
  "se",
  "st",
  "x-amz-signature",
];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function finiteNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function nonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim() !== "";
}

/** A 4-number WGS 84 box, taking the horizontal pair out of a 6-number one as STAC allows. */
function readBbox(value: unknown): [number, number, number, number] | null {
  if (!Array.isArray(value)) return null;
  const numbers = value.map(finiteNumber);
  if (numbers.some((entry) => entry === null)) return null;
  if (numbers.length === 4) return numbers as [number, number, number, number];
  if (numbers.length === 6) {
    return [numbers[0], numbers[1], numbers[3], numbers[4]] as [number, number, number, number];
  }
  return null;
}

/**
 * The zoom that fits a box, matching the QGIS importer's own `zoomForBounds`
 * so two imported projects of the same extent open at the same scale.
 */
function zoomForBounds(west: number, south: number, east: number, north: number): number {
  const span = Math.max(Math.abs(east - west), Math.abs(north - south) * 2, 0.000001);
  return Math.max(0, Math.min(20, Math.log2(360 / span) - 0.75));
}

/** Whether a URL carries a credential-shaped query parameter (a warning, never a rejection). */
function credentialShapedParameter(href: string): string | null {
  const query = href.split("?")[1];
  if (!query) return null;
  for (const pair of query.split("&")) {
    const name = pair.split("=")[0]?.toLowerCase();
    if (name && CREDENTIAL_PARAMETERS.includes(name)) return name;
  }
  return null;
}

/**
 * Whether an `xyz` `href` is a tile template rather than a URL. The spec carves
 * templates out of relative-reference resolution for exactly this reason.
 */
function isTileTemplate(href: string): boolean {
  return /\{[zxys]\}|\{-y\}/.test(href);
}

/** Resolve a document reference against the map's base, restoring template braces. */
function absolutize(href: string, base: string | null): string {
  if (!base) return href;
  if (/^[a-z][a-z0-9+.-]*:/i.test(href)) return href;
  try {
    const resolved = new URL(href, base).toString();
    // A URL parser percent-encodes braces, which breaks a tile template.
    return resolved.replaceAll("%7B", "{").replaceAll("%7D", "}");
  } catch {
    return href;
  }
}

/* -------------------------------------------------------------------------- */
/* Delivery choice                                                             */
/* -------------------------------------------------------------------------- */

/** How well GeoLibre can render a delivery, deciding the walk over `alternates`. */
type DeliveryReadability =
  /** GeoLibre draws it as the document asks. */
  | { kind: "native" }
  /** GeoLibre draws it, but not as authored; the reason names what changed. */
  | { kind: "degraded"; reason: string }
  /** GeoLibre has no path to it at all; the reason names the type or the obstacle. */
  | { kind: "unreadable"; reason: string };

/** The source layers a tiled delivery uses: the document's, else the stylesheet's. */
function sourceLayersFor(source: CngSource, layer: CngLayer): string[] {
  const declared = Array.isArray(source.source_layers)
    ? source.source_layers.filter(nonEmptyString)
    : [];
  if (declared.length > 0) return declared;
  const fromStyle = new Set<string>();
  for (const styleLayer of layer.style?.layers ?? []) {
    const name = isRecord(styleLayer) ? styleLayer["source-layer"] : undefined;
    if (nonEmptyString(name)) fromStyle.add(name);
  }
  return [...fromStyle];
}

/**
 * Whether a delivery is readable, and how. "Support is not binary": the spec
 * asks a client to take the first delivery it renders *natively* and skip the
 * ones it could only degrade, so the walk below distinguishes the three cases.
 */
function readDelivery(source: CngSource, layer: CngLayer): DeliveryReadability {
  switch (source.type) {
    case "geojson":
      return nonEmptyString(source.href) || source.data !== undefined
        ? { kind: "native" }
        : { kind: "unreadable", reason: "a geojson source with neither href nor inline data" };
    case "pmtiles": {
      if (!nonEmptyString(source.href)) {
        return { kind: "unreadable", reason: "a pmtiles source with no href" };
      }
      if (source.data_type === "raster") return { kind: "native" };
      return sourceLayersFor(source, layer).length > 0
        ? { kind: "native" }
        : {
            kind: "unreadable",
            reason:
              "a tiled vector source with no style and no source_layers: the document never names the layers inside the archive",
          };
    }
    case "tilejson":
      if (!nonEmptyString(source.href)) {
        return { kind: "unreadable", reason: "a tilejson source with no href" };
      }
      if (source.data_type === "raster") {
        return {
          kind: "unreadable",
          reason: "a raster TileJSON: this client needs tile templates, not a TileJSON document",
        };
      }
      return { kind: "native" };
    case "xyz":
      return nonEmptyString(source.href)
        ? { kind: "native" }
        : { kind: "unreadable", reason: "an xyz source with no href" };
    case "wms":
      return nonEmptyString(source.href) && (source.layers?.length ?? 0) > 0
        ? { kind: "native" }
        : { kind: "unreadable", reason: "a wms source with no href or no layers" };
    case "wmts":
      return nonEmptyString(source.template)
        ? {
            kind: "degraded",
            reason:
              "the WMTS service was read through its RESTful template as XYZ tiles, which is only correct for a WebMercatorQuad-like tile matrix set",
          }
        : {
            kind: "unreadable",
            reason:
              "a wmts source with no template: this client does not fetch a capabilities document",
          };
    case "cog":
      return nonEmptyString(source.href)
        ? { kind: "native" }
        : { kind: "unreadable", reason: "a cog source with no href" };
    case "geoparquet":
    case "flatgeobuf":
      return {
        kind: "unreadable",
        reason: `this client has no project-import path for a \`${source.type}\` source`,
      };
    case "ogc-tiles":
      return {
        kind: "unreadable",
        reason:
          "an ogc-tiles source: the templated `item` link lives in the tileset resource, which this converter does not fetch",
      };
    case "maplibre-style":
      return {
        kind: "unreadable",
        reason:
          "a `maplibre-style` overlay: this client cannot host a second whole stylesheet over its basemap",
      };
    case "local":
      return {
        kind: "unreadable",
        reason: `the reader must supply \`${source.name ?? "an unnamed file"}\` themselves`,
      };
    default:
      return { kind: "unreadable", reason: `an unsupported source type \`${source.type}\`` };
  }
}

/**
 * Hosts whose tile services this client prefers over every other delivery,
 * including a readable canonical source. A client preference, not the spec's:
 * the Portolan registry serves fast tiles from these hosts. A host matches
 * exactly or as a subdomain (tiles.portolan-sdi.org matches portolan-sdi.org).
 */
const FAST_TILE_HOSTS = ["portolan-sdi.org"];

/** Whether a delivery is a tile service on a preferred fast-tile host. */
function isFastTileDelivery(source: CngSource): boolean {
  if (source.type !== "tilejson" && source.type !== "xyz") return false;
  if (!nonEmptyString(source.href)) return false;
  let host: string;
  try {
    host = new URL(source.href).hostname;
  } catch {
    return false;
  }
  return FAST_TILE_HOSTS.some((fast) => host === fast || host.endsWith(`.${fast}`));
}

interface ChosenDelivery {
  source: CngSource | null;
  /** Index into `[source, ...alternates]`; 0 is the canonical source. */
  index: number;
  /** What to report, when the choice itself is a loss. */
  note?: string;
  /** What to report as `loaded` when a fast-tile alternate was taken. */
  fastNote?: string;
  /** Why nothing was readable, when `source` is null. */
  reason?: string;
}

/**
 * Pick the delivery to attempt. A pure function of the document and this
 * client's capabilities — no byte is fetched to decide.
 */
function chooseDelivery(layer: CngLayer): ChosenDelivery {
  const deliveries = [layer.source, ...(layer.source.alternates ?? [])];
  // Fast-tiles pass: a natively readable tile service on a preferred host wins
  // over every other delivery, canonical included. First match keeps walk order.
  for (const [index, delivery] of deliveries.entries()) {
    if (!isRecord(delivery) || !isFastTileDelivery(delivery)) continue;
    if (readDelivery(delivery, layer).kind !== "native") continue;
    return { source: delivery, index, fastNote: fastTileNote(delivery, index) };
  }
  const reasons: string[] = [];
  let degraded: { source: CngSource; index: number; reason: string } | null = null;
  for (const [index, delivery] of deliveries.entries()) {
    if (!isRecord(delivery)) continue;
    const readability = readDelivery(delivery, layer);
    if (readability.kind === "native") {
      return { source: delivery, index, note: deliveryNote(delivery, index) };
    }
    if (readability.kind === "degraded") {
      degraded ??= { source: delivery, index, reason: readability.reason };
      continue;
    }
    reasons.push(readability.reason);
  }
  if (degraded) {
    const choice = deliveryNote(degraded.source, degraded.index);
    return {
      source: degraded.source,
      index: degraded.index,
      note: choice ? `${choice}; ${degraded.reason}` : degraded.reason,
    };
  }
  return { source: null, index: -1, reason: reasons[0] ?? "no delivery this client can read" };
}

/** Said as `loaded`, not `approximated`: the layer renders fully, just not from the canonical source. */
function fastTileNote(delivery: CngSource, index: number): string | undefined {
  if (index === 0) return undefined;
  return `rendered from alternate delivery ${index} (type \`${delivery.type}\`): this client prefers tile services on ${FAST_TILE_HOSTS.join(", ")}`;
}

/** What to say when the rendered delivery is not the canonical `source`. */
function deliveryNote(delivery: CngSource, index: number): string | undefined {
  if (index === 0) return undefined;
  const purpose = delivery.purpose ?? "an unlabelled alternate";
  return `rendered from alternate delivery ${index} (purpose \`${purpose}\`, type \`${delivery.type}\`) rather than the canonical source`;
}

/* -------------------------------------------------------------------------- */
/* Source records                                                              */
/* -------------------------------------------------------------------------- */

/** Mirror of `encodeVectorTileLayerPart`, so derived PMTiles ids match the renderer's. */
function encodePmtilesSourceLayerPart(value: string): string {
  return encodeURIComponent(value).replaceAll("%", "_");
}

/** A raster tile layer's `source` record, the one shape `syncRasterTileLayer` reads. */
function rasterTileSource(
  tiles: string[],
  source: CngSource,
  attribution: string | undefined,
): Record<string, unknown> {
  const record: Record<string, unknown> = { type: "raster", tiles, tileSize: 256 };
  if (nonEmptyString(source.href) && !isTileTemplate(source.href)) record.url = source.href;
  const bounds = readBbox(source.bounds);
  if (bounds) record.bounds = bounds;
  const min = finiteNumber(source.min_tile_zoom);
  const max = finiteNumber(source.max_tile_zoom);
  if (min !== null) record.minzoom = min;
  if (max !== null) record.maxzoom = max;
  if (source.scheme === "tms") record.scheme = "tms";
  if (attribution) record.attribution = attribution;
  return record;
}

/** Substitute `{s}` with the first server, since GeoLibre expands no server list. */
function expandServers(href: string, servers: string[] | undefined): string {
  if (!href.includes("{s}")) return href;
  return href.replaceAll("{s}", servers?.[0] ?? "a");
}

/** A WMS `GetMap` template, following the shape the QGIS importer writes. */
function wmsTileTemplate(source: CngSource): string {
  const base = (source.href ?? "").split("?")[0];
  const parameters = new URLSearchParams({
    SERVICE: "WMS",
    REQUEST: "GetMap",
    VERSION: "1.3.0",
    LAYERS: (source.layers ?? []).join(","),
    STYLES: (source.styles ?? []).join(","),
    FORMAT: source.format ?? "image/png",
    TRANSPARENT: source.transparent === false ? "FALSE" : "TRUE",
    CRS: "EPSG:3857",
    WIDTH: "256",
    HEIGHT: "256",
  });
  for (const [name, value] of Object.entries(source.dimensions ?? {})) {
    parameters.set(name.toUpperCase(), value);
  }
  return `${base}?${parameters.toString()}&BBOX={bbox-epsg-3857}`;
}

/**
 * A WMTS RESTful template read as an XYZ one. Valid only for
 * WebMercatorQuad-like matrix sets, which is why the caller reports the layer
 * `approximated` whenever it takes this path.
 */
function wmtsTileTemplate(source: CngSource): string {
  let template = source.template ?? "";
  for (const [name, value] of Object.entries(source.dimensions ?? {})) {
    template = template.replaceAll(`{${name}}`, value);
  }
  return template
    .replaceAll("{TileMatrix}", "{z}")
    .replaceAll("{TileRow}", "{y}")
    .replaceAll("{TileCol}", "{x}");
}

interface BuiltSource {
  type: GeoLibreLayer["type"];
  source: Record<string, unknown>;
  metadata: Record<string, unknown>;
  sourcePath?: string;
  /** Inline GeoJSON, when the document carried the features itself. */
  geojson?: GeoLibreLayer["geojson"];
}

/**
 * Build the `type`, `source` and `metadata` a GeoLibre layer needs from a
 * chosen delivery. Returns `null` for a delivery the caller already decided is
 * unreadable.
 */
function buildSource(
  layer: CngLayer,
  source: CngSource,
  layerId: string,
  attribution: string | undefined,
): BuiltSource | null {
  switch (source.type) {
    case "geojson": {
      const record: Record<string, unknown> = { type: "geojson" };
      if (attribution) record.attribution = attribution;
      if (source.data !== undefined) {
        // The renderer never fetches: inline features go on the layer itself.
        return {
          type: "geojson",
          source: record,
          metadata: {},
          geojson: source.data as GeoLibreLayer["geojson"],
        };
      }
      // `source.url` with no `metadata.sourceKind` is what the project loader's
      // remote-GeoJSON pass looks for; setting a sourceKind would suppress it.
      record.url = source.href;
      return { type: "geojson", source: record, metadata: {}, sourcePath: source.href };
    }
    case "pmtiles": {
      const tileType = source.data_type === "raster" ? "raster" : "vector";
      const sourceLayers = tileType === "vector" ? sourceLayersFor(source, layer) : [];
      const url = source.href!.startsWith("pmtiles://")
        ? source.href!
        : `pmtiles://${source.href!}`;
      const nativeLayerIds =
        tileType === "raster"
          ? [`${layerId}-raster`]
          : sourceLayers.flatMap((name) => {
              const part = encodePmtilesSourceLayerPart(name);
              return [
                `${layerId}-${part}-fill`,
                `${layerId}-${part}-line`,
                `${layerId}-${part}-circle`,
              ];
            });
      return {
        type: "pmtiles",
        source: {
          type: tileType,
          url,
          sourceId: layerId,
          sourceLayers,
          tileType,
          ...(attribution ? { attribution } : {}),
        },
        metadata: {
          sourceKind: "pmtiles-url",
          externalNativeLayer: true,
          sourceId: layerId,
          sourceLayers,
          tileType,
          pickable: true,
          nativeLayerIds,
        },
        sourcePath: url,
      };
    }
    case "tilejson": {
      const sourceLayers = sourceLayersFor(source, layer);
      return {
        type: "vector-tiles",
        source: {
          type: "vector",
          url: source.href,
          ...(sourceLayers.length > 0 ? { sourceLayers } : {}),
          ...(attribution ? { attribution } : {}),
        },
        metadata: { ...(sourceLayers.length > 0 ? { sourceLayers } : {}) },
        sourcePath: source.href,
      };
    }
    case "xyz": {
      const template = expandServers(source.href!, source.servers);
      if (source.format === "mvt") {
        const sourceLayers = sourceLayersFor(source, layer);
        const record: Record<string, unknown> = { type: "vector", tiles: [template] };
        const min = finiteNumber(source.min_tile_zoom);
        const max = finiteNumber(source.max_tile_zoom);
        if (min !== null) record.minzoom = min;
        if (max !== null) record.maxzoom = max;
        const bounds = readBbox(source.bounds);
        if (bounds) record.bounds = bounds;
        if (sourceLayers.length > 0) record.sourceLayers = sourceLayers;
        if (attribution) record.attribution = attribution;
        return {
          type: "vector-tiles",
          source: record,
          metadata: { ...(sourceLayers.length > 0 ? { sourceLayers } : {}) },
          sourcePath: template,
        };
      }
      return {
        type: "xyz",
        source: rasterTileSource([template], source, attribution),
        metadata: {},
        sourcePath: template,
      };
    }
    case "wms":
      return {
        type: "wms",
        source: {
          ...rasterTileSource([wmsTileTemplate(source)], source, attribution),
          url: (source.href ?? "").split("?")[0],
          layers: (source.layers ?? []).join(","),
          styles: (source.styles ?? []).join(","),
          format: source.format ?? "image/png",
          transparent: source.transparent !== false,
          version: "1.3.0",
          crs: "EPSG:3857",
        },
        metadata: { service: "wms" },
        sourcePath: source.href,
      };
    case "wmts": {
      // Read through the RESTful template as XYZ; `source.wmts` cannot be built
      // without the capabilities document's tile matrices.
      const template = wmtsTileTemplate(source);
      return {
        type: "xyz",
        source: {
          ...rasterTileSource([template], source, attribution),
          url: template,
          wmtsLayer: source.layer,
          ...(source.tile_matrix_set ? { wmtsTileMatrixSet: source.tile_matrix_set } : {}),
        },
        metadata: {},
        sourcePath: template,
      };
    }
    case "cog": {
      const bands = (source.bidx ?? []).filter((band) => finiteNumber(band) !== null);
      const bounds = readBbox(layer.bbox);
      return {
        type: "cog",
        source: { type: "raster", url: source.href },
        metadata: {
          sourceKind: RASTER_SOURCE_KIND,
          externalNativeLayer: true,
          customLayerType: "raster",
          rasterSource: "url",
          rasterState: {
            mode: bands.length >= 3 ? "rgb" : "single",
            bands: bands.length > 0 ? bands : [1],
            ...(source.colormap_name ? { colormap: source.colormap_name } : {}),
            ...(Array.isArray(source.rescale) && source.rescale.length > 0
              ? { rescale: source.rescale }
              : {}),
            ...(source.resampling ? { resampling: source.resampling } : {}),
            ...(source.nodata !== undefined ? { nodata: source.nodata } : {}),
          },
          ...(bounds ? { bounds } : {}),
          nativeLayerIds: [layerId],
          sourceIds: [],
          identifiable: false,
        },
        sourcePath: source.href,
      };
    }
    default:
      return null;
  }
}

/* -------------------------------------------------------------------------- */
/* Styles, popups, legends                                                     */
/* -------------------------------------------------------------------------- */

/**
 * Apply a `geolibre:style` payload over the schema defaults. It is a vendor
 * payload written by GeoLibre itself, so it is taken verbatim rather than
 * translated — which is the whole point of the dual representation.
 */
function applyVendorStyle(payload: Record<string, unknown>): LayerStyle {
  const labels = isRecord(payload.labels) ? payload.labels : undefined;
  return {
    ...DEFAULT_LAYER_STYLE,
    ...(payload as Partial<LayerStyle>),
    labels: { ...DEFAULT_LAYER_STYLE.labels, ...(labels as object) },
  };
}

/** Read the layer's `popup`, `tooltip` and `highlight` into GeoLibre's popup config. */
function buildPopup(layer: CngLayer): LayerPopupConfig | undefined {
  // 0.1.0's `trigger: "hover"` reads as a tooltip, per the legacy alias.
  const legacyTooltip = layer.popup?.trigger === "hover" ? layer.popup : undefined;
  const click = legacyTooltip ? undefined : layer.popup;
  const tooltip = layer.tooltip ?? legacyTooltip;
  const clickAttributes = click?.attributes?.filter(nonEmptyString) ?? [];
  const hoverAttributes = tooltip?.attributes?.filter(nonEmptyString) ?? [];
  if (clickAttributes.length === 0 && hoverAttributes.length === 0) return undefined;
  const ordered = [
    ...clickAttributes,
    ...hoverAttributes.filter((f) => !clickAttributes.includes(f)),
  ];
  return {
    click: clickAttributes.length > 0,
    hover: hoverAttributes.length > 0,
    fields: ordered.map((field) => ({
      field,
      ...(hoverAttributes.includes(field) ? { hover: true } : {}),
    })),
  };
}

/** A legend symbol's colour, for the one colour a GeoLibre legend item holds. */
function legendItemColor(entry: CngLegend["entries"][number]): string {
  const symbol = entry.symbol;
  if (nonEmptyString(symbol?.color)) return symbol.color;
  const stop = symbol?.stops?.find((candidate) => nonEmptyString(candidate.color));
  return stop?.color ?? DEFAULT_LAYER_STYLE.fillColor;
}

/** GeoLibre's legend item shape for one authored entry. */
function legendItems(legend: CngLegend): LegendCustomItem[] {
  return legend.entries
    .filter((entry) => isRecord(entry) && nonEmptyString(entry.label))
    .map((entry) => ({
      label: entry.label,
      color: legendItemColor(entry),
      shape:
        entry.symbol?.type === "line"
          ? ("line" as const)
          : entry.symbol?.type === "circle"
            ? ("circle" as const)
            : ("square" as const),
    }));
}

/* -------------------------------------------------------------------------- */
/* Groups                                                                      */
/* -------------------------------------------------------------------------- */

/** The CNG groups a document defines, as GeoLibre folders, with cycles broken. */
function buildGroups(groups: CngGroup[]): { folders: LayerGroup[]; cycles: string[] } {
  const byId = new Map<string, CngGroup>();
  for (const group of groups) {
    if (isRecord(group) && nonEmptyString(group.id)) byId.set(group.id, group);
  }
  const cycles: string[] = [];
  const folders: LayerGroup[] = [];
  for (const group of byId.values()) {
    // A group reachable from itself through `parent` makes the document
    // invalid; the spec asks a client to treat those groups as top-level.
    let parentId =
      nonEmptyString(group.parent) && byId.has(group.parent) ? group.parent : undefined;
    const seen = new Set<string>([group.id]);
    for (let cursor = parentId; cursor !== undefined;) {
      if (seen.has(cursor)) {
        cycles.push(group.id);
        parentId = undefined;
        break;
      }
      seen.add(cursor);
      cursor = byId.get(cursor)?.parent;
      if (cursor !== undefined && !byId.has(cursor)) cursor = undefined;
    }
    folders.push({
      id: group.id,
      name: group.title ?? group.id,
      ...(parentId ? { parentId } : {}),
      collapsed: false,
      visible: true,
      opacity: 1,
    });
  }
  return { folders, cycles };
}

/* -------------------------------------------------------------------------- */
/* The converter                                                               */
/* -------------------------------------------------------------------------- */

export interface CngMapImportOptions {
  /**
   * The URL the document was retrieved from, used as the base for relative
   * references when the document carries no `self` link. A document shared
   * without one (a local file) must use absolute references.
   */
  baseUrl?: string | null;
}

/**
 * Convert a Cloud-Native Map document into a GeoLibre project.
 *
 * @param input - The document, as JSON text or an already-parsed object.
 * @param options - The retrieval base for relative references.
 * @returns The project, the losses to surface, and any stylesheet left to fetch.
 * @throws When the input is not a Cloud-Native Map document.
 */
export function importCngMap(
  input: string | unknown,
  options: CngMapImportOptions = {},
): CngMapImportResult {
  const parsed: unknown = typeof input === "string" ? JSON.parse(input) : input;
  if (!isCngMapDocument(parsed)) {
    throw new Error('Not a Cloud-Native Map document: expected `type: "Map"` and a `map_version`.');
  }
  const document = parsed;
  const statuses: CngMapStatusNote[] = [];
  const pendingStyles: CngPendingStyle[] = [];
  const reported = new Set<string>();
  const report = (
    layerId: string | null,
    status: CngMapStatusNote["status"],
    reason?: string,
  ): void => {
    if (layerId && status !== "loaded") reported.add(layerId);
    statuses.push({ layerId, status, ...(reason ? { reason } : {}) });
  };

  const selfLink = document.links?.find((link) => isRecord(link) && link.rel === "self");
  const base = nonEmptyString(selfLink?.href) ? selfLink.href : (options.baseUrl ?? null);

  // A client built for 0.1.x should open a 0.2.x document, ignoring what it does
  // not know; a different major version is a different object model.
  const major = document.map_version.split(".")[0];
  if (major !== CNG_MAP_VERSION.split(".")[0]) {
    report(
      null,
      "approximated",
      `the document declares map_version ${document.map_version}; this client reads ${CNG_MAP_VERSION} and ignored anything it did not recognise`,
    );
  }
  const unhandledExtensions = [
    ...new Set(
      (document.extensions ?? [])
        .filter(nonEmptyString)
        .map(cngOfficialExtensionName)
        .filter(
          (name): name is string => name !== null && !HANDLED_OFFICIAL_EXTENSIONS.has(name),
        ),
    ),
  ];
  if (unhandledExtensions.length > 0) {
    report(
      null,
      "approximated",
      `the document declares official extensions this importer does not handle: ${unhandledExtensions.join(", ")}; their fields were ignored, except where a note below says otherwise`,
    );
  }
  if (document.style_spec && document.style_spec.dialect !== "maplibre") {
    report(
      null,
      "approximated",
      `the document declares style dialect \`${document.style_spec.dialect}\`; only \`maplibre\` is defined`,
    );
  }

  const project = createEmptyProject(document.title || document.id || "Imported map", {
    mapView: readView(document, report),
  });

  applyExtent(document, project, report);
  applyProjection(document, report);
  if (document.interaction && Object.keys(document.interaction).length > 0) {
    report(
      null,
      "approximated",
      `\`interaction\` was dropped (${Object.keys(document.interaction).join(", ")}): GeoLibre has no per-project gesture settings`,
    );
  }

  const basemapLayers = applyBasemap(document, project, report);

  const { folders, cycles } = buildGroups(document.groups ?? []);
  for (const id of cycles) {
    report(null, "approximated", `group \`${id}\` is in a \`parent\` cycle and was made top-level`);
  }

  const basemapIds = new Set(basemapLayers.map((layer) => layer.id));
  const documentLayers = [...basemapLayers, ...(document.layers ?? [])].filter(isRecord);
  const usedGroupIds = new Set<string>();
  const legend: LegendConfig = { ...DEFAULT_LEGEND_CONFIG, order: [], overrides: {} };
  const customEntries: Record<string, LegendCustomEntry> = {};
  const layers: GeoLibreLayer[] = [];

  for (const layer of documentLayers) {
    const converted = convertLayer(layer, {
      base,
      report,
      pendingStyles,
      hasBasemap: Boolean(document.basemap),
      isBasemap: basemapIds.has(layer.id),
      viewZoom: project.mapView.zoom,
      reported,
    });
    if (!converted) continue;
    if (nonEmptyString(layer.group) && folders.some((folder) => folder.id === layer.group)) {
      converted.groupId = layer.group;
      usedGroupIds.add(layer.group);
    }
    if (layer.legend && Array.isArray(layer.legend.entries) && layer.legend.entries.length > 0) {
      const items = legendItems(layer.legend);
      if (items.length > 0) {
        customEntries[converted.id] = {
          ...(nonEmptyString(layer.legend.title) ? { title: layer.legend.title } : {}),
          items,
        };
        report(
          layer.id,
          "approximated",
          "the authored legend was carried into the project legend's custom entries, where GeoLibre shows it in place of symbology it derives",
        );
      }
    }
    layers.push(converted);
  }

  applyExclusiveGroups(document.groups ?? [], documentLayers, layers, report);

  // GeoLibre keeps a folder's members contiguous in the flat layer array, while
  // the spec lets a group's members sit anywhere in `layers`. Draw order is the
  // array in both formats, so a reorder is a reportable change.
  const contiguous = normalizeGroupContiguity(layers);
  if (contiguous.some((layer, index) => layer.id !== layers[index]?.id)) {
    report(
      null,
      "approximated",
      "layers were reordered so each group's members sit together, which GeoLibre's layer panel requires; this changes draw order where a group's members were scattered",
    );
  }

  if (document.legend && Array.isArray(document.legend.entries)) {
    const items = legendItems(document.legend);
    if (items.length > 0) {
      customEntries["custom:cng-map"] = {
        title: document.legend.title ?? document.title,
        items,
      };
    }
  }
  if (Object.keys(customEntries).length > 0) legend.customEntries = customEntries;

  project.layers = contiguous;
  project.layerGroups = folders.filter((folder) =>
    isFolderReferenced(folder, folders, usedGroupIds),
  );
  project.legend = legend;
  project.metadata = {
    importedFrom: "cng-map",
    cngMap: carriedDocumentFields(document, base),
  };

  return {
    project,
    warnings: statuses
      .filter(
        (note) =>
          note.status === "approximated" || note.status === "skipped" || note.status === "failed",
      )
      .map((note) =>
        note.layerId
          ? `${note.status}: ${note.layerId} — ${note.reason ?? ""}`.trim()
          : `${note.status}: ${note.reason ?? ""}`.trim(),
      ),
    statuses,
    pendingStyles,
  };
}

/** Whether a folder is used by a layer, or is an ancestor of one that is. */
function isFolderReferenced(
  folder: LayerGroup,
  folders: LayerGroup[],
  used: ReadonlySet<string>,
): boolean {
  if (used.has(folder.id)) return true;
  return folders.some(
    (candidate) => candidate.parentId === folder.id && isFolderReferenced(candidate, folders, used),
  );
}

type Reporter = (
  layerId: string | null,
  status: CngMapStatusNote["status"],
  reason?: string,
) => void;

/** The opening camera. `bbox` wins when the document carries both forms. */
function readView(document: CngMapDocument, report: Reporter): MapViewState {
  const view = isRecord(document.view) ? document.view : {};
  const bearing = finiteNumber(view.bearing) ?? 0;
  // GeoLibre's MapLibre view honours bearing and pitch, so neither is a loss;
  // a strictly 2D client would report a non-zero pitch once at map level.
  const pitch = finiteNumber(view.pitch) ?? 0;
  const bbox =
    readBbox(view.bbox) ??
    readBbox(isRecord(document.extent) ? document.extent.bbox : undefined) ??
    unionLayerBboxes(document);
  if (readBbox(view.bbox) && Array.isArray(view.center)) {
    report(
      null,
      "approximated",
      "`view` carried both `bbox` and `center`/`zoom`; the box was taken as the authored intent",
    );
  }
  if (bbox) {
    const [west, south, east, north] = bbox;
    return {
      center: [(west + east) / 2, (south + north) / 2],
      zoom: zoomForBounds(west, south, east, north),
      bearing,
      pitch,
      bbox,
    };
  }
  const center = Array.isArray(view.center) ? view.center.map(finiteNumber) : null;
  const zoom = finiteNumber(view.zoom);
  if (center && center.length >= 2 && center[0] !== null && center[1] !== null && zoom !== null) {
    return { center: [center[0], center[1]], zoom, bearing, pitch };
  }
  // No view, no extent, no layer boxes: the world.
  return { center: [0, 0], zoom: 0, bearing, pitch };
}

/** The union of the layer `bbox` values the document states, for the default view. */
function unionLayerBboxes(document: CngMapDocument): [number, number, number, number] | null {
  let union: [number, number, number, number] | null = null;
  for (const layer of document.layers ?? []) {
    const bbox = isRecord(layer) ? readBbox(layer.bbox) : null;
    if (!bbox) continue;
    union = union
      ? [
          Math.min(union[0], bbox[0]),
          Math.min(union[1], bbox[1]),
          Math.max(union[2], bbox[2]),
          Math.max(union[3], bbox[3]),
        ]
      : bbox;
  }
  return union;
}

/** `extent` as GeoLibre's navigation limits. `zoom_range` is inclusive at both ends. */
function applyExtent(document: CngMapDocument, project: GeoLibreProject, report: Reporter): void {
  const extent = isRecord(document.extent) ? document.extent : null;
  if (!extent) return;
  const bbox = readBbox(extent.bbox);
  if (bbox) {
    project.preferences.map.bounds = bbox;
    project.preferences.map.restrictBounds = true;
  }
  const range = Array.isArray(extent.zoom_range) ? extent.zoom_range.map(finiteNumber) : null;
  if (range && range.length >= 2 && range[0] !== null && range[1] !== null) {
    project.preferences.map.minZoom = range[0];
    project.preferences.map.maxZoom = range[1];
    return;
  }
  // 0.1.0 spelled this pair like a Layer's and meant something different; it is
  // readable as a legacy alias, and publishers must not write it.
  const legacyMin = finiteNumber(extent.minzoom);
  const legacyMax = finiteNumber(extent.maxzoom);
  if (legacyMin !== null || legacyMax !== null) {
    if (legacyMin !== null) project.preferences.map.minZoom = legacyMin;
    if (legacyMax !== null) project.preferences.map.maxZoom = legacyMax;
    report(
      null,
      "approximated",
      "`extent.minzoom`/`extent.maxzoom` were read as the 0.1.0 legacy alias of `extent.zoom_range`",
    );
  }
}

/** `projection`, which GeoLibre's MapLibre view serves only as Web Mercator. */
function applyProjection(document: CngMapDocument, report: Reporter): void {
  const projection = document.projection;
  if (projection === undefined) return;
  const code = typeof projection === "string" ? projection : projection.code;
  // Esri's code for Web Mercator; a converter that passes it through unaliased
  // produces a document no other client resolves.
  const normalized = code === "102100" || code === "EPSG:102100" ? "EPSG:3857" : code;
  if (normalized === "EPSG:3857" || normalized === "EPSG:900913") return;
  report(
    null,
    "approximated",
    `the document asks for projection \`${code}\`; this client renders Web Mercator (EPSG:3857)`,
  );
}

/**
 * The basemap. A `maplibre-style` source is GeoLibre's own basemap shape; any
 * other source type has no basemap slot and comes in as the bottom overlay.
 */
function applyBasemap(
  document: CngMapDocument,
  project: GeoLibreProject,
  report: Reporter,
): CngLayer[] {
  const basemap = isRecord(document.basemap) ? document.basemap : null;
  if (!basemap || !isRecord(basemap.source)) {
    project.basemapStyleUrl = "";
    return [];
  }
  if (basemap.source.type === "maplibre-style" && nonEmptyString(basemap.source.href)) {
    project.basemapStyleUrl = basemap.source.href;
    project.basemapVisible = basemap.visible !== false;
    project.basemapOpacity = finiteNumber(basemap.opacity) ?? 1;
    return [];
  }
  // Blank, so the imported basemap layer is what the reader sees under the
  // overlays rather than OpenFreeMap Liberty on top of it.
  project.basemapStyleUrl = "";
  report(
    null,
    "approximated",
    `the basemap is a \`${basemap.source.type}\` source, which GeoLibre has no basemap slot for; it was imported as the bottom layer over a blank background`,
  );
  return [basemap];
}

/**
 * Enforce exclusive groups: at most one member visible, and where more than one
 * was, the **last in `layers` order** wins.
 */
function applyExclusiveGroups(
  groups: CngGroup[],
  documentLayers: CngLayer[],
  layers: GeoLibreLayer[],
  report: Reporter,
): void {
  for (const group of groups) {
    if (!isRecord(group) || group.visibility_mode !== "exclusive") continue;
    const members = documentLayers.filter((layer) => layer.group === group.id);
    const visible = members.filter((layer) => layer.visible !== false);
    if (visible.length <= 1) continue;
    const winner = visible[visible.length - 1];
    for (const loser of visible.slice(0, -1)) {
      const record = layers.find((candidate) => candidate.id === loser.id);
      if (record) record.visible = false;
      report(
        loser.id,
        "hidden-by-group",
        `the exclusive group \`${group.id}\` gave the slot to \`${winner.id}\``,
      );
    }
  }
}

/** The document fields GeoLibre carries back byte for byte without drawing them. */
function carriedDocumentFields(
  document: CngMapDocument,
  base: string | null,
): Record<string, unknown> {
  const carried: Record<string, unknown> = { map_version: document.map_version };
  for (const key of [
    "id",
    "description",
    "attribution",
    "license",
    "created",
    "keywords",
    "links",
    "style_spec",
    "extensions",
    "interaction",
    "projection",
  ] as const) {
    if (document[key] !== undefined) carried[key] = document[key];
  }
  // A fork inherits a picture of a map that no longer exists, so the thumbnail
  // is deliberately not carried.
  if (base) carried.self = base;
  for (const [key, value] of Object.entries(document)) {
    if (key.includes(":") && !key.startsWith("geolibre:")) carried[key] = value;
  }
  return carried;
}

interface LayerContext {
  base: string | null;
  report: Reporter;
  pendingStyles: CngPendingStyle[];
  hasBasemap: boolean;
  /** Whether this layer is the document's basemap, promoted to the bottom overlay. */
  isBasemap: boolean;
  /** The document's opening zoom, which a zoom-driven style width is read at. */
  viewZoom: number;
  /** Layer ids something other than `loaded` was already said about. */
  reported: Set<string>;
}

/** Convert one Layer Object, or report why it was not drawn and return null. */
function convertLayer(layer: CngLayer, context: LayerContext): GeoLibreLayer | null {
  const { report } = context;
  if (!nonEmptyString(layer.id) || !isRecord(layer.source)) {
    report(
      nonEmptyString(layer.id) ? layer.id : null,
      "skipped",
      "the layer has no `id` or no `source`",
    );
    return null;
  }
  const absolute = absolutizeSources(layer, context.base);
  const chosen = chooseDelivery(absolute);
  if (!chosen.source) {
    report(layer.id, "skipped", chosen.reason);
    return null;
  }
  const credential = nonEmptyString(chosen.source.href)
    ? credentialShapedParameter(chosen.source.href)
    : null;
  if (credential) {
    report(
      layer.id,
      "approximated",
      `the source URL carries a credential-shaped \`${credential}\` parameter; a shared document may hold someone's secret`,
    );
  }
  if (chosen.source.auth && chosen.source.auth.scheme !== "none") {
    report(
      layer.id,
      "approximated",
      `the source needs a credential (\`${chosen.source.auth.scheme}\`${chosen.source.auth.name ? ` as \`${chosen.source.auth.name}\`` : ""}), which this import cannot supply`,
    );
  }
  if (chosen.note) report(layer.id, "approximated", chosen.note);
  if (chosen.fastNote) {
    // Reported as `loaded`, with the choice as the reason; adding the id to
    // `reported` keeps the closing pass from saying a second bare `loaded`.
    report(layer.id, "loaded", chosen.fastNote);
    context.reported.add(layer.id);
  }

  const attribution = nonEmptyString(layer.attribution) ? layer.attribution : undefined;
  const built = buildSource(absolute, chosen.source, layer.id, attribution);
  if (!built) {
    report(layer.id, "skipped", `an unsupported source type \`${chosen.source.type}\``);
    return null;
  }

  const style = buildStyle(layer, context);
  const popup = buildPopup(layer);
  const bbox = readBbox(layer.bbox);
  // A referenced stylesheet's filters are read in the same place its paint is,
  // once it has been fetched (see materializeCngMapStyles).
  const filtered = readStyleLayerFilter(layer.style?.layers?.filter(isRecord) ?? []);
  if (filtered.note) report(layer.id, "approximated", filtered.note);

  if (layer.highlight === true) {
    report(
      layer.id,
      "approximated",
      "`highlight` was dropped: GeoLibre has no per-layer cursor highlight setting",
    );
  }
  // The basemap Layer Object ignores `slot`, so a promoted basemap owes nothing.
  if (
    !context.isBasemap &&
    context.hasBasemap &&
    (layer.slot ?? "below-labels") === "below-labels"
  ) {
    report(
      layer.id,
      "approximated",
      "`slot: below-labels` could not be honoured: GeoLibre places every overlay above the whole basemap",
    );
  }

  const record: GeoLibreLayer = {
    id: layer.id,
    name: layer.title ?? layer.id,
    type: built.type,
    source: built.source,
    visible: layer.visible !== false,
    opacity: finiteNumber(layer.opacity) ?? 1,
    style,
    metadata: {
      ...built.metadata,
      ...(bbox ? { bounds: bbox } : {}),
      cngSource: absolute.source,
      ...(layer.style ? { cngStyle: layer.style } : {}),
      ...(layer.provenance ? { cngProvenance: layer.provenance } : {}),
      ...(layer.slot ? { cngSlot: layer.slot } : {}),
      ...(layer.highlight === true ? { cngHighlight: true } : {}),
      ...(layer.legend ? { cngLegend: layer.legend } : {}),
      ...(layer.popup ? { cngPopup: layer.popup } : {}),
      ...(layer.tooltip ? { cngTooltip: layer.tooltip } : {}),
    },
    ...(built.sourcePath ? { sourcePath: built.sourcePath } : {}),
    ...(built.geojson ? { geojson: built.geojson } : {}),
    ...(popup ? { popup } : {}),
    ...(filtered.filter ? { filterExpression: filtered.filter } : {}),
  };

  const descriptive = buildDescriptiveMetadata(layer);
  if (descriptive) record.descriptiveMetadata = descriptive;

  // `geolibre:layer` holds the per-layer state the core has no field for; it is
  // this client's own payload, so it is restored verbatim.
  const vendor = layer["geolibre:layer"];
  if (isRecord(vendor)) Object.assign(record, vendor);

  if (layer.visible === false) report(layer.id, "hidden", "the document opens with the layer off");
  else if (!context.reported.has(layer.id)) report(layer.id, "loaded");
  return record;
}

/** Absolutize every reference the layer carries, including template braces. */
function absolutizeSources(layer: CngLayer, base: string | null): CngLayer {
  if (!base) return layer;
  const fix = (source: CngSource): CngSource => ({
    ...source,
    ...(nonEmptyString(source.href) ? { href: absolutize(source.href, base) } : {}),
    ...(nonEmptyString(source.template) ? { template: absolutize(source.template, base) } : {}),
    ...(source.alternates ? { alternates: source.alternates.filter(isRecord).map(fix) } : {}),
  });
  return {
    ...layer,
    source: fix(layer.source),
    ...(layer.style?.href
      ? { style: { ...layer.style, href: absolutize(layer.style.href, base) } }
      : {}),
  };
}

/**
 * Read MapLibre style layers into GeoLibre's flat symbology through the shared
 * style reader, reporting everything it could not represent.
 *
 * @param base - The style to merge the import over.
 * @param styleLayers - The style layers to read.
 * @param layerId - The document layer, for the status report.
 * @param report - The reporter.
 * @param zoom - The document's opening zoom, which a zoom-driven width is read at.
 * @returns The next style; `base` unchanged when nothing matched.
 */
function applyStyleLayers(
  base: LayerStyle,
  styleLayers: Record<string, unknown>[],
  layerId: string,
  report: Reporter,
  zoom: number,
): LayerStyle {
  // The reader takes text because the format comes from the content; a bound
  // document (`{ layers: [...] }`) is the Layer Style profile minus its envelope.
  const read = importStyleText(JSON.stringify({ layers: styleLayers }), { zoom });
  for (const warning of new Set(read.warnings)) report(layerId, "approximated", warning);
  if (!read.ok) {
    report(
      layerId,
      "approximated",
      `none of the ${styleLayers.length} style layers could be represented by GeoLibre's flat symbology model; the layer drew the default portrayal`,
    );
    return base;
  }
  return read.apply(base);
}

/**
 * The feature filter the layer draws behind, read from its style layers'
 * `filter` members.
 *
 * A document narrows a delivery this way — the Melissa sample draws one
 * advisory's cone out of an archive of eighty — and GeoLibre holds the same
 * thing per layer as {@link GeoLibreLayer.filterExpression}, a boolean MapLibre
 * expression every renderer composes into the layers it draws. Without this the
 * whole archive drew stacked.
 *
 * GeoLibre holds one filter per layer where a style holds one per style layer,
 * so the reading is:
 *
 * - Every drawn style layer carrying the same filter (the cone's fill and edge)
 *   is that filter exactly, and nothing is reported.
 * - One filter, but only on some of them, still narrows the whole layer —
 *   labels included — which is reported.
 * - Two or more different filters cannot be held at all. Applying either would
 *   hide features the other draws, so none is applied and the layer draws every
 *   feature, which is reported.
 *
 * A style layer the author switched off is not read, as its paint is not.
 *
 * @param styleLayers - The layer's style layers.
 * @returns The filter to apply, and what to confess about it.
 */
function readStyleLayerFilter(styleLayers: Record<string, unknown>[]): {
  filter?: unknown[];
  note?: string;
} {
  const drawn = styleLayers.filter(
    (styleLayer) =>
      !(isRecord(styleLayer.layout) && styleLayer.layout.visibility === "none") &&
      nonEmptyString(styleLayer.type),
  );
  const filters = drawn.map((styleLayer) =>
    Array.isArray(styleLayer.filter) && styleLayer.filter.length > 0
      ? (styleLayer.filter as unknown[])
      : null,
  );
  const distinct = new Map<string, unknown[]>();
  for (const filter of filters) {
    if (filter) distinct.set(JSON.stringify(filter), filter);
  }
  if (distinct.size === 0) return {};
  if (distinct.size > 1) {
    return {
      note: `the style layers carry ${distinct.size} different \`filter\` expressions, and GeoLibre holds one filter per layer; none was applied, so every feature draws`,
    };
  }
  const [filter] = distinct.values();
  const unfiltered = filters.filter((entry) => entry === null).length;
  return {
    filter,
    ...(unfiltered > 0
      ? {
          note: `the \`filter\` on ${filters.length - unfiltered} of the ${filters.length} drawn style layers now narrows the whole layer, the other ${unfiltered} included: GeoLibre holds one filter per layer`,
        }
      : {}),
  };
}

/** A layer's symbology: the vendor payload if present, else the MapLibre style. */
function buildStyle(layer: CngLayer, context: LayerContext): LayerStyle {
  const vendor = layer["geolibre:style"];
  if (isRecord(vendor)) return applyVendorStyle(vendor);

  let style: LayerStyle = { ...DEFAULT_LAYER_STYLE };
  const inline = layer.style?.layers?.filter(isRecord) ?? [];
  if (inline.length > 0) {
    style = applyStyleLayers(style, inline, layer.id, context.report, context.viewZoom);
  }
  if (nonEmptyString(layer.style?.href)) {
    context.pendingStyles.push({
      layerId: layer.id,
      href: layer.style.href,
      ...(inline.length > 0 ? { patch: inline } : {}),
    });
    context.report(
      layer.id,
      "approximated",
      `the stylesheet at ${layer.style.href} was not fetched by this pass; the layer drew the default portrayal until it is`,
    );
  }

  const min = finiteNumber(layer.minzoom);
  const max = finiteNumber(layer.maxzoom);
  if (min !== null) style.minZoom = min;
  if (max !== null) style.maxZoom = max;
  return style;
}

/** The layer's catalog description and provenance, as GeoLibre's metadata dialog holds it. */
function buildDescriptiveMetadata(layer: CngLayer): GeoLibreLayer["descriptiveMetadata"] | null {
  const links = layer.provenance?.href
    ? [
        {
          href: layer.provenance.href,
          rel: "via",
          ...(nonEmptyString(layer.provenance.asset)
            ? { title: `Asset \`${layer.provenance.asset}\`` }
            : {}),
        },
      ]
    : [];
  const record = {
    ...(nonEmptyString(layer.title) ? { title: layer.title } : {}),
    ...(nonEmptyString(layer.description) ? { abstract: layer.description } : {}),
    ...(nonEmptyString(layer.attribution) ? { attribution: layer.attribution } : {}),
    ...(links.length > 0 ? { links } : {}),
  };
  return Object.keys(record).length > 0 ? record : null;
}

/**
 * Fetch the stylesheets {@link importCngMap} recorded and apply them, so a
 * layer whose portrayal lives at a URL ends up styled.
 *
 * Mirrors `materializeQgisRemoteLayers`: the synchronous converter records what
 * it needs, and the host runs this pass before loading the project.
 *
 * @param result - The result to complete, mutated in place.
 * @param fetchImpl - The fetch to use; defaults to the global one.
 * @returns The same result, for chaining.
 */
export async function materializeCngMapStyles(
  result: CngMapImportResult,
  fetchImpl: typeof fetch = fetch,
): Promise<CngMapImportResult> {
  for (const pending of result.pendingStyles) {
    const layer = result.project.layers.find((candidate) => candidate.id === pending.layerId);
    if (!layer) continue;
    try {
      const response = await fetchImpl(pending.href);
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const sheet: unknown = await response.json();
      const layers = isRecord(sheet) && Array.isArray(sheet.layers) ? sheet.layers : [];
      const merged = mergeStyleLayers(layers.filter(isRecord), pending.patch ?? []);
      const report: Reporter = (id, status, reason) => {
        result.statuses.push({ layerId: id, status, ...(reason ? { reason } : {}) });
      };
      layer.style = applyStyleLayers(
        layer.style,
        merged,
        pending.layerId,
        report,
        result.project.mapView.zoom,
      );
      // The fetched sheet carries the filters too, which the synchronous pass
      // had nothing to read.
      const filtered = readStyleLayerFilter(merged);
      if (filtered.filter) layer.filterExpression = filtered.filter;
      if (filtered.note) report(pending.layerId, "approximated", filtered.note);
    } catch (error) {
      result.statuses.push({
        layerId: pending.layerId,
        status: "failed",
        reason: `the stylesheet at ${pending.href} could not be read: ${error instanceof Error ? error.message : String(error)}`,
      });
      result.warnings.push(
        `failed: ${pending.layerId} — the stylesheet at ${pending.href} could not be read`,
      );
    }
  }
  result.pendingStyles = [];
  return result;
}

/**
 * Patch a referenced style's layers with a document's inline ones: an RFC 7396
 * merge patch, except that `layers` merges by each layer's `id`, and an
 * override naming an id the style lacks is ignored rather than appended.
 */
function mergeStyleLayers(
  referenced: Record<string, unknown>[],
  patch: Record<string, unknown>[],
): Record<string, unknown>[] {
  if (patch.length === 0) return referenced;
  const overrides = new Map<string, Record<string, unknown>>();
  for (const entry of patch) {
    if (nonEmptyString(entry.id)) overrides.set(entry.id, entry);
  }
  return referenced.map((entry) => {
    const override = nonEmptyString(entry.id) ? overrides.get(entry.id) : undefined;
    return override ? (mergePatch(entry, override) as Record<string, unknown>) : entry;
  });
}

/** RFC 7396 JSON Merge Patch: an explicit `null` member deletes the member it names. */
function mergePatch(target: unknown, patch: unknown): unknown {
  if (!isRecord(patch)) return patch;
  const result: Record<string, unknown> = isRecord(target) ? { ...target } : {};
  for (const [key, value] of Object.entries(patch)) {
    if (value === null) delete result[key];
    else result[key] = mergePatch(result[key], value);
  }
  return result;
}
