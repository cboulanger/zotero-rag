// Tests for plugin/src/zotero-rag.js's download-failure storage and merge logic.
//
// zotero-rag.js defines `class ZoteroRAGPlugin` and instantiates a singleton at
// the bottom (`ZoteroRAG = new ZoteroRAGPlugin();`). The constructor does no
// Zotero-global work, so — same technique as plugin/test/remote_indexer.test.js —
// we evaluate the source inside a vm context with a stubbed `Zotero`/`IOUtils`/
// `PathUtils`, then construct a fresh instance per test from the context's
// `ZoteroRAGPlugin` class (not the singleton, so each test starts clean).

const assert = require('node:assert');
const { test } = require('node:test');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const SOURCE_PATH = path.join(__dirname, '..', 'src', 'zotero-rag.js');

/**
 * Build a minimal Zotero/IOUtils/PathUtils stub backed by an in-memory fake
 * filesystem (a plain object keyed by path) and a map of library attachments.
 * @param {Record<string, any>} attachmentsByKey - key -> fake attachment object
 * @returns {{ zotero: any, ioUtils: any, pathUtils: any, files: Record<string, string> }}
 */
function makeStubs(attachmentsByKey = {}) {
	const files = {};
	const ioUtils = {
		async readUTF8(filePath) {
			if (!(filePath in files)) throw new Error('ENOENT');
			return files[filePath];
		},
		async writeUTF8(filePath, text) { files[filePath] = text; },
		async makeDirectory() {},
	};
	const pathUtils = { join: (...parts) => parts.join('/') };
	const zotero = {
		DataDirectory: { dir: '/fake/zotero/data' },
		Libraries: { userLibraryID: 1 },
		Attachments: {
			LINK_MODE_IMPORTED_FILE: 0,
			LINK_MODE_IMPORTED_URL: 1,
			LINK_MODE_LINKED_FILE: 2,
			LINK_MODE_LINKED_URL: 3,
		},
		Items: {
			async getByLibraryAndKeyAsync(_libraryID, key) {
				return attachmentsByKey[key] || null;
			},
			async getAsync(id) {
				return attachmentsByKey[`__parent_${id}`] || null;
			},
		},
		Sync: {
			Storage: {
				Local: {
					SYNC_STATE_TO_UPLOAD: 0,
					getModeForLibrary: () => 'zfs',
				},
			},
		},
	};
	return { zotero, ioUtils, pathUtils, files };
}

/**
 * Load a fresh ZoteroRAGPlugin instance into a vm context with the given stubs.
 * @param {any} zoteroStub
 * @param {any} ioUtilsStub
 * @param {any} pathUtilsStub
 * @param {Record<string, any>} [extra] - Extra globals to add to the vm context (e.g. TaskQueue, fetch)
 * @returns {any} a new ZoteroRAGPlugin instance
 */
function loadPlugin(zoteroStub, ioUtilsStub, pathUtilsStub, extra = {}) {
	const src = fs.readFileSync(SOURCE_PATH, 'utf8');
	// IndexedTags (indexed-tags.js) is a separate plugin-lifetime script; stub its lifecycle by default.
	// Default fetch: the backend reports no attachment as indexed (POST /api/indexed-tags/check).
	const fetch = async () => ({ ok: true, status: 200, json: async () => ({ indexed: [] }) });
	const context = { Zotero: zoteroStub, IOUtils: ioUtilsStub, PathUtils: pathUtilsStub, console, fetch, IndexedTags: { init() {}, shutdown() {} }, ...extra };
	vm.createContext(context);
	vm.runInContext(src, context, { filename: 'zotero-rag.js' });
	// `class ZoteroRAGPlugin` is a top-level class declaration, not a `var` —
	// it lives in the context's global lexical environment, not as a property
	// on the context object itself. Pull it out with a second script eval in
	// the same context (lexical bindings persist across runInContext calls on
	// the same context object).
	const ZoteroRAGPluginClass = vm.runInContext('ZoteroRAGPlugin', context);
	return new ZoteroRAGPluginClass();
}

test('storeDownloadFailedItems merges keys and returns the count of new ones', async () => {
	const { zotero, ioUtils, pathUtils } = makeStubs();
	const plugin = loadPlugin(zotero, ioUtils, pathUtils);

	const firstAdded = await plugin.storeDownloadFailedItems('u1', ['ATT1', 'ATT2']);
	assert.strictEqual(firstAdded, 2);

	const secondAdded = await plugin.storeDownloadFailedItems('u1', ['ATT2', 'ATT3']);
	assert.strictEqual(secondAdded, 1); // ATT2 already stored, only ATT3 is new
});

test('storeDownloadFailedItems does not add or count keys the backend has already indexed', async () => {
	const { zotero, ioUtils, pathUtils, files } = makeStubs();
	/** @type {string[][]} */
	const checked = [];
	const fetch = async (_url, init) => {
		const body = JSON.parse(init.body);
		checked.push(body.attachment_keys);
		return { ok: true, status: 200, json: async () => ({ indexed: body.attachment_keys.filter(k => k !== 'ATT3') }) };
	};
	const plugin = loadPlugin(zotero, ioUtils, pathUtils, { fetch });

	// A stale server list re-reporting attachments that were uploaded and indexed
	// since must not inflate the unavailable count on every start.
	const added = await plugin.storeDownloadFailedItems('u1', ['ATT1', 'ATT2', 'ATT3']);
	assert.strictEqual(added, 1);
	assert.deepStrictEqual(checked, [['ATT1', 'ATT2', 'ATT3']]);
	assert.deepStrictEqual(JSON.parse(files['/fake/zotero/data/zotero-rag/download-failed-1.json']), ['ATT3']);

	// Keys already in the store are not re-checked.
	checked.length = 0;
	assert.strictEqual(await plugin.storeDownloadFailedItems('u1', ['ATT3']), 0);
	assert.deepStrictEqual(checked, []);
});

test('removeDownloadFailedItems prunes fixed keys so they stop reappearing', async () => {
	const fakeAttachment = (key) => ({
		deleted: false,
		parentItemID: null,
		key,
		isImportedAttachment: () => true,
		getCreators: () => [],
		getField: () => '',
	});
	const { zotero, ioUtils, pathUtils } = makeStubs({
		ATT1: fakeAttachment('ATT1'),
		ATT2: fakeAttachment('ATT2'),
		ATT3: fakeAttachment('ATT3'),
	});
	const plugin = loadPlugin(zotero, ioUtils, pathUtils);

	await plugin.storeDownloadFailedItems('u1', ['ATT1', 'ATT2', 'ATT3']);
	await plugin.removeDownloadFailedItems('u1', ['ATT1', 'ATT3']);

	const results = await plugin._getDownloadFailedAttachments(1);
	assert.strictEqual(results.length, 1);
	assert.strictEqual(results[0].attachmentItem.key, 'ATT2');
});

test('removeDownloadFailedItems is a no-op when the store does not exist yet', async () => {
	const { zotero, ioUtils, pathUtils } = makeStubs();
	const plugin = loadPlugin(zotero, ioUtils, pathUtils);

	// Must not throw even though no file has ever been written
	await plugin.removeDownloadFailedItems('u1', ['ATT1']);
});

test('_getDownloadFailedAttachments resolves stored keys with serverDownloadFailed set, no skipReason/isParseError', async () => {
	const fakeAttachment = {
		deleted: false,
		parentItemID: null,
		key: 'ATT1',
		isImportedAttachment: () => true,
		getCreators: () => [{ lastName: 'Doe' }],
		getField: (f) => (f === 'title' ? 'A Paper' : f === 'date' ? '2020' : ''),
	};
	const { zotero, ioUtils, pathUtils } = makeStubs({ ATT1: fakeAttachment });
	const plugin = loadPlugin(zotero, ioUtils, pathUtils);

	await plugin.storeDownloadFailedItems('u1', ['ATT1']);
	const results = await plugin._getDownloadFailedAttachments(1);

	assert.strictEqual(results.length, 1);
	assert.strictEqual(results[0].serverDownloadFailed, true);
	assert.strictEqual(results[0].isParseError, undefined);
	assert.strictEqual(results[0].skipReason, undefined);
	assert.strictEqual(results[0].authors, 'Doe');
	assert.strictEqual(results[0].year, '2020');
	assert.strictEqual(results[0].title, 'A Paper');
});

test('_getDownloadFailedAttachments sets isLinked for a genuine linked-file attachment', async () => {
	// A linked file (LINK_MODE_LINKED_FILE) points at a real path on the local
	// filesystem that Zotero doesn't manage — it just happens to be broken or
	// unreachable, which is why Search & Fix can't auto-download it and the
	// row is shown as "Linked file — fix path in Zotero".
	const linkedFileAttachment = {
		deleted: false,
		parentItemID: null,
		key: 'ATT1',
		attachmentLinkMode: 2, // LINK_MODE_LINKED_FILE
		isImportedAttachment: () => false,
		getCreators: () => [],
		getField: () => '',
	};
	const importedAttachment = {
		deleted: false,
		parentItemID: null,
		key: 'ATT2',
		attachmentLinkMode: 0, // LINK_MODE_IMPORTED_FILE
		isImportedAttachment: () => true,
		getCreators: () => [],
		getField: () => '',
	};
	const { zotero, ioUtils, pathUtils } = makeStubs({ ATT1: linkedFileAttachment, ATT2: importedAttachment });
	const plugin = loadPlugin(zotero, ioUtils, pathUtils);

	await plugin.storeDownloadFailedItems('u1', ['ATT1', 'ATT2']);
	const results = await plugin._getDownloadFailedAttachments(1);

	const byKey = Object.fromEntries(results.map(r => [r.attachmentItem.key, r]));
	assert.strictEqual(byKey.ATT1.isLinked, true);
	assert.strictEqual(byKey.ATT2.isLinked, false);
});

test('_getDownloadFailedAttachments excludes bare web-link attachments entirely', async () => {
	// Regression test: a server-reported download failure backed by a bare web
	// link (LINK_MODE_LINKED_URL — no filesystem path at all, just a URL field)
	// was previously treated the same as a genuine linked *file* and shown as
	// "Linked file — fix path in Zotero", even though there is no path to fix
	// and nothing for Search & Fix to search for or download. It must not
	// appear in the Fix Unavailable list at all.
	const webLinkAttachment = {
		deleted: false,
		parentItemID: null,
		key: 'ATT1',
		attachmentLinkMode: 3, // LINK_MODE_LINKED_URL
		isImportedAttachment: () => false,
		getCreators: () => [],
		getField: () => '',
	};
	const importedAttachment = {
		deleted: false,
		parentItemID: null,
		key: 'ATT2',
		attachmentLinkMode: 0, // LINK_MODE_IMPORTED_FILE
		isImportedAttachment: () => true,
		getCreators: () => [],
		getField: () => '',
	};
	const { zotero, ioUtils, pathUtils } = makeStubs({ ATT1: webLinkAttachment, ATT2: importedAttachment });
	const plugin = loadPlugin(zotero, ioUtils, pathUtils);

	await plugin.storeDownloadFailedItems('u1', ['ATT1', 'ATT2']);
	const results = await plugin._getDownloadFailedAttachments(1);

	assert.strictEqual(results.length, 1);
	assert.strictEqual(results[0].attachmentItem.key, 'ATT2');
});

test('_getDownloadFailedAttachments prunes bare web-link keys from the persisted store', async () => {
	// Excluding a web-link key from the result on every scan without ever
	// pruning it from the stored file would mean it silently never clears,
	// unlike a deleted item's key — it should be dropped the same way.
	const webLinkAttachment = {
		deleted: false,
		parentItemID: null,
		key: 'ATT1',
		attachmentLinkMode: 3, // LINK_MODE_LINKED_URL
		isImportedAttachment: () => false,
		getCreators: () => [],
		getField: () => '',
	};
	const { zotero, ioUtils, pathUtils, files } = makeStubs({ ATT1: webLinkAttachment });
	const plugin = loadPlugin(zotero, ioUtils, pathUtils);

	await plugin.storeDownloadFailedItems('u1', ['ATT1']);
	await plugin._getDownloadFailedAttachments(1);

	const filePath = plugin._downloadFailedFilePath(1);
	assert.deepStrictEqual(JSON.parse(files[filePath]), []);
});

test('_getDownloadFailedAttachments drops keys whose Zotero item no longer exists', async () => {
	const { zotero, ioUtils, pathUtils } = makeStubs({}); // ATT1 resolves to null
	const plugin = loadPlugin(zotero, ioUtils, pathUtils);

	await plugin.storeDownloadFailedItems('u1', ['ATT1']);
	const results = await plugin._getDownloadFailedAttachments(1);

	// Spread into a plain array first: `results` (even when empty) is an Array
	// from the vm context's separate realm, and assert.deepStrictEqual treats
	// same-shape-but-cross-realm objects as unequal ("not reference-equal").
	assert.deepStrictEqual([...results], []);
});

test('_describeDownloadFailureReason explains a linked-file attachment as not being in Zotero storage', () => {
	const { zotero, ioUtils, pathUtils } = makeStubs();
	const plugin = loadPlugin(zotero, ioUtils, pathUtils);
	const { downloadFailureReason } = plugin._describeDownloadFailureReason({}, true, 1);
	assert.match(downloadFailureReason, /not in Zotero storage/i);
});

test('_describeDownloadFailureReason flags WebDAV-mode libraries, which the backend can never reach', () => {
	const { zotero, ioUtils, pathUtils } = makeStubs();
	zotero.Sync.Storage.Local.getModeForLibrary = () => 'webdav';
	const plugin = loadPlugin(zotero, ioUtils, pathUtils);
	const { downloadFailureReason } = plugin._describeDownloadFailureReason({ attachmentSyncState: 2 }, false, 1);
	assert.match(downloadFailureReason, /webdav/i);
});

test('_describeDownloadFailureReason flags a zfs-mode attachment never uploaded by any device', () => {
	const { zotero, ioUtils, pathUtils } = makeStubs();
	const plugin = loadPlugin(zotero, ioUtils, pathUtils);
	const { downloadFailureReason } = plugin._describeDownloadFailureReason(
		{ attachmentSyncState: zotero.Sync.Storage.Local.SYNC_STATE_TO_UPLOAD }, false, 1
	);
	assert.match(downloadFailureReason, /not yet uploaded/i);
});

