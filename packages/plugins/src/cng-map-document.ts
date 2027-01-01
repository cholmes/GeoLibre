/**
 * Types for the [Cloud-Native Map](https://cholmes.github.io/cng-map-spec/)
 * document format (`.map.json`, `map_version` 0.1.x) and the `geolibre:`
 * vendor extension GeoLibre writes into one.
 *
 * These mirror the specification's object model rather than GeoLibre's, so the
 * import and export converters each have one side of the translation in plain
 * sight. Every field is optional except the ones the spec marks REQUIRED,
 * because the spec's first general rule is that unknown fields are ignored and
 * a reader must never fail a document over a field it did not expect.
 *
 * The converters live in `cng-map-import.ts` and `cng-map-export.ts`.
 */

/** `purpose` on a Source Object: why a delivery exists. Closed enum. */
export type CngSourcePurpose = "primary" | "faster" | "fallback" | "lower-fidelity" | "rendered";

/** Source Object `type` values defined by map_version 0.1.0. The union is closed per spec version. */
export type CngSourceType =
  | "pmtiles"
  | "tilejson"
  | "xyz"
  | "cog"
  | "geojson"
  | "geoparquet"
  | "flatgeobuf"
  | "ogc-tiles"
  | "wms"
  | "wmts"
  | "maplibre-style"
  | "local";

/** What a source needs in order to be fetched — never the secret itself. */
export interface CngSourceAuth {
  scheme: "none" | "query-param" | "header" | "referrer-restricted" | "oauth";
  name?: string;
}

/**
 * A Source Object. The spec's tagged union on `type` is modelled as one record
 * with every arm's fields optional: a converter reads `type` first and then the
 * fields that arm defines, and an unknown arm is reported rather than guessed.
 */
export interface CngSource {
  type: string;
  href?: string;
  size?: number;
  crs?: string;
  auth?: CngSourceAuth;
  purpose?: CngSourcePurpose;
  /** Other deliveries of the same data. Entries never carry `alternates` of their own. */
  alternates?: CngSource[];

  /** `pmtiles` | `tilejson` | `ogc-tiles`: whether the tiles carry data or imagery. */
  data_type?: "vector" | "raster";
  /** `pmtiles`: restricts which of the archive's source-layers are used. Authoritative for binding. */
  source_layers?: string[];

  /** `xyz`: `"png"` | `"jpeg"` | `"webp"` (raster) or `"mvt"` (vector). */
  format?: string;
  /** `xyz`: lowest zoom tiles exist for, inclusive. */
  min_tile_zoom?: number;
  /** `xyz`: highest zoom tiles exist for, inclusive; clients overzoom above it. */
  max_tile_zoom?: number;
  /** `xyz`: `[w, s, e, n]`. */
  bounds?: number[];
  /** `xyz`: tile row order. */
  scheme?: "xyz" | "tms";
  /** `xyz`: substituted for `{s}`. */
  servers?: string[];

  /** `cog`: band selection (1-based). Required core render parameter. */
  bidx?: number[];
  /** `cog`: value range per band. Required core render parameter. */
  rescale?: number[][];
  /** `cog`: value read as no data. Required core render parameter. */
  nodata?: number | string;
  /** `cog`: resampling kernel. Required core render parameter. */
  resampling?: string;
  /** `cog`: optional render hint — a matplotlib colormap name. */
  colormap_name?: string;
  /** `cog`: optional render hint — explicit colormap stops. */
  colormap?: unknown;
  /** `cog`: optional render hint — a rio-tiler operator string. */
  color_formula?: string;
  /** `cog`: optional render hint — a rio-tiler band expression. */
  expression?: string;

  /** `geojson`: inline document, an alternative to `href`. */
  data?: unknown;

  /** `ogc-tiles` | `wmts`: tile matrix set identifier. */
  tile_matrix_set?: string;

