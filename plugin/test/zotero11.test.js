// Zotero 11 compatibility: several main windows and several library tabs per window
// (https://www.zotero.org/support/dev/zotero_11_for_developers).
//
// Each library tab is a <library-view> with its own items toolbar, created after
// onMainWindowLoad has run, so the toolbar buttons are added per view and each view's
// own onCollectionSelected is wrapped. Zotero 7-10 windows (no libraryViews) keep the
// document-level behavior.

const assert = require('node:assert');
const { test } = require('node:test');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const SRC = path.join(__dirname, '..', 'src');

/**
 * A tiny DOM element: enough for the toolbar code (classes, children, attributes).
 * @param {string} tag
 * @returns {any}
 */
function el(tag) {
	const node = {
		tag, id: '', parent: null, children: [], attrs: {}, style: {}, listeners: {},
		classes: new Set(),
		get classList() {
			return { add: (...names) => names.forEach((n) => node.classes.add(n)), contains: (n) => node.classes.has(n) };
		},
		setAttribute(name, value) { this.attrs[name] = String(value); },
		removeAttribute(name) { delete this.attrs[name]; },
		getAttribute(name) { return name in this.attrs ? this.attrs[name] : null; },
		addEventListener(type, fn) { (this.listeners[type] = this.listeners[type] || []).push(fn); },
		appendChild(child) { child.parent = this; this.children.push(child); return child; },
		insertBefore(child, ref) {
			child.parent = this;
			const i = ref ? this.children.indexOf(ref) : -1;
			if (i < 0) this.children.push(child); else this.children.splice(i, 0, child);
			return child;
		},
		remove() {
			if (!this.parent) return;
			this.parent.children = this.parent.children.filter((c) => c !== this);
			this.parent = null;
		},
		descendants() { return this.children.flatMap((c) => [c, ...c.descendants()]); },
		querySelectorAll(sel) {
			if (sel.startsWith('.')) return this.descendants().filter((d) => d.classes.has(sel.slice(1)));
			if (sel.startsWith('#')) return this.descendants().filter((d) => d.id === sel.slice(1));
			return [];
		},
		querySelector(sel) { return this.querySelectorAll(sel)[0] || null; },
	};
	return node;
}

/** The plugin toolkit's createElement, reduced to what addToWindow() uses. */
const uiTool = {
	createElement(_doc, tag, opts = {}) {
		const node = el(tag);
		if (opts.id) node.id = opts.id;
		(opts.classList || []).forEach((c) => node.classes.add(c));
		Object.entries(opts.attributes || {}).forEach(([k, v]) => node.setAttribute(k, v));
		(opts.listeners || []).forEach((l) => node.addEventListener(l.type, l.listener));
		return node;
	},
};

/**
 * A library view with an items toolbar, selecting `libraryID`.
 * @param {string} suffix - id suffix, like Zotero's tab-id suffix for non-first views
 * @param {number} libraryID
 */
function libraryView(suffix, libraryID) {
	const view = el('library-view');
	const toolbar = el('hbox');
	toolbar.id = 'zotero-items-toolbar' + suffix;
	view.appendChild(toolbar);
	view.loaded = true;
	view.getElement = (id) => view.querySelector('#' + id + suffix);
	view.collectionsView = { getSelectedLibraryIDs: () => [libraryID] };
	view.selectCalls = 0;
	view.onCollectionSelected = async function () { this.selectCalls++; return 'done'; };
	return { view, toolbar };
}

/**
 * A main window whose document holds `nodes`, with a Tools menu.
 * @param {any} pane - the window's ZoteroPane
 * @param {any[]} nodes - top-level elements of the document
 */
function mainWindow(pane, nodes) {
	const root = el('window');
	const toolsMenu = el('menupopup');
	toolsMenu.id = 'menu_ToolsPopup';
	root.appendChild(toolsMenu);
	nodes.forEach((n) => root.appendChild(n));
	const doc = {
		getElementById: (id) => root.querySelector('#' + id),
		querySelector: (sel) => root.querySelector(sel),
		querySelectorAll: (sel) => root.querySelectorAll(sel),
		createXULElement: (tag) => el(tag),
	};
	return { ZoteroPane: pane, document: doc, toolsMenu };
}

/** A fresh plugin instance with a prefs store; `missing` maps a backend library id to a count. */
function loadPlugin(windows, missing = {}) {
	const zotero = {
		Libraries: { userLibraryID: 1 },
		Users: { getCurrentUserID: () => 42 },
		Groups: { getByLibraryID: (id) => (id === 7 ? { id: 555 } : null) },
		Prefs: { get: (key) => missing[key.replace('extensions.zotero-rag.missingFiles.', '')] },
		getMainWindows: () => windows,
		getActiveZoteroPane: () => null,
	};
	const context = { Zotero: zotero, console, setTimeout, clearTimeout, IndexedTags: { init() {}, shutdown() {} } };
	vm.createContext(context);
	vm.runInContext(fs.readFileSync(path.join(SRC, 'zotero-rag.js'), 'utf8'), context, { filename: 'zotero-rag.js' });
	const plugin = new (vm.runInContext('ZoteroRAGPlugin', context))();
	plugin.toolkit = { uiTool };
	plugin.openQueryDialog = () => {};
	plugin.openFixUnavailableDialog = () => {};
	return plugin;
}