test('_getUnavailableAttachments includes download-failed entries only when includeDownloadFailed is true', async () => {
	const { zotero, ioUtils, pathUtils } = makeStubs();
	zotero.DB = { columnQueryAsync: async () => [] };
	const plugin = loadPlugin(zotero, ioUtils, pathUtils);
	plugin.log = () => {};
	plugin.getIndexSnapshotsEnabled = async () => false;
	plugin._getParseErrorAttachments = async () => [];
	plugin._getSkippedServerAttachments = async () => [];
	plugin._getDownloadFailedAttachments = async () => [
		{ attachmentItem: { key: 'DL1' }, parentItem: {}, authors: '', year: '', title: '', zoteroID: 'P1', isLinked: false, serverDownloadFailed: true },
	];

	const withoutFlag = await plugin._getUnavailableAttachments(1);
	assert.strictEqual(withoutFlag.length, 0);

	const withFlag = await plugin._getUnavailableAttachments(1, { includeDownloadFailed: true });
	assert.strictEqual(withFlag.length, 1);
	assert.strictEqual(withFlag[0].attachmentItem.key, 'DL1');
});

test('retryDownloadFailedAttachment reports stillMissing, without attempting an upload, when the download itself fails', async () => {
	const { zotero, ioUtils, pathUtils } = makeStubs();
	zotero.Sync.Storage.Local.getEnabledForLibrary = () => true;
	zotero.Sync.Runner = { downloadFile: async () => { throw new Error('nope'); } };
	let uploadCalled = false;
	const RemoteIndexer = { _uploadAttachment: async () => { uploadCalled = true; return {}; } };
	const plugin = loadPlugin(zotero, ioUtils, pathUtils, { RemoteIndexer });

	const attachmentItem = { libraryID: 1, key: 'ATT1', fileExists: async () => false };
	const result = await plugin.retryDownloadFailedAttachment(attachmentItem, null, 1);

	assert.strictEqual(result.fixed, false);
	assert.strictEqual(result.stillMissing, true);
	assert.strictEqual(uploadCalled, false);
});

test('retryDownloadFailedAttachment downloads then uploads to the backend, returning fixed:true on success', async () => {
	const { zotero, ioUtils, pathUtils } = makeStubs();
	zotero.Sync.Storage.Local.getEnabledForLibrary = () => true;
	zotero.Sync.Runner = { downloadFile: async () => {} };
	zotero.Libraries.get = () => ({ libraryType: 'user' });
	const uploadCalls = [];
	const RemoteIndexer = {
		_uploadAttachment: async (opts) => { uploadCalls.push(opts); return { rateLimitMeters: null }; },
	};
	const plugin = loadPlugin(zotero, ioUtils, pathUtils, { RemoteIndexer });
	plugin.getBackendLibraryId = () => 'u1';
	plugin.getAuthHeaders = () => ({});
	plugin.getCurrentZoteroUserId = () => 1;
	plugin.backendURL = 'http://backend';

	const attachmentItem = {
		libraryID: 1, key: 'ATT1', version: 5, attachmentContentType: 'application/pdf',
		fileExists: async () => true,
	};
	const result = await plugin.retryDownloadFailedAttachment(attachmentItem, null, 1);

	assert.strictEqual(result.fixed, true);
	assert.strictEqual(uploadCalls.length, 1);
	assert.strictEqual(uploadCalls[0].att.attachment_key, 'ATT1');
	assert.strictEqual(uploadCalls[0].libraryId, 'u1');
});

test('retryDownloadFailedAttachment treats a parse-error upload result as not fixed, with a descriptive error', async () => {
	const { zotero, ioUtils, pathUtils } = makeStubs();
	zotero.Sync.Storage.Local.getEnabledForLibrary = () => true;
	zotero.Sync.Runner = { downloadFile: async () => {} };
	zotero.Libraries.get = () => ({ libraryType: 'user' });
	const RemoteIndexer = { _uploadAttachment: async () => ({ parseError: true, errorDetail: 'binary junk' }) };
	const plugin = loadPlugin(zotero, ioUtils, pathUtils, { RemoteIndexer });
	plugin.getBackendLibraryId = () => 'u1';
	plugin.getAuthHeaders = () => ({});
	plugin.getCurrentZoteroUserId = () => 1;
	plugin.backendURL = 'http://backend';

	const attachmentItem = { libraryID: 1, key: 'ATT1', fileExists: async () => true };
	const result = await plugin.retryDownloadFailedAttachment(attachmentItem, null, 1);

	assert.strictEqual(result.fixed, false);
	assert.strictEqual(result.stillMissing, false);
	assert.strictEqual(result.error, 'binary junk');
});

test('_uploadDownloadFailedAttachment returns queued:true when the upload is deferred', async () => {
	const { zotero, ioUtils, pathUtils } = makeStubs();
	zotero.Libraries.get = () => ({ libraryType: 'user' });
	let capturedDefer;
	const RemoteIndexer = {
		_uploadAttachment: async (opts) => {
			capturedDefer = opts.defer;
			return { queued: true, eta: '2026-10-06T15:30:00Z', queueBlockReason: 'key_invalid' };
		},
	};
	const plugin = loadPlugin(zotero, ioUtils, pathUtils, { RemoteIndexer });
	plugin.getBackendLibraryId = () => 'u1';
	plugin.getAuthHeaders = () => ({});
	plugin.getCurrentZoteroUserId = () => 1;
	plugin.backendURL = 'http://backend';

	const result = await plugin._uploadDownloadFailedAttachment(
		{ key: 'A', attachmentContentType: 'application/pdf', version: 1 },
		{ key: 'I', version: 1 },
		1,
		{ defer: true },
	);

	assert.strictEqual(capturedDefer, true);
	assert.strictEqual(result.fixed, false);
	assert.strictEqual(result.queued, true);
	assert.strictEqual(result.eta, '2026-10-06T15:30:00Z');
	assert.strictEqual(result.queueBlockReason, 'key_invalid');
});

test('retryTimeoutSkippedAttachment returns queued:true with the server-reported queueBlockReason when deferred', async () => {
	const { zotero, ioUtils, pathUtils } = makeStubs();
	zotero.Libraries.get = () => ({ libraryType: 'user' });
	const RemoteIndexer = {
		_uploadAttachment: async () => ({ queued: true, eta: '2026-10-06T16:00:00Z', queueBlockReason: 'paused' }),
	};
	const plugin = loadPlugin(zotero, ioUtils, pathUtils, { RemoteIndexer });
	plugin.getBackendLibraryId = () => 'u1';
	plugin.getAuthHeaders = () => ({});
	plugin.getCurrentZoteroUserId = () => 1;
	plugin.backendURL = 'http://backend';

	const result = await plugin.retryTimeoutSkippedAttachment(
		{ key: 'A', attachmentContentType: 'application/pdf', version: 1 },
		{ key: 'I', version: 1 },
		1,
		{ defer: true },
	);

	assert.strictEqual(result.fixed, false);
	assert.strictEqual(result.stillTimedOut, false);
	assert.strictEqual(result.queued, true);
	assert.strictEqual(result.eta, '2026-10-06T16:00:00Z');
	assert.strictEqual(result.queueBlockReason, 'paused');
});

test('retryEmptyTextSkippedAttachment returns queued:true with the server-reported queueBlockReason when deferred', async () => {
	const { zotero, ioUtils, pathUtils } = makeStubs();
	zotero.Libraries.get = () => ({ libraryType: 'user' });
	const RemoteIndexer = {
		_uploadAttachment: async () => ({ queued: true, eta: '2026-10-06T16:00:00Z', queueBlockReason: 'key_invalid' }),
	};
	const plugin = loadPlugin(zotero, ioUtils, pathUtils, { RemoteIndexer });
	plugin.getBackendLibraryId = () => 'u1';
	plugin.getAuthHeaders = () => ({});
	plugin.getCurrentZoteroUserId = () => 1;
	plugin.backendURL = 'http://backend';

	const result = await plugin.retryEmptyTextSkippedAttachment(
		{ key: 'A', attachmentContentType: 'application/pdf', version: 1 },
		{ key: 'I', version: 1 },
		1,
		{ defer: true },
	);

	assert.strictEqual(result.fixed, false);
	assert.strictEqual(result.stillEmpty, false);
	assert.strictEqual(result.queued, true);
	assert.strictEqual(result.eta, '2026-10-06T16:00:00Z');
	assert.strictEqual(result.queueBlockReason, 'key_invalid');
});

test('processQueuedAttachmentNow calls RemoteIndexer._processQueuedNow and maps success to fixed:true', async () => {
	const { zotero, ioUtils, pathUtils } = makeStubs();
	zotero.Libraries.get = () => ({ libraryType: 'user' });
	let capturedOpts;
	const RemoteIndexer = { _processQueuedNow: async (opts) => { capturedOpts = opts; return {}; } };
	const plugin = loadPlugin(zotero, ioUtils, pathUtils, { RemoteIndexer });
	plugin.getBackendLibraryId = () => 'u1';
	plugin.getAuthHeaders = () => ({});
	plugin.backendURL = 'http://backend';

	const result = await plugin.processQueuedAttachmentNow(
		{ key: 'A', attachmentContentType: 'application/pdf', version: 3 },
		{ key: 'I', version: 5 },
		1,
	);

	assert.strictEqual(result.fixed, true);
	assert.strictEqual(capturedOpts.attachmentKey, 'A');
	assert.strictEqual(capturedOpts.libraryId, 'u1');
	assert.strictEqual(capturedOpts.backendURL, 'http://backend');
	// The attachment's CURRENT version must be sent, not whatever was cached
	// when it was originally deferred — see processQueuedAttachmentNow's
	// doc comment for why a stale version resurfaces the row as download-failed.
	assert.strictEqual(capturedOpts.itemVersion, 5);
	assert.strictEqual(capturedOpts.attachmentVersion, 3);
});

test('processQueuedAttachmentNow maps a skippedTimeout result to fixed:false with a descriptive error', async () => {
	const { zotero, ioUtils, pathUtils } = makeStubs();
	zotero.Libraries.get = () => ({ libraryType: 'user' });
	const RemoteIndexer = { _processQueuedNow: async () => ({ skippedTimeout: true, errorDetail: null }) };
	const plugin = loadPlugin(zotero, ioUtils, pathUtils, { RemoteIndexer });
	plugin.getBackendLibraryId = () => 'u1';
	plugin.getAuthHeaders = () => ({});
	plugin.backendURL = 'http://backend';

	const result = await plugin.processQueuedAttachmentNow(
		{ key: 'A', attachmentContentType: 'application/pdf', version: 1 },
		{ key: 'I', version: 1 },
		1,
	);

	assert.strictEqual(result.fixed, false);
	assert.strictEqual(result.error, 'Text extraction timed out');
});

test('getQueuedStatusMap returns only attachments the backend reports as queued', async () => {
	const { zotero, ioUtils, pathUtils } = makeStubs();
	const RemoteIndexer = {
		_checkIndexed: async () => ([
			{ item_key: 'I1', attachment_key: 'A1', needs_indexing: false, reason: 'queued', eta: '2026-10-06T15:30:00Z', queue_block_reason: null },
			{ item_key: 'I2', attachment_key: 'A2', needs_indexing: true, reason: 'not_indexed' },
		]),
	};
	const plugin = loadPlugin(zotero, ioUtils, pathUtils, { RemoteIndexer });
	plugin.getBackendLibraryId = () => 'u1';
	plugin.getAuthHeaders = () => ({});
	plugin.backendURL = 'http://backend';

	const items = [
		{ parentItem: { key: 'I1', version: 1 }, attachmentItem: { key: 'A1', version: 1, attachmentContentType: 'application/pdf' } },
		{ parentItem: { key: 'I2', version: 1 }, attachmentItem: { key: 'A2', version: 1, attachmentContentType: 'application/pdf' } },
	];
	const map = await plugin.getQueuedStatusMap(1, items);
	assert.strictEqual(map.size, 1);
	// Spread into a plain object first: the value is an object literal from the
	// vm context's separate realm, and assert.deepStrictEqual treats
	// same-shape-but-cross-realm objects as unequal ("not reference-equal").
	assert.deepStrictEqual({ ...map.get('A1') }, { eta: '2026-10-06T15:30:00Z', queueBlockReason: null });
	assert.strictEqual(map.has('A2'), false);
});

test('getQueuedStatusMap excludes check_failed entries (an unreachable batch is not the same as queued)', async () => {
	const { zotero, ioUtils, pathUtils } = makeStubs();
	const RemoteIndexer = {
		_checkIndexed: async () => ([
			{ item_key: 'I1', attachment_key: 'A1', needs_indexing: false, reason: 'queued', eta: '2026-10-06T15:30:00Z', queue_block_reason: null },
			{ item_key: 'I3', attachment_key: 'A3', needs_indexing: true, reason: 'check_failed' },
		]),
	};
	const plugin = loadPlugin(zotero, ioUtils, pathUtils, { RemoteIndexer });
	plugin.getBackendLibraryId = () => 'u1';
	plugin.getAuthHeaders = () => ({});
	plugin.backendURL = 'http://backend';

	const items = [
		{ parentItem: { key: 'I1', version: 1 }, attachmentItem: { key: 'A1', version: 1, attachmentContentType: 'application/pdf' } },
		{ parentItem: { key: 'I3', version: 1 }, attachmentItem: { key: 'A3', version: 1, attachmentContentType: 'application/pdf' } },
	];
	const map = await plugin.getQueuedStatusMap(1, items);
	assert.strictEqual(map.size, 1);
	assert.strictEqual(map.has('A1'), true);
	assert.strictEqual(map.has('A3'), false);
});

test('getQueuedStatusMap returns an empty map instead of throwing when _checkIndexed fails', async () => {
	const { zotero, ioUtils, pathUtils } = makeStubs();
	const RemoteIndexer = { _checkIndexed: async () => { throw new Error('network down'); } };
	const plugin = loadPlugin(zotero, ioUtils, pathUtils, { RemoteIndexer });
	plugin.getBackendLibraryId = () => 'u1';
	plugin.getAuthHeaders = () => ({});
	plugin.backendURL = 'http://backend';
	plugin.log = () => {};

	const items = [
		{ parentItem: { key: 'I1', version: 1 }, attachmentItem: { key: 'A1', version: 1, attachmentContentType: 'application/pdf' } },
	];
	const map = await plugin.getQueuedStatusMap(1, items);
	assert.strictEqual(map.size, 0);
});