  /** `wms`: the protocol's own layer names. Required for the arm. */
  layers?: string[];
  /** `wms`: style names. */
  styles?: string[];
  /** `wms`: whether to request a transparent image. */
  transparent?: boolean;

  /** `wmts`: layer identifier. Required for the arm. */
  layer?: string;
  /** `wmts`: style identifier. */
  style?: string;
  /** `wmts`: a RESTful tile template that makes the capabilities fetch unnecessary. */
  template?: string;

  /** `wms` | `wmts`: non-spatial dimension values, e.g. `{ "Time": "default" }`. */
  dimensions?: Record<string, string>;

  /** `local`: the file the reader must supply. Required for the arm. */
  name?: string;
  /** `local`: the file's media type, to help the reader recognise it. */
  media_type?: string;
}

/** Drawing rules for a data source: a stylesheet reference, inline layers, or both. */
export interface CngStyle {
  /** URL of a MapLibre style document. */
  href?: string;
  /** Inline MapLibre style layers. When `href` is also given these patch it (RFC 7396, merged by id). */
  layers?: Record<string, unknown>[];
}

/** Catalog provenance for a layer: the STAC record its source came from. */
export interface CngProvenance {
  href: string;
  type?: string;
  asset?: string;
}

/** What a layer shows about a feature, on click (`popup`) or on hover (`tooltip`). */
export interface CngPopup {
  attributes: string[];
  /** 0.1.0's removed spelling, read as a legacy alias: `"hover"` reads as a tooltip. */
  trigger?: string;
}

/** A legend entry's symbol. Tagged union on `type`. */
export interface CngLegendSymbol {
  type: "fill" | "line" | "circle" | "gradient" | "image";
  color?: string;
  opacity?: number;
  outline?: string;
  outline_width?: number;
  width?: number;
  dash?: number[];
  radius?: number;
  stops?: { color: string; value?: number }[];
  href?: string;
}

export interface CngLegendEntry {
  label: string;
  symbol: CngLegendSymbol;
  /** Discrete values, or `[min, max]` pairs, of the Legend's `field` this entry covers. */
  values?: unknown[];
}

/** An authored legend. Authored content, never derived from a style. */
export interface CngLegend {
  title?: string;
  /** The attribute (vector) or band (raster) the entries classify. */
  field?: string;
  entries: CngLegendEntry[];
}

/** Layer-switcher structure and exclusive visibility. Groups nest through `parent`. */
export interface CngGroup {
  id: string;
  title?: string;
  parent?: string;
  visibility_mode?: "independent" | "exclusive";
}

/** A typed relation, same shape as a STAC link. */
export interface CngLink {
  href: string;
  rel: string;
  type?: string;
  title?: string;
}

/** The opening camera: `bbox`, or `center` + `zoom`. `bbox` wins when both are present. */
export interface CngView {
  bbox?: number[];
  center?: number[];
  zoom?: number;
  bearing?: number;
  pitch?: number;
}

/** Constraints on the reader's navigation, distinct from the opening `view`. */
export interface CngExtent {
  bbox?: number[];
  /** `[min, max]`, both inclusive. Replaces 0.1.0's `minzoom`/`maxzoom`. */
  zoom_range?: number[];
  /** 0.1.0's spelling, readable as a legacy alias; publishers must not write it. */
  minzoom?: number;
  /** 0.1.0's spelling, readable as a legacy alias; publishers must not write it. */
  maxzoom?: number;
}

/** Which input gestures move the camera. Every field defaults to `true`. */
export interface CngInteraction {
  scroll_zoom?: boolean;
  drag_pan?: boolean;
  drag_rotate?: boolean;
  touch_zoom?: boolean;
  touch_rotate?: boolean;
  keyboard?: boolean;
}

/** The object form of `projection`, carrying a definition and a validity extent. */
export interface CngProjectionObject {
  code: string;
  def?: string;
  extent?: number[];
}