const askButtons = (toolbar) => toolbar.querySelectorAll('.zotero-rag-ask-btn');

test('Zotero 11: onMainWindowLoad on a window without library views adds only the Tools menu item', () => {
	const win = mainWindow({ libraryViews: [] }, []);
	const plugin = loadPlugin([win]);
	plugin.addToWindow(win);
	assert.ok(win.document.getElementById('zotero-rag-ask-question'));
	assert.strictEqual(win.document.querySelectorAll('.zotero-rag-added').length, 0);
});

test('Zotero 11: every library view gets its own toolbar buttons, once', () => {
	const a = libraryView('', 1);
	const b = libraryView('-tab-k3Xq9TzA', 7);
	const pane = { libraryViews: [a.view] };
	const win = mainWindow(pane, [a.view, b.view]);
	const plugin = loadPlugin([win]);

	plugin.addToWindow(win);                 // startup / onMainWindowLoad
	pane.libraryViews = [a.view, b.view];
	plugin.addToLibraryView(win, b.view);    // onLibraryViewLoad for a second library tab
	plugin.addToLibraryView(win, a.view);    // a repeated hook does nothing
	plugin.addToWindow(win);

	assert.strictEqual(askButtons(a.toolbar).length, 1);
	assert.strictEqual(askButtons(b.toolbar).length, 1);
	assert.strictEqual(win.toolsMenu.children.length, 1);
	// Classes, not ids: a window's views must not share element ids.
	assert.ok(win.document.querySelectorAll('.zotero-rag-added').every((n) => !n.id));
});

test('Zotero 11: the badge of each view shows the missing-file count of the library selected there', () => {
	const a = libraryView('', 1);          // personal library -> backend "u42"
	const b = libraryView('-tab-2', 7);    // group 555
	const win = mainWindow({ libraryViews: [a.view, b.view] }, [a.view, b.view]);
	const plugin = loadPlugin([win], { u42: 0, 555: 4 });
	plugin.addToWindow(win);

	const badgeBtn = (t) => t.querySelector('.zotero-rag-unavailable-btn');
	assert.strictEqual(badgeBtn(a.toolbar).getAttribute('hidden'), 'true');
	assert.strictEqual(badgeBtn(b.toolbar).getAttribute('hidden'), null);
	assert.strictEqual(b.toolbar.querySelector('.zotero-rag-unavailable-badge').getAttribute('value'), '4');
});

test('Zotero 11: collection changes are caught on the view, and unloading a view restores it', async () => {
	const a = libraryView('', 1);
	const pane = { libraryViews: [a.view], onCollectionSelected() { throw new Error('forwarder only'); } };
	const win = mainWindow(pane, [a.view]);
	const plugin = loadPlugin([win]);
	const original = a.view.onCollectionSelected;
	plugin.addToWindow(win);

	assert.notStrictEqual(a.view.onCollectionSelected, original);
	assert.strictEqual(pane._zoteroRagOrigOnCollectionSelected, undefined);
	assert.strictEqual(await a.view.onCollectionSelected(), 'done');
	assert.strictEqual(a.view.selectCalls, 1);
	clearTimeout(plugin._unavailableScanTimeout);

	plugin.removeFromLibraryView(win, a.view);    // onLibraryViewUnload
	assert.strictEqual(a.view.onCollectionSelected, original);
	assert.strictEqual(askButtons(a.toolbar).length, 0);
});

test('removeFromWindow removes the menu item and the buttons of every view', () => {
	const a = libraryView('', 1);
	const b = libraryView('-tab-2', 1);
	const win = mainWindow({ libraryViews: [a.view, b.view] }, [a.view, b.view]);
	const plugin = loadPlugin([win]);
	plugin.addToWindow(win);
	plugin.removeFromWindow(win);
	assert.strictEqual(win.document.querySelectorAll('.zotero-rag-added').length, 0);
	assert.strictEqual(win.document.getElementById('zotero-rag-ask-question'), null);
	assert.strictEqual(b.view._zoteroRagOrigOnCollectionSelected, undefined);
});

test('BC(<11): a window without libraryViews keeps the document toolbar and the ZoteroPane wrapper', () => {
	const toolbar = el('hbox');
	toolbar.id = 'zotero-items-toolbar';
	const pane = { getSelectedLibraryIDs: () => [1], onCollectionSelected: async () => 'old' };
	const win = mainWindow(pane, [toolbar]);
	const plugin = loadPlugin([win]);
	plugin.addToWindow(win);
	assert.strictEqual(askButtons(toolbar).length, 1);
	assert.ok(pane._zoteroRagOrigOnCollectionSelected);
	plugin.removeFromWindow(win);
	assert.strictEqual(askButtons(toolbar).length, 0);
	assert.strictEqual(pane._zoteroRagOrigOnCollectionSelected, undefined);
});

test('bootstrap.js loads its own scripts with allowUnsafeURL and defines the library-view hooks', () => {
	const src = fs.readFileSync(path.join(SRC, 'bootstrap.js'), 'utf8');
	// Firefox 153 refuses jar:file:/file: subscripts without allowUnsafeURL.
	assert.doesNotMatch(src, /loadSubScript\(\s*rootURI/);
	assert.match(src, /loadSubScriptWithOptions\([^)]*allowUnsafeURL:\s*true/);
	assert.match(src, /function onLibraryViewLoad\(/);
	assert.match(src, /function onLibraryViewUnload\(/);
});