test('getQueuedStatusMap returns an empty map for an empty item list without calling the backend', async () => {
	const { zotero, ioUtils, pathUtils } = makeStubs();
	let called = false;
	const RemoteIndexer = { _checkIndexed: async () => { called = true; return []; } };
	const plugin = loadPlugin(zotero, ioUtils, pathUtils, { RemoteIndexer });
	plugin.getBackendLibraryId = () => 'u1';
	plugin.getAuthHeaders = () => ({});
	plugin.backendURL = 'http://backend';

	const map = await plugin.getQueuedStatusMap(1, []);
	assert.strictEqual(map.size, 0);
	assert.strictEqual(called, false);
});

test('getQueuedStatusMap forwards check-indexed batch progress to the onProgress callback', async () => {
	const { zotero, ioUtils, pathUtils } = makeStubs();
	const RemoteIndexer = {
		_checkIndexed: async (libraryId, attachments, backendURL, getAuthHeaders, log, signal, onProgress) => {
			onProgress({ current: 1, total: 2, percentage: 50, message: 'Checking attachments' });
			onProgress({ current: 2, total: 2, percentage: 100, message: 'Checking attachments' });
			return [];
		},
	};
	const plugin = loadPlugin(zotero, ioUtils, pathUtils, { RemoteIndexer });
	plugin.getBackendLibraryId = () => 'u1';
	plugin.getAuthHeaders = () => ({});
	plugin.backendURL = 'http://backend';

	const items = [
		{ parentItem: { key: 'I1', version: 1 }, attachmentItem: { key: 'A1', version: 1, attachmentContentType: 'application/pdf' } },
		{ parentItem: { key: 'I2', version: 1 }, attachmentItem: { key: 'A2', version: 1, attachmentContentType: 'application/pdf' } },
	];
	/** @type {Array<[number, number]>} */
	const calls = [];
	await plugin.getQueuedStatusMap(1, items, (checked, total) => calls.push([checked, total]));
	assert.deepStrictEqual(calls, [[1, 2], [2, 2]]);
});

test('getBackendLibraryId returns "u{userId}" for the personal library', () => {
	const zotero = {
		Libraries: { userLibraryID: 1 },
		Users: { getCurrentUserID: () => 12345 },
		Groups: { getByLibraryID: () => null },
	};
	const plugin = loadPlugin(zotero, {}, {});

	assert.strictEqual(plugin.getBackendLibraryId(1), 'u12345');
});

test('getBackendLibraryId returns the numeric group id for a group library', () => {
	const zotero = {
		Libraries: { userLibraryID: 1 },
		Users: { getCurrentUserID: () => 12345 },
		Groups: { getByLibraryID: (/** @type {number} */ id) => (id === 7 ? { id: 999 } : null) },
	};
	const plugin = loadPlugin(zotero, {}, {});

	assert.strictEqual(plugin.getBackendLibraryId(7), '999');
});

test('getBackendLibraryId falls back to the raw libraryID when unsynced and not a group', () => {
	const zotero = {
		Libraries: { userLibraryID: 1 },
		Users: { getCurrentUserID: () => null },
		Groups: { getByLibraryID: () => null },
	};
	const plugin = loadPlugin(zotero, {}, {});

	assert.strictEqual(plugin.getBackendLibraryId(1), '1');
});

test('the item-delete notifier maps the internal libraryID to the backend library_id in the DELETE URL', () => {
	/** @type {string[]} */
	const deletedUrls = [];
	/** @type {any} */
	let capturedObserver;
	const zotero = {
		Libraries: { userLibraryID: 1 },
		Users: { getCurrentUserID: () => 12345 },
		Groups: { getByLibraryID: (/** @type {number} */ id) => (id === 7 ? { id: 999 } : null) },
		Notifier: {
			registerObserver: (/** @type {any} */ observer) => { capturedObserver = observer; return 'nid'; },
			unregisterObserver: () => {},
		},
		Prefs: { get: () => null },
	};
	const fetchStub = (/** @type {string} */ url) => { deletedUrls.push(url); return Promise.resolve({ ok: true }); };
	// plugin.init() logs via this.log() -> console.log(), and the file's own
	// console-shim IIFE (top of zotero-rag.js) rewires console.log to route
	// through Services.console.logStringMessage — stub Services so that
	// doesn't throw (same pattern as plugin/test/fix-unavailable.test.js).
	const servicesStub = { console: { logStringMessage: () => {}, logMessage: () => {} } };
	// init() now also registers the metadata dispatcher and starts the queue's
	// heartbeat — stub those no-ops since this test only exercises the delete path.
	const taskQueueStub = { start: () => {}, registerDispatcher: () => {} };
	const plugin = loadPlugin(zotero, {}, {}, { fetch: fetchStub, Services: servicesStub, TaskQueue: taskQueueStub });
	plugin.init({ id: 'x', version: '1', rootURI: 'chrome://x/' });

	capturedObserver.notify('delete', 'item', [1], { 1: { libraryID: 1, key: 'ITEM1' } });
	capturedObserver.notify('delete', 'item', [2], { 2: { libraryID: 7, key: 'ITEM2' } });

	assert.strictEqual(deletedUrls[0], 'http://localhost:8119/api/libraries/u12345/items/ITEM1/chunks');
	assert.strictEqual(deletedUrls[1], 'http://localhost:8119/api/libraries/999/items/ITEM2/chunks');
});

test('_extractAuthors returns "First Last" for authors and editors, skipping other creator types', () => {
	const zotero = {
		Libraries: { userLibraryID: 1 },
		CreatorTypes: { getID: (/** @type {string} */ name) => (/** @type {Record<string, number>} */ ({ author: 1, editor: 2, contributor: 3 }))[name] },
	};
	const plugin = loadPlugin(zotero, {}, {});
	const item = {
		getCreators: () => [
			{ creatorTypeID: 1, firstName: 'Jane', lastName: 'Doe' },
			{ creatorTypeID: 3, firstName: 'Ignored', lastName: 'Contributor' },
			{ creatorTypeID: 2, firstName: '', lastName: 'Smith' },
		],
	};

	assert.deepStrictEqual(plugin._extractAuthors(item), ['Jane Doe', 'Smith']);
});

test('_extractYear extracts a 4-digit year from the date field', () => {
	const plugin = loadPlugin({ Libraries: { userLibraryID: 1 } }, {}, {});
	const item = { getField: (/** @type {string} */ f) => (f === 'date' ? 'March 3, 2021' : '') };

	assert.strictEqual(plugin._extractYear(item), 2021);
});

test('_extractYear returns null when there is no parseable year', () => {
	const plugin = loadPlugin({ Libraries: { userLibraryID: 1 } }, {}, {});
	const item = { getField: () => '' };

	assert.strictEqual(plugin._extractYear(item), null);
});

test('_extractTags maps Zotero tag objects to a plain string array, dropping empty tags', () => {
	const plugin = loadPlugin({ Libraries: { userLibraryID: 1 } }, {}, {});
	const item = { getTags: () => [{ tag: 'Law', type: 0 }, { tag: 'Automatic', type: 1 }, { tag: '' }] };

	assert.deepStrictEqual(plugin._extractTags(item), ['Law', 'Automatic']);
});

test('the item-modify notifier enqueues a metadata task for top-level regular items', () => {
	/** @type {any[]} */
	const enqueued = [];
	/** @type {any} */
	let capturedObserver;
	const fakeItem = {
		key: 'ITEM1', libraryID: 1, version: 7, dateModified: '2026-01-01T00:00:00Z',
		itemType: 'journalArticle',
		isRegularItem: () => true,
		getField: (/** @type {string} */ f) => (f === 'title' ? 'A Title' : ''),
		getCreators: () => [],
		getTags: () => [{ tag: 'Law' }],
	};
	const zotero = {
		Libraries: { userLibraryID: 1 },
		Users: { getCurrentUserID: () => 12345 },
		Groups: { getByLibraryID: () => null },
		Items: { get: (/** @type {number} */ id) => (id === 42 ? fakeItem : null) },
		Notifier: {
			registerObserver: (/** @type {any} */ observer) => { capturedObserver = observer; return 'nid'; },
			unregisterObserver: () => {},
		},
		Prefs: { get: () => null },
	};
	const taskQueueStub = {
		enqueue: (/** @type {any[]} */ ...args) => enqueued.push(args),
		start: () => {},
		registerDispatcher: () => {},
	};
	// plugin.init() logs via this.log() -> console.log(), routed through
	// Services.console.logStringMessage — stub Services so that doesn't throw
	// (same pattern as the item-delete notifier test above).
	const servicesStub = { console: { logStringMessage: () => {}, logMessage: () => {} } };
	const plugin = loadPlugin(zotero, {}, {}, { TaskQueue: taskQueueStub, Services: servicesStub });
	plugin.init({ id: 'x', version: '1', rootURI: 'chrome://x/' });

	capturedObserver.notify('modify', 'item', [42], {});

	assert.strictEqual(enqueued.length, 1);
	const [type, key, payload, debounceMs] = enqueued[0];
	assert.strictEqual(type, 'metadata');
	assert.strictEqual(key, 'u12345:ITEM1');
	assert.strictEqual(payload.title, 'A Title');
	assert.deepStrictEqual(payload.tags, ['Law']);
	assert.strictEqual(payload.item_version, 7);
	assert.strictEqual(debounceMs, 4000);
});

test('the item-modify notifier ignores non-regular items (attachments, notes)', () => {
	/** @type {any[]} */
	const enqueued = [];
	/** @type {any} */
	let capturedObserver;
	const fakeItem = { key: 'ATT1', libraryID: 1, isRegularItem: () => false };
	const zotero = {
		Libraries: { userLibraryID: 1 },
		Items: { get: () => fakeItem },
		Notifier: {
			registerObserver: (/** @type {any} */ observer) => { capturedObserver = observer; return 'nid'; },
			unregisterObserver: () => {},
		},
		Prefs: { get: () => null },
	};
	const taskQueueStub = { enqueue: (/** @type {any[]} */ ...args) => enqueued.push(args), start: () => {}, registerDispatcher: () => {} };
	const servicesStub = { console: { logStringMessage: () => {}, logMessage: () => {} } };
	const plugin = loadPlugin(zotero, {}, {}, { TaskQueue: taskQueueStub, Services: servicesStub });
	plugin.init({ id: 'x', version: '1', rootURI: 'chrome://x/' });

	capturedObserver.notify('modify', 'item', [1], {});

	assert.strictEqual(enqueued.length, 0);
});

test('the item-modify notifier isolates per-item failures: one throwing item does not block the rest of the batch', () => {
	/** @type {any[]} */
	const enqueued = [];
	/** @type {any} */
	let capturedObserver;
	const goodItem = {
		key: 'ITEM2', libraryID: 1, version: 3, dateModified: '2026-01-02T00:00:00Z',
		itemType: 'book',
		isRegularItem: () => true,
		getField: (/** @type {string} */ f) => (f === 'title' ? 'Good Title' : ''),
		getCreators: () => [],
		getTags: () => [],
	};
	const zotero = {
		Libraries: { userLibraryID: 1 },
		Users: { getCurrentUserID: () => 12345 },
		Groups: { getByLibraryID: () => null },
		Items: {
			get: (/** @type {number} */ id) => {
				if (id === 1) throw new Error('simulated failure reading item 1');
				if (id === 2) return goodItem;
				return null;
			},
		},
		Notifier: {
			registerObserver: (/** @type {any} */ observer) => { capturedObserver = observer; return 'nid'; },
			unregisterObserver: () => {},
		},
		Prefs: { get: () => null },
	};
	const taskQueueStub = {
		enqueue: (/** @type {any[]} */ ...args) => enqueued.push(args),
		start: () => {},
		registerDispatcher: () => {},
	};
	const servicesStub = { console: { logStringMessage: () => {}, logMessage: () => {} } };
	// The per-item catch block logs via console.warn(), which the file's own
	// console-shim IIFE routes through Cc/Ci (nsIScriptError) rather than
	// Services.console.logStringMessage — stub those too (same pattern as
	// plugin/test/fix-unavailable.test.js).
	const ccStub = { '@mozilla.org/scripterror;1': { createInstance: () => ({ init: () => {} }) } };
	const ciStub = { nsIScriptError: {} };
	const plugin = loadPlugin(zotero, {}, {}, { TaskQueue: taskQueueStub, Services: servicesStub, Cc: ccStub, Ci: ciStub });
	plugin.init({ id: 'x', version: '1', rootURI: 'chrome://x/' });

	// id 1 throws when Zotero.Items.get() is called; id 2 is a normal valid item.
	// The failure on id 1 must not prevent id 2 from being enqueued.
	capturedObserver.notify('modify', 'item', [1, 2], {});

	assert.strictEqual(enqueued.length, 1);
	const [type, key, payload] = enqueued[0];
	assert.strictEqual(type, 'metadata');
	assert.strictEqual(key, 'u12345:ITEM2');
	assert.strictEqual(payload.title, 'Good Title');
});

test('the metadata dispatcher POSTs one request per library_id and reports succeeded keys', async () => {
	/** @type {Array<{url: string, init: any}>} */
	const fetchCalls = [];
	const fetchStub = async (/** @type {string} */ url, /** @type {any} */ init) => {
		fetchCalls.push({ url, init });
		return { ok: true, status: 200, json: async () => ({ updated_items: 1, updated_chunks: 1 }) };
	};
	/** @type {any} */
	let registeredDispatcher;
	const taskQueueStub = {
		start: () => {},
		registerDispatcher: (/** @type {string} */ type, /** @type {any} */ fn) => { if (type === 'metadata') registeredDispatcher = fn; },
	};
	const zotero = {
		Libraries: { userLibraryID: 1 },
		Notifier: { registerObserver: () => 'nid', unregisterObserver: () => {} },
		Prefs: { get: () => null },
	};
	// init() logs a "toolkit not loaded" warning via console.log(), which the
	// file's own console-shim IIFE routes through Services.console.logStringMessage
	// — stub Services so that doesn't throw (same pattern as other tests above).
	const servicesStub = { console: { logStringMessage: () => {}, logMessage: () => {} } };
	const plugin = loadPlugin(zotero, {}, {}, { TaskQueue: taskQueueStub, fetch: fetchStub, Services: servicesStub });
	plugin.init({ id: 'x', version: '1', rootURI: 'chrome://x/' });

	assert.strictEqual(typeof registeredDispatcher, 'function');

	const result = await registeredDispatcher([
		{ type: 'metadata', key: 'u123:ITEM1', payload: { item_key: 'ITEM1', title: 'A' } },
		{ type: 'metadata', key: 'u123:ITEM2', payload: { item_key: 'ITEM2', title: 'B' } },
		{ type: 'metadata', key: 'u456:ITEM3', payload: { item_key: 'ITEM3', title: 'C' } },
	]);

	assert.strictEqual(fetchCalls.length, 2); // one request per distinct library_id
	const bodies = fetchCalls.map(c => JSON.parse(c.init.body));
	const u123Body = bodies.find(b => b.library_id === 'u123');
	assert.strictEqual(u123Body.items.length, 2);
	assert.deepStrictEqual([...result.succeededKeys].sort(), ['u123:ITEM1', 'u123:ITEM2', 'u456:ITEM3'].sort());
});