/** One layer: exactly one source, plus optional style and presentation fields. */
export interface CngLayer {
  id: string;
  title?: string;
  description?: string;
  attribution?: string;
  bbox?: number[];
  source: CngSource;
  provenance?: CngProvenance;
  style?: CngStyle;
  opacity?: number;
  visible?: boolean;
  /** Hidden below this zoom; inclusive (shown at `zoom >= minzoom`). */
  minzoom?: number;
  /** Hidden from this zoom up; exclusive (shown at `zoom < maxzoom`). */
  maxzoom?: number;
  slot?: "below-labels" | "above-labels";
  group?: string;
  popup?: CngPopup;
  tooltip?: CngPopup;
  highlight?: boolean;
  legend?: CngLegend;

  /** `geolibre:` extension: the GeoLibre `LayerStyle` object verbatim. */
  "geolibre:style"?: Record<string, unknown>;
  /** `geolibre:` extension: GeoLibre per-layer state with no core equivalent. */
  "geolibre:layer"?: Record<string, unknown>;
}

/** The root of a map document. */
export interface CngMapDocument {
  map_version: string;
  type: "Map";
  id?: string;
  title: string;
  description?: string;
  attribution?: string;
  license?: string;
  created?: string;
  updated?: string;
  keywords?: string[];
  thumbnail?: string;
  view?: CngView;
  extent?: CngExtent;
  interaction?: CngInteraction;
  projection?: string | CngProjectionObject;
  basemap?: CngLayer;
  layers?: CngLayer[];
  groups?: CngGroup[];
  legend?: CngLegend;
  links?: CngLink[];
  style_spec?: { dialect: string; min_version?: string };
  extensions?: string[];

  /** `geolibre:` extension: the project-format version the verbatim payloads were written in. */
  "geolibre:version"?: string;
  "geolibre:storymap"?: unknown;
  "geolibre:widgets"?: unknown;
  "geolibre:print-layout"?: unknown;
  "geolibre:app-parameters"?: unknown;
  "geolibre:bookmarks"?: unknown;
  "geolibre:comments"?: unknown;
  "geolibre:interaction"?: unknown;
  "geolibre:preferences"?: unknown;
  "geolibre:style-library"?: unknown;
  "geolibre:plugins"?: unknown;

  [key: string]: unknown;
}

/** The extension identifier GeoLibre writes into a document's `extensions` array. */
export const GEOLIBRE_EXTENSION_URI =
  "https://cholmes.github.io/cng-map-spec/extensions/geolibre/v0.1.0/schema.json";

/**
 * The identifier of an official extension (one defined in the spec repository),
 * from its short name: `styles`, `legends`, `popups`, `groups`, `projections`,
 * `provenance`, `alternates`, `ogc-services`, `controls`, …
 */
export function cngOfficialExtensionUri(name: string): string {
  return `https://cholmes.github.io/cng-map-spec/extensions/${name}/schema.json`;
}

/**
 * The short name of an official extension identifier, or `null` when the URI is
 * not one (a vendor extension such as `geolibre`'s versioned URI, say).
 */
export function cngOfficialExtensionName(uri: string): string | null {
  const match = /^https:\/\/cholmes\.github\.io\/cng-map-spec\/extensions\/([a-z0-9-]+)\/schema\.json$/.exec(
    uri,
  );
  return match ? match[1] : null;
}

/** The spec version this converter reads and writes. */
export const CNG_MAP_VERSION = "0.1.0";

/**
 * Whether a parsed value looks like a Cloud-Native Map document, by the two
 * fields the spec marks REQUIRED and fixes the value of. Used both to claim a
 * file and to validate bytes a `dataType` hint routed straight to `open()`.
 *
 * @param value - A parsed JSON value.
 * @returns `true` when `type` is `"Map"` and `map_version` is a version string.
 */
export function isCngMapDocument(value: unknown): value is CngMapDocument {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const candidate = value as Record<string, unknown>;
  return (
    candidate.type === "Map" &&
    typeof candidate.map_version === "string" &&
    /^\d+\.\d+/.test(candidate.map_version)
  );
}
