import { useAppStore } from "@geolibre/core";
import { builtInPluginProperties } from "../builtin-plugin-metadata";
import { exportCngMap, type CngExportNote, type CngMapExportResult } from "../cng-map-export";
import { importCngMap, materializeCngMapStyles, type CngMapImportResult } from "../cng-map-import";
import { isCngMapDocument } from "../cng-map-document";
import { CNG_MAP_PLUGIN_ID } from "../plugin-ids";
export { CNG_MAP_PLUGIN_ID } from "../plugin-ids";
import { createPluginTranslator, pluginDisplayTitle, type PluginTranslate } from "../plugin-i18n";
import type { GeoLibreAppAPI, GeoLibrePlugin } from "../types";

/**
 * Cloud-Native Map (`.map.json`) import and export.
 *
 * The converters live in `../cng-map-import.ts` and `../cng-map-export.ts`;
 * this file is the plugin wrapper: a file handler for a dropped or linked
 * document, a toolbar menu for opening and saving one, and the panel that shows
 * what each conversion could not keep. The spec asks a consumer to report every
 * loss and an exporter to declare what it dropped and what it carried, so that
 * report is a first-class part of the plugin rather than a console message.
 */

const PANEL_ID = "cng-map-panel";
const HANDLER_ID = "cng-map-document";
const MENU_ID = "cng-map-menu";

/** The last conversion either direction, for the report panel. */
let lastImport: CngMapImportResult | null = null;
let lastExport: CngMapExportResult | null = null;
let unregisterHandler: (() => void) | null = null;
let unregisterMenu: (() => void) | null = null;
let unregisterPanel: (() => void) | null = null;
let renderPanel: (() => void) | null = null;

/**
 * Convert a document and load it, reporting what the conversion could not keep.
 *
 * @param app - The app API, for the report panel.
 * @param text - The document's bytes as UTF-8 text.
 * @param baseUrl - The URL it came from, as the base for relative references.
 */
async function openDocument(app: GeoLibreAppAPI, text: string, baseUrl?: string): Promise<void> {
  const result = importCngMap(text, { baseUrl: baseUrl ?? null });
  // A stylesheet referenced by URL is fetched after the synchronous pass, the
  // way the QGIS importer materializes its remote layers.
  if (result.pendingStyles.length > 0) await materializeCngMapStyles(result);
  lastImport = result;
  lastExport = null;
  useAppStore.getState().loadProject(result.project, null);
  renderPanel?.();
  if (result.warnings.length > 0) {
    for (const warning of result.warnings) console.warn(`[cng-map] ${warning}`);
    app.openRightPanel?.(PANEL_ID);
  }
}

/** Serialize the current project and hand it to the host's save path. */
function saveDocument(app: GeoLibreAppAPI, translate: PluginTranslate): void {
  // `getProjectSnapshot` is the only path a plugin has to the whole project;
  // `exportCngMap` redacts the credentials in it before writing anything.
  const snapshot = app.getProjectSnapshot?.();
  if (!snapshot) {
    throw new Error(translate("noSnapshot", "This host cannot read the project."));
  }
  const result = exportCngMap(snapshot);
  lastExport = result;
  lastImport = null;
  renderPanel?.();
  const name = result.document.id ?? "map";
  app.exportTextFile?.(`${name}.map.json`, `${JSON.stringify(result.document, null, 2)}\n`, {
    description: translate("fileType", "Cloud-Native Map"),
    extensions: ["json"],
    mimeType: "application/json",
    promptName: true,
  });
  if (result.dropped.length > 0 || result.carried.length > 0) app.openRightPanel?.(PANEL_ID);
}

/** One heading plus its lines, as plain DOM; the panel has no framework. */
function section(title: string, lines: string[]): HTMLElement {
  const wrapper = document.createElement("section");
  wrapper.className = "mb-3";
  const heading = document.createElement("h3");
  heading.className = "mb-1 text-xs font-semibold uppercase text-muted-foreground";
  heading.textContent = title;
  wrapper.append(heading);
  const list = document.createElement("ul");
  list.className = "space-y-1 text-xs";
  for (const line of lines) {
    const item = document.createElement("li");
    item.textContent = line;
    list.append(item);
  }
  wrapper.append(list);
  return wrapper;
}

/** A dropped/carried note as one line. */
function noteLine(note: CngExportNote): string {
  return note.count > 1
    ? `${note.field} (${note.count}): ${note.message}`
    : `${note.field}: ${note.message}`;
}