test('the metadata dispatcher reports failed:true (without throwing) when the backend returns a non-2xx response', async () => {
	const fetchStub = async () => ({ ok: false, status: 500 });
	/** @type {any} */
	let registeredDispatcher;
	const taskQueueStub = { start: () => {}, registerDispatcher: (/** @type {string} */ _type, /** @type {any} */ fn) => { registeredDispatcher = fn; } };
	const zotero = {
		Libraries: { userLibraryID: 1 },
		Notifier: { registerObserver: () => 'nid', unregisterObserver: () => {} },
		Prefs: { get: () => null },
	};
	const servicesStub = { console: { logStringMessage: () => {}, logMessage: () => {} } };
	// The per-library catch block logs via console.warn(), which the file's own
	// console-shim IIFE routes through Cc/Ci (nsIScriptError) rather than
	// Services.console.logStringMessage — stub those too (same pattern as
	// the "isolates per-item failures" test above).
	const ccStub = { '@mozilla.org/scripterror;1': { createInstance: () => ({ init: () => {} }) } };
	const ciStub = { nsIScriptError: {} };
	const plugin = loadPlugin(zotero, {}, {}, { TaskQueue: taskQueueStub, fetch: fetchStub, Services: servicesStub, Cc: ccStub, Ci: ciStub });
	plugin.init({ id: 'x', version: '1', rootURI: 'chrome://x/' });

	// A per-library HTTP failure must NOT reject the dispatcher promise — doing
	// so would prevent TaskQueue from ever seeing succeededKeys for OTHER
	// libraries dispatched in the same batch (see the mixed-library test below).
	// Instead it resolves with an empty succeededKeys and failed: true, which
	// TaskQueue's _dispatchNext() treats as "apply backoff, but still trust
	// succeededKeys for what to keep vs. re-queue."
	const result = await registeredDispatcher([{ type: 'metadata', key: 'u1:ITEM1', payload: { item_key: 'ITEM1' } }]);
	assert.strictEqual(result.failed, true);
	assert.strictEqual(result.succeededKeys.size, 0);
});

test('the metadata dispatcher preserves partial success: a failing library does not discard another library\'s succeeded keys', async () => {
	const fetchStub = async (/** @type {string} */ _url, /** @type {any} */ init) => {
		const body = JSON.parse(init.body);
		if (body.library_id === 'u1') return { ok: true, status: 200, json: async () => ({ updated_items: body.items.length }) };
		return { ok: false, status: 500 };
	};
	/** @type {any} */
	let registeredDispatcher;
	const taskQueueStub = { start: () => {}, registerDispatcher: (/** @type {string} */ _type, /** @type {any} */ fn) => { registeredDispatcher = fn; } };
	const zotero = {
		Libraries: { userLibraryID: 1 },
		Notifier: { registerObserver: () => 'nid', unregisterObserver: () => {} },
		Prefs: { get: () => null },
	};
	const servicesStub = { console: { logStringMessage: () => {}, logMessage: () => {} } };
	const ccStub = { '@mozilla.org/scripterror;1': { createInstance: () => ({ init: () => {} }) } };
	const ciStub = { nsIScriptError: {} };
	const plugin = loadPlugin(zotero, {}, {}, { TaskQueue: taskQueueStub, fetch: fetchStub, Services: servicesStub, Cc: ccStub, Ci: ciStub });
	plugin.init({ id: 'x', version: '1', rootURI: 'chrome://x/' });

	const result = await registeredDispatcher([
		{ type: 'metadata', key: 'u1:ITEM1', payload: { item_key: 'ITEM1' } },
		{ type: 'metadata', key: 'u2:ITEM2', payload: { item_key: 'ITEM2' } },
	]);

	assert.strictEqual(result.failed, true);
	assert.deepStrictEqual([...result.succeededKeys], ['u1:ITEM1']);
});

test('submitQuery includes conversation_history in the payload when provided', async () => {
	/** @type {any} */
	let capturedBody = null;
	const fetchStub = async (/** @type {string} */ _url, /** @type {any} */ opts) => {
		capturedBody = JSON.parse(opts.body);
		return { ok: true, json: async () => ({ answer: 'ok' }) };
	};
	const plugin = loadPlugin({ Libraries: { userLibraryID: 1 }, Prefs: { get: () => undefined } }, {}, {}, { fetch: fetchStub });
	plugin.backendURL = 'http://localhost:8119';

	const history = [{ question: 'Q0', answer: 'A0', agents_used: ['rag'], source_refs: ['c1'], query_plan: null }];
	await plugin.submitQuery('Follow-up', ['1'], { conversationHistory: history });

	assert.deepStrictEqual(capturedBody.conversation_history, history);
});

test('submitQuery includes force_fresh_retrieval only when true', async () => {
	/** @type {any} */
	let capturedBody = null;
	const fetchStub = async (/** @type {string} */ _url, /** @type {any} */ opts) => {
		capturedBody = JSON.parse(opts.body);
		return { ok: true, json: async () => ({ answer: 'ok' }) };
	};
	const plugin = loadPlugin({ Libraries: { userLibraryID: 1 }, Prefs: { get: () => undefined } }, {}, {}, { fetch: fetchStub });
	plugin.backendURL = 'http://localhost:8119';

	await plugin.submitQuery('Q', ['1'], {});
	assert.strictEqual(capturedBody.force_fresh_retrieval, undefined);

	await plugin.submitQuery('Q', ['1'], { forceFreshRetrieval: true });
	assert.strictEqual(capturedBody.force_fresh_retrieval, true);
});

test('submitQuery sends rerank_pool_size from Preferences only when set and re-ranking is on', async () => {
	/** @type {any} */
	let capturedBody = null;
	const fetchStub = async (/** @type {string} */ _url, /** @type {any} */ opts) => {
		capturedBody = JSON.parse(opts.body);
		return { ok: true, json: async () => ({ answer: 'ok' }) };
	};
	/** @type {Record<string, any>} */
	const stored = {};
	const zotero = { Libraries: { userLibraryID: 1 }, Prefs: { get: (/** @type {string} */ key) => stored[key] } };
	const plugin = loadPlugin(zotero, {}, {}, { fetch: fetchStub });
	plugin.backendURL = 'http://localhost:8119';

	await plugin.submitQuery('Q', ['1'], {});
	assert.strictEqual(capturedBody.rerank_pool_size, undefined);

	stored['extensions.zotero-rag.rerankPoolSize'] = 300;
	await plugin.submitQuery('Q', ['1'], {});
	assert.strictEqual(capturedBody.rerank_pool_size, 300);

	await plugin.submitQuery('Q', ['1'], { enableReranking: false });
	assert.strictEqual(capturedBody.rerank_pool_size, undefined);

	stored['extensions.zotero-rag.rerankPoolSize'] = 'abc';
	await plugin.submitQuery('Q', ['1'], {});
	assert.strictEqual(capturedBody.rerank_pool_size, undefined);
});

test('getIndexSnapshotsEnabled fetches and caches the value, defaulting to false on error', async () => {
	const { zotero, ioUtils, pathUtils } = makeStubs();
	let fetchCalls = 0;
	const fetchStub = async () => {
		fetchCalls++;
		return { ok: true, json: async () => ({ index_snapshots: true }) };
	};
	const plugin = loadPlugin(zotero, ioUtils, pathUtils, { fetch: fetchStub });
	plugin.getAuthHeaders = () => ({});
	plugin.backendURL = 'http://backend';

	const first = await plugin.getIndexSnapshotsEnabled();
	const second = await plugin.getIndexSnapshotsEnabled();

	assert.strictEqual(first, true);
	assert.strictEqual(second, true);
	assert.strictEqual(fetchCalls, 1); // cached, no second network call
});

test('getIndexSnapshotsEnabled defaults to false (exclude) when the fetch fails', async () => {
	const { zotero, ioUtils, pathUtils } = makeStubs();
	const fetchStub = async () => { throw new Error('network down'); };
	const plugin = loadPlugin(zotero, ioUtils, pathUtils, { fetch: fetchStub });
	plugin.getAuthHeaders = () => ({});
	plugin.backendURL = 'http://backend';
	plugin.log = () => {};

	const enabled = await plugin.getIndexSnapshotsEnabled();

	assert.strictEqual(enabled, false);
});

test('getIndexSnapshotsEnabled defaults to false when the backend returns a non-ok response', async () => {
	const { zotero, ioUtils, pathUtils } = makeStubs();
	const fetchStub = async () => ({ ok: false, status: 500 });
	const plugin = loadPlugin(zotero, ioUtils, pathUtils, { fetch: fetchStub });
	plugin.getAuthHeaders = () => ({});
	plugin.backendURL = 'http://backend';

	const enabled = await plugin.getIndexSnapshotsEnabled();

	assert.strictEqual(enabled, false);
});

test('getDiversityTuningPayload returns hardcoded defaults when no prefs are set', () => {
	const zotero = { Libraries: { userLibraryID: 1 }, Prefs: { get: () => undefined } };
	const plugin = loadPlugin(zotero, {}, {});

	const payload = plugin.getDiversityTuningPayload();
	assert.strictEqual(payload.diversity_floor, 3);
	assert.strictEqual(payload.diversity_escalation_factor, 3);
	assert.strictEqual(payload.diversity_escalation_max_top_k, 30);
	assert.strictEqual(payload.max_chunks_per_document, 4);
	assert.strictEqual(payload.low_diversity_available_floor, 3);
});

test('getDiversityTuningPayload reflects stored pref overrides', () => {
	const stored = {
		'extensions.zotero-rag.diversityFloor': '5',
		'extensions.zotero-rag.maxChunksPerDocument': '2',
	};
	const zotero = { Libraries: { userLibraryID: 1 }, Prefs: { get: (/** @type {string} */ key) => stored[key] } };
	const plugin = loadPlugin(zotero, {}, {});

	const payload = plugin.getDiversityTuningPayload();
	assert.strictEqual(payload.diversity_floor, 5);
	assert.strictEqual(payload.max_chunks_per_document, 2);
	// Untouched fields still fall back to their defaults
	assert.strictEqual(payload.diversity_escalation_factor, 3);
});

test('submitQuery includes the diversity tuning payload read from Prefs on every request', async () => {
	/** @type {any} */
	let capturedBody = null;
	const fetchStub = async (/** @type {string} */ _url, /** @type {any} */ opts) => {
		capturedBody = JSON.parse(opts.body);
		return { ok: true, json: async () => ({ answer: 'ok' }) };
	};
	const stored = { 'extensions.zotero-rag.lowDiversityAvailableFloor': '7' };
	const zotero = {
		Libraries: { userLibraryID: 1 },
		Prefs: { get: (/** @type {string} */ key) => stored[key] },
	};
	const plugin = loadPlugin(zotero, {}, {}, { fetch: fetchStub });
	plugin.backendURL = 'http://localhost:8119';

	await plugin.submitQuery('Q', ['1'], {});

	assert.strictEqual(capturedBody.low_diversity_available_floor, 7);
	assert.strictEqual(capturedBody.diversity_floor, 3);
});

test('formatTurnHTML renders question heading, answer, and bibliography without the outer wrapper', () => {
	const plugin = loadPlugin({ Libraries: { userLibraryID: 1 } }, {}, {});
	const result = {
		answer: 'The answer.',
		answer_format: 'text',
		sources: [],
	};
	const html = plugin.formatTurnHTML('A follow-up question?', result, new Map());
	assert.ok(html.includes('A follow-up question?'));
	assert.ok(html.includes('The answer.'));
	assert.ok(!html.includes('Generated:')); // metadata footer belongs to formatNoteHTML only
});

test('formatTurnHTML resolves an inline [S1] citation to a Zotero item and lists it in the bibliography', () => {
	const fakeItem = {
		key: 'ITEM1',
		getCreators: () => [{ lastName: 'Smith', firstName: 'Jane' }],
		getField: (/** @type {string} */ f) => (f === 'title' ? 'A Great Paper' : f === 'date' ? '2020' : ''),
		getAttachments: () => [], // no PDF attachment -> falls back to zotero://select/
	};
	const zotero = {
		Libraries: { userLibraryID: 1 },
		Items: {
			getByLibraryAndKey: (/** @type {number} */ libraryID, /** @type {string} */ key) =>
				(libraryID === 1 && key === 'ITEM1') ? fakeItem : null,
		},
	};
	const plugin = loadPlugin(zotero, {}, {});

	/** @type {SourceCitation} */
	const source = {
		item_id: 'ITEM1',
		library_id: 'u12345',
		title: 'A Great Paper (fallback title)',
		page_number: null,
		text_anchor: null,
		relevance_score: 0.9,
	};
	const result = {
		answer: 'This claim is supported by prior work [S1].',
		answer_format: 'text',
		sources: [source],
	};
	// buildLibraryMap() would produce exactly this shape for a 'u12345' user library.
	const libraryMap = new Map([['u12345', { name: 'My Library', type: 'user' }]]);

	const html = plugin.formatTurnHTML('Does prior work support this?', result, libraryMap);

	// The [S1] marker must be gone, replaced by a resolved citation link using the
	// real Zotero item's author/year (not the raw source.title fallback) — proves
	// replaceCitationsInText() actually looked up the item via getZoteroItem().
	assert.ok(!html.includes('[S1]'), 'raw [S1] marker should have been replaced');
	assert.ok(html.includes('>(Smith, 2020)</a>'), `expected a resolved "Smith, 2020" citation link, got: ${html}`);
	assert.ok(html.includes('zotero://select/library/items/ITEM1'), 'citation link should point at the resolved Zotero item');

	// The bibliography section (formatBibliographyHTML) must list the same item,
	// formatted as "Author (Year) \"Title\"" using the real item's metadata.
	assert.ok(html.includes('<strong>References</strong>'), 'bibliography header missing');
	assert.ok(html.includes('Smith (2020) &quot;A Great Paper&quot;'), `expected bibliography entry for the resolved item, got: ${html}`);
	assert.ok(!html.includes('A Great Paper (fallback title)'), 'bibliography should use the real item title, not the source fallback title');
});

