var ZoteroRAG;
var chromeHandle;

function log(msg) {
	Services.console.logStringMessage("Zotero RAG: " + msg);
}

/**
 * Load one of the plugin's own scripts into this bootstrap scope. rootURI is a jar:file: (or,
 * in development, file:) URI, which Services.scriptloader refuses from Firefox 153 (Zotero 11)
 * on unless allowUnsafeURL is passed; Zotero 11 only allows it for now through a pref it plans
 * to turn off. Older platforms ignore the option.
 * @param {string} url
 */
function loadPluginScript(url) {
	Services.scriptloader.loadSubScriptWithOptions(url, { target: globalThis, allowUnsafeURL: true });
}

function install() {
	log("Installed");
}

async function startup({ id, version, rootURI }) {
	log(`Starting version ${version}`);

	// This bootstrap scope is a privileged JS component global, not a DOM
	// window — unlike dialog.xhtml's own window-scoped load of
	// remote_indexer.js, several Web APIs it relies on aren't present here by
	// default even though fetch/setTimeout already are. RemoteIndexer's
	// _uploadAttachment() (now loaded eagerly below, not just per-dialog)
	// needs FormData/Blob to build its multipart upload body and
	// AbortController for its per-request timeout handling (AbortSignal
	// itself isn't an importable name here — see remote_indexer.js's
	// _timeoutSignal()/_combineSignals(), which avoid AbortSignal.timeout()/
	// .any() entirely since those also require a DOM window at call time,
	// not just at import time).
	Components.utils.importGlobalProperties(["FormData", "Blob", "AbortController"]);

	// Register chrome:// protocol
	var aomStartup = Components.classes[
		"@mozilla.org/addons/addon-manager-startup;1"
	].getService(Components.interfaces.amIAddonManagerStartup);
	var manifestURI = Services.io.newURI(rootURI + "manifest.json");
	chromeHandle = aomStartup.registerChrome(manifestURI, [
		["content", "zotero-rag", rootURI]
	]);

	// Register preferences pane
	// stylesheets must be listed explicitly here — Zotero.PreferencePanes.register()
	// does not process the <linkset> inside preferences.xhtml itself (that's an
	// inert legacy XUL pattern this pane's markup happened to include), so without
	// this, none of preferences.css ever actually loads in the pane's document.
	Zotero.PreferencePanes.register({
		pluginID: 'zotero-rag@cboulanger.github.io',
		src: rootURI + 'preferences.xhtml',
		image: rootURI + 'icons/ask-rag.svg',
		stylesheets: [rootURI + 'preferences.css'],
		// Calls initPrefPane() on the pane's load event; replaces an inline
		// onload attribute that Firefox's baseline chrome CSP would block.
		scripts: [rootURI + 'preferences-pane.js']
	});

	// Load Zotero Plugin Toolkit bundle
	loadPluginScript(rootURI + 'toolkit.bundle.js');

	// Load the generic task queue before zotero-rag.js, which registers a
	// metadata dispatcher on it and starts it during init().
	loadPluginScript(rootURI + 'task_queue.js');

	// Eager, plugin-lifetime script — loaded once at startup, not per dialog
	// window. dialog.js (loaded separately inside dialog.xhtml for that
	// window's own scope) depends on MentionSearch for its two-phase
	// "needs_client_evidence" protocol.
	loadPluginScript(rootURI + 'mentions.js');

	// Also eager, plugin-lifetime — ZoteroRAGPlugin's own methods (e.g.
	// retryTimeoutSkippedAttachment(), called from the Fix Unavailable dialog)
	// reference RemoteIndexer directly and must work even if the main search
	// dialog (which separately loads its own window-scoped copy into
	// dialog.xhtml for ZoteroRAGDialog's use) has never been opened.
	loadPluginScript(rootURI + 'remote_indexer.js');

	// Plugin-lifetime too: polls the backend for attachment indexed/un-indexed
	// events and keeps the emoji "indexed" tag in sync; also driven by the
	// Preferences pane's Refresh button. Must load before zotero-rag.js starts it.
	loadPluginScript(rootURI + 'indexed-tags.js');

	// Load main plugin script and preferences pane logic
	loadPluginScript(rootURI + 'zotero-rag.js');
	loadPluginScript(rootURI + 'provider-sections.js');
	// Pure helpers of the "Configure preset" dialog; the Preferences pane uses them for its summary.
	loadPluginScript(rootURI + 'preset-dialog-view.js');
	loadPluginScript(rootURI + 'preferences.js');
	ZoteroRAG.init({ id, version, rootURI });
	Zotero.ZoteroRAG = ZoteroRAG;
	ZoteroRAG.addToAllWindows();
	await ZoteroRAG.main();
}

// Zotero can call these before startup() has run: it loads the plugin scope, awaits locale
// registration and only then calls startup(), and a main window may finish loading in between.
// startup() adds the UI to every main window open by then, so skipping here loses nothing.
function onMainWindowLoad({ window }) {
	if (!ZoteroRAG) return;
	ZoteroRAG.addToWindow(window);
}

function onMainWindowUnload({ window }) {
	if (!ZoteroRAG) return;
	ZoteroRAG.removeFromWindow(window);
}

// Zotero 11+: a window can have several library tabs, each with its own items toolbar, and
// onMainWindowLoad runs before any of them exist. Older versions never call these.
function onLibraryViewLoad({ window, libraryView }) {
	if (!ZoteroRAG) return;
	ZoteroRAG.addToLibraryView(window, libraryView);
}

function onLibraryViewUnload({ window, libraryView }) {
	if (!ZoteroRAG) return;
	ZoteroRAG.removeFromLibraryView(window, libraryView);
}

function shutdown() {
	log("Shutting down");

	if (ZoteroRAG) {
		ZoteroRAG.removeFromAllWindows();
		ZoteroRAG = undefined;
		Zotero.ZoteroRAG = undefined;
	}

	// Unregister chrome:// protocol
	if (chromeHandle) {
		chromeHandle.destruct();
		chromeHandle = null;
	}
}

function uninstall() {
	log("Uninstalled");
}