/** Draw the report for whichever conversion ran last. */
function draw(container: HTMLElement, translate: PluginTranslate): void {
  container.replaceChildren();
  const body = document.createElement("div");
  body.className = "p-3";

  if (lastImport) {
    const notable = lastImport.statuses.filter((note) => note.status !== "loaded");
    body.append(
      section(
        translate("importReport", "Import"),
        notable.length > 0
          ? notable.map(
              (note) =>
                `${note.status}${note.layerId ? ` · ${note.layerId}` : ""}${note.reason ? ` — ${note.reason}` : ""}`,
            )
          : [translate("nothingLost", "Nothing lost.")],
      ),
    );
  }
  if (lastExport) {
    body.append(
      section(
        translate("dropped", "Dropped"),
        lastExport.dropped.length > 0
          ? lastExport.dropped.map(noteLine)
          : [translate("nothingDropped", "Nothing dropped.")],
      ),
    );
    body.append(
      section(
        translate("carried", "Carried"),
        lastExport.carried.length > 0
          ? lastExport.carried.map(noteLine)
          : [translate("nothingCarried", "Nothing carried.")],
      ),
    );
  }
  if (!lastImport && !lastExport) {
    body.append(
      section(translate("idle", "No conversion yet"), [
        translate("idleHint", "Open or export a .map.json to see its report."),
      ]),
    );
  }
  container.append(body);
}

export const cngMapPlugin: GeoLibrePlugin = {
  ...builtInPluginProperties(CNG_MAP_PLUGIN_ID),

  activate: (app: GeoLibreAppAPI) => {
    const translate: PluginTranslate = createPluginTranslator(app, CNG_MAP_PLUGIN_ID);

    unregisterHandler =
      app.registerFileHandler?.({
        id: HANDLER_ID,
        name: translate("handlerName", "Cloud-Native Map"),
        // `.json` is in the filter because `.map.json` ends in it, which would
        // otherwise put every plain JSON drop in front of this handler; `claim`
        // narrows it back to the double extension, and `open` checks the bytes.
        extensions: [".json", ".map.json"],
        dataTypes: ["cng-map"],
        claim: async (files) => files.filter((file) => /\.map\.json$/i.test(file.name)),
        open: async (files) => {
          for (const file of files) {
            const text = await file.text();
            // A `dataType` hint routes a download straight here, skipping
            // `claim` and the extension filter, so the bytes are checked now.
            let parsed: unknown;
            try {
              parsed = JSON.parse(text);
            } catch {
              throw new Error(translate("notJson", "That file is not JSON."));
            }
            if (!isCngMapDocument(parsed)) {
              throw new Error(
                translate("notAMap", "That file is not a Cloud-Native Map document."),
              );
            }
            await openDocument(app, text);
          }
        },
      }) ?? null;

    unregisterMenu =
      app.registerToolbarMenu?.({
        id: MENU_ID,
        label: pluginDisplayTitle(app, CNG_MAP_PLUGIN_ID, "Cloud-Native Map"),
        items: [
          {
            id: "cng-map-open",
            label: () => translate("open", "Open…"),
            onSelect: () => {
              void (async () => {
                const text = await app.importTextFile?.({
                  description: translate("fileType", "Cloud-Native Map"),
                  extensions: ["json"],
                });
                if (text) await openDocument(app, text);
              })();
            },
          },
          {
            id: "cng-map-export",
            label: () => translate("export", "Export…"),
            onSelect: () => saveDocument(app, translate),
          },
          { type: "separator", id: "cng-map-separator" },
          {
            id: "cng-map-report",
            label: () => translate("report", "Report"),
            onSelect: () => {
              app.openRightPanel?.(PANEL_ID);
            },
          },
        ],
      }) ?? null;

    unregisterPanel =
      app.registerRightPanel?.({
        id: PANEL_ID,
        title: pluginDisplayTitle(app, CNG_MAP_PLUGIN_ID, "Cloud-Native Map"),
        dock: "replace-style",
        defaultWidth: 360,
        render: (container) => {
          renderPanel = () => draw(container, translate);
          renderPanel();
          return () => {
            renderPanel = null;
          };
        },
      }) ?? null;
  },

  deactivate: (app: GeoLibreAppAPI) => {
    unregisterHandler?.();
    unregisterHandler = null;
    unregisterMenu?.();
    unregisterMenu = null;
    app.closeRightPanel?.(PANEL_ID);
    unregisterPanel?.();
    unregisterPanel = null;
    renderPanel = null;
    lastImport = null;
    lastExport = null;
  },
};