test('replaceCitationsInText resolves a page-range citation like [S1:305-306] instead of leaving it unreplaced', () => {
	// Observed live: a weaker model cited a page range ("305-306") despite the
	// prompt asking for a single integer page. The citation regex only accepted
	// digits/dots after the colon, so the whole bracket failed to match and
	// "[S1:305-306]" leaked into the rendered answer verbatim.
	const fakeItem = {
		key: 'ITEM1',
		getCreators: () => [{ lastName: 'Watkins', firstName: 'Alexander' }],
		getField: (/** @type {string} */ f) => (f === 'title' ? 'Zotero for Personal Image Management' : f === 'date' ? '2013' : ''),
		getAttachments: () => [],
	};
	const zotero = {
		Libraries: { userLibraryID: 1 },
		Items: {
			getByLibraryAndKey: (/** @type {number} */ libraryID, /** @type {string} */ key) =>
				(libraryID === 1 && key === 'ITEM1') ? fakeItem : null,
		},
	};
	const plugin = loadPlugin(zotero, {}, {});

	/** @type {SourceCitation} */
	const source = { item_id: 'ITEM1', library_id: 'u12345', title: 'Zotero for Personal Image Management', page_number: null, text_anchor: null, relevance_score: 0.9 };
	const libraryMap = new Map([['u12345', { name: 'My Library', type: 'user' }]]);

	const html = plugin.replaceCitationsInText('Image citations are tricky [S1:305-306].', [source], libraryMap);

	assert.ok(!html.includes('[S1:305-306]'), `raw page-range citation should have been replaced, got: ${html}`);
	assert.ok(html.includes('Watkins, 2013'), `expected the resolved item's author/year in the citation, got: ${html}`);
	assert.ok(html.includes('305-306'), `expected the page range preserved in the citation display text, got: ${html}`);
	assert.ok(html.includes('zotero://select/library/items/ITEM1'), `citation link should point at the resolved Zotero item, got: ${html}`);
});

test('replaceCitationsInText resolves a citation with a literal "P" page placeholder like [S2:P] instead of leaving it unreplaced', () => {
	// Observed live: the synthesis prompt shows "[SN:P]" as its own notation
	// example ("P is a single integer"), and a weaker model occasionally
	// echoed the placeholder letter "P" itself instead of substituting a real
	// page number. The old regex required digits after the colon, so the
	// whole bracket failed to match and "[S2:P]" leaked into the rendered
	// answer verbatim, unlinked.
	const fakeItem = {
		key: 'ITEM2',
		getCreators: () => [{ lastName: 'Ivey', firstName: 'Jane' }],
		getField: (/** @type {string} */ f) => (f === 'title' ? 'Manuscript Matcher' : f === 'date' ? '2023' : ''),
		getAttachments: () => [],
	};
	const zotero = {
		Libraries: { userLibraryID: 1 },
		Items: {
			getByLibraryAndKey: (/** @type {number} */ libraryID, /** @type {string} */ key) =>
				(libraryID === 1 && key === 'ITEM2') ? fakeItem : null,
		},
	};
	const plugin = loadPlugin(zotero, {}, {});

	/** @type {SourceCitation} */
	const source = { item_id: 'ITEM2', library_id: 'u12345', title: 'Manuscript Matcher', page_number: null, text_anchor: null, relevance_score: 0.9 };
	const libraryMap = new Map([['u12345', { name: 'My Library', type: 'user' }]]);

	const html = plugin.replaceCitationsInText('EndNote has a matcher feature [S2:P].', [null, source], libraryMap);

	assert.ok(!html.includes('[S2:P]'), `raw placeholder-page citation should have been replaced, got: ${html}`);
	assert.ok(html.includes('Ivey, 2023'), `expected the resolved item's author/year in the citation, got: ${html}`);
	assert.ok(!html.includes('p. P'), `the literal "P" placeholder should not be rendered as a page label, got: ${html}`);
	assert.ok(html.includes('zotero://select/library/items/ITEM2'), `citation link should point at the resolved Zotero item, got: ${html}`);
});

test('formatTurnHTML lists only the sources actually cited inline, not every retrieved source', () => {
	const items = {
		ITEM1: {
			key: 'ITEM1',
			getCreators: () => [{ lastName: 'Cited', firstName: 'Anne' }],
			getField: (/** @type {string} */ f) => (f === 'title' ? 'The Cited Paper' : f === 'date' ? '2020' : ''),
			getAttachments: () => [],
		},
		ITEM2: {
			key: 'ITEM2',
			getCreators: () => [{ lastName: 'Uncited', firstName: 'Bob' }],
			getField: (/** @type {string} */ f) => (f === 'title' ? 'The Uncited Paper' : f === 'date' ? '2021' : ''),
			getAttachments: () => [],
		},
	};
	const zotero = {
		Libraries: { userLibraryID: 1 },
		Items: {
			getByLibraryAndKey: (/** @type {number} */ libraryID, /** @type {string} */ key) =>
				libraryID === 1 ? (items[key] || null) : null,
		},
	};
	const plugin = loadPlugin(zotero, {}, {});

	/** @type {SourceCitation} */
	const source1 = { item_id: 'ITEM1', library_id: 'u12345', title: 'The Cited Paper', page_number: null, text_anchor: null, relevance_score: 0.9 };
	/** @type {SourceCitation} */
	const source2 = { item_id: 'ITEM2', library_id: 'u12345', title: 'The Uncited Paper', page_number: null, text_anchor: null, relevance_score: 0.8 };
	const result = {
		// Retrieval returned two documents (source1, source2), but the model
		// only found source1 relevant enough to cite.
		answer: 'This claim is supported by prior work [S1].',
		answer_format: 'text',
		sources: [source1, source2],
	};
	const libraryMap = new Map([['u12345', { name: 'My Library', type: 'user' }]]);

	const html = plugin.formatTurnHTML('Does prior work support this?', result, libraryMap);

	assert.ok(html.includes('>(Cited, 2020)</a>'), `expected the cited source's inline link, got: ${html}`);
	assert.ok(html.includes('Cited (2020)'), `expected the cited source in the bibliography, got: ${html}`);
	assert.ok(!html.includes('Uncited'), `bibliography must not list a source that was never cited, got: ${html}`);
});

test('formatTurnHTML falls back to listing all retrieved sources when the answer has no [SN] citations at all', () => {
	const zotero = {
		Libraries: { userLibraryID: 1 },
		Items: { getByLibraryAndKey: () => null },
	};
	const plugin = loadPlugin(zotero, {}, {});
	/** @type {SourceCitation} */
	const source = { item_id: 'ITEM1', library_id: 'u12345', title: 'A Great Paper', page_number: null, text_anchor: null, relevance_score: 0.9 };
	const result = {
		answer: 'This answer has no inline citation markers at all.',
		answer_format: 'text',
		sources: [source],
	};
	const html = plugin.formatTurnHTML('A question?', result, new Map());
	assert.ok(html.includes('A Great Paper'), `expected the uncited-but-retrieved source to still appear when nothing was cited, got: ${html}`);
});

test('formatTurnHTML renders the clarification message (not the empty answer) when status is needs_clarification', () => {
	const plugin = loadPlugin({ Libraries: { userLibraryID: 1 } }, {}, {});
	const result = {
		status: 'needs_clarification',
		answer: '',
		clarification_message: 'Please narrow by year.',
		sources: [],
	};
	const html = plugin.formatTurnHTML('What has Luhmann written about?', result, new Map());
	assert.ok(html.includes('Please narrow by year.'), `expected clarification message in rendered HTML, got: ${html}`);
	// Must not silently render an empty answer paragraph with nothing in it.
	assert.ok(!/<p>\s*<\/p>/.test(html), `expected no empty answer paragraph, got: ${html}`);
});

test('formatNoteHTML joins multiple turns with a divider and appends a metadata footer built from the first turn', () => {
	const zotero = {
		Libraries: { userLibraryID: 1, get: () => ({ name: 'My Library' }) },
		Users: { getCurrentUserID: () => 12345, getCurrentUsername: () => 'tester' },
		Groups: { getAll: () => [] },
	};
	const plugin = loadPlugin(zotero, {}, {});
	plugin.version = '1.0.0';
	const turns = [
		{ question: 'Q1', result: { answer: 'A1', answer_format: 'text', sources: [], model_name: 'gpt', agents_used: ['rag'] } },
		{ question: 'Q2', result: { answer: 'A2', answer_format: 'text', sources: [], agents_used: ['continuation'] } },
	];
	const html = plugin.formatNoteHTML(turns, ['u12345']);

	assert.ok(html.includes('Q1') && html.includes('A1'));
	assert.ok(html.includes('Q2') && html.includes('A2'));
	assert.ok(html.includes('Model: gpt'), 'model comes from the first turn');
	assert.ok(html.includes('Agents: rag, continuation'), 'agents are the union across all turns');
	assert.ok(html.includes('Generated:'));
});

test('formatNoteHTML never embeds a debug trace — export is on-demand only', () => {
	const zotero = {
		Libraries: { userLibraryID: 1, get: () => ({ name: 'My Library' }) },
		Users: { getCurrentUserID: () => 12345, getCurrentUsername: () => 'tester' },
		Groups: { getAll: () => [] },
	};
	const plugin = loadPlugin(zotero, {}, {});
	plugin.version = '1.0.0';
	const turns = [{ question: 'Q', result: { answer: 'A', answer_format: 'text', sources: [], trace: { some: 'trace data' } } }];
	const html = plugin.formatNoteHTML(turns, ['u12345']);
	assert.ok(!html.includes('Debugging Trace'));
	assert.ok(!html.includes('trace data'));
});

test('createResultNote creates a tagged note from every turn and does not reference ChatPane', async () => {
	/** @type {string[]} */
	const noteHtmls = [];
	const noteStub = {
		id: 'note1',
		libraryID: 1,
		setNote(/** @type {string} */ html) { noteHtmls.push(html); },
		addToCollection() {},
		addTag() {},
		async saveTx() {},
	};

	const zoteroPaneStub = {
		getSelectedLibraryID: () => 1,
		getSelectedCollection: () => undefined,
		selectItem: async () => {},
	};

	const zotero = {
		Libraries: { userLibraryID: 1, get: () => ({ name: 'My Library' }) },
		Users: { getCurrentUserID: () => 12345, getCurrentUsername: () => 'tester' },
		Groups: { getAll: () => [] },
		Item: function (/** @type {string} */ _type) { return noteStub; },
		getActiveZoteroPane: () => zoteroPaneStub,
	};

	const servicesStub = { console: { logStringMessage: () => {}, logMessage: () => {} } };
	const plugin = loadPlugin(zotero, {}, {}, { Services: servicesStub });
	plugin.version = '1.0.0';

	const turns = [
		{ question: 'Q1', result: { answer: 'A1', answer_format: 'text', sources: [] } },
		{ question: 'Q2', result: { answer: 'A2', answer_format: 'text', sources: [] } },
	];

	const note = await plugin.createResultNote(turns, ['u12345']);

	assert.strictEqual(note, noteStub);
	assert.strictEqual(noteHtmls.length, 1);
	assert.ok(noteHtmls[0].includes('Q1') && noteHtmls[0].includes('Q2'));
});

test('init() starts the TaskQueue and IndexedTags; removeFromAllWindows() stops both', () => {
	/** @type {string[]} */
	const calls = [];
	const indexedTagsStub = { init: () => calls.push('tags-init'), shutdown: () => calls.push('tags-shutdown') };
	const taskQueueStub = {
		start: () => calls.push('start'),
		stop: () => calls.push('stop'),
		registerDispatcher: () => {},
	};
	const zotero = {
		Libraries: { userLibraryID: 1 },
		Notifier: { registerObserver: () => 'nid', unregisterObserver: () => {} },
		Prefs: { get: () => null },
		getMainWindows: () => [],
	};
	const servicesStub = { console: { logStringMessage: () => {}, logMessage: () => {} } };
	const plugin = loadPlugin(zotero, {}, {}, { TaskQueue: taskQueueStub, IndexedTags: indexedTagsStub, Services: servicesStub });
	plugin.init({ id: 'x', version: '1', rootURI: 'chrome://x/' });
	plugin.removeFromAllWindows();

	assert.deepStrictEqual(calls, ['start', 'tags-init', 'stop', 'tags-shutdown']);
});

test('_getSelectedLibraryIDCompat prefers the Zotero 10+ plural getter when present', () => {
	const plugin = loadPlugin({}, {}, {});
	const pane = {
		getSelectedLibraryIDs: () => [7],
		getSelectedLibraryID: () => { throw new Error('should not be called'); },
	};
	assert.strictEqual(plugin._getSelectedLibraryIDCompat(pane), 7);
});

test('_getSelectedLibraryIDCompat falls back to the singular getter on pre-Zotero-10 panes', () => {
	const plugin = loadPlugin({}, {}, {});
	const pane = { getSelectedLibraryID: () => 3 };
	assert.strictEqual(plugin._getSelectedLibraryIDCompat(pane), 3);
});

test('_getSelectedLibraryIDCompat returns null when nothing is selected, on both pane shapes', () => {
	const plugin = loadPlugin({}, {}, {});
	assert.strictEqual(plugin._getSelectedLibraryIDCompat({ getSelectedLibraryIDs: () => [] }), null);
	assert.strictEqual(plugin._getSelectedLibraryIDCompat({ getSelectedLibraryID: () => false }), null);
});

test('_getSelectedCollectionIDCompat prefers the Zotero 10+ plural getter when present', () => {
	const plugin = loadPlugin({}, {}, {});
	const pane = {
		getSelectedCollections: () => [{ id: 42 }],
		getSelectedCollection: () => { throw new Error('should not be called'); },
	};
	assert.strictEqual(plugin._getSelectedCollectionIDCompat(pane), 42);
});

test('_getSelectedCollectionIDCompat falls back to the singular getter on pre-Zotero-10 panes', () => {
	const plugin = loadPlugin({}, {}, {});
	const pane = { getSelectedCollection: () => ({ id: 9 }) };
	assert.strictEqual(plugin._getSelectedCollectionIDCompat(pane), 9);
});

test('_getSelectedCollectionIDCompat returns null when no collection is selected, on both pane shapes', () => {
	const plugin = loadPlugin({}, {}, {});
	assert.strictEqual(plugin._getSelectedCollectionIDCompat({ getSelectedCollections: () => [] }), null);
	assert.strictEqual(plugin._getSelectedCollectionIDCompat({ getSelectedCollection: () => undefined }), null);
});

test('removeSkippedServerItems prunes only the given keys, preserving the rest', async () => {
	const fakeAttachment = (key) => ({
		deleted: false,
		parentItemID: null,
		key,
		getCreators: () => [],
		getField: () => '',
	});
	const { zotero, ioUtils, pathUtils } = makeStubs({
		KEEP: fakeAttachment('KEEP'),
		REMOVE: fakeAttachment('REMOVE'),
	});
	const plugin = loadPlugin(zotero, ioUtils, pathUtils);

	await plugin.storeSkippedServerItems('u1', [
		{ key: 'KEEP', reason: 'skipped_timeout' },
		{ key: 'REMOVE', reason: 'skipped_timeout' },
	]);
	await plugin.removeSkippedServerItems('u1', ['REMOVE']);

	const results = await plugin._getSkippedServerAttachments(1);
	assert.strictEqual(results.length, 1);
	assert.strictEqual(results[0].attachmentItem.key, 'KEEP');
});

test('removeSkippedServerItems is a no-op when the store does not exist yet', async () => {
	const { zotero, ioUtils, pathUtils } = makeStubs();
	const plugin = loadPlugin(zotero, ioUtils, pathUtils);

	// Must not throw even though no file has ever been written
	await plugin.removeSkippedServerItems('u1', ['ANY']);
});

test('storeTooLargeItems returns the count of newly-added keys, deduplicating by key', async () => {
	const { zotero, ioUtils, pathUtils } = makeStubs();
	const plugin = loadPlugin(zotero, ioUtils, pathUtils);

	const firstAdded = await plugin.storeTooLargeItems('u1', [
		{ key: 'ATT1', detail: '329 MB, which exceeds the 200 MB limit' },
		{ key: 'ATT2', detail: '250 MB, which exceeds the 200 MB limit' },
	]);
	assert.strictEqual(firstAdded, 2);

	const secondAdded = await plugin.storeTooLargeItems('u1', [
		{ key: 'ATT2', detail: 'ignored — ATT2 already stored' },
		{ key: 'ATT3', detail: '400 MB, which exceeds the 200 MB limit' },
	]);
	assert.strictEqual(secondAdded, 1); // ATT2 already stored, only ATT3 is new
});

test('_getTooLargeAttachments resolves stored entries with tooLarge/tooLargeDetail set', async () => {
	const fakeAttachment = {
		deleted: false,
		parentItemID: null,
		key: 'ATT1',
		getCreators: () => [{ lastName: 'Doe' }],
		getField: (f) => (f === 'title' ? 'A Big Book' : f === 'date' ? '2020' : ''),
	};
	const { zotero, ioUtils, pathUtils } = makeStubs({ ATT1: fakeAttachment });
	const plugin = loadPlugin(zotero, ioUtils, pathUtils);

	await plugin.storeTooLargeItems('u1', [
		{ key: 'ATT1', detail: '329 MB, which exceeds the 200 MB limit' },
	]);
	const results = await plugin._getTooLargeAttachments(1);

	assert.strictEqual(results.length, 1);
	assert.strictEqual(results[0].tooLarge, true);
	assert.strictEqual(results[0].tooLargeDetail, '329 MB, which exceeds the 200 MB limit');
	assert.strictEqual(results[0].isLinked, false);
	assert.strictEqual(results[0].authors, 'Doe');
	assert.strictEqual(results[0].year, '2020');
	assert.strictEqual(results[0].title, 'A Big Book');
});

test('_getTooLargeAttachments drops keys whose Zotero item no longer exists', async () => {
	const { zotero, ioUtils, pathUtils } = makeStubs({}); // ATT1 resolves to null
	const plugin = loadPlugin(zotero, ioUtils, pathUtils);

	await plugin.storeTooLargeItems('u1', [{ key: 'ATT1', detail: 'too big' }]);
	const results = await plugin._getTooLargeAttachments(1);

	// Spread into a plain array first — see the analogous comment on
	// _getDownloadFailedAttachments's "drops keys" test above.
	assert.deepStrictEqual([...results], []);
});

// Snapshot-attachment filtering (Task 12): when the admin has not enabled
// indexing of Zotero webpage-"Snapshot" attachments, these must be silently
// excluded from the Fix Unavailable scan's main loop and all four sub-scans,
// and pruned from the sub-scans' persisted stores the same way a deleted item
// would be.

test('_getParseErrorAttachments excludes a Snapshot-titled attachment when indexSnapshotsEnabled is false, and prunes it from the store', async () => {
	const fakeAttachment = {
		deleted: false, parentItemID: null, key: 'SNAP1',
		getCreators: () => [], getField: (f) => (f === 'title' ? 'Snapshot' : ''),
	};
	const { zotero, ioUtils, pathUtils } = makeStubs({ SNAP1: fakeAttachment });
	const plugin = loadPlugin(zotero, ioUtils, pathUtils);
	await plugin.storeParseErrorItems('u1', ['SNAP1']);

	const results = await plugin._getParseErrorAttachments(1, false);
	assert.deepStrictEqual([...results], []);

	const resultsAgain = await plugin._getParseErrorAttachments(1, true);
	assert.deepStrictEqual([...resultsAgain], []);
});

test('_getParseErrorAttachments includes a Snapshot-titled attachment when indexSnapshotsEnabled is true', async () => {
	const fakeAttachment = {
		deleted: false, parentItemID: null, key: 'SNAP1',
		getCreators: () => [], getField: (f) => (f === 'title' ? 'Snapshot' : ''),
	};
	const { zotero, ioUtils, pathUtils } = makeStubs({ SNAP1: fakeAttachment });
	const plugin = loadPlugin(zotero, ioUtils, pathUtils);
	await plugin.storeParseErrorItems('u1', ['SNAP1']);

	const results = await plugin._getParseErrorAttachments(1, true);
	assert.strictEqual(results.length, 1);
});

test('_getSkippedServerAttachments excludes a Snapshot-titled attachment when indexSnapshotsEnabled is false', async () => {
	const fakeAttachment = {
		deleted: false, parentItemID: null, key: 'SNAP1',
		getCreators: () => [], getField: (f) => (f === 'title' ? 'Snapshot' : ''),
	};
	const { zotero, ioUtils, pathUtils } = makeStubs({ SNAP1: fakeAttachment });
	const plugin = loadPlugin(zotero, ioUtils, pathUtils);
	const filePath = plugin._skippedServerFilePath(1);
	await ioUtils.writeUTF8(filePath, JSON.stringify([{ key: 'SNAP1', reason: 'skipped_empty' }]));

	const results = await plugin._getSkippedServerAttachments(1, false);
	assert.deepStrictEqual([...results], []);
});

test('_getTooLargeAttachments excludes a Snapshot-titled attachment when indexSnapshotsEnabled is false', async () => {
	const fakeAttachment = {
		deleted: false, parentItemID: null, key: 'SNAP1',
		getCreators: () => [], getField: (f) => (f === 'title' ? 'Snapshot' : ''),
	};
	const { zotero, ioUtils, pathUtils } = makeStubs({ SNAP1: fakeAttachment });
	const plugin = loadPlugin(zotero, ioUtils, pathUtils);
	await plugin.storeTooLargeItems('u1', [{ key: 'SNAP1', detail: 'too big' }]);

	const results = await plugin._getTooLargeAttachments(1, false);
	assert.deepStrictEqual([...results], []);
});

test('_getQuarantinedAttachments resolves backend rag-failed records with quarantine fields set', async () => {
	const fakeAttachment = {
		deleted: false, parentItemID: null, key: 'ATT1',
		getCreators: () => [{ lastName: 'Doe' }],
		getField: (f) => (f === 'title' ? 'A Scanned Book' : f === 'date' ? '2020' : ''),
	};
	const { zotero, ioUtils, pathUtils } = makeStubs({ ATT1: fakeAttachment });
	const fetchStub = async (url) => {
		assert.ok(String(url).includes('/api/indexed-tags/failed'));
		assert.ok(String(url).includes('library_id=u1'));
		return {
			ok: true,
			json: async () => ({ items: [
				{ attachment_key: 'ATT1', item_key: 'I1', reason: 'too_costly', detail: '1600 pages, no text layer' },
			] }),
		};
	};
	const plugin = loadPlugin(zotero, ioUtils, pathUtils, { fetch: fetchStub });
	plugin.getAuthHeaders = () => ({});
	plugin.backendURL = 'http://backend';
	plugin.getBackendLibraryId = () => 'u1';

	const results = await plugin._getQuarantinedAttachments(1);

	assert.strictEqual(results.length, 1);
	assert.strictEqual(results[0].quarantined, true);
	assert.strictEqual(results[0].quarantineReason, 'too_costly');
	assert.strictEqual(results[0].quarantineDetail, '1600 pages, no text layer');
	assert.strictEqual(results[0].isLinked, false);
	assert.strictEqual(results[0].authors, 'Doe');
	assert.strictEqual(results[0].year, '2020');
	assert.strictEqual(results[0].title, 'A Scanned Book');
});

test('_getQuarantinedAttachments drops records whose Zotero item no longer exists locally', async () => {
	const { zotero, ioUtils, pathUtils } = makeStubs({}); // ATT1 resolves to null
	const fetchStub = async () => ({
		ok: true,
		json: async () => ({ items: [{ attachment_key: 'ATT1', item_key: 'I1', reason: 'too_costly', detail: 'x' }] }),
	});
	const plugin = loadPlugin(zotero, ioUtils, pathUtils, { fetch: fetchStub });
	plugin.getAuthHeaders = () => ({});
	plugin.backendURL = 'http://backend';
	plugin.getBackendLibraryId = () => 'u1';

	const results = await plugin._getQuarantinedAttachments(1);
	assert.deepStrictEqual([...results], []);
});

test('_getQuarantinedAttachments returns an empty array instead of throwing on a fetch error', async () => {
	const { zotero, ioUtils, pathUtils } = makeStubs();
	const fetchStub = async () => { throw new Error('network down'); };
	const plugin = loadPlugin(zotero, ioUtils, pathUtils, { fetch: fetchStub });
	plugin.getAuthHeaders = () => ({});
	plugin.backendURL = 'http://backend';
	plugin.getBackendLibraryId = () => 'u1';
	plugin.log = () => {};

	const results = await plugin._getQuarantinedAttachments(1);
	assert.deepStrictEqual([...results], []);
});

test('_getQuarantinedAttachments excludes a Snapshot-titled attachment when indexSnapshotsEnabled is false', async () => {
	const fakeAttachment = {
		deleted: false, parentItemID: null, key: 'SNAP1',
		getCreators: () => [], getField: (f) => (f === 'title' ? 'Snapshot' : ''),
	};
	const { zotero, ioUtils, pathUtils } = makeStubs({ SNAP1: fakeAttachment });
	const fetchStub = async () => ({
		ok: true,
		json: async () => ({ items: [{ attachment_key: 'SNAP1', item_key: 'I1', reason: 'too_costly', detail: 'x' }] }),
	});
	const plugin = loadPlugin(zotero, ioUtils, pathUtils, { fetch: fetchStub });
	plugin.getAuthHeaders = () => ({});
	plugin.backendURL = 'http://backend';
	plugin.getBackendLibraryId = () => 'u1';

	const results = await plugin._getQuarantinedAttachments(1, false);
	assert.deepStrictEqual([...results], []);
});

test('_getDownloadFailedAttachments excludes a Snapshot-titled attachment when indexSnapshotsEnabled is false', async () => {
	const fakeAttachment = {
		deleted: false, parentItemID: null, key: 'SNAP1',
		attachmentLinkMode: 0, isImportedAttachment: () => true,
		getCreators: () => [], getField: (f) => (f === 'title' ? 'Snapshot' : ''),
	};
	const { zotero, ioUtils, pathUtils } = makeStubs({ SNAP1: fakeAttachment });
	const plugin = loadPlugin(zotero, ioUtils, pathUtils);
	await plugin.storeDownloadFailedItems('u1', ['SNAP1']);

	const results = await plugin._getDownloadFailedAttachments(1, false);
	assert.deepStrictEqual([...results], []);
});

test('_getUnavailableAttachments fetches indexSnapshotsEnabled once and threads it into every sub-scan', async () => {
	const { zotero, ioUtils, pathUtils } = makeStubs();
	zotero.DB = { columnQueryAsync: async () => [] };
	const plugin = loadPlugin(zotero, ioUtils, pathUtils);
	plugin.getIndexSnapshotsEnabled = async () => false;
	/** @type {Array<any[]>} */
	const calls = [];
	plugin._getParseErrorAttachments = async (...args) => { calls.push(['parseError', ...args]); return []; };
	plugin._getSkippedServerAttachments = async (...args) => { calls.push(['skippedServer', ...args]); return []; };
	plugin._getTooLargeAttachments = async (...args) => { calls.push(['tooLarge', ...args]); return []; };
	plugin._getDownloadFailedAttachments = async (...args) => { calls.push(['downloadFailed', ...args]); return []; };
	plugin._getQuarantinedAttachments = async (...args) => { calls.push(['quarantined', ...args]); return []; };

	await plugin._getUnavailableAttachments(1, { includeDownloadFailed: true, includePermanentFailures: true });

	assert.deepStrictEqual(calls, [
		['parseError', 1, false],
		['skippedServer', 1, false],
		['tooLarge', 1, false],
		['downloadFailed', 1, false],
		['quarantined', 1, false],
	]);
});

test('_getUnavailableAttachments does not call _getQuarantinedAttachments when includePermanentFailures is not set', async () => {
	const { zotero, ioUtils, pathUtils } = makeStubs();
	zotero.DB = { columnQueryAsync: async () => [] };
	const plugin = loadPlugin(zotero, ioUtils, pathUtils);
	plugin.getIndexSnapshotsEnabled = async () => false;
	plugin._getParseErrorAttachments = async () => [];
	plugin._getSkippedServerAttachments = async () => [];
	plugin._getTooLargeAttachments = async () => [];
	let called = false;
	plugin._getQuarantinedAttachments = async () => { called = true; return []; };

	await plugin._getUnavailableAttachments(1);

	assert.strictEqual(called, false);
});

test('_getUnavailableAttachments main scan excludes a Snapshot-titled attachment with a missing file when indexSnapshotsEnabled is false', async () => {
	const fakeAttachment = {
		deleted: false, parentItemID: 101, key: 'SNAP1', attachmentLinkMode: 0,
		fileExists: async () => false,
		getField: (f) => (f === 'title' ? 'Snapshot' : ''),
	};
	const fakeParent = { getCreators: () => [], getField: () => '', key: 'PARENT1' };
	const { zotero, ioUtils, pathUtils } = makeStubs({ SNAP1: fakeAttachment, __parent_101: fakeParent });
	zotero.DB = { columnQueryAsync: async () => [1] };
	zotero.Items.getAsync = async (ids) => {
		if (Array.isArray(ids)) return ids.map(id => ({ 1: fakeAttachment }[id])).filter(Boolean);
		return { 101: fakeParent }[ids] || null;
	};
	const plugin = loadPlugin(zotero, ioUtils, pathUtils);
	plugin.getIndexSnapshotsEnabled = async () => false;

	const results = await plugin._getUnavailableAttachments(1);

	assert.deepStrictEqual([...results], []);
});

// --- Tests for the shared_base_url/shared_api_key branch of renderServiceApiKeyFields ---

/**
 * Minimal fake element sufficient for renderServiceApiKeyFields: tracks the
 * handful of properties/methods it touches (className, textContent, type,
 * value, placeholder, setAttribute, addEventListener, appendChild) plus a
 * `dispatchChange` test helper that simulates a 'change' event.
 * @returns {any}
 */
function makeFakeElement() {
	const listeners = {};
	return {
		className: '', textContent: '', id: '', type: undefined, value: '', placeholder: '',
		children: [],
		setAttribute() {},
		appendChild(child) { this.children.push(child); },
		addEventListener(event, handler) { listeners[event] = handler; },
		dispatchChange(value) {
			this.value = value;
			if (listeners.change) return listeners.change({ target: this });
		},
	};
}

/** @returns {any} a fake `doc` whose createElementNS always returns a fresh fake element */
function makeFakeDoc() {
	return { createElementNS: () => makeFakeElement(), createTextNode: () => makeFakeElement() };
}

/** @returns {any} a fake container tracking every element appended to it */
function makeFakeContainer() {
	const appended = [];
	return {
		appended,
		querySelectorAll: () => ({ forEach: () => {} }),
		appendChild(el) { appended.push(el); },
	};
}

/**
 * Find the <input>-equivalent fake element among a row's children: the only
 * child whose `.type` was explicitly set to 'text' or 'password' (the label
 * and status span never set `.type`, so it stays `undefined`).
 * @param {any} row
 * @returns {any}
 */
function findInputChild(row) {
	return row.children.find(el => el.type === 'text' || el.type === 'password');
}

test('renderServiceApiKeyFields renders a shared_base_url field as a text input that POSTs via setSharedRemoteField instead of writing a local pref', async () => {
	const prefs = {};
	const zotero = { Prefs: { get: (k) => prefs[k], set: (k, v) => { prefs[k] = v; } } };
	const plugin = loadPlugin(zotero, {}, {});
	let posted = null;
	plugin.setSharedRemoteField = async (keyName, value) => {
		posted = { keyName, value };
		return { ok: true, is_set: true };
	};

	const doc = makeFakeDoc();
	const container = makeFakeContainer();
	const requiredKeys = [{
		key_name: 'GATEWAY_EMBEDDING_BASE_URL',
		header_name: 'X-Mpcdf-Embedding-Base-Url',
		kind: 'shared_base_url',
		description: 'Shared endpoint URL',
		docs_url: null,
		required_for: ['indexing'],
		is_set: false,
	}];

	plugin.renderServiceApiKeyFields(doc, container, null, requiredKeys, () => {
		throw new Error('onKeyChange must not be called for a shared field');
	});

	const row = container.appended.find(el => el.children.length > 0);
	const input = findInputChild(row);
	assert.strictEqual(input.type, 'text');
	assert.strictEqual(input.value, ''); // never prefilled from a pref

	await input.dispatchChange('https://gateway.example.org/abc123/v1');

	assert.deepStrictEqual(posted, { keyName: 'GATEWAY_EMBEDDING_BASE_URL', value: 'https://gateway.example.org/abc123/v1' });
	assert.strictEqual(prefs['extensions.zotero-rag.serviceApiKey.GATEWAY_EMBEDDING_BASE_URL'], undefined);
});

test('renderServiceApiKeyFields dispatches zotero-rag-shared-field-saved after a shared field is saved', async () => {
	const zotero = { Prefs: { get: () => null, set: () => {} } };
	const plugin = loadPlugin(zotero, {}, {});
	plugin.setSharedRemoteField = async () => ({ ok: true, is_set: true });

	class FakeCustomEvent {
		/** @param {string} type @param {{detail: any}} init */
		constructor(type, init) { this.type = type; this.detail = init.detail; }
	}
	const doc = { ...makeFakeDoc(), defaultView: { CustomEvent: FakeCustomEvent } };
	const container = makeFakeContainer();
	/** @type {any[]} */
	const events = [];
	container.dispatchEvent = (ev) => { events.push(ev); return true; };

	plugin.renderServiceApiKeyFields(doc, container, null, [{
		key_name: 'RUNPOD_API_KEY',
		header_name: 'X-Runpod-Api-Key',
		kind: 'shared_api_key',
		description: 'Shared key',
		docs_url: null,
		required_for: ['indexing'],
		is_set: false,
	}]);

	const row = container.appended.find(el => el.children.length > 0);
	await findInputChild(row).dispatchChange('rpa_NEW');

	assert.strictEqual(events.length, 1);
	assert.strictEqual(events[0].type, 'zotero-rag-shared-field-saved');
	assert.strictEqual(events[0].detail.keyName, 'RUNPOD_API_KEY');
});

test('renderServiceApiKeyFields sets input.pattern/title from a declared pattern', () => {
	const zotero = { Prefs: { get: () => null, set: () => {} } };
	const plugin = loadPlugin(zotero, {}, {});
	const doc = makeFakeDoc();
	const container = makeFakeContainer();
	const requiredKeys = [{
		key_name: 'RUNPOD_EMBEDDING_BASE_URL',
		header_name: 'X-Runpod-Embedding-Base-Url',
		kind: 'shared_base_url',
		description: 'Shared endpoint URL',
		docs_url: null,
		required_for: ['indexing'],
		is_set: false,
		pattern: '^https://api\\.runpod\\.ai/v2/[A-Za-z0-9]+/openai/v1$',
	}];

	plugin.renderServiceApiKeyFields(doc, container, null, requiredKeys, () => {});

	const row = container.appended.find(el => el.children.length > 0);
	const input = findInputChild(row);
	assert.strictEqual(input.pattern, '^https://api\\.runpod\\.ai/v2/[A-Za-z0-9]+/openai/v1$');
	assert.match(input.title, /Must match/);
});

test('renderServiceApiKeyFields leaves input.pattern unset when the field declares none', () => {
	const zotero = { Prefs: { get: () => null, set: () => {} } };
	const plugin = loadPlugin(zotero, {}, {});
	const doc = makeFakeDoc();
	const container = makeFakeContainer();
	const requiredKeys = [{
		key_name: 'GATEWAY_EMBEDDING_BASE_URL',
		header_name: 'X-Mpcdf-Embedding-Base-Url',
		kind: 'shared_base_url',
		description: 'Shared endpoint URL',
		docs_url: null,
		required_for: ['indexing'],
		is_set: false,
	}];

	plugin.renderServiceApiKeyFields(doc, container, null, requiredKeys, () => {});

	const row = container.appended.find(el => el.children.length > 0);
	const input = findInputChild(row);
	assert.strictEqual(input.pattern, undefined);
});

test('renderServiceApiKeyFields renders a shared_api_key field as a password input', () => {
	const zotero = { Prefs: { get: () => null, set: () => {} } };
	const plugin = loadPlugin(zotero, {}, {});
	const doc = makeFakeDoc();
	const container = makeFakeContainer();
	const requiredKeys = [{
		key_name: 'GATEWAY_EMBEDDING_API_KEY',
		header_name: 'X-Mpcdf-Embedding-Api-Key',
		kind: 'shared_api_key',
		description: 'Shared API key',
		docs_url: null,
		required_for: ['indexing'],
		is_set: true,
	}];

	plugin.renderServiceApiKeyFields(doc, container, null, requiredKeys, () => {});

	const row = container.appended.find(el => el.children.length > 0);
	const input = findInputChild(row);
	assert.strictEqual(input.type, 'password');
	assert.strictEqual(input.placeholder, 'Configured — enter a new value to replace it');
});

test('renderServiceApiKeyFields still writes a personal api_key field to a local pref (existing behavior unchanged)', async () => {
	const prefs = {};
	const zotero = { Prefs: { get: (k) => prefs[k], set: (k, v) => { prefs[k] = v; } } };
	const plugin = loadPlugin(zotero, {}, {});
	const doc = makeFakeDoc();
	const container = makeFakeContainer();
	const requiredKeys = [{
		key_name: 'KISSKI_API_KEY', header_name: 'X-Kisski-Api-Key', kind: 'api_key',
		description: 'API key', docs_url: null, required_for: ['indexing', 'querying'],
	}];
	let changed = null;

	plugin.renderServiceApiKeyFields(doc, container, null, requiredKeys, (keyInfo, value) => { changed = { keyInfo, value }; });

	const row = container.appended.find(el => el.children.length > 0);
	const input = findInputChild(row);
	assert.strictEqual(input.type, 'password');

	await input.dispatchChange('my-kisski-key');

	assert.strictEqual(prefs['extensions.zotero-rag.serviceApiKey.KISSKI_API_KEY'], 'my-kisski-key');
	assert.strictEqual(changed.value, 'my-kisski-key');
});

// --- Tests for setSharedRemoteField itself ---

test('setSharedRemoteField POSTs to /api/config/remote-fields and returns is_set on success', async () => {
	/** @type {Array<{url: string, init: any}>} */
	const fetchCalls = [];
	const fetchStub = async (url, init) => {
		fetchCalls.push({ url, init });
		return { ok: true, status: 200, json: async () => ({ is_set: { GATEWAY_EMBEDDING_BASE_URL: true } }) };
	};
	const zotero = { Prefs: { get: () => null } };
	const plugin = loadPlugin(zotero, {}, {}, { fetch: fetchStub });
	plugin.backendURL = 'http://localhost:8119';
	plugin.requiredApiKeys = [];

	const result = await plugin.setSharedRemoteField('GATEWAY_EMBEDDING_BASE_URL', 'https://gateway.example.org/abc123/v1');

	assert.strictEqual(fetchCalls.length, 1);
	assert.strictEqual(fetchCalls[0].url, 'http://localhost:8119/api/config/remote-fields');
	assert.deepStrictEqual(
		JSON.parse(fetchCalls[0].init.body),
		{ values: { GATEWAY_EMBEDDING_BASE_URL: 'https://gateway.example.org/abc123/v1' } },
	);
	// `result` is an object literal returned from inside the vm context (a
	// separate realm from this test's own global), so assert.deepStrictEqual
	// would otherwise fail on prototype identity alone — see the identical
	// `{ ...map.get('A1') }` workaround used earlier in this file.
	assert.deepStrictEqual({ ...result }, { ok: true, is_set: true });
});

test('setSharedRemoteField returns ok:false with the server detail message on a non-2xx response', async () => {
	const fetchStub = async () => ({ ok: false, status: 400, json: async () => ({ detail: 'Unknown remote-config key' }) });
	const zotero = { Prefs: { get: () => null } };
	const plugin = loadPlugin(zotero, {}, {}, { fetch: fetchStub });
	plugin.backendURL = 'http://localhost:8119';
	plugin.requiredApiKeys = [];

	const result = await plugin.setSharedRemoteField('NOT_A_REAL_FIELD', 'x');

	// Same cross-realm-object caveat as above.
	assert.deepStrictEqual({ ...result }, { ok: false, error: 'Unknown remote-config key' });
});

test('_getUnavailableAttachments drops rows the backend already has indexed and prunes them from the download-failed store', async () => {
	// A second computer: the server's stale failure list still names DL1, but it
	// was indexed via Search & Fix on another PC, so the backend has chunks for it.
	const { zotero, ioUtils, pathUtils, files } = makeStubs();
	zotero.DB = { columnQueryAsync: async () => [] };
	/** @type {any[]} */
	const bodies = [];
	const fetchStub = async (/** @type {string} */ url, /** @type {any} */ init) => {
		assert.match(url, /\/api\/indexed-tags\/check$/);
		bodies.push(JSON.parse(init.body));
		return { ok: true, json: async () => ({ indexed: ['DL1'] }) };
	};
	const plugin = loadPlugin(zotero, ioUtils, pathUtils, { fetch: fetchStub });
	plugin.getBackendLibraryId = () => 'u1';
	plugin.log = () => {};
	plugin.getIndexSnapshotsEnabled = async () => false;
	plugin._getParseErrorAttachments = async () => [];
	plugin._getSkippedServerAttachments = async () => [];
	plugin._getTooLargeAttachments = async () => [];
	plugin._getDownloadFailedAttachments = async () => [
		{ attachmentItem: { key: 'DL1' }, parentItem: {}, authors: '', year: '', title: '', zoteroID: 'P1', isLinked: false, serverDownloadFailed: true },
		{ attachmentItem: { key: 'DL2' }, parentItem: {}, authors: '', year: '', title: '', zoteroID: 'P2', isLinked: false, serverDownloadFailed: true },
	];
	await plugin.storeDownloadFailedItems('u1', ['DL1', 'DL2']);

	const rows = await plugin._getUnavailableAttachments(1, { includeDownloadFailed: true });

	assert.deepStrictEqual([...rows.map((/** @type {any} */ r) => r.attachmentItem.key)], ['DL2']);
	assert.deepStrictEqual(bodies[0].attachment_keys.sort(), ['DL1', 'DL2']);
	assert.deepStrictEqual(JSON.parse(files[plugin._downloadFailedFilePath(1)]), ['DL2']);
});

test('_getUnavailableAttachments keeps every row when the indexed check fails', async () => {
	const { zotero, ioUtils, pathUtils } = makeStubs();
	zotero.DB = { columnQueryAsync: async () => [] };
	const fetchStub = async () => { throw new Error('network down'); };
	const plugin = loadPlugin(zotero, ioUtils, pathUtils, { fetch: fetchStub });
	plugin.getBackendLibraryId = () => 'u1';
	plugin.log = () => {};
	plugin.getIndexSnapshotsEnabled = async () => false;
	plugin._getParseErrorAttachments = async () => [];
	plugin._getSkippedServerAttachments = async () => [];
	plugin._getTooLargeAttachments = async () => [];
	plugin._getDownloadFailedAttachments = async () => [
		{ attachmentItem: { key: 'DL1' }, parentItem: {}, authors: '', year: '', title: '', zoteroID: 'P1', isLinked: false, serverDownloadFailed: true },
	];

	const rows = await plugin._getUnavailableAttachments(1, { includeDownloadFailed: true });

	assert.strictEqual(rows.length, 1);
});

test('_dropBackendIndexed marks rows unverified (not unindexed) when the check fails, keeps them, and retries once', async () => {
	const { zotero, ioUtils, pathUtils } = makeStubs();
	let calls = 0;
	const fetchStub = async () => { calls++; return { ok: false, status: 504 }; };
	const plugin = loadPlugin(zotero, ioUtils, pathUtils, { fetch: fetchStub });
	plugin.getBackendLibraryId = () => 'u1';
	plugin.log = () => {};
	const rows = [{ attachmentItem: { key: 'A1' } }, { attachmentItem: { key: 'A2' } }];
	/** @type {Array<[number, number]>} */
	const progress = [];

	const kept = await plugin._dropBackendIndexed(1, rows, (d, t) => progress.push([d, t]));

	assert.strictEqual(kept.length, 2);
	assert.strictEqual(calls, 2); // one batch, one retry
	assert.strictEqual(kept[0].serverIndexState, 'unknown');
	assert.strictEqual(kept[0].serverIndexDetail, 'HTTP 504');
	assert.deepStrictEqual(progress, [[2, 2]]);
});

test('_dropBackendIndexed marks rows the server answered for as unindexed and checks in batches', async () => {
	const { zotero, ioUtils, pathUtils } = makeStubs();
	/** @type {number[]} */
	const sizes = [];
	const fetchStub = async (/** @type {string} */ _url, /** @type {any} */ init) => {
		const keys = JSON.parse(init.body).attachment_keys;
		sizes.push(keys.length);
		return { ok: true, json: async () => ({ indexed: keys.filter((/** @type {string} */ k) => k === 'K0') }) };
	};
	const plugin = loadPlugin(zotero, ioUtils, pathUtils, { fetch: fetchStub });
	plugin.getBackendLibraryId = () => 'u1';
	plugin.log = () => {};
	const rows = Array.from({ length: 450 }, (_, i) => ({ attachmentItem: { key: `K${i}` } }));

	const kept = await plugin._dropBackendIndexed(1, rows);

	assert.deepStrictEqual(sizes, [200, 200, 50]);
	assert.strictEqual(kept.length, 449);
	assert.ok(kept.every((/** @type {any} */ r) => r.serverIndexState === 'unindexed'));
});

// ── Stand-in presets ────────────────────────────────────────────────────────

const QUOTA_DETAIL = {
	code: 'quota_exhausted',
	message: "KISSKI's embedding quota is used up until 23:00 UTC.",
	side: 'embedding', provider: 'kisski', available_at: '2026-11-16T23:00:00Z',
	standins: [
		{ preset: 'remote-mpcdf', cost: 'free', label: 'MPCDF', needs: ['login:mpcdf'] },
		{ preset: 'runpod', cost: 'paid', label: 'RunPod', needs: ['key:RUNPOD_API_KEY'] },
	],
};

/**
 * A plugin whose fetch answers by "METHOD path" from `routes` and records each call.
 * @param {Record<string, {status: number, body: any}>} routes
 */
function standinPlugin(routes) {
	/** @type {Array<{method: string, path: string, body: any}>} */
	const calls = [];
	/** @type {Record<string, any>} */
	const prefs = {};
	const fetchStub = async (/** @type {string} */ url, /** @type {any} */ opts = {}) => {
		const method = opts.method || 'GET';
		const p = url.replace('http://localhost:8119', '');
		calls.push({ method, path: p, body: opts.body ? JSON.parse(opts.body) : undefined });
		const r = routes[`${method} ${p}`] || { status: 404, body: { detail: 'Not Found' } };
		return {
			ok: r.status < 400, status: r.status,
			headers: { get: () => 'application/json' },
			json: async () => r.body,
			text: async () => JSON.stringify(r.body),
		};
	};
	const zotero = {
		Libraries: { userLibraryID: 1 },
		Prefs: { get: (/** @type {string} */ k) => prefs[k], set: (/** @type {string} */ k, /** @type {any} */ v) => { prefs[k] = v; } },
	};
	const plugin = loadPlugin(zotero, {}, {}, { fetch: fetchStub, Services: { console: { logStringMessage() {} } } });
	plugin.backendURL = 'http://localhost:8119';
	return { plugin, calls, prefs };
}

test('submitQuery throws QuotaExhaustedError with the structured detail', async () => {
	const { plugin } = standinPlugin({ 'POST /api/query': { status: 503, body: { detail: QUOTA_DETAIL } } });
	await assert.rejects(plugin.submitQuery('Q', ['1'], {}), (/** @type {any} */ err) => {
		assert.strictEqual(err.name, 'QuotaExhaustedError');
		assert.deepStrictEqual(err.detail, QUOTA_DETAIL);
		assert.strictEqual(err.message, QUOTA_DETAIL.message);
		return true;
	});
});

test('submitQuery still throws a plain Error for a 503 with a string detail', async () => {
	const { plugin } = standinPlugin({ 'POST /api/query': { status: 503, body: { detail: 'Embedding service down' } } });
	await assert.rejects(plugin.submitQuery('Q', ['1'], {}), (/** @type {any} */ err) => {
		assert.strictEqual(err.name, 'Error');
		assert.match(err.message, /HTTP 503 — Embedding service down/);
		return true;
	});
});

test('useStandin PUTs the preset name and refreshes required keys', async () => {
	const { plugin, calls } = standinPlugin({
		'PUT /api/config/my-preset/standin': { status: 200, body: { standin: { preset: 'runpod', until: '2026-11-16T23:00:00Z', replaces: 'kisski' } } },
		'GET /api/required-keys': { status: 200, body: { keys: [{ key_name: 'RUNPOD_API_KEY', header_name: 'X-Runpod-Api-Key' }] } },
	});
	await plugin.useStandin('runpod');
	assert.deepStrictEqual(calls.map((c) => `${c.method} ${c.path}`), ['PUT /api/config/my-preset/standin', 'GET /api/required-keys']);
	assert.deepStrictEqual(calls[0].body, { preset_name: 'runpod' });
	assert.deepStrictEqual(plugin.requiredApiKeys.map((/** @type {any} */ k) => k.key_name), ['RUNPOD_API_KEY']);
});

test('useStandin with startEndpoints starts the stand-in endpoints, and a refused start is not an error', async () => {
	for (const status of [202, 409, 400]) {
		const { plugin, calls } = standinPlugin({
			'PUT /api/config/my-preset/standin': { status: 200, body: { standin: { preset: 'runpod', until: '2026-11-16T23:00:00Z', replaces: 'kisski' } } },
			'GET /api/required-keys': { status: 200, body: { keys: [] } },
			'POST /api/config/provision': { status, body: { detail: 'x' } },
		});
		await plugin.useStandin('runpod', 'kisski', true);
		assert.deepStrictEqual(calls.map((c) => `${c.method} ${c.path}`),
			['PUT /api/config/my-preset/standin', 'GET /api/required-keys', 'POST /api/config/provision']);
	}
});

test('useStandin throws the server message on a 409 and does not refresh keys', async () => {
	const { plugin, calls } = standinPlugin({
		'PUT /api/config/my-preset/standin': { status: 409, body: { detail: 'No quota is exhausted any more.' } },
	});
	await assert.rejects(plugin.useStandin('runpod'), /No quota is exhausted any more\./);
	assert.deepStrictEqual(calls.map((c) => c.method), ['PUT']);
});

test('endStandin DELETEs the stand-in and refreshes required keys', async () => {
	const { plugin, calls } = standinPlugin({
		'DELETE /api/config/my-preset/standin': { status: 200, body: { standin: null } },
		'GET /api/required-keys': { status: 200, body: { keys: [{ key_name: 'KISSKI_API_KEY', header_name: 'X-Kisski-Api-Key' }] } },
	});
	await plugin.endStandin();
	assert.deepStrictEqual(calls.map((c) => `${c.method} ${c.path}`), ['DELETE /api/config/my-preset/standin', 'GET /api/required-keys']);
	assert.deepStrictEqual(plugin.requiredApiKeys.map((/** @type {any} */ k) => k.key_name), ['KISSKI_API_KEY']);
});

test('syncStandinState refreshes required keys only when the stand-in changed', async () => {
	const { plugin, calls } = standinPlugin({
		'PUT /api/config/my-preset/standin': { status: 200, body: { standin: { preset: 'runpod' } } },
		'GET /api/required-keys': { status: 200, body: { keys: [] } },
	});
	await plugin.useStandin('runpod');
	calls.length = 0;
	assert.strictEqual(await plugin.syncStandinState({ preset: 'runpod', until: 'x', replaces: 'kisski' }), false);
	assert.deepStrictEqual(calls, []);
	// The stand-in expired on the server: the user's own keys must be sent again.
	assert.strictEqual(await plugin.syncStandinState(null), true);
	assert.deepStrictEqual(calls.map((c) => `${c.method} ${c.path}`), ['GET /api/required-keys']);
	assert.strictEqual(await plugin.syncStandinState(undefined), false);
});

test('describeActiveStandin names the stand-in, its end and the exhausted provider when known', () => {
	const { plugin } = standinPlugin({});
	const standin = { preset: 'remote-mpcdf', until: '2026-11-16T23:00:00Z', replaces: 'kisski' };
	const d = new Date(standin.until);
	const hhmm = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
	assert.strictEqual(plugin.describeActiveStandin(standin, 'kisski'), `Using remote-mpcdf until ${hhmm} (KISSKI quota)`);
	assert.strictEqual(plugin.describeActiveStandin(standin, null), `Using remote-mpcdf until ${hhmm} (instead of kisski)`);
});

test('renderStandinLine (shared by the query dialog and Preferences) shows and hides the line', async () => {
	const { fakeNode } = require('./fake-dom.js');
	const { plugin } = standinPlugin({
		'PUT /api/config/my-preset/standin': { status: 200, body: {} },
		'GET /api/required-keys': { status: 200, body: { keys: [] } },
	});
	await plugin.useStandin('remote-mpcdf', 'kisski');
	const line = fakeNode();
	const text = fakeNode('span');
	plugin.renderStandinLine(line, text, { preset: 'remote-mpcdf', until: '2026-11-16T23:00:00Z', replaces: 'kisski' });
	assert.strictEqual(line.style.display, 'flex');
	assert.match(text.textContent, /^Using remote-mpcdf until \d\d:\d\d \(KISSKI quota\)$/);
	plugin.renderStandinLine(line, text, null);
	assert.strictEqual(line.style.display, 'none');
	plugin.renderStandinLine(null, null, null); // missing markup is ignored
});

test('endStandin forgets the exhausted provider', async () => {
	const { plugin } = standinPlugin({
		'PUT /api/config/my-preset/standin': { status: 200, body: {} },
		'DELETE /api/config/my-preset/standin': { status: 200, body: { standin: null } },
		'GET /api/required-keys': { status: 200, body: { keys: [] } },
	});
	await plugin.useStandin('remote-mpcdf', 'kisski');
	assert.strictEqual(plugin.standinProvider, 'kisski');
	await plugin.endStandin();
	assert.strictEqual(plugin.standinProvider, null);
});

test('fetchStandinOffer returns the offer, null when there is none, and null when the server cannot say', async () => {
	const withOffer = standinPlugin({ 'GET /api/config/standins': { status: 200, body: { offer: QUOTA_DETAIL } } });
	assert.deepStrictEqual(await withOffer.plugin.fetchStandinOffer(), QUOTA_DETAIL);
	assert.deepStrictEqual(withOffer.calls.map((c) => `${c.method} ${c.path}`), ['GET /api/config/standins']);
	const none = standinPlugin({ 'GET /api/config/standins': { status: 200, body: { offer: null } } });
	assert.strictEqual(await none.plugin.fetchStandinOffer(), null);
	const old = standinPlugin({}); // 404: a backend without the endpoint
	assert.strictEqual(await old.plugin.fetchStandinOffer(), null);
});

/**
 * Stubs for the toolbar "unavailable attachments" badge: one main window with the
 * badge button, the personal library selected, and an in-memory prefs store.
 * @returns {{ plugin: any, prefs: Map<string, any>, btn: any, badge: any }}
 */
function badgePlugin() {
	const { zotero, ioUtils, pathUtils } = makeStubs();
	const prefs = new Map();
	/** @param {Record<string, string>} attrs */
	const fakeElement = (attrs) => ({
		attrs,
		setAttribute(name, value) { this.attrs[name] = String(value); },
		removeAttribute(name) { delete this.attrs[name]; },
	});
	const btn = fakeElement({ hidden: 'true' });
	const badge = fakeElement({ value: '' });
	// A Zotero 7-10 window: the library UI lives in the document itself (no libraryViews).
	const win = {
		ZoteroPane: { getSelectedLibraryIDs: () => [1] },
		document: {
			querySelector: (sel) => ({ '.zotero-rag-unavailable-btn': btn, '.zotero-rag-unavailable-badge': badge })[sel] || null,
		},
	};
	zotero.Prefs = { get: (key) => prefs.get(key), set: (key, value) => { prefs.set(key, value); } };
	zotero.Users = { getCurrentUserID: () => 42 };
	zotero.Groups = { getByLibraryID: () => null };
	zotero.getMainWindows = () => [win];
	zotero.getActiveZoteroPane = () => ({ getSelectedLibraryIDs: () => [1] });
	const plugin = loadPlugin(zotero, ioUtils, pathUtils);
	return { plugin, prefs, btn, badge };
}

test('updateMissingFilesCount repaints the toolbar badge with the live count (#102)', () => {
	const { plugin, prefs, btn, badge } = badgePlugin();
	prefs.set('extensions.zotero-rag.missingFiles.u42', 17); // stale count from the last indexing run
	plugin.refreshUnavailableBadge();
	assert.strictEqual(badge.attrs.value, '17');
	assert.strictEqual(btn.attrs.hidden, undefined);

	// The Fix Unavailable dialog determined the real number.
	plugin.updateMissingFilesCount('u42', 3);
	assert.strictEqual(prefs.get('extensions.zotero-rag.missingFiles.u42'), 3);
	assert.strictEqual(badge.attrs.value, '3');

	plugin.updateMissingFilesCount('u42', 0);
	assert.strictEqual(btn.attrs.hidden, 'true');
});
