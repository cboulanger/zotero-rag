// Main plugin code

// @ts-check
/// <reference path="./toolkit.d.ts" />

// Wire console methods so messages appear in the Browser Console.
// log/info → logStringMessage (neutral); warn/error → nsIScriptError with severity flag.
// zotero-rag.js is loaded via loadSubScript where console may not exist — create it if needed.
;(function() {
	/** @type {Record<string, number>} */
	const nsFlags = { warn: 0x1, error: 0x0 };
	const makeLogger = (/** @type {string} */ level) => (/** @type {any[]} */ ...args) => {
		const msg = "[Zotero RAG] " + args.join(" ");
		if (level === "log" || level === "info") {
			// @ts-ignore
			Services.console.logStringMessage(msg);
		} else {
			// @ts-ignore
			const e = Cc["@mozilla.org/scripterror;1"].createInstance(Ci.nsIScriptError);
			// @ts-ignore
			e.init(msg, "", null, 0, 0, nsFlags[level], "chrome javascript");
			// @ts-ignore
			Services.console.logMessage(e);
		}
	};
	// @ts-ignore
	if (typeof console === "undefined") {
		// @ts-ignore - globalThis is available in Gecko
		globalThis.console = { log: makeLogger("log"), info: makeLogger("info"), warn: makeLogger("warn"), error: makeLogger("error") };
	} else {
		["log", "info", "warn", "error"].forEach(level => { /** @type {any} */ (console)[level] = makeLogger(level); });
	}
})();


/**
 * @typedef {Object} Library
 * @property {string} id - Library ID
 * @property {string} name - Library name
 * @property {'user'|'group'} type - Library type
 */

/**
 * @typedef {Object} QueryResult
 * @property {string} question - Original question
 * @property {string} answer - Generated answer
 * @property {string} answer_format - Format of answer: "text", "html", or "markdown"
 * @property {Array<SourceCitation>} sources - Source citations
 * @property {Array<string>} library_ids - Libraries queried
 * @property {string|null} [model_name] - LLM model used for answering
 * @property {Array<string>} [agents_used] - Agent(s) dispatched to answer
 * @property {Array<string>} [source_refs] - Opaque evidence refs this turn produced, echoed back on the next follow-up
 * @property {Record<string, number>} [library_document_counts] - Indexed document count per library ID
 * @property {Record<string, any>|null} [trace] - Full execution trace, populated when include_trace=true
 * @property {string} [status] - "complete" | "needs_client_evidence" | "needs_clarification"
 * @property {string|null} [clarification_message] - Human-readable narrowing prompt, populated when status is "needs_clarification"
 * @property {Array<{author: string, year: number|null, title_keywords: Array<string>}>} [citation_targets] - populated when status is "needs_client_evidence"
 * @property {any} [query_plan] - echo of the routing plan; present when status is "needs_client_evidence" or "needs_clarification" — pass through unchanged on resubmit
 * @property {UsageCost[]} [costs] - estimated costs of this request's calls to paid providers
 */


/**
 * @typedef {Object} SourceCitation
 * @property {string} item_id - Zotero item ID
 * @property {string} library_id - Zotero library ID
 * @property {string} title - Document title
 * @property {number|null} page_number - Page number (if available)
 * @property {string|null} text_anchor - Text anchor (first 5 words)
 * @property {number} relevance_score - Relevance score
 */

/**
 * @typedef {Object} QueryOptions
 * @property {number} [topK] - Number of chunks to retrieve (default: 5)
 * @property {number} [minScore] - Minimum similarity score (default: 0.5)
 * @property {string} [llmModel] - LLM model override (must be in preset's model list)
 * @property {boolean} [enableRouting] - When false, skips routing and runs pure-RAG mode (default: true)
 * @property {boolean} [enableReranking] - When false, skips the preset's re-ranking step (default: true)
 * @property {boolean} [includeTrace] - When true, request a full execution trace from the backend
 * @property {any} [clientEvidence] - Citation-mention evidence gathered client-side, sent back on the resubmit half of the two-phase "needs_client_evidence" flow
 * @property {any} [queryPlan] - The `query_plan` echoed back from a prior `needs_client_evidence` response, so the backend can skip re-running the routing LLM call
 * @property {Array<Object>} [conversationHistory] - Prior follow-up turns to echo back
 * @property {boolean} [forceFreshRetrieval] - Ignore conversationHistory for this turn's routing
 */

/**
 * A preset that can stand in while a provider's quota is used up (POST /api/query 503).
 * @typedef {Object} StandinChoice
 * @property {string} preset - Preset name
 * @property {'free'|'paid'|string} cost - What using it costs
 * @property {string} label - Short description of the preset
 * @property {string[]} needs - What must happen first: `login:<provider>`, `key:<KEY_NAME>`
 */

/**
 * The structured detail of a `quota_exhausted` 503 from POST /api/query.
 * @typedef {Object} QuotaExhaustedDetail
 * @property {'quota_exhausted'} code
 * @property {string} message - Human-readable message (reset time in UTC)
 * @property {string} side - Exhausted side, e.g. `embedding` or `llm`
 * @property {string} provider - Provider id
 * @property {string} available_at - ISO datetime when the quota resets
 * @property {StandinChoice[]} standins - Ranked stand-ins, in the server's order
 */

/**
 * The caller's active stand-in as reported by GET /api/config.
 * @typedef {Object} ActiveStandin
 * @property {string} preset - The stand-in preset now answering queries
 * @property {string} until - ISO datetime when it ends
 * @property {string} replaces - The preset it replaces
 */


/**
 * @typedef {Object} BackendVersion
 * @property {string} api_version - Backend API version string
 * @property {string} service - Service name
 */

/**
 * How long to wait after the last edit to an item before pushing its
 * metadata to the backend — collapses rapid successive field edits
 * (e.g. typing a title, then adding tags) into one request.
 */
const METADATA_DEBOUNCE_MS = 4000;

/**
 * Retrieval/answer-diversity tuning knobs — configured in Preferences (see
 * preferences.js's "Retrieval Tuning" section), sent on every query rather
 * than being per-query dialog options. `prefKey` is the suffix after
 * `extensions.zotero-rag.`; `apiKey` is the field name in the /api/query
 * request body. Defaults here must match the backend's own hardcoded
 * defaults in backend/services/rag_engine.py (_DIVERSITY_FLOOR etc.) — kept
 * in sync manually since the two run in separate processes/languages.
 * @type {Array<{prefKey: string, apiKey: string, default: number, label: string, description: string}>}
 */
const DIVERSITY_TUNING_FIELDS = [
	{
		prefKey: 'diversityFloor', apiKey: 'diversity_floor', default: 3,
		label: 'Diversity floor',
		description: 'Minimum distinct documents required before retrieval broadens its search.',
	},
	{
		prefKey: 'diversityEscalationFactor', apiKey: 'diversity_escalation_factor', default: 3,
		label: 'Escalation factor',
		description: 'Multiplier applied to the search size when broadening.',
	},
	{
		prefKey: 'diversityEscalationMaxTopK', apiKey: 'diversity_escalation_max_top_k', default: 30,
		label: 'Escalation ceiling',
		description: 'Maximum search size after broadening.',
	},
	{
		prefKey: 'maxChunksPerDocument', apiKey: 'max_chunks_per_document', default: 4,
		label: 'Max passages per document',
		description: 'Passages from a single document allowed into the answer context.',
	},
	{
		prefKey: 'lowDiversityAvailableFloor', apiKey: 'low_diversity_available_floor', default: 3,
		label: 'Single-source retry floor',
		description: 'Minimum sources available before an answer citing only one is retried.',
	},
];

/**
 * Main plugin class for Zotero RAG integration.
 */
/**
 * Diagnostics fields to merge into a retry helper's failure result when the upload
 * threw: the thrown Error carries `diagnostics` / `pluginDiag` (see
 * RemoteIndexer._uploadAttachment's includeDiagnostics option).
 * @param {any} err
 * @param {boolean} includeDiagnostics
 * @returns {{backendDiag?: any, pluginDiag?: any}}
 */
function errorDiag(err, includeDiagnostics) {
	if (!includeDiagnostics) return {};
	return { backendDiag: (err && err.diagnostics) ?? null, pluginDiag: (err && err.pluginDiag) ?? null };
}

/**
 * Thrown by submitQuery when a provider's quota is used up for a while; `detail`
 * lists the presets that can stand in until it resets.
 */
class QuotaExhaustedError extends Error {
	/** @param {QuotaExhaustedDetail} detail */
	constructor(detail) {
		super(detail.message);
		this.name = 'QuotaExhaustedError';
		/** @type {QuotaExhaustedDetail} */
		this.detail = detail;
	}
}

/** Pref holding the stand-in preset the required-keys cache was last filled for. */
const STANDIN_PREF = 'extensions.zotero-rag.activeStandin';

/** Observer topic for cross-window preset-switch notifications. */
const PRESET_CHANGED_TOPIC = 'zotero-rag:preset-changed';

class ZoteroRAGPlugin {
	constructor() {
		/** @type {string|null} */
		this.id = null;

		/** @type {string|null} */
		this.version = null;

		/** @type {string|null} */
		this.rootURI = null;

		/** @type {boolean} */
		this.initialized = false;

		/** @type {Array<string>} */
		this.addedElementIDs = [];

		/** @type {string|null} */
		this.backendURL = null;

		/** @type {string} */
		this.zoteroApiKey = '';

		/** @type {boolean} */
		this._wizardAutoLaunchedThisSession = false;

		/** @type {Set<string>} */
		this.activeQueries = new Set();

		/** @type {string|null} Provider whose used-up quota the active stand-in covers (known once chosen here) */
		this.standinProvider = null;

		/**
		 * Endpoint side states (ZoteroRAGPresetDialog.sideStates) last shown by Preferences or the
		 * Configure preset dialog; the dialog tells the other windows when it finds them changed.
		 * @type {string|null}
		 */
		this.presetSideStates = null;

		/** @type {number} */
		this.maxConcurrentQueries = 5;

		/**
		 * API key requirements fetched from the backend. Cached in Zotero prefs.
		 * @type {Array<{key_name: string, header_name: string, description: string, required_for: string[]}>}
		 */
		this.requiredApiKeys = [];

		/**
		 * Cached set of library IDs that are auto-indexed on the server (derived from
		 * the registered read-only auto-index keys). Null until first fetched.
		 * @type {Set<string>|null}
		 */
		this._autoIndexedIds = null;

		/** @type {number} Timestamp (ms) of the last auto-index registry fetch. */
		this._autoIndexedIdsFetchedAt = 0;

		/** @type {Window|null} */
		this._dialogWindow = null;

		/** @type {Window|null} */
		this._setupWizardWindow = null;

		/** @type {Window|null} */
		this._autoindexStatusWindow = null;

		/** @type {Window|null} */
		this._presetDialogWindow = null;

		/** @type {Record<string, string>|undefined} One-time provisioning credentials, memory only. */
		this._sessionKeys = undefined;

		// Set by dialog.js's init() to the live ZoteroRAGDialog object (not just its
		// window), so other windows (e.g. the autoindex-status dialog) can read its
		// isOperationInProgress flag without reaching into window internals themselves.
		/** @type {any|null} */
		this._dialogInstance = null;

		/** @type {string|null} */
		this._notifierID = null;

		/** @type {import('./toolkit.d.ts').Toolkit} */
		// @ts-ignore - Initialized in init() method
		this.toolkit = null;
	}

	/**
	 * Initialize the plugin.
	 * @param {Object} config - Plugin configuration
	 * @param {string} config.id - Plugin ID
	 * @param {string} config.version - Plugin version
	 * @param {string} config.rootURI - Plugin root URI
	 * @returns {void}
	 */
	init({ id, version, rootURI }) {
		if (this.initialized) return;
		this.id = id;
		this.version = version;
		this.rootURI = rootURI;
		this.initialized = true;

		// Initialize Zotero Plugin Toolkit
		// The bundle creates a global var ZoteroPluginToolkit
		// @ts-ignore - ZoteroPluginToolkit is a global variable created by the bundled toolkit
		if (typeof ZoteroPluginToolkit !== 'undefined') {
			// @ts-ignore - ZoteroPluginToolkit is a global variable
			this.toolkit = ZoteroPluginToolkit.createToolkit({ id, version, rootURI });
			this.log('Toolkit initialized successfully');
		} else {
			this.log('WARNING: Toolkit bundle not loaded');
		}

		// Load backend URL from preferences (default: localhost:8119)
		this.backendURL = (Zotero.Prefs.get('extensions.zotero-rag.backendURL', true) || 'http://localhost:8119').replace(/\/+$/, '');

		// Load the personal Zotero API key (required when backend is on a remote host)
		this.zoteroApiKey = Zotero.Prefs.get('extensions.zotero-rag.zoteroApiKey', true) || '';

		// Load cached required API keys list (refreshed on each successful backend connection)
		try {
			const cached = Zotero.Prefs.get('extensions.zotero-rag.requiredApiKeys', true) || '[]';
			this.requiredApiKeys = JSON.parse(cached);
		} catch (_) {
			this.requiredApiKeys = [];
		}

		// Watch for permanent item deletions (removes indexed chunks) and
		// metadata edits (pushes an updated payload) to the backend.
		this._notifierID = Zotero.Notifier.registerObserver(
			{
				notify: (/** @type {string} */ event, /** @type {string} */ type, /** @type {number[]} */ ids, /** @type {Record<number, {libraryID: number, key: string}>} */ extraData) => {
					if (type !== 'item') return;
					if (event === 'delete') {
						for (const id of ids) {
							const { libraryID, key } = extraData[id] || {};
							if (!libraryID || !key) continue;
							const backendLibraryId = this.getBackendLibraryId(libraryID);
							const url = `${this.backendURL}/api/libraries/${backendLibraryId}/items/${key}/chunks`;
							fetch(url, { method: 'DELETE', headers: this.getAuthHeaders() })
								.catch(e => console.warn(`Failed to delete chunks for item ${key}: ${e.message}`));
						}
					} else if (event === 'modify') {
						for (const id of ids) {
							try {
								const item = Zotero.Items.get(id);
								if (!item || !item.isRegularItem()) continue;
								const backendLibraryId = this.getBackendLibraryId(item.libraryID);
								const snapshot = {
									item_key: item.key,
									title: item.getField('title') || null,
									authors: this._extractAuthors(item),
									tags: this._extractTags(item),
									year: this._extractYear(item),
									item_type: item.itemType || null,
									item_version: item.version || 0,
									zotero_modified: item.dateModified || new Date().toISOString(),
								};
								TaskQueue.enqueue('metadata', `${backendLibraryId}:${item.key}`, snapshot, METADATA_DEBOUNCE_MS);
							} catch (e) {
								console.warn(`Failed to enqueue metadata update for item id ${id}: ${e.message}`);
							}
						}
					}
				}
			},
			['item']
		);

		// Register the metadata dispatcher and start the queue's heartbeat.
		// Groups ready tasks by library_id (the key format is "libraryId:itemKey",
		// set by the notifier above) since the backend call is per-library.
		TaskQueue.registerDispatcher('metadata', async (/** @type {any[]} */ tasks) => {
			/** @type {Map<string, any[]>} */
			const byLibrary = new Map();
			for (const task of tasks) {
				const libraryId = task.key.split(':')[0];
				if (!byLibrary.has(libraryId)) byLibrary.set(libraryId, []);
				/** @type {any[]} */ (byLibrary.get(libraryId)).push(task);
			}
			const succeededKeys = new Set();
			let failed = false;
			for (const [libraryId, libTasks] of byLibrary) {
				try {
					const response = await fetch(`${this.backendURL}/api/index/items/metadata`, {
						method: 'POST',
						headers: this.getAuthHeaders({ 'Content-Type': 'application/json' }),
						body: JSON.stringify({
							library_id: libraryId,
							items: libTasks.map(t => t.payload),
						}),
					});
					if (!response.ok) throw new Error(`HTTP ${response.status}`);
					for (const t of libTasks) succeededKeys.add(t.key);
				} catch (e) {
					failed = true;
					console.warn(`Metadata dispatch failed for library ${libraryId}: ${/** @type {Error} */ (e).message}`);
				}
			}
			return { succeededKeys, failed };
		});
		TaskQueue.start();
		IndexedTags.init(this);
	}

	/**
	 * Return HTTP headers to include in all backend requests.
	 * Adds X-Zotero-API-Key when a personal Zotero API key is configured.
	 * @param {Record<string, string>} [extra] - Additional headers to merge
	 * @returns {Record<string, string>}
	 */
	getAuthHeaders(extra = {}) {
		/** @type {Record<string, string>} */
		const headers = { ...extra };
		if (this.zoteroApiKey) {
			headers['X-Zotero-API-Key'] = this.zoteroApiKey;
		}
		// Include any service API keys the user has configured
		for (const keyInfo of this.requiredApiKeys) {
			const value = Zotero.Prefs.get(`extensions.zotero-rag.serviceApiKey.${keyInfo.key_name}`, true) || '';
			headers[keyInfo.header_name] = value;
		}
		return headers;
	}

	/**
	 * True if the configured backend URL points at a loopback address, where
	 * the backend skips Zotero-key auth entirely (single trusted local user).
	 * @returns {boolean}
	 */
	isLoopbackBackend() {
		try {
			const host = new URL(this.backendURL).hostname;
			return host === 'localhost' || host === '127.0.0.1';
		} catch (_) {
			return false;
		}
	}

	/**
	 * Validate a Zotero API key against the backend and return the caller's
	 * identity. Does not read or write any pref — callers pass the candidate
	 * key explicitly so it can be checked before being saved.
	 * @param {string} candidateKey
	 * @returns {Promise<{authorized: true, loopback: boolean, user_id?: number, username?: string, targets?: string[]}>}
	 * @throws {Error} with a `status` property set to the HTTP status code, and
	 *   a message taken from the response's `detail` field, on 401/403/503.
	 */
	async checkZoteroIdentity(candidateKey) {
		const response = await fetch(`${this.backendURL}/api/auth/whoami`, {
			headers: candidateKey ? { 'X-Zotero-API-Key': candidateKey } : {},
		});
		if (!response.ok) {
			const body = await response.json().catch(() => ({}));
			const err = /** @type {Error & {status?: number}} */ (new Error(body.detail || `HTTP ${response.status}`));
			err.status = response.status;
			throw err;
		}
		return response.json();
	}

	/**
	 * Log a debug message.
	 * @param {string} msg - Message to log
	 * @returns {void}
	 */
	log(msg) {
		console.log(msg);
	}

	/**
	 * Add plugin UI elements to a window. Does nothing for UI the window already has:
	 * startup() adds to every open window and Zotero's onMainWindowLoad can follow for the same one.
	 *
	 * The Tools menu item belongs to the window. The toolbar buttons belong to a library view
	 * (see addToLibraryView()): Zotero 11 can have several library tabs per window, each with its
	 * own items toolbar, and calls onMainWindowLoad before any of them exist, so each view gets
	 * its buttons from onLibraryViewLoad. Views that are already loaded get them here.
	 * @param {Window} window - Zotero window
	 * @returns {void}
	 */
	addToWindow(window) {
		let doc = window.document;
		const iconURL = `chrome://zotero-rag/content/icons/ask-rag.svg`;
		const ui = this.toolkit.uiTool;

		// Add menu item with icon under Tools menu
		let toolsMenu = doc.getElementById('menu_ToolsPopup');
		if (toolsMenu && !doc.getElementById('zotero-rag-ask-question')) {
			const menuitem = ui.createElement(doc, 'menuitem', {
				namespace: 'xul',
				id: 'zotero-rag-ask-question',
				classList: ['menuitem-iconic'],
				attributes: {
					label: 'Zotero RAG: Ask Question...',
					image: iconURL,
					// Zotero 11 (Firefox 153) renders menu icons as <html:img> driven by
					// --menuitem-icon; `image` still covers Zotero 7-10.
					style: `--menuitem-icon: url("${iconURL}")`,
				},
				listeners: [{ type: 'command', listener: async () => this.openQueryDialog(window) }],
			});
			toolsMenu.appendChild(menuitem);
			this.storeAddedElement(menuitem);
		}

		for (const view of this._getLibraryViews(window)) {
			this.addToLibraryView(window, view);
		}
		// BC(<11): the library UI belongs to ZoteroPane itself, which dispatches collection changes.
		if (!this._hasLibraryViews(window)) {
			this._wrapCollectionSelected(window, /** @type {any} */ (window).ZoteroPane);
		}
	}

	/**
	 * Whether the window's ZoteroPane has Zotero 11's library views.
	 * @param {Window} window - Zotero main window
	 * @returns {boolean}
	 */
	_hasLibraryViews(window) {
		const pane = /** @type {any} */ (window).ZoteroPane;
		return !!pane && Array.isArray(pane.libraryViews);
	}

	/**
	 * The loaded library views of a window. Zotero 11: the `<library-view>` elements of its
	 * library tabs (a window may have none). BC(<11): a stand-in for the window's single
	 * library UI, whose elements live in the document itself.
	 * @param {Window} window - Zotero main window
	 * @returns {any[]}
	 */
	_getLibraryViews(window) {
		const pane = /** @type {any} */ (window).ZoteroPane;
		if (!pane) return [];
		if (this._hasLibraryViews(window)) {
			return pane.libraryViews.filter((/** @type {any} */ view) => view && view.loaded !== false);
		}
		const doc = window.document;
		return [{
			legacy: true,
			getElement: (/** @type {string} */ id) => doc.getElementById(id),
			querySelector: (/** @type {string} */ selector) => doc.querySelector(selector),
			querySelectorAll: (/** @type {string} */ selector) => doc.querySelectorAll(selector),
		}];
	}

	/**
	 * Add the toolbar buttons to one library view. The buttons carry classes, not ids, because
	 * a window can hold several views and ids must stay unique.
	 * Called from onLibraryViewLoad (Zotero 11) and from addToWindow().
	 * @param {Window} window - Zotero main window
	 * @param {any} view - a `<library-view>`, or the legacy stand-in from _getLibraryViews()
	 * @returns {void}
	 */
	addToLibraryView(window, view) {
		if (!view || view.loaded === false) return;
		const doc = window.document;
		const iconURL = `chrome://zotero-rag/content/icons/ask-rag.svg`;
		const ui = this.toolkit.uiTool;

		const toolbar = view.getElement('zotero-items-toolbar');
		if (toolbar && !toolbar.querySelector('.zotero-rag-ask-btn')) {
			// RAG ask-question toolbar button — inserted before the flex spacer that
			// separates built-in buttons from the search bar (end of native icon group).
			const spacerNode = toolbar.querySelector(':scope > [flex="1"]');
			const ragBtn = ui.createElement(doc, 'toolbarbutton', {
				namespace: 'xul',
				classList: ['zotero-rag-added', 'zotero-rag-ask-btn'],
				attributes: { tooltiptext: 'Ask a question (Zotero RAG)' },
				styles: { listStyleImage: `url(${iconURL})` },
				listeners: [{ type: 'command', listener: () => this.openQueryDialog(window) }],
			});
			toolbar.insertBefore(ragBtn, spacerNode || null);

			// Badge-style button for missing attachments
			// @ts-ignore
			const btn = /** @type {any} */ (doc.createXULElement('toolbarbutton'));
			btn.classList.add('zotero-rag-added', 'zotero-rag-unavailable-btn');
			btn.setAttribute('hidden', 'true');
			btn.setAttribute('tooltiptext', 'Missing attachment files — click to find and fix');
			btn.style.cssText = [
				'position:relative',
				'margin-left:6px',
				'padding:2px 4px',
				'min-width:0',
				'-moz-appearance:none',
				'appearance:none',
				'background:none',
				'border:none',
				'cursor:pointer',
			].join(';');

			// @ts-ignore
			const icon = /** @type {any} */ (doc.createXULElement('label'));
			icon.setAttribute('value', '\u26A0');  // ⚠
			icon.style.cssText = 'font-size:14px; color:#cc6600; pointer-events:none;';
			btn.appendChild(icon);

			// @ts-ignore
			const badge = /** @type {any} */ (doc.createXULElement('label'));
			badge.classList.add('zotero-rag-unavailable-badge');
			badge.setAttribute('value', '');
			badge.style.cssText = [
				'position:absolute',
				'top:-4px',
				'right:-6px',
				'min-width:14px',
				'height:14px',
				'background:#cc0000',
				'color:#fff',
				'font-size:9px',
				'font-weight:bold',
				'border-radius:7px',
				'text-align:center',
				'padding:0 3px',
				'pointer-events:none',
				'line-height:14px',
			].join(';');
			btn.appendChild(badge);

			btn.addEventListener('click', () => this.openFixUnavailableDialog(window));
			toolbar.appendChild(btn);
			// Initial async scan
			this._scanUnavailableCount(window);
		}

		// Zotero 11: each view handles its own collection changes; ZoteroPane.onCollectionSelected
		// only forwards calls made through ZoteroPane, so a wrapper there would never see a click.
		if (!view.legacy) this._wrapCollectionSelected(window, view);
	}

	/**
	 * Remove the toolbar buttons from one library view (onLibraryViewUnload).
	 * @param {Window} _window - Zotero main window
	 * @param {any} view - a `<library-view>`
	 * @returns {void}
	 */
	removeFromLibraryView(_window, view) {
		if (!view) return;
		for (const el of Array.from(view.querySelectorAll?.('.zotero-rag-added') || [])) {
			/** @type {any} */ (el).remove();
		}
		this._unwrapCollectionSelected(view);
	}

	/**
	 * Wrap `onCollectionSelected` to refresh the unavailable-attachments badge on both collection
	 * and library switches. This is the only reliable hook: the Notifier 'collection' select event
	 * does not fire when switching between libraries (only within a library).
	 * @param {Window} window - Zotero main window
	 * @param {any} target - ZoteroPane (BC(<11)) or a `<library-view>` (Zotero 11)
	 * @returns {void}
	 */
	_wrapCollectionSelected(window, target) {
		if (!target || target._zoteroRagOrigOnCollectionSelected) return;
		const orig = target.onCollectionSelected;
		if (typeof orig !== 'function') return;
		target._zoteroRagOrigOnCollectionSelected = orig;
		target.onCollectionSelected = async (/** @type {any[]} */ ...args) => {
			const result = await orig.apply(target, args);
			clearTimeout(this._unavailableScanTimeout);
			this._unavailableScanTimeout = setTimeout(() => this._scanUnavailableCount(window), 150);
			return result;
		};
	}

	/**
	 * Undo _wrapCollectionSelected().
	 * @param {any} target - ZoteroPane or a `<library-view>`
	 * @returns {void}
	 */
	_unwrapCollectionSelected(target) {
		if (target && target._zoteroRagOrigOnCollectionSelected) {
			target.onCollectionSelected = target._zoteroRagOrigOnCollectionSelected;
			delete target._zoteroRagOrigOnCollectionSelected;
		}
	}

	/**
	 * Add plugin UI to all open Zotero windows.
	 * @returns {void}
	 */
	addToAllWindows() {
		var windows = Zotero.getMainWindows();
		for (let win of windows) {
			if (!win.ZoteroPane) continue;
			this.addToWindow(win);
		}
	}

	/**
	 * Store reference to added DOM element for cleanup.
	 * @param {Element} elem - Element with id attribute
	 * @returns {void}
	 */
	storeAddedElement(elem) {
		if (!elem.id) {
			throw new Error("Element must have an id");
		}
		this.addedElementIDs.push(elem.id);
	}

	/**
	 * Remove plugin UI from a window.
	 * @param {Window} window - Zotero window
	 * @returns {void}
	 */
	removeFromWindow(window) {
		var doc = window.document;
		// Remove all elements added to DOM
		for (let id of this.addedElementIDs) {
			doc.getElementById(id)?.remove();
		}
		// Toolbar buttons of every library view, loaded or not
		for (const el of Array.from(doc.querySelectorAll('.zotero-rag-added'))) {
			el.remove();
		}
		doc.querySelector('[href="zotero-rag.ftl"]')?.remove();
		const pane = /** @type {any} */ (window.ZoteroPane);
		this._unwrapCollectionSelected(pane);
		if (pane && Array.isArray(pane.libraryViews)) {
			for (const view of pane.libraryViews) this._unwrapCollectionSelected(view);
		}
	}

	/**
	 * Remove plugin UI from all open Zotero windows.
	 * @returns {void}
	 */
	removeFromAllWindows() {
		var windows = Zotero.getMainWindows();
		for (let win of windows) {
			if (!win.ZoteroPane) continue;
			this.removeFromWindow(win);
		}
		if (this._notifierID) {
			Zotero.Notifier.unregisterObserver(this._notifierID);
			this._notifierID = null;
		}
		TaskQueue.stop();
		IndexedTags.shutdown();
	}

	/**
	 * Main plugin entry point.
	 * @returns {Promise<void>}
	 */
	async main() {
		this.log(`Plugin initialized with backend URL: ${this.backendURL}`);

		// Check backend version compatibility
		try {
			await this.checkBackendVersion();
		} catch (e) {
			const errorMessage = e instanceof Error ? e.message : String(e);
			this.log(`Backend not available: ${errorMessage}`);
			// @ts-ignore
			const status = e && e.status;
			if ((status === 401 || status === 403) && !this.isLoopbackBackend() && !this._wizardAutoLaunchedThisSession) {
				this._wizardAutoLaunchedThisSession = true;
				const win = Zotero.getMainWindow();
				if (win) this.openSetupWizard(win);
			}
			return;
		}

		// Log backend service configuration and DB statistics
		try {
			await this.logServerInfo();
		} catch (e) {
			this.log(`Could not fetch server info: ${e instanceof Error ? e.message : String(e)}`);
		}
	}

	/**
	 * Check backend version for compatibility.
	 * @returns {Promise<string>} Backend version string
	 * @throws {Error & {status?: number}} If backend is not reachable or returns error.
	 *   `status` is set to the HTTP status code when the server responded (e.g. 401/403),
	 *   and left undefined for network-level failures (server unreachable).
	 */
	async checkBackendVersion() {
		if (!this.backendURL) {
			throw new Error('Backend URL not configured');
		}

		let response;
		try {
			response = await fetch(`${this.backendURL}/api/version`, {
				headers: this.getAuthHeaders()
			});
		} catch (e) {
			const errorMessage = e instanceof Error ? e.message : String(e);
			throw new Error(`Failed to check backend version: ${errorMessage}`);
		}
		if (!response.ok) {
			const body = await response.json().catch(() => ({}));
			const err = /** @type {Error & {status?: number}} */ (
				new Error(`GET /api/version: HTTP ${response.status}${body.detail ? ` — ${body.detail}` : ''}`)
			);
			err.status = response.status;
			throw err;
		}
		const data = /** @type {BackendVersion} */ (await response.json());
		this.log(`Backend version: ${data.api_version}`);

		// TODO: Add version compatibility checking
		// Refresh the list of required API keys from the server
		await this.fetchRequiredApiKeys();
		return data.api_version;
	}

	/**
	 * Fetch the status and sides endpoints and log the service configuration,
	 * vector DB statistics and the backend plugins that are loaded.
	 * @returns {Promise<void>}
	 */
	async logServerInfo() {
		const headers = this.getAuthHeaders();
		const [statusResponse, sidesResponse] = await Promise.all([
			fetch(`${this.backendURL}/status`, { headers }),
			fetch(`${this.backendURL}/sides`, { headers }),
		]);
		if (statusResponse.ok) {
			/** @type {{preset:{name:string,description:string,memory_budget_gb:number}, rag:{top_k:number,score_threshold:number,max_chunk_size:number}, vector_db:{path:string|null,chunks:number,indexed_documents:number,libraries_count:number}, plugins:Array<{id:string,status:string,version?:string,error?:string}>}} */
			const info = await statusResponse.json();
			const { preset, rag, vector_db, plugins } = info;
			this.log(`Preset: ${preset.name} — ${preset.description} (${preset.memory_budget_gb} GB)`);
			this.log(`RAG: top_k=${rag.top_k}, score_threshold=${rag.score_threshold}, chunk_size=${rag.max_chunk_size}`);
			this.log(`Vector DB: ${vector_db.chunks} chunks, ${vector_db.indexed_documents} documents, ${vector_db.libraries_count} libraries (${vector_db.path})`);
			this.log(`Backend plugins: ${(plugins || []).map((p) => `${p.id}${p.status === 'loaded' ? '' : ` (${p.status})`}`).join(', ')}`);
		}
		if (sidesResponse.ok) {
			/** @type {{preset:string, sides:Record<string, {model_type:string, model_name:string, base_url:string|null, embedding_dim?:number|null, distance?:string|null, max_context_length?:number, temperature?:number, served_by:{plugin:string|null, available:boolean}}>}} */
			const data = await sidesResponse.json();
			for (const [side, cfg] of Object.entries(data.sides || {})) {
				const where = cfg.base_url ? ` @ ${cfg.base_url}` : '';
				const via = cfg.served_by && cfg.served_by.plugin ? ` via ${cfg.served_by.plugin}` : '';
				let extra = '';
				if (side === 'embedding') extra = ` (${cfg.embedding_dim}-dim, ${cfg.distance})`;
				else if (side === 'llm') extra = ` (ctx ${cfg.max_context_length}, temp ${cfg.temperature})`;
				this.log(`${side}: [${cfg.model_type}] ${cfg.model_name}${where}${via}${extra}`);
			}
		}
	}

	/**
	 * Tell every open plugin window (Preferences pane, auto-index status
	 * dialog) that the backend's active preset changed, so each can refresh
	 * its own view. `source` identifies the sender, which ignores its own
	 * notification (see observePresetChanged).
	 * @param {string} source
	 * @returns {void}
	 */
	notifyPresetChanged(source) {
		Services.obs.notifyObservers(null, PRESET_CHANGED_TOPIC, source);
	}

	/**
	 * Call `callback` whenever another window reports a preset switch via
	 * notifyPresetChanged. The observer is removed when `win` unloads.
	 * @param {Window} win - Window whose lifetime bounds the subscription
	 * @param {string} source - This window's sender id; its own notifications are ignored
	 * @param {() => void} callback
	 * @returns {void}
	 */
	observePresetChanged(win, source, callback) {
		const observer = {
			/** @param {unknown} _subject @param {string} _topic @param {string} data */
			observe: (_subject, _topic, data) => {
				if (data !== source) callback();
			},
		};
		Services.obs.addObserver(observer, PRESET_CHANGED_TOPIC);
		win.addEventListener('unload', () => Services.obs.removeObserver(observer, PRESET_CHANGED_TOPIC), { once: true });
	}

	/**
	 * Fetch the list of API keys required by the backend preset and cache them.
	 * Silently no-ops if the server is unreachable.
	 * @returns {Promise<void>}
	 */
	async fetchRequiredApiKeys() {
		try {
			const resp = await fetch(`${this.backendURL}/api/required-keys`, {
				headers: this.getAuthHeaders({ 'Content-Type': 'application/json' }),
			});
			if (!resp.ok) return;
			const data = await resp.json();
			this.requiredApiKeys = data.keys || [];
			Zotero.Prefs.set('extensions.zotero-rag.requiredApiKeys', JSON.stringify(this.requiredApiKeys), true);
		} catch (e) {
			this.log('Could not fetch required API keys: ' + e);
		}
	}

	/**
	 * Use `presetName` as a stand-in until the exhausted quota resets (the server decides
	 * how long), then refresh the required-keys cache so the stand-in's keys are sent.
	 * @param {string} presetName
	 * @param {string|null} [provider] - The provider whose quota ran out, shown in the active-stand-in line
	 * @param {boolean} [startEndpoints] - Also start the stand-in's endpoints (when nothing, such as a
	 *   login, has to happen first). A start the server refuses or already runs is left to the dialogs.
	 * @returns {Promise<void>}
	 * @throws {Error} With the server's message when it refuses (e.g. 409: no quota is exhausted any more)
	 */
	async useStandin(presetName, provider = null, startEndpoints = false) {
		const response = await fetch(`${this.backendURL}/api/config/my-preset/standin`, {
			method: 'PUT',
			headers: this.getAuthHeaders({ 'Content-Type': 'application/json' }),
			body: JSON.stringify({ preset_name: presetName }),
		});
		if (!response.ok) {
			const data = /** @type {any} */ (await response.json().catch(() => ({})));
			throw new Error(typeof data.detail === 'string' ? data.detail : `HTTP ${response.status}`);
		}
		this._setStandinPref(presetName);
		this.standinProvider = provider;
		await this.fetchRequiredApiKeys();
		if (startEndpoints) {
			try {
				const started = await fetch(`${this.backendURL}/api/config/provision`, { method: 'POST', headers: this.getAuthHeaders() });
				if (!started.ok) this.log(`Starting the endpoints of ${presetName}: HTTP ${started.status}`);
			} catch (e) {
				this.log(`Could not start the endpoints of ${presetName}: ${e}`);
			}
		}
		this._notifyStandinChanged();
	}

	/**
	 * The stand-ins on offer for a used-up quota, asked for outside a failed query (the
	 * dialogs ask when they find a side down). Null when nothing is on offer: no quota is
	 * used up for long, a stand-in already answers, or the server cannot say.
	 * @returns {Promise<QuotaExhaustedDetail|null>}
	 */
	async fetchStandinOffer() {
		try {
			const response = await fetch(`${this.backendURL}/api/config/standins`, { headers: this.getAuthHeaders() });
			if (!response.ok) return null;
			const data = /** @type {{offer?: QuotaExhaustedDetail|null}} */ (await response.json());
			return data && data.offer ? data.offer : null;
		} catch (e) {
			this.log('Could not fetch the stand-in offer: ' + e);
			return null;
		}
	}

	/**
	 * End the active stand-in now, so the user's own preset (and keys) apply again.
	 * @returns {Promise<void>}
	 * @throws {Error} When the server refuses
	 */
	async endStandin() {
		const response = await fetch(`${this.backendURL}/api/config/my-preset/standin`, {
			method: 'DELETE',
			headers: this.getAuthHeaders(),
		});
		if (!response.ok) {
			const data = /** @type {any} */ (await response.json().catch(() => ({})));
			throw new Error(typeof data.detail === 'string' ? data.detail : `HTTP ${response.status}`);
		}
		this._setStandinPref('');
		this.standinProvider = null;
		await this.fetchRequiredApiKeys();
		this._notifyStandinChanged();
	}

	/**
	 * Bring the required-keys cache in step with the stand-in GET /api/config reports:
	 * when it started or ended elsewhere (e.g. it expired on the server), refetch the keys.
	 * Does nothing when `standin` is undefined (the server did not say).
	 * @param {ActiveStandin|null|undefined} standin
	 * @returns {Promise<boolean>} true when the cache was refreshed
	 */
	async syncStandinState(standin) {
		if (standin === undefined) return false;
		const current = standin ? standin.preset : '';
		/** @type {string} */
		let known = '';
		try { known = String(Zotero.Prefs.get(STANDIN_PREF, true) || ''); } catch (_) {}
		if (known === current) return false;
		this._setStandinPref(current);
		this.standinProvider = null;
		await this.fetchRequiredApiKeys();
		return true;
	}

	/**
	 * The line shown while a stand-in answers queries (query dialog and Preferences).
	 * @param {ActiveStandin} standin
	 * @param {string|null} provider - The provider whose quota ran out, when known
	 * @returns {string}
	 */
	describeActiveStandin(standin, provider) {
		const until = new Date(standin.until);
		const clock = `${String(until.getHours()).padStart(2, '0')}:${String(until.getMinutes()).padStart(2, '0')}`;
		const reason = provider ? `${provider.toUpperCase()} quota` : `instead of ${standin.replaces}`;
		return `Using ${standin.preset} until ${clock} (${reason})`;
	}

	/**
	 * Show the active stand-in in `line`/`text`, or hide the line when there is none.
	 * @param {HTMLElement|null} line - Container, shown as flex
	 * @param {HTMLElement|null} text - Element that gets the description
	 * @param {ActiveStandin|null} standin
	 * @returns {void}
	 */
	renderStandinLine(line, text, standin) {
		if (!line || !text) return;
		if (!standin) {
			line.style.display = 'none';
			return;
		}
		text.textContent = this.describeActiveStandin(standin, this.standinProvider);
		line.style.display = 'flex';
	}

	/**
	 * @param {string} presetName - '' when no stand-in is active
	 * @returns {void}
	 */
	_setStandinPref(presetName) {
		try { Zotero.Prefs.set(STANDIN_PREF, presetName, true); } catch (_) {}
	}

	/**
	 * Tell other open windows (Configure preset, Preferences) that the active preset changed.
	 * @returns {void}
	 */
	_notifyStandinChanged() {
		try { this.notifyPresetChanged('standin'); } catch (_) {}
	}

	/**
	 * Persist one shared, admin-controlled remote-config value (a preset's
	 * `shared_base_url_env`/`shared_api_key_env` field, e.g. for a short-lived shared
	 * preset's rotating job endpoint/key) to the backend. Unlike a personal
	 * API key, this is never stored in a local pref or sent as a per-request
	 * header — it's global state shared by every caller and the cron
	 * auto-indexer. Admin-gated server-side (require_authorized_group_admin).
	 * @param {string} keyName
	 * @param {string} value
	 * @returns {Promise<{ok: boolean, is_set?: boolean, error?: string}>}
	 */
	async setSharedRemoteField(keyName, value) {
		try {
			const response = await fetch(`${this.backendURL}/api/config/remote-fields`, {
				method: 'POST',
				headers: this.getAuthHeaders({ 'Content-Type': 'application/json' }),
				body: JSON.stringify({ values: { [keyName]: value } }),
			});
			if (!response.ok) {
				const err = await response.json().catch(() => ({}));
				return { ok: false, error: err.detail || `HTTP ${response.status}` };
			}
			/** @type {{is_set: Record<string, boolean>}} */
			const data = await response.json();
			return { ok: true, is_set: data.is_set ? data.is_set[keyName] : undefined };
		} catch (e) {
			return { ok: false, error: e instanceof Error ? e.message : String(e) };
		}
	}

	/**
	 * Render service field input rows into `container`, one row + description
	 * per required field, as reported by the backend's `/api/required-keys`.
	 * Shared between the Preferences pane and the setup wizard so both stay in sync.
	 *
	 * `kind: "api_key"` fields are personal: each binds to
	 * `extensions.zotero-rag.serviceApiKey.<key_name>` and is sent as a
	 * per-request header (unchanged behavior). `kind: "shared_base_url"`/
	 * `"shared_api_key"` fields are global, admin-set values (e.g. a short-lived
	 * preset's rotating job endpoint/key) — they are never stored in a local
	 * pref; on change they POST to `/api/config/remote-fields` via
	 * `setSharedRemoteField` instead, and the input is cleared back to a
	 * placeholder afterward rather than echoing the value back.
	 *
	 * Note: generated "Get key" links use `target="_blank"`, which is a no-op in a
	 * privileged Zotero document. The caller must provide its own delegated
	 * `a[href]` → `Zotero.launchURL` click handler over (or containing) `container`
	 * so these links actually open in the system browser — see the click handler
	 * on `#zotero-rag-prefs-container` in `preferences.js` for the pattern.
	 * @param {Document} doc - Document to create elements in (the Preferences pane document, or a dialog document)
	 * @param {HTMLElement} container - Element to render rows into (existing dynamic rows are cleared first)
	 * @param {HTMLElement|null} placeholder - Shown/hidden depending on whether requiredKeys is empty
	 * @param {Array<{key_name: string, header_name: string, kind?: string, description: string, docs_url?: string|null, required_for: string[], is_set?: boolean|null, pattern?: string|null}>} requiredKeys
	 * @param {(keyInfo: {key_name: string, header_name: string, kind?: string, description: string, docs_url?: string|null, required_for: string[], is_set?: boolean|null, pattern?: string|null}, value: string) => void} [onKeyChange] - Optional callback invoked after a *personal* ("api_key") field's pref is set, e.g. to re-sync a server-stored copy. Never called for shared_* fields; a saved shared field instead dispatches a bubbling `zotero-rag-shared-field-saved` event (detail: `{keyName}`) on `container`.
	 * @returns {void}
	 */
	renderServiceApiKeyFields(doc, container, placeholder, requiredKeys, onKeyChange) {
		if (!container) return;

		container.querySelectorAll('.service-key-row, .service-key-desc, .service-key-status').forEach(el => el.remove());

		if (!requiredKeys || requiredKeys.length === 0) {
			if (placeholder) placeholder.style.display = '';
			return;
		}
		if (placeholder) placeholder.style.display = 'none';

		for (const keyInfo of requiredKeys) {
			const isShared = keyInfo.kind === 'shared_base_url' || keyInfo.kind === 'shared_api_key';
			const prefKey = `extensions.zotero-rag.serviceApiKey.${keyInfo.key_name}`;
			const storedValue = isShared ? '' : (Zotero.Prefs.get(prefKey, true) || '');

			const row = doc.createElementNS('http://www.w3.org/1999/xhtml', 'div');
			row.className = 'setting-row service-key-row';

			const label = doc.createElementNS('http://www.w3.org/1999/xhtml', 'label');
			label.textContent = `${keyInfo.key_name}:`;
			label.setAttribute('for', `zotero-rag-key-${keyInfo.key_name}`);

			const input = /** @type {HTMLInputElement} */ (doc.createElementNS('http://www.w3.org/1999/xhtml', 'input'));
			input.type = keyInfo.kind === 'shared_base_url' ? 'text' : 'password';
			input.id = `zotero-rag-key-${keyInfo.key_name}`;
			input.className = 'setting-input';
			input.value = storedValue;
			input.placeholder = isShared
				? (keyInfo.is_set ? 'Configured — enter a new value to replace it' : 'Not yet configured')
				: 'Enter API key';
			// Preset-declared format check (e.g. a provider's base URL/key shape) — gives
			// immediate feedback via the browser's native validation UI. The backend
			// enforces the same pattern server-side regardless (POST /api/config/remote-fields),
			// so this is a convenience, not the actual security/correctness boundary.
			if (keyInfo.pattern) {
				input.pattern = keyInfo.pattern;
				input.title = `Must match: ${keyInfo.pattern}`;
			}

			const status = doc.createElementNS('http://www.w3.org/1999/xhtml', 'span');
			status.className = 'service-key-status';
			status.id = `zotero-rag-key-status-${keyInfo.key_name}`;

			input.addEventListener('change', async (e) => {
				const value = /** @type {HTMLInputElement} */ (e.target).value;
				if (isShared) {
					if (!value) return;
					status.textContent = 'Saving…';
					status.className = 'service-key-status';
					const result = await this.setSharedRemoteField(keyInfo.key_name, value);
					status.textContent = result.ok ? 'Saved.' : `Error: ${result.error}`;
					status.className = `service-key-status ${result.ok ? 'status-ok' : 'status-error'}`;
					if (result.ok) {
						/** @type {HTMLInputElement} */ (e.target).value = '';
						/** @type {HTMLInputElement} */ (e.target).placeholder = 'Configured — enter a new value to replace it';
						// Let the host pane react (e.g. re-check endpoint health with the new value).
						const view = doc.defaultView;
						if (view) {
							container.dispatchEvent(new view.CustomEvent('zotero-rag-shared-field-saved', {
								bubbles: true,
								detail: { keyName: keyInfo.key_name },
							}));
						}
					}
				} else {
					Zotero.Prefs.set(prefKey, value, true);
					if (typeof onKeyChange === 'function') {
						onKeyChange(keyInfo, value);
					}
				}
			});

			row.appendChild(label);
			row.appendChild(input);
			row.appendChild(status);
			container.appendChild(row);

			if (keyInfo.description) {
				const desc = doc.createElementNS('http://www.w3.org/1999/xhtml', 'div');
				desc.className = 'setting-description service-key-desc';
				const sharedNote = isShared ? ' (shared — admin only, affects every user and the cron indexer)' : '';
				desc.textContent = `${keyInfo.description}${sharedNote} (used for: ${keyInfo.required_for.join(', ')})`;
				if (keyInfo.docs_url && /^https?:\/\//i.test(keyInfo.docs_url)) {
					desc.appendChild(doc.createTextNode(' '));
					const link = doc.createElementNS('http://www.w3.org/1999/xhtml', 'a');
					link.setAttribute('href', keyInfo.docs_url);
					link.setAttribute('target', '_blank');
					link.textContent = 'Get key';
					desc.appendChild(link);
				}
				container.appendChild(desc);
			}
		}
	}

	/**
	 * Open the query dialog.
	 * @param {Window} window - Parent window
	 * @returns {Promise<void>}
	 */
	async openQueryDialog(window) {
		// Check concurrent query limit
		if (this.activeQueries.size >= this.maxConcurrentQueries) {
			this.showError(`Maximum concurrent queries (${this.maxConcurrentQueries}) reached. Please wait for existing queries to complete.`);
			return;
		}
		// If dialog is already open, focus it instead of opening a new one
		if (this._dialogWindow && !this._dialogWindow.closed) {
			this._dialogWindow.focus();
			return;
		}

		// Open dialog window using chrome:// URL
		const dialogURL = 'chrome://zotero-rag/content/dialog.xhtml';
		const dialogFeatures = 'chrome,centerscreen,resizable=yes,width=600,height=600';

		// @ts-ignore - openDialog is available in XUL/Firefox extension context
		this._dialogWindow = window.openDialog(
			dialogURL,
			'zotero-rag-dialog',
			dialogFeatures,
			{ plugin: this }
		);
	}

	/**
	 * Return true if the configured backend URL is a localhost address.
	 * @returns {boolean}
	 */
	isLocalBackend() {
		try {
			const h = new URL(this.backendURL||'')?.hostname;
			return h === 'localhost' || h === '127.0.0.1';
		} catch {
			return true;
		}
	}

	/**
	 * Return the numeric zotero.org user ID of the currently synced user, or null.
	 * @returns {number|null}
	 */
	getCurrentZoteroUserId() {
		const id = Zotero.Users.getCurrentUserID();
		return id ? Number(id) : null;
	}

	/**
	 * Map a Zotero-internal numeric libraryID to the backend's library_id
	 * string convention: "u{zoteroUserId}" for the personal library, or the
	 * numeric zotero.org group ID (as a string) for a group library. Falls
	 * back to the raw libraryID (stringified) if unsynced/not a group.
	 * @param {number} libraryID
	 * @returns {string}
	 */
	getBackendLibraryId(libraryID) {
		if (libraryID === Zotero.Libraries.userLibraryID) {
			const userId = this.getCurrentZoteroUserId();
			return userId ? `u${userId}` : String(libraryID);
		}
		const group = Zotero.Groups.getByLibraryID(libraryID);
		return group ? String(group.id) : String(libraryID);
	}

	/**
	 * Ask the backend which of these attachments are currently sitting in the
	 * deferred-upload cache ("Waiting to be indexed"), via check-indexed.
	 *
	 * Never throws: like the other upload/retry wrappers in this file, a
	 * failure here (network error, etc.) is normalized rather than left to
	 * propagate, since this is a display enhancement for the Fix dialog, not
	 * a required step — a caller gets an empty map instead of an exception.
	 * Note this means a `_checkIndexed` call that only partially failed
	 * (its own internal retry/circuit-breaker already reduces an unreachable
	 * batch to per-item `reason: 'check_failed'` entries rather than
	 * throwing) is already handled upstream; this try/catch only guards
	 * against `_checkIndexed` itself throwing outright.
	 *
	 * @param {number} libraryID - Zotero internal library ID
	 * @param {Array<{parentItem: *, attachmentItem: *}>} items
	 * @param {function(number, number): void} [onProgress] - Called after each
	 *   batch with (checked, total), so a caller can render progress for
	 *   large libraries instead of the check appearing to hang.
	 * @returns {Promise<Map<string, {eta: string|null, queueBlockReason: string|null}>>}
	 */
	async getQueuedStatusMap(libraryID, items, onProgress) {
		/** @type {Map<string, {eta: string|null, queueBlockReason: string|null}>} */
		const map = new Map();
		if (!items || items.length === 0) return map;
		try {
			const backendLibraryId = this.getBackendLibraryId(libraryID);
			const attachments = items.map(info => ({
				item_key: info.parentItem ? info.parentItem.key : info.attachmentItem.key,
				attachment_key: info.attachmentItem.key,
				mime_type: info.attachmentItem.attachmentContentType || 'application/pdf',
				item_version: info.parentItem ? (info.parentItem.version || 0) : (info.attachmentItem.version || 0),
				attachment_version: info.attachmentItem.version || 0,
			}));
			const statuses = await RemoteIndexer._checkIndexed(
				backendLibraryId, attachments, this.backendURL,
				(extra) => this.getAuthHeaders(extra), (msg) => this.log(msg),
				undefined,
				onProgress ? (p) => onProgress(p.current, p.total) : undefined,
			);
			for (const s of statuses) {
				if (s.reason === 'queued') {
					map.set(s.attachment_key, { eta: s.eta ?? null, queueBlockReason: s.queue_block_reason ?? null });
				}
			}
		} catch (e) {
			const msg = e instanceof Error ? e.message : String(e);
			this.log(`[ZoteroRAG] getQueuedStatusMap failed: ${msg}`);
		}
		return map;
	}

	/**
	 * Extract "First Last" display names for authors and editors of an item.
	 * @param {any} item - Zotero item
	 * @returns {Array<string>}
	 */
	_extractAuthors(item) {
		if (!item || !item.getCreators) return [];
		try {
			return item.getCreators()
				.filter((/** @type {any} */ c) => c.creatorTypeID === Zotero.CreatorTypes.getID('author') ||
				             c.creatorTypeID === Zotero.CreatorTypes.getID('editor'))
				.map((/** @type {any} */ c) => `${c.firstName || ''} ${c.lastName || ''}`.trim())
				.filter(Boolean);
		} catch (_) {
			return [];
		}
	}

	/**
	 * Extract a 4-digit publication year from an item's date field.
	 * @param {any} item - Zotero item
	 * @returns {number|null}
	 */
	_extractYear(item) {
		if (!item || !item.getField) return null;
		try {
			const dateStr = item.getField('date') || '';
			const m = dateStr.match(/\b(19|20)\d{2}\b/);
			return m ? parseInt(m[0], 10) : null;
		} catch (_) {
			return null;
		}
	}

	/**
	 * Extract tag names (manual and automatic) as a plain string array.
	 * @param {any} item - Zotero item
	 * @returns {Array<string>}
	 */
	_extractTags(item) {
		if (!item || !item.getTags) return [];
		try {
			return item.getTags().map((/** @type {any} */ t) => t.tag).filter(Boolean);
		} catch (_) {
			return [];
		}
	}

	/**
	 * Register a library and the current zotero.org user with the backend.
	 *
	 * @param {string} libraryId
	 * @param {string} libraryName
	 * @returns {Promise<{exists: boolean}>}
	 * @throws {Error} If the user has no Zotero sync account or registration fails
	 */
	async registerLibrary(libraryId, libraryName) {
		const userId = this.getCurrentZoteroUserId();
		const username = Zotero.Users.getCurrentUsername();
		if (!userId || !username) {
			throw new Error(
				'Zotero user not found. Please set up synchronization with zotero.org ' +
				'in Zotero Preferences > Sync.'
			);
		}
		const requestURL = `${this.backendURL}/api/register`;
		const response = await fetch(requestURL, {
			method: 'POST',
			headers: this.getAuthHeaders({ 'Content-Type': 'application/json' }),
			body: JSON.stringify({ library_id: libraryId, library_name: libraryName, user_id: userId, username })
		});
		if (!response.ok) {
			// A 301 redirect from HTTP to HTTPS silently converts POST→GET, causing 405.
			// Detect this and give the user an actionable message.
			if (requestURL.startsWith('http://') && response.url && response.url.startsWith('https://')) {
				throw new Error(
					'Backend URL is configured as HTTP but the server requires HTTPS. ' +
					'Please update the Backend URL in Zotero RAG preferences to start with "https://".'
				);
			}
			const err = await response.json().catch(() => ({}));
			throw new Error(`Registration failed: ${err.detail || response.status}`);
		}
		return response.json();
	}

	/**
	 * Show error message to user.
	 * @param {string} message - Error message
	 * @returns {void}
	 */
	showError(message) {
		this.toolkit.showError(message);
	}

	/**
	 * Create a base library checkbox row (checkbox + name span), without appending to any container.
	 * Callers append children to label in the order they need.
	 * @param {Document} doc
	 * @param {Library} library
	 * @param {boolean} checked
	 * @param {function(string, boolean): void} onChange
	 * @returns {{label: HTMLLabelElement, checkbox: HTMLInputElement, nameSpan: HTMLSpanElement}}
	 */
	createLibraryCheckboxRow(doc, library, checked, onChange) {
		// Use createElementNS so these are always HTML elements — doc may be a XUL document
		// (preferences pane) where plain createElement() produces inline XUL elements instead.
		const ns = 'http://www.w3.org/1999/xhtml';
		const label = /** @type {HTMLLabelElement} */ (doc.createElementNS(ns, 'label'));
		label.className = 'library-checkbox';

		const checkbox = /** @type {HTMLInputElement} */ (doc.createElementNS(ns, 'input'));
		checkbox.type = 'checkbox';
		checkbox.id = `library-${library.id}`;
		checkbox.setAttribute('data-library-id', library.id);
		checkbox.checked = checked;
		checkbox.addEventListener('change', (e) => {
			onChange(library.id, /** @type {HTMLInputElement} */ (e.target).checked);
		});

		const nameSpan = /** @type {HTMLSpanElement} */ (doc.createElementNS(ns, 'span'));
		nameSpan.className = 'library-name';
		nameSpan.textContent = library.name;

		return { label, checkbox, nameSpan };
	}

	/**
	 * Convert a Zotero.org library slug to the backend/plugin library ID format.
	 *   users/12345 -> u12345
	 *   groups/678  -> 678
	 * @param {string} slug
	 * @returns {string|null} Library ID, or null if the slug is malformed.
	 */
	slugToLibraryId(slug) {
		const m = /^(users|groups)\/(\d+)$/.exec(String(slug).trim());
		if (!m) return null;
		return m[1] === 'users' ? `u${m[2]}` : m[2];
	}

	/**
	 * Fetch the set of library IDs that are auto-indexed on a schedule by the
	 * server, derived from the registered read-only auto-index keys. Cached for a
	 * short time so opening the search dialog / preferences repeatedly doesn't
	 * hammer the backend. Returns an empty set when auto-indexing is disabled
	 * (HTTP 503) or the server is unreachable.
	 * @returns {Promise<Set<string>>}
	 */
	async getAutoIndexedLibraryIds() {
		const TTL_MS = 5 * 60 * 1000;
		const now = Date.now();
		if (this._autoIndexedIds && (now - this._autoIndexedIdsFetchedAt) < TTL_MS) {
			return this._autoIndexedIds;
		}
		/** @type {Set<string>} */
		const ids = new Set();
		try {
			const resp = await fetch(`${this.backendURL}/api/autoindex/keys`, {
				headers: this.getAuthHeaders(),
			});
			if (resp.ok) {
				const data = /** @type {any} */ (await resp.json());
				/** @type {Array<{targets?: string[]}>} */
				const keys = data.keys || [];
				for (const entry of keys) {
					for (const slug of (entry.targets || [])) {
						const libId = this.slugToLibraryId(slug);
						if (libId) ids.add(libId);
					}
				}
			}
			// A non-ok response (e.g. 503 when AUTOINDEX_SECRET is unset) means
			// no libraries are auto-indexed — leave `ids` empty.
		} catch (e) {
			this.log('Could not fetch auto-index registry: ' + e);
		}
		this._autoIndexedIds = ids;
		this._autoIndexedIdsFetchedAt = now;
		return ids;
	}

	/**
	 * Drop the cached auto-index registry so the next read re-fetches. Call after
	 * the user adds or removes an auto-index key.
	 * @returns {void}
	 */
	invalidateAutoIndexedLibraryIds() {
		this._autoIndexedIds = null;
		this._autoIndexedIdsFetchedAt = 0;
	}

	/**
	 * Fetch (and cache for 5 minutes) whether the server admin has enabled
	 * indexing of Zotero webpage-snapshot attachments (title exactly
	 * "Snapshot"). Defaults to false (exclude) on any fetch error — the same
	 * safe-default convention as getAutoIndexedLibraryIds().
	 * @returns {Promise<boolean>}
	 */
	async getIndexSnapshotsEnabled() {
		const TTL_MS = 5 * 60 * 1000;
		const now = Date.now();
		if (this._indexSnapshotsEnabled !== undefined && (now - this._indexSnapshotsEnabledFetchedAt) < TTL_MS) {
			return this._indexSnapshotsEnabled;
		}
		let enabled = false;
		try {
			const resp = await fetch(`${this.backendURL}/api/admin/settings`, {
				headers: this.getAuthHeaders(),
			});
			if (resp.ok) {
				const data = /** @type {any} */ (await resp.json());
				enabled = data.index_snapshots === true;
			}
		} catch (e) {
			this.log(`[ZoteroRAG] getIndexSnapshotsEnabled failed: ${e instanceof Error ? e.message : String(e)}`);
		}
		this._indexSnapshotsEnabled = enabled;
		this._indexSnapshotsEnabledFetchedAt = now;
		return enabled;
	}

	/**
	 * Create the "auto-indexed on the server" clock icon element. Uses an inline
	 * SVG (stroke = currentColor) so it renders as a crisp monochrome glyph at a
	 * controllable size, rather than a system emoji.
	 * @param {Document} doc
	 * @returns {HTMLSpanElement}
	 */
	createAutoIndexIcon(doc) {
		const xhtmlNS = 'http://www.w3.org/1999/xhtml';
		const svgNS = 'http://www.w3.org/2000/svg';
		const icon = /** @type {HTMLSpanElement} */ (doc.createElementNS(xhtmlNS, 'span'));
		icon.className = 'library-autoindex-icon';
		icon.title = 'This library is automatically re-indexed on a schedule on the server.';
		icon.setAttribute('aria-label', 'Auto-indexed on a schedule on the server');
		// Styling is set inline (not only via CSS) because the dialog stylesheet is
		// cached across dialog re-opens; inline styles always ship with the reloaded
		// plugin. `top` optically drops the glyph onto the text's centre line.
		icon.style.cssText =
			'display:inline-flex;align-items:center;margin:0 3px 0 6px;' +
			'color:#888;cursor:help;position:relative;top:3px;';

		const svg = doc.createElementNS(svgNS, 'svg');
		svg.setAttribute('viewBox', '0 0 24 24');
		svg.setAttribute('width', '15');
		svg.setAttribute('height', '15');
		svg.setAttribute('fill', 'none');
		svg.setAttribute('stroke', 'currentColor');
		svg.setAttribute('stroke-width', '2');
		svg.setAttribute('stroke-linecap', 'round');
		svg.setAttribute('stroke-linejoin', 'round');
		svg.setAttribute('aria-hidden', 'true');

		const circle = doc.createElementNS(svgNS, 'circle');
		circle.setAttribute('cx', '12');
		circle.setAttribute('cy', '12');
		circle.setAttribute('r', '9');

		const hands = doc.createElementNS(svgNS, 'path');
		hands.setAttribute('d', 'M12 7.5 V12 l3 2');

		svg.appendChild(circle);
		svg.appendChild(hands);
		icon.appendChild(svg);
		return icon;
	}

	/**
	 * Add the auto-index clock icon to any library rows in `container` whose
	 * library is registered for scheduled server-side indexing. Fire-and-forget;
	 * safe to call repeatedly (won't add duplicate icons).
	 * @param {Document} doc
	 * @param {Element} container
	 * @returns {Promise<void>}
	 */
	async decorateAutoIndexedLibraries(doc, container) {
		const ids = await this.getAutoIndexedLibraryIds();
		if (!ids || ids.size === 0) return;
		const checkboxes = /** @type {NodeListOf<HTMLInputElement>} */ (
			container.querySelectorAll('input[type="checkbox"][data-library-id]')
		);
		for (const cb of checkboxes) {
			const libId = cb.getAttribute('data-library-id');
			if (!libId || !ids.has(libId)) continue;
			const row = cb.closest('.library-checkbox') || cb.parentElement;
			if (!row || row.querySelector('.library-autoindex-icon')) continue;
			const icon = this.createAutoIndexIcon(doc);
			const nameSpan = row.querySelector('.library-name');
			if (nameSpan) {
				nameSpan.insertAdjacentElement('afterend', icon);
			} else {
				row.appendChild(icon);
			}
		}
	}

	/**
	 * Get the set of library IDs that should be shown in the search dialog.
	 * Returns null when no filter is set (all libraries visible — the default).
	 * @returns {Set<string>|null}
	 */
	getVisibleLibraryIds() {
		try {
			// @ts-ignore
			const stored = Zotero.Prefs.get('extensions.zotero-rag.visibleLibraries', true);
			if (stored) return new Set(JSON.parse(stored));
		} catch (_) {}
		return null;
	}

	/**
	 * Get all available libraries.
	 * @returns {Array<Library>} List of libraries
	 */
	getLibraries() {
		/** @type {Array<Library>} */
		const libraries = [];
		const userLibraryID = Zotero.Libraries.userLibraryID;
		const userLibrary = Zotero.Libraries.get(userLibraryID);

		const userId = this.getCurrentZoteroUserId();
		const username = Zotero.Users.getCurrentUsername();
		libraries.push({
			id: userId ? `u${userId}` : String(userLibraryID),
			name: `${username}'s library`,
			type: 'user'
		});

		// Get all group libraries
		// NOTE: For groups, we need to send the group ID (not library ID) to the backend
		// The backend needs group ID to access /api/groups/{GROUP_ID}/items
		const groups = Zotero.Groups.getAll();
		for (let group of groups) {
			libraries.push({
				id: String(group.id),  // Use group.id instead of group.libraryID
				name: group.name,
				type: /** @type {'group'} */ ('group')
			});
		}

		return libraries;
	}

	// ── Zotero 10/11 compatibility shims ──────────────────────────────────────

	/**
	 * BC(<10): `ZoteroPane.getSelectedLibraryID()` still works on a stable Zotero 10/11
	 * release with a single selection, but throws on any multi-selection and
	 * unconditionally on beta/dev/source builds (`collectionTree.jsx`'s
	 * `_requireSingleSelection()`). `getSelectedLibraryIDs()` is the Zotero 10+
	 * replacement and doesn't exist on Zotero 7-9, so prefer it when present and only
	 * fall back to the singular getter when it isn't. Remove the fallback branch once
	 * strict_min_version is raised past 9.
	 * @param {any} zoteroPane
	 * @returns {number|null}
	 */
	_getSelectedLibraryIDCompat(zoteroPane) {
		if (typeof zoteroPane.getSelectedLibraryIDs === 'function') {
			const ids = zoteroPane.getSelectedLibraryIDs();
			return ids.length ? ids[0] : null;
		}
		// BC(<10): pre-Zotero-10 pane; getSelectedLibraryIDs() doesn't exist yet.
		const id = zoteroPane.getSelectedLibraryID();
		return id || null;
	}

	/**
	 * BC(<10): same situation as _getSelectedLibraryIDCompat, for
	 * `getSelectedCollection()` / `getSelectedCollections()`.
	 * @param {any} zoteroPane
	 * @returns {number|null}
	 */
	_getSelectedCollectionIDCompat(zoteroPane) {
		if (typeof zoteroPane.getSelectedCollections === 'function') {
			const collections = zoteroPane.getSelectedCollections();
			return collections.length ? collections[0].id : null;
		}
		// BC(<10): pre-Zotero-10 pane; getSelectedCollections() doesn't exist yet.
		return zoteroPane.getSelectedCollection()?.id ?? null;
	}

	/**
	 * Get currently selected library/collection.
	 * @returns {string|null} Library ID or null if none selected
	 */
	getCurrentLibrary() {
		const zoteroPane = Zotero.getActiveZoteroPane();
		if (!zoteroPane) return null;

		const libraryID = this._getSelectedLibraryIDCompat(zoteroPane);
		if (!libraryID) return null;

		return this.getBackendLibraryId(libraryID);
	}

	/**
	 * Read the retrieval/answer-diversity tuning prefs (see DIVERSITY_TUNING_FIELDS),
	 * falling back to each field's default when unset or not a valid number.
	 * @returns {Record<string, number>} API request field name -> value
	 */
	getDiversityTuningPayload() {
		/** @type {Record<string, number>} */
		const payload = {};
		for (const field of DIVERSITY_TUNING_FIELDS) {
			const stored = Zotero.Prefs.get(`extensions.zotero-rag.${field.prefKey}`, true);
			const value = parseInt(/** @type {any} */ (stored), 10);
			payload[field.apiKey] = Number.isFinite(value) ? value : field.default;
		}
		return payload;
	}

	/**
	 * The re-ranking pool size set in the preset dialog's Re-ranking tab
	 * (`rerankPoolSize` preference), or undefined to use the preset's own value.
	 * @returns {number|undefined}
	 */
	getRerankPoolSize() {
		const stored = Zotero.Prefs.get('extensions.zotero-rag.rerankPoolSize', true);
		const value = Number(stored);
		return stored !== undefined && stored !== null && stored !== '' && Number.isInteger(value)
			&& value >= 1 && value <= 500 ? value : undefined;
	}

	/**
	 * Submit a query to the backend.
	 * @param {string} question - Question to ask
	 * @param {Array<string>} libraryIDs - Library IDs to query
	 * @param {QueryOptions} [options] - Query options
	 * @returns {Promise<QueryResult>} Query result with answer and sources
	 * @throws {Error} If query fails
	 */
	async submitQuery(question, libraryIDs, options = {}) {
		if (!this.backendURL) {
			throw new Error('Backend URL not configured');
		}

		const queryId = Date.now().toString();
		this.activeQueries.add(queryId);

		try {
			// Submit query directly - the backend should be available if indexing succeeded
			// Build payload - only include optional params if explicitly set (let backend use preset defaults)
			/** @type {Record<string, any>} */
			const payload = {
				question,
				library_ids: libraryIDs
			};

			// Retrieval/answer-diversity tuning — configured in Preferences (not the query
			// dialog), so read directly from Prefs on every query rather than via `options`.
			Object.assign(payload, this.getDiversityTuningPayload());

			if (options.topK !== undefined) {
				payload.top_k = options.topK;
			}
			if (options.minScore !== undefined) {
				payload.min_score = options.minScore;
			}
			if (options.llmModel !== undefined) {
				payload.llm_model = options.llmModel;
			}
			if (options.enableRouting === false) {
				payload.enable_routing = false;
			}
			if (options.enableReranking === false) {
				payload.enable_reranking = false;
			} else {
				const poolSize = this.getRerankPoolSize();
				if (poolSize !== undefined) payload.rerank_pool_size = poolSize;
			}
			if (options.includeTrace) {
				payload.include_trace = true;
			}
			if (options.clientEvidence !== undefined) {
				payload.client_evidence = options.clientEvidence;
			}
			if (options.queryPlan !== undefined) {
				payload.query_plan = options.queryPlan;
			}
			if (options.conversationHistory !== undefined) {
				payload.conversation_history = options.conversationHistory;
			}
			if (options.forceFreshRetrieval) {
				payload.force_fresh_retrieval = true;
			}

			const response = await fetch(`${this.backendURL}/api/query`, {
				method: 'POST',
				headers: this.getAuthHeaders({ 'Content-Type': 'application/json' }),
				body: JSON.stringify(payload)
			});

			if (!response.ok) {
				const ct = response.headers.get('content-type') || '';
				const errorData = ct.includes('application/json')
					? /** @type {any} */ (await response.json().catch(() => ({})))
					: { detail: (await response.text().catch(() => '')).slice(0, 300) };
				if (errorData.detail && typeof errorData.detail === 'object' && errorData.detail.code === 'quota_exhausted') {
					throw new QuotaExhaustedError(/** @type {QuotaExhaustedDetail} */ (errorData.detail));
				}
				throw new Error(`POST /api/query: HTTP ${response.status}${errorData.detail ? ` — ${errorData.detail}` : ''}`);
			}

			const result = /** @type {QueryResult} */ (await response.json());
			return result;
		} finally {
			this.activeQueries.delete(queryId);
		}
	}

	/**
	 * Create a note in the current collection from an entire conversation.
	 * Called on demand from the result dialog's "Save as Note" button — not
	 * automatically at submit time.
	 * @param {Array<{question: string, result: QueryResult}>} turns
	 * @param {Array<string>} libraryIDs - Libraries that were queried
	 * @returns {Promise<*>} Created note item
	 * @throws {Error} If note creation fails
	 */
	async createResultNote(turns, libraryIDs) {
		const zoteroPane = Zotero.getActiveZoteroPane();
		if (!zoteroPane) {
			throw new Error('No active Zotero pane');
		}

		// Get current library/collection
		const libraryID = this._getSelectedLibraryIDCompat(zoteroPane);
		const collectionID = this._getSelectedCollectionIDCompat(zoteroPane);

		// Create standalone note
		const note = new Zotero.Item('note');
		if (libraryID !== null) {
			note.libraryID = libraryID;
		}

		// Format note content as HTML
		const html = this.formatNoteHTML(turns, libraryIDs);
		note.setNote(html);

		// Add to collection before saving so it's included in the same transaction
		if (collectionID) {
			// @ts-ignore - addToCollection exists on Zotero.Item at runtime
			note.addToCollection(collectionID);
		}

		note.addTag('RAG Query Result');
		// Save note
		await note.saveTx();
		await this._ensureRAGResultsSearch(note.libraryID);

		// Select the note in the main library view, so the user sees the note
		// they just asked to be saved.
		try {
			await zoteroPane.selectItem(note.id);
		} catch (e) {
			this.log(`[createResultNote] Failed to select note in library pane: ${e instanceof Error ? e.message : e}`);
		}

		return note;
	}

	/**
	 * Create a Zotero note at the top level of the given library summarising an indexing run.
	 * Only called when there is something meaningful to report (uploads, errors, or missing files).
	 *
	 * @param {string} libraryId - Backend library ID (e.g. "u12345" or group numeric string)
	 * @param {string} libraryType - "user" | "group"
	 * @param {string} libraryName - Human-readable library name
	 * @param {Object} result - Return value of RemoteIndexer.indexLibrary
	 * @param {number} result.uploaded
	 * @param {number} result.skipped
	 * @param {number} result.noFile
	 * @param {number} result.errors
	 * @param {number} result.parseErrors
	 * @param {number} [result.skippedEmpty]
	 * @param {number} [result.skippedTimeout]
	 * @param {Array<{item_key: string, attachment_key: string, title: string, reason: string, detail: string}>} [result.failedItems]
	 * @returns {Promise<void>}
	 */
	async createIndexingReportNote(libraryId, libraryType, libraryName, result) {
		const zoteroLibraryID = this.getZoteroLibraryID(libraryId, libraryType);
		if (!zoteroLibraryID) {
			this.log(`[createIndexingReportNote] Could not resolve Zotero library ID for ${libraryId}`);
			return;
		}

		const timestamp = new Date().toLocaleString();
		const failedItems = result.failedItems || [];

		/** @param {string} reason @returns {string} */
		const reasonLabel = (reason) => {
			switch (reason) {
				case 'parse_error': return 'Parse error (binary/corrupted data)';
				case 'timeout':     return 'Extraction timeout';
				case 'empty':       return 'No text extracted';
				case 'error':       return 'Indexing error';
				case 'no_file':     return 'No local file';
				default:            return reason;
			}
		};

		/** @param {string} mime @returns {string} */
		const mimeLabel = (mime) => ({
			'application/pdf': 'PDF',
			'text/html': 'HTML',
			'application/vnd.openxmlformats-officedocument.wordprocessingml.document': 'Word',
			'application/epub+zip': 'EPUB',
			'text/plain': 'Plain text',
			'abstract': 'Abstract only',
		}[mime] ?? mime);

		/** @param {string} item_key @returns {string} */
		const selectURI = (item_key) => libraryType === 'group'
			? `zotero://select/groups/${libraryId}/items/${item_key}`
			: `zotero://select/library/items/${item_key}`;

		let html = `<div>`;
		html += `<h2>Indexing Report: ${this.escapeHTML(libraryName)} — ${this.escapeHTML(timestamp)}</h2>`;

		const docTypeCounts = result.docTypeCounts || {};
		const typeBreakdown = Object.entries(docTypeCounts)
			.filter(([, n]) => n > 0)
			.map(([m, n]) => `${n} ${mimeLabel(m)}`)
			.join(', ');

		html += `<p><strong>Summary</strong></p><ul>`;
		html += `<li>Indexed: ${result.uploaded}${typeBreakdown ? ` (${typeBreakdown})` : ''}</li>`;
		html += `<li>Already up to date (skipped): ${result.skipped}</li>`;
		if (result.noFile > 0) html += `<li>Missing local files: ${result.noFile}</li>`;
		if (result.errors > 0) html += `<li>Indexing errors: ${result.errors}</li>`;
		if (result.parseErrors > 0) html += `<li>Parse / extraction errors: ${result.parseErrors}</li>`;
		if ((result.skippedEmpty || 0) > 0) html += `<li>Empty (no text found): ${result.skippedEmpty}</li>`;
		if ((result.skippedTimeout || 0) > 0) html += `<li>Extraction timeouts: ${result.skippedTimeout}</li>`;
		html += `</ul>`;

		if (failedItems.length > 0) {
			html += `<p><strong>Failed items</strong></p>`;
			html += `<table>`;
			html += `<tr><th>Item</th><th>Reason</th><th>Detail</th></tr>`;
			for (const item of failedItems) {
				const uri = selectURI(item.item_key);
				const title = this.escapeHTML(item.title || item.attachment_key);
				const reason = this.escapeHTML(reasonLabel(item.reason));
				const detail = this.escapeHTML(item.detail || '');
				html += `<tr>`;
				html += `<td><a href="${uri}">${title}</a></td>`;
				html += `<td>${reason}</td>`;
				html += `<td>${detail}</td>`;
				html += `</tr>`;
			}
			html += `</table>`;
		}

		html += `</div>`;

		const note = new Zotero.Item('note');
		note.libraryID = zoteroLibraryID;
		note.setNote(html);
		note.addTag('RAG Indexing Report');
		// No addToCollection() — place at top level of library
		await note.saveTx();
		await this._ensureRAGResultsSearch(zoteroLibraryID);
		this.log(`[createIndexingReportNote] Created indexing report note for library ${libraryId}`);
		try {
			const zoteroPane = Zotero.getActiveZoteroPane();
			zoteroPane.openNoteWindow(note.id);
			const noteWin = zoteroPane.findNoteWindow(note.id);
			if (noteWin) noteWin.resizeTo(900, 700);
		} catch (e) {
			this.log(`[createIndexingReportNote] Failed to open note window: ${e instanceof Error ? e.message : e}`);
		}
	}

	/**
	 * Ensure the library has a saved search called "RAG Results" matching all RAG notes.
	 * Creates it if absent; does nothing if it already exists.
	 * @param {number} libraryID - Zotero library ID
	 * @returns {Promise<void>}
	 */
	async _ensureRAGResultsSearch(libraryID) {
		try {
			const existing = Zotero.Searches.getByLibrary(libraryID)
				.find(s => s && s.name === 'RAG Results');
			if (existing) return;

			const search = new Zotero.Search();
			search.libraryID = libraryID;
			search.name = 'RAG Results';
			search.addCondition('itemType', 'is', 'note');
			search.addCondition('tag', 'contains', 'RAG ');
			await search.saveTx();
			this.log('[_ensureRAGResultsSearch] Created "RAG Results" saved search');
		} catch (e) {
			this.log(`[_ensureRAGResultsSearch] Failed: ${e instanceof Error ? e.message : e}`);
		}
	}

	/**
	 * Get Zotero library ID from library/group ID used by backend.
	 * @param {string} backendLibraryId - Library or group ID used by backend
	 * @param {string} libraryType - Library type ('user' or 'group')
	 * @returns {number|null} Zotero library ID or null if not found
	 */
	getZoteroLibraryID(backendLibraryId, libraryType) {
		if (libraryType === 'group') {
			// For groups, convert group ID back to library ID
			const group = Zotero.Groups.get(parseInt(backendLibraryId, 10));
			return group ? group.libraryID : null;
		} else {
			// User library: backend ID may be "u<userId>" — always use the local userLibraryID.
			return Zotero.Libraries.userLibraryID;
		}
	}

	/**
	 * Get Zotero item by key from specified library.
	 * @param {string} itemKey - Item key (e.g., "6YDQPV8I")
	 * @param {number} libraryID - Zotero library ID
	 * @returns {*|null} Zotero item or null if not found
	 */
	getZoteroItem(itemKey, libraryID) {
		try {
			return Zotero.Items.getByLibraryAndKey(libraryID, itemKey);
		} catch (e) {
			this.log(`Failed to get item ${itemKey} from library ${libraryID}: ${e}`);
			return null;
		}
	}

	/**
	 * Format citation display text from Zotero item (Author, Year format).
	 * @param {*} item - Zotero item
	 * @returns {string} Formatted citation text (e.g., "Smith, 2020" or "Title")
	 */
	formatCitationDisplayText(item) {
		if (!item) {
			return 'Unknown';
		}

		try {
			// Get first creator (author/editor)
			const creators = item.getCreators();
			let authorName = '';

			if (creators && creators.length > 0) {
				const firstCreator = creators[0];
				// Use lastName if available, otherwise full name
				authorName = firstCreator.lastName || firstCreator.name || firstCreator.firstName || '';

				// If multiple authors, add "et al."
				if (creators.length > 1) {
					authorName += ' et al.';
				}
			}

			// Get year from date field
			const date = item.getField('date');
			let year = '';
			if (date) {
				// Extract year from date string (handles formats like "2020", "2020-01-01", "January 2020")
				const yearMatch = date.match(/\b(\d{4})\b/);
				if (yearMatch) {
					year = yearMatch[1];
				}
			}

			// Format as "Author, Year" or fallback to title
			if (authorName && year) {
				return `${authorName}, ${year}`;
			} else if (authorName) {
				return authorName;
			} else if (year) {
				return year;
			} else {
				// Fallback to title
				return item.getField('title') || 'Unknown';
			}
		} catch (e) {
			this.log(`Error formatting citation display: ${e}`);
			return item.getField('title') || 'Unknown';
		}
	}

	/**
	 * Build a zotero://select/ URI for a source citation.
	 * @param {SourceCitation} source - Source citation metadata
	 * @param {'user'|'group'} libraryType - Library type
	 * @returns {string} zotero://select/ URI
	 */
	buildZoteroSelectURI(source, libraryType) {
		if (libraryType === 'group') {
			return `zotero://select/groups/${source.library_id}/items/${source.item_id}`;
		} else {
			return `zotero://select/library/items/${source.item_id}`;
		}
	}

	/**
	 * Build a zotero://open-pdf/ URI pointing at the best PDF attachment of an item.
	 * Falls back to zotero://select/ if no PDF attachment is found.
	 * @param {SourceCitation} source - Source citation metadata
	 * @param {'user'|'group'} libraryType - Library type
	 * @param {*} item - Zotero item (may be null)
	 * @param {number|null} [pageOverride] - Page number from the inline citation (e.g. from [N:P]),
	 *   takes precedence over source.page_number so the link opens the exact cited page.
	 * @returns {string} zotero://open-pdf/ or zotero://select/ URI
	 */
	buildZoteroPDFURI(source, libraryType, item, pageOverride = null) {
		const page = pageOverride !== null ? pageOverride : (source.page_number || '1');
		if (item) {
			try {
				const attachmentIDs = item.getAttachments();
				for (const attachmentID of attachmentIDs) {
					// @ts-ignore - Zotero.Items exists at runtime
					const attachment = Zotero.Items.get(attachmentID);
					if (attachment && attachment.attachmentContentType === 'application/pdf') {
						const key = attachment.key;
						if (libraryType === 'group') {
							return `zotero://open-pdf/groups/${source.library_id}/items/${key}?page=${page}`;
						} else {
							return `zotero://open-pdf/library/items/${key}?page=${page}`;
						}
					}
				}
			} catch (e) {
				this.log(`Error getting PDF attachment for ${source.item_id}: ${e}`);
			}
		}
		// Fallback: open the item in the Zotero library view
		return this.buildZoteroSelectURI(source, libraryType);
	}

	/**
	 * Format an inline citation as a zotero://open-pdf/ hyperlink.
	 * When a page or section label is provided it is appended to the display text.
	 * The text anchor is shown as a tooltip.
	 * @param {string} uri - zotero://open-pdf/ or zotero://select/ URI
	 * @param {string} displayText - Display text (e.g., "Smith et al., 2020")
	 * @param {string|null} [pageLabel] - Optional page or section label cited by the LLM (e.g. "5" or "0.3.1")
	 * @param {string|null} [textAnchor] - Optional quote context shown as tooltip
	 * @returns {string} HTML anchor element
	 */
	formatCitationHTML(uri, displayText, pageLabel = null, textAnchor = null) {
		let label = this.escapeHTML(displayText);
		let title = "";

		if (pageLabel !== null && pageLabel !== undefined) {
			label += `, p. ${this.escapeHTML(String(pageLabel))}`;
		}

		if (textAnchor) {
			title = this.escapeHTML(textAnchor);
		}
		return `<a href="${uri}" title="${title}">(${label})</a>`;
	}

	/**
	 * Merge runs of adjacent citation links into one semicolon-separated group.
	 * Converts:  <a href="u1">(A)</a> <a href="u2">(B)</a> <a href="u3">(C)</a>
	 * To:        (<a href="u1">A</a>; <a href="u2">B</a>; <a href="u3">C</a>)
	 * @param {string} html - HTML string with citation anchors
	 * @returns {string} HTML with consecutive citations merged
	 */
	mergeConsecutiveCitations(html) {
		const anchorPat = '<a\\s+[^>]*>\\([^<)]+\\)<\\/a>';
		const groupPat = new RegExp('(' + anchorPat + ')(\\s+' + anchorPat + ')+', 'g');
		return html.replace(groupPat, (groupMatch) => {
			/** @type {string[]} */
			const parts = [];
			const singlePat = /(<a\s+[^>]*>)\(([^<)]+)\)(<\/a>)/g;
			let m;
			while ((m = singlePat.exec(groupMatch)) !== null) {
				parts.push(`${m[1]}${m[2]}${m[3]}`);
			}
			return '(' + parts.join('; ') + ')';
		});
	}

	/**
	 * Look up source metadata by source number (1-indexed).
	 * @param {number} sourceNum - Source number (1-indexed)
	 * @param {Array<SourceCitation>} sources - Array of source citations
	 * @returns {SourceCitation|null} Source citation or null if not found
	 */
	lookupSource(sourceNum, sources) {
		const index = sourceNum - 1;
		if (index >= 0 && index < sources.length) {
			return sources[index];
		}
		return null;
	}

	/**
	 * Get library type for a given library/group ID.
	 * @param {string} libraryId - Library or group ID
	 * @param {Map<string, {name: string, type: 'user'|'group'}>} libraryMap - Map of library info
	 * @returns {'user'|'group'} Library type
	 */
	getLibraryType(libraryId, libraryMap) {
		const libInfo = libraryMap.get(libraryId);
		return libInfo ? libInfo.type : 'user';
	}

	/**
	 * Replace inline citation references with proper Zotero citation format.
	 * Pattern: [<source number>] or [<source number>:<page>] or [1,2,3] or [1:10,2:20]
	 * @param {string} text - Text with inline citation references
	 * @param {Array<SourceCitation>} sources - Array of source citations
	 * @param {Map<string, {name: string, type: 'user'|'group'}>} libraryMap - Map of library info
	 * @param {Set<number>} [citedNumbers] - If provided, every 1-based source number
	 *   actually found in the text is added to this set as a side effect (used by
	 *   formatTurnHTML to filter the bibliography down to sources actually cited).
	 * @returns {string} Text with citations replaced by HTML citation spans
	 */
	replaceCitationsInText(text, sources, libraryMap, citedNumbers) {
		// Normalise legacy "Source N" word form → [SN]
		const sourceWordPattern = /\*{0,2}Source\s+(\d+)\*{0,2}/g;
		text = text.replace(sourceWordPattern, (_m, n) => `[S${n}]`);

		// Primary pattern: [S1], [S1:10], [S1:p.10], [S1,S2,S3], [S1:10,S2:20]
		// Fallback pattern: [1], [1:10] — kept for older cached responses
		// The page token after the colon is matched permissively (anything but "," or "]")
		// rather than digits-only: some models echo the prompt's own "[SN:P]" notation
		// literally — citing e.g. "[S2:P]" with the placeholder letter "P" instead of a
		// real page number — and a digits-only token would fail to match that at all,
		// leaving the whole citation as unlinked raw text. The loop below validates the
		// captured token and discards it (falling back to a plain [SN] citation) unless
		// it actually looks like a page number.
		const pageToken = '(?::[^,\\]]+)?';
		const sRef = `[Ss]\\d+${pageToken}`;
		const nRef = `\\d+${pageToken}`;
		const citationPattern = new RegExp(
			`\\[(${sRef}(?:,\\s*${sRef})*|${nRef}(?:,\\s*${nRef})*)\\]`, 'g'
		);

		return text.replace(citationPattern, (_match, citationList) => {
			// Parse comma-separated citations
			const citations = citationList.split(/,\s*/);
			const citationSpans = [];

			for (let citation of citations) {
				// Strip optional leading S/s prefix, then parse number and optional page
				const normalised = citation.replace(/^[Ss]/, '');
				// Accept "p. 3", "p.3", or plain "3" after the colon
				const colonIdx = normalised.indexOf(':');
				const sourceNum = parseInt(colonIdx >= 0 ? normalised.slice(0, colonIdx) : normalised, 10);
				let pageRaw = colonIdx >= 0 ? normalised.slice(colonIdx + 1).replace(/^p\.?\s*/i, '') : null;
				// Discard anything that isn't actually a page/section number — e.g. a
				// literal "P" placeholder the model echoed instead of substituting a
				// real value — so the citation still links, just without a page label.
				if (pageRaw !== null && !/^\d/.test(pageRaw)) {
					pageRaw = null;
				}
				const page = pageRaw ? parseInt(pageRaw, 10) : null;

				// Look up source metadata
				const source = this.lookupSource(sourceNum, sources);
				if (!source) {
					// If source not found, keep original citation
					citationSpans.push(`[${citation}]`);
					continue;
				}
				if (citedNumbers) citedNumbers.add(sourceNum);

				// Get library type
				const libraryType = this.getLibraryType(source.library_id, libraryMap);

				// Get Zotero library ID to fetch item metadata
				const zoteroLibraryID = this.getZoteroLibraryID(source.library_id, libraryType);
				let displayText = source.title || 'Unknown';
				let item = null;
				if (zoteroLibraryID !== null) {
					item = this.getZoteroItem(source.item_id, zoteroLibraryID);
					displayText = this.formatCitationDisplayText(item);
				}

				// Build zotero://open-pdf/ URI using the integer page when available,
				// falling back to the chunk's stored page_number.
				const uri = this.buildZoteroPDFURI(source, libraryType, item, page);

				// Generate citation HTML — pass raw page string (may be a section like "0.3.1")
				const citationHTML = this.formatCitationHTML(uri, displayText, pageRaw, source.text_anchor);
				citationSpans.push(citationHTML);
			}

			// Join multiple citations with space
			return citationSpans.join(' ');
		});
	}

	/**
	 * Format a bibliography entry label for a Zotero item.
	 * Returns "LastName [et al.] (Year) \"Title\"" or a fallback.
	 * @param {*} item - Zotero item (may be null)
	 * @param {SourceCitation} source - Source citation fallback data
	 * @returns {string} Formatted bibliography label (plain text, not HTML-escaped)
	 */
	formatBibliographyLabel(item, source) {
		if (!item) {
			return source.title || 'Unknown';
		}
		try {
			const creators = item.getCreators();
			let authorPart = '';
			if (creators && creators.length > 0) {
				const first = creators[0];
				authorPart = first.lastName || first.name || first.firstName || '';
				if (creators.length > 1) {
					authorPart += ' et al.';
				}
			}
			const date = item.getField('date');
			let year = '';
			if (date) {
				const m = date.match(/\b(\d{4})\b/);
				if (m) year = m[1];
			}
			const title = item.getField('title') || source.title || '';
			const authorYear = [authorPart, year ? `(${year})` : ''].filter(Boolean).join(' ');
			return title ? `${authorYear} "${title}"` : authorYear || title;
		} catch (e) {
			this.log(`Error formatting bibliography label: ${e}`);
			return source.title || 'Unknown';
		}
	}

	/**
	 * Return the sort key (lowercase last name of first author) for a Zotero item.
	 * @param {*} item - Zotero item (may be null)
	 * @param {SourceCitation} source - Fallback source
	 * @returns {string}
	 */
	bibliographySortKey(item, source) {
		if (!item) return (source.title || '').toLowerCase();
		try {
			const creators = item.getCreators();
			if (creators && creators.length > 0) {
				const first = creators[0];
				return (first.lastName || first.name || first.firstName || '').toLowerCase();
			}
		} catch (_) { /* ignore */ }
		return (source.title || '').toLowerCase();
	}

	/**
	 * Build an HTML bibliography section for all sources in the result.
	 * Entries are sorted by first-author last name and linked via zotero://select/.
	 * @param {Array<SourceCitation>} sources - Source citations
	 * @param {Map<string, {name: string, type: 'user'|'group'}>} libraryMap - Library info map
	 * @returns {string} HTML string for the bibliography section
	 */
	formatBibliographyHTML(sources, libraryMap) {
		if (!sources || sources.length === 0) return '';

		// Deduplicate by item_id
		/** @type {Map<string, SourceCitation>} */
		const seen = new Map();
		for (const source of sources) {
			if (!seen.has(source.item_id)) {
				seen.set(source.item_id, source);
			}
		}
		const unique = Array.from(seen.values());

		// Enrich with Zotero item data
		const entries = unique.map(source => {
			const libraryType = this.getLibraryType(source.library_id, libraryMap);
			const zoteroLibraryID = this.getZoteroLibraryID(source.library_id, libraryType);
			const item = zoteroLibraryID !== null
				? this.getZoteroItem(source.item_id, zoteroLibraryID)
				: null;
			const uri = this.buildZoteroPDFURI(source, libraryType, item);
			const label = this.formatBibliographyLabel(item, source);
			const sortKey = this.bibliographySortKey(item, source);
			return { uri, label, sortKey };
		});

		// Sort by first-author last name
		entries.sort((a, b) => a.sortKey.localeCompare(b.sortKey));

		let html = `<hr/><p><strong>References</strong></p><ul>`;
		for (const entry of entries) {
			html += `<li><a href="${entry.uri}">${this.escapeHTML(entry.label)}</a></li>`;
		}
		html += `</ul>`;
		return html;
	}

	/**
	 * @typedef {Object} LibraryInfo
	 * @property {string} name - Library name
	 * @property {'user'|'group'} type - Library type
	 */

	/**
	 * Format one Q&A turn (heading + answer + bibliography) as an HTML fragment,
	 * with no outer wrapper and no metadata footer — reused by formatNoteHTML()
	 * to render each turn in a saved note, and by dialog.js's result-state
	 * renderer for the live in-dialog transcript.
	 * @param {string} question - The question for this turn
	 * @param {QueryResult} result - Query result
	 * @param {Map<string, LibraryInfo>} libraryMap - Library ID to library info
	 * @returns {string} HTML fragment
	 */
	formatTurnHTML(question, result, libraryMap) {
		let html = `<h2>${this.escapeHTML(question)}</h2>`;
		html += `<p><strong>Answer:</strong></p>`;

		// When the backend judged the question too broad (status: 'needs_clarification'),
		// `answer` is empty and the human-readable question lives in `clarification_message`
		// instead — display that. It's always plain text (never answer_format: 'html'),
		// so it goes through the same escaping path as the existing plain-text branch.
		const displayAnswer = result.status === 'needs_clarification' ? result.clarification_message : result.answer;

		// Process answer text to replace inline citations, then merge consecutive ones.
		// citedNumbers is populated as a side effect (the 1-based source numbers
		// actually found in the text) so the bibliography below can be filtered to
		// what was really cited, instead of every document retrieval happened to surface.
		const citedNumbers = new Set();
		let answerHTML = '';
		if (result.answer_format === 'html' && result.status !== 'needs_clarification') {
			answerHTML = this.replaceCitationsInText(result.answer, result.sources || [], libraryMap, citedNumbers);
		} else {
			const escapedAnswer = this.escapeHTML(displayAnswer || '');
			answerHTML = `<p>${this.replaceCitationsInText(escapedAnswer, result.sources || [], libraryMap, citedNumbers)}</p>`;
		}
		html += this.mergeConsecutiveCitations(answerHTML);

		// Bibliography: only sources actually cited inline — a retrieval can surface
		// several documents while the model only ends up citing one of them, and
		// listing the rest as "References" would misrepresent what the answer used.
		// Falls back to every retrieved source when none were cited at all (e.g. a
		// clarification turn, or an answer that skipped citations despite the
		// backend's retry guard) so the list isn't silently emptied out.
		const allSources = result.sources || [];
		const citedSources = citedNumbers.size > 0
			? allSources.filter((_source, idx) => citedNumbers.has(idx + 1))
			: allSources;
		html += this.formatBibliographyHTML(citedSources, libraryMap);

		return html;
	}

	/**
	 * Build a library-ID → {name, type} map for the given backend library IDs,
	 * annotated with document counts when available. Shared by formatNoteHTML()
	 * and dialog.js's result-state renderer.
	 * @param {Array<string>} libraryIDs - Backend library IDs
	 * @param {Record<string, number>} [libraryDocumentCounts] - Optional map of library ID to document count
	 * @returns {Map<string, LibraryInfo>}
	 */
	buildLibraryMap(libraryIDs, libraryDocumentCounts = {}) {
		/** @type {Map<string, LibraryInfo>} */
		const libraryMap = new Map();

		for (let id of libraryIDs) {
			const libraries = this.getLibraries();
			const lib = libraries.find((/** @type {Library} */ l) => l.id === id);
			if (lib) {
				libraryMap.set(id, {
					name: lib.name,
					type: lib.type
				});
			}
		}

		return libraryMap;
	}

	/**
	 * Format an entire conversation (one or more turns) as HTML for a note.
	 * Called on demand from the result dialog's "Save as Note" button, once
	 * every turn so far is known — not automatically at submit time. Never
	 * embeds a debug trace; that's exported on demand instead (see dialog.js's
	 * exportDebugInfo()).
	 * @param {Array<{question: string, result: QueryResult}>} turns - All turns
	 *   in the conversation so far, oldest first
	 * @param {Array<string>} libraryIDs - Libraries that were queried
	 * @returns {string} HTML content
	 */
	formatNoteHTML(turns, libraryIDs) {
		const timestamp = new Date().toLocaleString();
		const firstResult = turns[0].result;

		// Build map of library ID to library info for source URI generation
		const libraryMap = this.buildLibraryMap(libraryIDs, firstResult.library_document_counts);

		const counts = firstResult.library_document_counts || {};
		const libraryNames = Array.from(libraryMap.entries()).map(([id, info]) => {
			const n = counts[id];
			return n ? `${info.name} (${n} documents)` : info.name;
		}).join(', ');

		let html = `<div>`;
		html += turns.map(({ question, result }) => this.formatTurnHTML(question, result, libraryMap)).join('<hr/>');

		// Metadata footer, based on the first turn — the one that actually
		// chose a model/routing config; follow-ups reuse it, so it stays
		// representative of the whole conversation.
		html += `<hr/>`;
		html += `<p style="font-size: 0.9em; color: #666;">`;
		html += `<em>Generated: ${timestamp}<br/>`;
		html += `Libraries: ${this.escapeHTML(libraryNames)}<br/>`;
		if (firstResult.model_name) {
			html += `Model: ${this.escapeHTML(firstResult.model_name)}<br/>`;
		}
		const allAgents = [...new Set(turns.flatMap(t => t.result.agents_used || []))];
		if (allAgents.length > 0) {
			html += `Agents: ${this.escapeHTML(allAgents.join(', '))}<br/>`;
		}
		html += `Plugin: v${this.escapeHTML(this.version)}`;
		html += `</em></p>`;

		html += `</div>`;

		return html;
	}

	// ── Fix Unavailable Attachments ──────────────────────────────────────────

	/**
	 * Open the fix-unavailable-attachments dialog.
	 * @param {Window} win - Parent Zotero main window
	 * @returns {void}
	 */
	/**
	 * Resolve a backend library ID string (e.g. "u12345" or "678") to the Zotero internal
	 * numeric library ID used for DB queries.
	 * @param {string} backendLibraryId
	 * @returns {number|null}
	 */
	_resolveZoteroLibraryID(backendLibraryId) {
		if (!backendLibraryId || String(backendLibraryId).startsWith('u')) {
			return Zotero.Libraries.userLibraryID;
		}
		const group = Zotero.Groups.get(parseInt(backendLibraryId, 10));
		return group ? group.libraryID : null;
	}

	/**
	 * @param {Window} win - Zotero main window
	 * @param {string} [backendLibraryId] - Backend library ID (e.g. "u12345" or group numeric string);
	 *   defaults to the currently selected library
	 */
	openFixUnavailableDialog(win, backendLibraryId) {
		/** @type {number|null} */
		let zoteroLibraryID;
		if (!backendLibraryId) {
			const pane = Zotero.getActiveZoteroPane();
			zoteroLibraryID = (pane ? this._getSelectedLibraryIDCompat(pane) : null) ?? Zotero.Libraries.userLibraryID;
			// Derive backendLibraryId from the Zotero internal ID
			const libs = this.getLibraries();
			const matched = libs.find(l => this._resolveZoteroLibraryID(l.id) === zoteroLibraryID);
			// Fall back to the same ID convention the toolbar badge reads its count under.
			backendLibraryId = matched ? matched.id : this.getBackendLibraryId(zoteroLibraryID);
		} else {
			zoteroLibraryID = this._resolveZoteroLibraryID(backendLibraryId);
		}
		// If the dialog is already open, refresh its content for the (possibly new) library.
		if (this._fixUnavailableWindow && !this._fixUnavailableWindow.closed) {
			const dlg = /** @type {any} */ (this._fixUnavailableWindow).ZoteroFixUnavailableDialog;
			if (dlg && !dlg.isRunning) {
				dlg.libraryID = zoteroLibraryID;
				dlg.backendLibraryId = backendLibraryId;
				dlg.populateTable();
			}
			this._fixUnavailableWindow.focus();
			return;
		}
		// @ts-ignore - openDialog is available in XUL/Firefox extension context
		this._fixUnavailableWindow = win.openDialog(
			'chrome://zotero-rag/content/fix-unavailable.xhtml',
			'zotero-rag-fix-unavailable',
			'chrome,centerscreen,resizable=yes,width=840,height=560',
			{ plugin: this, libraryID: zoteroLibraryID, backendLibraryId }
		);
	}

	/**
	 * Open the setup wizard (Server -> Zotero identity -> Service API keys).
	 * Focuses the existing dialog instead of opening a second one if already open.
	 * @param {Window} win - Parent window
	 * @returns {void}
	 */
	openSetupWizard(win) {
		if (this._setupWizardWindow && !this._setupWizardWindow.closed) {
			this._setupWizardWindow.focus();
			return;
		}
		// @ts-ignore - openDialog is available in XUL/Firefox extension context
		this._setupWizardWindow = win.openDialog(
			'chrome://zotero-rag/content/setup-wizard.xhtml',
			'zotero-rag-setup-wizard',
			'chrome,centerscreen,resizable=yes,width=520,height=480',
			{ plugin: this }
		);
	}

	/**
	 * Open the "Configure preset" dialog (endpoints, credentials and tuning of the
	 * caller's preset), focusing an existing instance instead of opening a duplicate.
	 * @param {Window} win - Parent window
	 * @returns {void}
	 */
	openPresetDialog(win) {
		if (this._presetDialogWindow && !this._presetDialogWindow.closed) {
			this._presetDialogWindow.focus();
			return;
		}
		// @ts-ignore - openDialog is available in XUL/Firefox extension context
		this._presetDialogWindow = win.openDialog(
			'chrome://zotero-rag/content/preset-dialog.xhtml',
			'zotero-rag-preset-dialog',
			'chrome,centerscreen,resizable=yes,width=780,height=720',
			{ plugin: this }
		);
	}

	/**
	 * Keep the auto-indexer's copy of the caller's embedding key in step with the one
	 * just entered locally: when automatic indexing is on for this user, re-submit the
	 * registration with the new key. Does nothing when automatic indexing is off.
	 * @param {string} value - the new embedding key ('' when cleared)
	 * @returns {Promise<{synced: boolean, status?: string, error?: string}>}
	 */
	async syncAutoindexEmbeddingKey(value) {
		if (!this.zoteroApiKey) return { synced: false };
		try {
			const current = await fetch(`${this.backendURL}/api/autoindex/keys`, { headers: this.getAuthHeaders() });
			if (!current.ok) return { synced: false };
			/** @type {{keys?: unknown[]}} */
			const registered = await current.json();
			if (!Array.isArray(registered.keys) || registered.keys.length === 0) return { synced: false };
			const response = await fetch(`${this.backendURL}/api/autoindex/keys`, {
				method: 'POST',
				headers: this.getAuthHeaders({ 'Content-Type': 'application/json' }),
				body: JSON.stringify({ api_key: this.zoteroApiKey, embedding_api_key: value }),
			});
			if (!response.ok) {
				const err = await response.json().catch(() => ({}));
				return { synced: false, error: err.detail || `HTTP ${response.status}` };
			}
			/** @type {{embedding_key_status?: string, embedding_key_error?: string}} */
			const data = await response.json();
			return { synced: true, status: data.embedding_key_status, error: data.embedding_key_error };
		} catch (e) {
			return { synced: false, error: String(e) };
		}
	}

	/**
	 * Open the auto-indexing status monitoring dialog, focusing an existing
	 * instance instead of opening a duplicate if one is already open.
	 * @param {Window} win - Parent window
	 * @returns {void}
	 */
	openAutoindexStatusDialog(win) {
		if (this._autoindexStatusWindow && !this._autoindexStatusWindow.closed) {
			this._autoindexStatusWindow.focus();
			return;
		}
		// @ts-ignore - openDialog is available in XUL/Firefox extension context
		this._autoindexStatusWindow = win.openDialog(
			'chrome://zotero-rag/content/autoindex-status.xhtml',
			'zotero-rag-autoindex-status-dialog',
			'chrome,centerscreen,resizable=yes,width=680,height=520',
			{ plugin: this }
		);
	}

	/**
	 * Whether the search dialog currently has a client-side indexing operation
	 * in progress. Used by the auto-indexing status dialog's "Run now" button
	 * and the search dialog's own "Index" button to avoid starting a second,
	 * conflicting indexing operation.
	 * @returns {boolean}
	 */
	isClientIndexingActive() {
		return !!(this._dialogInstance && this._dialogInstance.isOperationInProgress);
	}

	/**
	 * Update the toolbar button badges to show the persisted missingFiles count for the
	 * current library of each of the window's library views. The missingFiles pref is
	 * updated after each indexing run and includes noFile + skipped_empty + skipped_timeout + parse_error items — the same
	 * set that appears in the Fix Unavailable Attachments dialog.
	 * @param {Window} win - Zotero main window containing the buttons
	 * @returns {void}
	 */
	_scanUnavailableCount(win) {
		for (const view of this._getLibraryViews(win)) {
			this._scanUnavailableCountInView(win, view);
		}
	}

	/**
	 * _scanUnavailableCount() for one library view, using the library selected in that view.
	 * @param {Window} win - Zotero main window
	 * @param {any} view - a `<library-view>`, or the legacy stand-in from _getLibraryViews()
	 * @returns {void}
	 */
	_scanUnavailableCountInView(win, view) {
		const btn = /** @type {any} */ (view.querySelector('.zotero-rag-unavailable-btn'));
		const badge = /** @type {any} */ (view.querySelector('.zotero-rag-unavailable-badge'));
		if (!btn || !badge) return;
		const libraryID = this._getViewLibraryID(win, view);
		if (!libraryID) {
			btn.setAttribute('hidden', 'true');
			return;
		}
		try {
			// Map Zotero internal library ID → backend library ID to read the pref.
			const backendId = this.getBackendLibraryId(libraryID);
			const count = backendId
				? (parseInt(/** @type {any} */ (Zotero.Prefs).get(`extensions.zotero-rag.missingFiles.${backendId}`, true) || '0') || 0)
				: 0;
			if (count > 0) {
				badge.setAttribute('value', String(count));
				btn.removeAttribute('hidden');
			} else {
				btn.setAttribute('hidden', 'true');
			}
		} catch (e) {
			this.log(`[_scanUnavailableCount] error: ${e}`);
			btn.setAttribute('hidden', 'true');
		}
	}

	/**
	 * The library selected in a library view. Zotero 11 views have their own collections
	 * pane; BC(<11): the window's ZoteroPane.
	 * @param {Window} win - Zotero main window
	 * @param {any} view - a `<library-view>`, or the legacy stand-in from _getLibraryViews()
	 * @returns {number|null}
	 */
	_getViewLibraryID(win, view) {
		const collectionsView = view.legacy ? null : view.collectionsView;
		if (collectionsView && typeof collectionsView.getSelectedLibraryIDs === 'function') {
			const ids = collectionsView.getSelectedLibraryIDs();
			return ids.length ? ids[0] : null;
		}
		const pane = /** @type {any} */ (win).ZoteroPane || Zotero.getActiveZoteroPane();
		return pane ? this._getSelectedLibraryIDCompat(pane) : null;
	}

	/**
	 * Count imported attachments in a library whose file is missing locally.
	 * Checks all imported-file attachments regardless of sync state.
	 * @param {number} libraryID - Zotero internal library ID
	 * @returns {Promise<number>}
	 */
	async _countUnavailableInLibrary(libraryID) {
		// linkMode 0 = imported_file, 1 = imported_url (both stored in Zotero storage).
		// No storageHash filter — files added without going through sync have no hash.
		// Exclude attachments and their parent items that are in the trash (deletedItems).
		const sql = `
			SELECT ia.itemID FROM itemAttachments ia
			JOIN items i ON i.itemID = ia.itemID
			WHERE i.libraryID = ?
			AND ia.linkMode IN (0, 1, 2)
			AND ia.itemID NOT IN (SELECT itemID FROM deletedItems)
			AND (ia.parentItemID IS NULL OR ia.parentItemID NOT IN (SELECT itemID FROM deletedItems))
		`;
		const ids = /** @type {number[]} */ (await Zotero.DB.columnQueryAsync(sql, [libraryID]));
		if (!ids || ids.length === 0) return 0;
		const items = /** @type {any[]} */ (await Zotero.Items.getAsync(ids));
		let count = 0;
		for (const item of items) {
			try {
				if (!(await item.fileExists())) count++;
			} catch (_) {
				count++; // unrecognized path (e.g. Windows UNC on Mac) → treat as missing
			}
		}
		// Keep the prefs-based cache in sync so the RAG dialog doesn't show stale counts.
		this._syncUnavailableCountToPrefs(libraryID, count);
		return count;
	}

	/**
	 * Write the live unavailable count into prefs and refresh any open RAG dialog.
	 * @param {number} libraryID
	 * @param {number} count
	 */
	_syncUnavailableCountToPrefs(libraryID, count) {
		const prefKey = `extensions.zotero-rag.unavailableItems.${libraryID}`;
		try {
			// @ts-ignore
			const cached = parseInt(Zotero.Prefs.get(prefKey, true) || '0') || 0;
			if (cached === count) return; // nothing changed
			// @ts-ignore
			Zotero.Prefs.set(prefKey, count, true);
			// Push update into the open RAG dialog if it's showing this library.
			if (this._dialogWindow && !this._dialogWindow.closed) {
				const dlg = /** @type {any} */ (this._dialogWindow).ZoteroRAGDialog;
				if (dlg && typeof dlg.onUnavailableCountUpdated === 'function') {
					dlg.onUnavailableCountUpdated(String(libraryID), count);
				}
			}
		} catch (_) {}
	}

	/**
	 * Update the missing-files count for a library and notify the open RAG dialog.
	 * Called by the fix-unavailable dialog after scanning to keep the link count accurate.
	 * @param {string} backendLibraryId - Backend library ID (e.g. "u12345" or group numeric string)
	 * @param {number} count - Current actual count (0 hides the link)
	 */
	updateMissingFilesCount(backendLibraryId, count) {
		try {
			// @ts-ignore
			Zotero.Prefs.set(`extensions.zotero-rag.missingFiles.${backendLibraryId}`, count, true);
			if (this._dialogWindow && !this._dialogWindow.closed) {
				const dlg = /** @type {any} */ (this._dialogWindow).ZoteroRAGDialog;
				if (dlg && typeof dlg.onUnavailableCountUpdated === 'function') {
					dlg.onUnavailableCountUpdated(backendLibraryId, count);
				}
			}
		} catch (_) {}
		// The toolbar badge reads the same pref; repaint it so it shows the live count.
		this.refreshUnavailableBadge();
	}

	/** @param {string} backendLibraryId */
	clearMissingFilesCount(backendLibraryId) {
		this.updateMissingFilesCount(backendLibraryId, 0);
	}

	/**
	 * Refresh the toolbar button badge in all open Zotero windows.
	 * Called after an indexing run updates the missingFiles pref so the badge
	 * stays in sync without waiting for the user to switch libraries.
	 * @returns {void}
	 */
	refreshUnavailableBadge() {
		try {
			for (const win of Zotero.getMainWindows()) {
				this._scanUnavailableCount(win);
			}
		} catch (_) {}
	}

	/**
	 * @typedef {Object} UnavailableAttachmentInfo
	 * @property {*} parentItem - Parent Zotero item
	 * @property {*} attachmentItem - Attachment Zotero item
	 * @property {string} authors - Comma-separated author last names
	 * @property {string} year - Publication year (4 digits) or empty string
	 * @property {string} title - Item title
	 * @property {string} zoteroID - Parent item key
	 * @property {boolean} isLinked - True when the attachment is a linked file on the local
	 *   filesystem (LINK_MODE_LINKED_FILE) rather than a file Zotero itself stores/imports; can't
	 *   be auto-downloaded. LINK_MODE_LINKED_URL (a bare web link, no local file at all — the
	 *   mode whose fileExists() throws "cannot be called on link attachments") is never
	 *   represented by an UnavailableAttachmentInfo at all: it has no filesystem path to fix and
	 *   nothing for this dialog to search for or download, so both _getUnavailableAttachments
	 *   (SQL-filtered to linkMode IN (0,1,2)) and _getDownloadFailedAttachments (explicit linkMode
	 *   check) exclude it before it ever reaches this typedef.
	 * @property {boolean} [isParseError] - True when the file exists but kreuzberg cannot parse it (binary data)
	 * @property {'no text'|'timeout'} [skipReason] - Set for items skipped by the server (skipped_empty / skipped_timeout)
	 * @property {boolean} [serverDownloadFailed] - True when the server couldn't download this attachment
	 *   from Zotero (dead link, transient error). Deliberately does NOT set isParseError or skipReason —
	 *   unlike those, this may be fixable by retrying (the local file may already exist, or search/download
	 *   may find a copy), so it must fall into the "imported"/"linked" retry buckets in fix-unavailable.js,
	 *   not the "not indexable" one.
	 * @property {string} [downloadFailureReason] - Short, concrete explanation of why the server's own
	 *   download failed (set only alongside serverDownloadFailed), e.g. "On WebDAV storage" or "Not yet
	 *   uploaded to Zotero storage". See _getDownloadFailedAttachments.
	 * @property {string} [downloadFailureDetail] - Longer tooltip text for downloadFailureReason.
	 * @property {boolean} [tooLarge] - True when the server refused to index this attachment
	 *   outright for exceeding its configured size limit (Settings.kreuzberg_max_content_bytes).
	 *   Unlike serverDownloadFailed, there is nothing to retry: the file itself needs to be made
	 *   smaller by the user. See _getTooLargeAttachments.
	 * @property {string} [tooLargeDetail] - Human-readable reason (e.g. "329 MB, which exceeds
	 *   the 200 MB limit...") for display/tooltip when tooLarge is set.
	 * @property {boolean} [quarantined] - True when the backend has permanently refused to
	 *   (re)process this attachment and tagged it rag-failed — too_costly (an OCR-requiring scan
	 *   whose page count is out of proportion), too_large, or quarantined (repeated failures in
	 *   the deferred-upload queue). Like tooLarge, nothing in this dialog can fix it automatically;
	 *   unlike tooLarge, removing the rag-failed tag in Zotero (once the underlying cause is
	 *   addressed) is what makes the backend retry it. See _getQuarantinedAttachments.
	 * @property {'unindexed'|'unknown'} [serverIndexState] - Result of the Fix Unavailable
	 *   dialog's check against the backend (see _dropBackendIndexed): 'unindexed' = the backend
	 *   was asked and has no chunks for this attachment; 'unknown' = the check itself failed
	 *   (reason in serverIndexDetail). Unset for rows that skipped the check (quarantined).
	 * @property {string} [serverIndexDetail] - Why the indexed check failed, for serverIndexState 'unknown'.
	 * @property {string} [quarantineReason] - The backend's reason code: "too_costly" | "too_large" | "quarantined".
	 * @property {string} [quarantineDetail] - Human-readable detail for quarantineReason.
	 */

	/**
	 * @param {number} zoteroLibraryID
	 * @returns {string}
	 */
	_parseErrorsFilePath(zoteroLibraryID) {
		// @ts-ignore
		return PathUtils.join(Zotero.DataDirectory.dir, 'zotero-rag', `parse-errors-${zoteroLibraryID}.json`);
	}

	/**
	 * Merge new parse-error attachment keys into the persistent per-library store.
	 * Keys already present are retained; duplicates are ignored.
	 * @param {string} backendLibraryId - Backend library ID (e.g. "u12345" or group numeric string)
	 * @param {string[]} newKeys - Attachment keys that returned skipped_parse_error
	 * @returns {Promise<void>}
	 */
	async storeParseErrorItems(backendLibraryId, newKeys) {
		if (!newKeys || newKeys.length === 0) return;
		const zoteroLibraryID = this._resolveZoteroLibraryID(backendLibraryId);
		if (!zoteroLibraryID) return;
		const filePath = this._parseErrorsFilePath(zoteroLibraryID);
		/** @type {string[]} */
		let existing = [];
		try {
			// @ts-ignore
			const text = await IOUtils.readUTF8(filePath);
			existing = JSON.parse(text);
		} catch (_) {}
		const merged = [...new Set([...existing, ...newKeys])];
		try {
			// @ts-ignore
			const dir = PathUtils.join(Zotero.DataDirectory.dir, 'zotero-rag');
			// @ts-ignore
			await IOUtils.makeDirectory(dir, { createAncestors: true, ignoreExisting: true });
			// @ts-ignore
			await IOUtils.writeUTF8(filePath, JSON.stringify(merged));
		} catch (e) {
			this.log(`[storeParseErrorItems] Failed to write parse-errors file: ${e}`);
		}
	}

	/**
	 * @param {number} zoteroLibraryID
	 * @returns {string}
	 */
	_skippedServerFilePath(zoteroLibraryID) {
		// @ts-ignore
		return PathUtils.join(Zotero.DataDirectory.dir, 'zotero-rag', `skipped-server-${zoteroLibraryID}.json`);
	}

	/**
	 * Merge new server-skipped attachment entries into the persistent per-library store.
	 * @param {string} backendLibraryId - Backend library ID
	 * @param {Array<{key: string, reason: 'skipped_empty'|'skipped_timeout'}>} newEntries
	 * @returns {Promise<void>}
	 */
	async storeSkippedServerItems(backendLibraryId, newEntries) {
		if (!newEntries || newEntries.length === 0) return;
		const zoteroLibraryID = this._resolveZoteroLibraryID(backendLibraryId);
		if (!zoteroLibraryID) return;
		const filePath = this._skippedServerFilePath(zoteroLibraryID);
		/** @type {Array<{key: string, reason: string}>} */
		let existing = [];
		try {
			// @ts-ignore
			const text = await IOUtils.readUTF8(filePath);
			existing = JSON.parse(text);
		} catch (_) {}
		const existingKeys = new Set(existing.map(e => e.key));
		for (const entry of newEntries) {
			if (!existingKeys.has(entry.key)) existing.push(entry);
		}
		try {
			// @ts-ignore
			const dir = PathUtils.join(Zotero.DataDirectory.dir, 'zotero-rag');
			// @ts-ignore
			await IOUtils.makeDirectory(dir, { createAncestors: true, ignoreExisting: true });
			// @ts-ignore
			await IOUtils.writeUTF8(filePath, JSON.stringify(existing));
		} catch (e) {
			this.log(`[storeSkippedServerItems] Failed to write skipped-server file: ${e}`);
		}
	}

	/**
	 * Remove attachment keys from the persistent skipped-server store once
	 * they've been successfully reindexed (e.g. a Fix Unavailable repair retry
	 * with a longer timeout succeeded) — without this, storeSkippedServerItems's
	 * merge is one-directional and a fixed entry would keep reappearing on every
	 * subsequent Fix Unavailable refresh/reopen, same rationale as
	 * removeDownloadFailedItems.
	 * @param {string} backendLibraryId - Backend library ID
	 * @param {string[]} keysToRemove - Attachment keys that are now successfully indexed
	 * @returns {Promise<void>}
	 */
	async removeSkippedServerItems(backendLibraryId, keysToRemove) {
		if (!keysToRemove || keysToRemove.length === 0) return;
		const zoteroLibraryID = this._resolveZoteroLibraryID(backendLibraryId);
		if (!zoteroLibraryID) return;
		const filePath = this._skippedServerFilePath(zoteroLibraryID);
		/** @type {Array<{key: string, reason: string}>} */
		let existing = [];
		try {
			// @ts-ignore
			const text = await IOUtils.readUTF8(filePath);
			existing = JSON.parse(text);
		} catch (_) {
			return;
		}
		const toRemove = new Set(keysToRemove);
		const remaining = existing.filter(e => !toRemove.has(e.key));
		if (remaining.length === existing.length) return;
		try {
			// @ts-ignore
			await IOUtils.writeUTF8(filePath, JSON.stringify(remaining));
		} catch (e) {
			this.log(`[removeSkippedServerItems] Failed to write skipped-server file: ${e}`);
		}
	}

	/**
	 * Retry indexing a single attachment that previously hit skipped_timeout,
	 * with a doubled server-side extraction timeout. Used by the Fix Unavailable
	 * dialog's "Search & Fix" button — unlike a normal indexing run (which skips
	 * anything already in its version cache, including prior timeouts), this
	 * always re-uploads regardless of cache state.
	 * @param {any} attachmentItem - Zotero attachment item
	 * @param {any} parentItem - Zotero parent item (or the attachment itself if standalone)
	 * @param {number} libraryID - Zotero internal library ID
	 * @param {{includeDiagnostics?: boolean, defer?: boolean}} [opts] - includeDiagnostics: also request/return
	 *   server + plugin diagnostics (`backendDiag`, `pluginDiag`) for the debug download option
	 * @returns {Promise<{fixed: boolean, stillTimedOut: boolean, queued?: boolean, eta?: string|null, queueBlockReason?: string|null, error?: string, backendDiag?: any, pluginDiag?: any}>}
	 */
	async retryTimeoutSkippedAttachment(attachmentItem, parentItem, libraryID, { includeDiagnostics = false, defer = false } = {}) {
		try {
			const library = Zotero.Libraries.get(libraryID);
			const libraryType = library ? library.libraryType : 'user';
			const backendLibraryId = this.getBackendLibraryId(libraryID);

			const att = {
				item_key: parentItem ? parentItem.key : attachmentItem.key,
				attachment_key: attachmentItem.key,
				mime_type: attachmentItem.attachmentContentType || 'application/pdf',
				item_version: parentItem ? (parentItem.version || 0) : (attachmentItem.version || 0),
				attachment_version: attachmentItem.version || 0,
				zoteroItem: attachmentItem,
				parentItem,
				filePath: null,
			};

			const result = await RemoteIndexer._uploadAttachment({
				att,
				libraryId: backendLibraryId,
				libraryType,
				backendURL: this.backendURL,
				userId: this.getCurrentZoteroUserId ? this.getCurrentZoteroUserId() : null,
				getAuthHeaders: (extra) => this.getAuthHeaders(extra),
				log: (msg) => this.log(msg),
				timeoutMultiplier: 2.0,
				includeDiagnostics,
				defer,
			});
			const diag = includeDiagnostics ? { backendDiag: result.diagnostics ?? null, pluginDiag: result.pluginDiag ?? null } : {};

			if (result.queued) {
				return { fixed: false, stillTimedOut: false, queued: true, eta: result.eta ?? null, queueBlockReason: result.queueBlockReason ?? null, ...diag };
			}
			if (result.skippedTimeout) {
				return { fixed: false, stillTimedOut: true, ...diag };
			}
			if (result.parseError || result.skippedEmpty) {
				// A doubled timeout surfaced a different, non-timeout failure —
				// treat as "not fixed, not a timeout anymore" rather than retry-forever.
				return { fixed: false, stillTimedOut: false, error: result.errorDetail || 'Extraction failed', ...diag };
			}
			return { fixed: true, stillTimedOut: false, ...diag };
		} catch (e) {
			const msg = e instanceof Error ? e.message : String(e);
			return { fixed: false, stillTimedOut: false, error: msg, ...errorDiag(e, includeDiagnostics) };
		}
	}

	/**
	 * Retry indexing a single attachment that previously hit skipped_empty (no
	 * extractable text), with a plain re-upload. Used by the Fix Unavailable
	 * dialog's "Search & Fix" button — the attachment's underlying file may
	 * have been replaced in place since the skip was recorded (e.g. a scanned
	 * PDF that was OCR'd outside Zotero), which doesn't bump Zotero's
	 * item.version and so would never trigger a normal indexing run's
	 * re-upload. Like retryTimeoutSkippedAttachment, this always re-uploads
	 * regardless of cache state.
	 * @param {any} attachmentItem - Zotero attachment item
	 * @param {any} parentItem - Zotero parent item (or the attachment itself if standalone)
	 * @param {number} libraryID - Zotero internal library ID
	 * @param {{includeDiagnostics?: boolean, defer?: boolean}} [opts] - see retryTimeoutSkippedAttachment
	 * @returns {Promise<{fixed: boolean, stillEmpty: boolean, queued?: boolean, eta?: string|null, queueBlockReason?: string|null, error?: string, backendDiag?: any, pluginDiag?: any}>}
	 */
	async retryEmptyTextSkippedAttachment(attachmentItem, parentItem, libraryID, { includeDiagnostics = false, defer = false } = {}) {
		try {
			const library = Zotero.Libraries.get(libraryID);
			const libraryType = library ? library.libraryType : 'user';
			const backendLibraryId = this.getBackendLibraryId(libraryID);

			const att = {
				item_key: parentItem ? parentItem.key : attachmentItem.key,
				attachment_key: attachmentItem.key,
				mime_type: attachmentItem.attachmentContentType || 'application/pdf',
				item_version: parentItem ? (parentItem.version || 0) : (attachmentItem.version || 0),
				attachment_version: attachmentItem.version || 0,
				zoteroItem: attachmentItem,
				parentItem,
				filePath: null,
			};

			const result = await RemoteIndexer._uploadAttachment({
				att,
				libraryId: backendLibraryId,
				libraryType,
				backendURL: this.backendURL,
				userId: this.getCurrentZoteroUserId ? this.getCurrentZoteroUserId() : null,
				getAuthHeaders: (extra) => this.getAuthHeaders(extra),
				log: (msg) => this.log(msg),
				includeDiagnostics,
				defer,
			});
			const diag = includeDiagnostics ? { backendDiag: result.diagnostics ?? null, pluginDiag: result.pluginDiag ?? null } : {};

			if (result.queued) {
				return { fixed: false, stillEmpty: false, queued: true, eta: result.eta ?? null, queueBlockReason: result.queueBlockReason ?? null, ...diag };
			}
			if (result.skippedEmpty) {
				return { fixed: false, stillEmpty: true, ...diag };
			}
			if (result.parseError || result.skippedTimeout) {
				// Re-extraction surfaced a different, non-empty failure — treat as
				// "not fixed, not empty anymore" rather than retry-forever.
				return { fixed: false, stillEmpty: false, error: result.errorDetail || 'Extraction failed', ...diag };
			}
			return { fixed: true, stillEmpty: false, ...diag };
		} catch (e) {
			const msg = e instanceof Error ? e.message : String(e);
			return { fixed: false, stillEmpty: false, error: msg, ...errorDiag(e, includeDiagnostics) };
		}
	}

	/**
	 * Load server-skipped attachment entries and resolve them to UnavailableAttachmentInfo objects.
	 * Silently drops entries where the Zotero item no longer exists.
	 * @param {number} libraryID - Zotero internal library ID
	 * @param {boolean} [indexSnapshotsEnabled] - Whether Snapshot-titled attachments
	 *   should be included (default false, matching getIndexSnapshotsEnabled()'s
	 *   safe default). When false, Snapshot-titled attachments are silently
	 *   excluded and pruned from the store, the same as a deleted item.
	 * @returns {Promise<Array<UnavailableAttachmentInfo>>}
	 */
	async _getSkippedServerAttachments(libraryID, indexSnapshotsEnabled = false) {
		const filePath = this._skippedServerFilePath(libraryID);
		/** @type {Array<{key: string, reason: string}>} */
		let entries = [];
		try {
			// @ts-ignore
			const text = await IOUtils.readUTF8(filePath);
			entries = JSON.parse(text);
		} catch (_) {
			return [];
		}
		/** @type {Array<UnavailableAttachmentInfo>} */
		const result = [];
		/** @type {Array<{key: string, reason: string}>} */
		const validEntries = [];
		for (const entry of entries) {
			// @ts-ignore
			const attachment = await Zotero.Items.getByLibraryAndKeyAsync(libraryID, entry.key);
			if (!attachment || attachment.deleted) continue;
			if (!indexSnapshotsEnabled && (attachment.getField ? attachment.getField('title') : '') === 'Snapshot') continue;
			validEntries.push(entry);
			const parentItem = attachment.parentItemID
				// @ts-ignore
				? await Zotero.Items.getAsync(attachment.parentItemID)
				: null;
			const sourceItem = parentItem ?? attachment;
			const creators = sourceItem.getCreators ? sourceItem.getCreators() : [];
			const authors = creators
				.map((/** @type {any} */ c) => c.lastName || c.name || '')
				.filter((/** @type {string} */ s) => s.length > 0)
				.join(', ');
			const dateField = (sourceItem.getField ? sourceItem.getField('date') : '') || '';
			const yearMatch = dateField.match(/\b(\d{4})\b/);
			/** @type {'no text'|'timeout'} */
			const skipReason = entry.reason === 'skipped_timeout' ? 'timeout' : 'no text';
			result.push({
				parentItem: parentItem ?? attachment,
				attachmentItem: attachment,
				authors,
				year: yearMatch ? yearMatch[1] : '',
				title: sourceItem.getField ? (sourceItem.getField('title') || '') : '',
				zoteroID: (parentItem ?? attachment).key,
				isLinked: false,
				skipReason,
			});
		}
		if (validEntries.length !== entries.length) {
			try {
				// @ts-ignore
				await IOUtils.writeUTF8(filePath, JSON.stringify(validEntries));
			} catch (_) {}
		}
		return result;
	}

	/**
	 * Load parse-error attachment keys and resolve them to UnavailableAttachmentInfo objects.
	 * Silently drops keys where the Zotero item no longer exists.
	 * @param {number} libraryID - Zotero internal library ID
	 * @param {boolean} [indexSnapshotsEnabled] - Whether Snapshot-titled attachments
	 *   should be included (default false, matching getIndexSnapshotsEnabled()'s
	 *   safe default). When false, Snapshot-titled attachments are silently
	 *   excluded and pruned from the store, the same as a deleted item.
	 * @returns {Promise<Array<UnavailableAttachmentInfo>>}
	 */
	async _getParseErrorAttachments(libraryID, indexSnapshotsEnabled = false) {
		const filePath = this._parseErrorsFilePath(libraryID);
		/** @type {string[]} */
		let keys = [];
		try {
			// @ts-ignore
			const text = await IOUtils.readUTF8(filePath);
			keys = JSON.parse(text);
		} catch (_) {
			return [];
		}
		/** @type {Array<UnavailableAttachmentInfo>} */
		const result = [];
		/** @type {string[]} */
		const validKeys = [];
		for (const key of keys) {
			// @ts-ignore
			const attachment = await Zotero.Items.getByLibraryAndKeyAsync(libraryID, key);
			if (!attachment || attachment.deleted) continue;
			if (!indexSnapshotsEnabled && (attachment.getField ? attachment.getField('title') : '') === 'Snapshot') continue;
			validKeys.push(key);
			// For standalone attachments (no parent), use the attachment itself as the source item
			const parentItem = attachment.parentItemID
				// @ts-ignore
				? await Zotero.Items.getAsync(attachment.parentItemID)
				: null;
			const sourceItem = parentItem ?? attachment;
			const creators = sourceItem.getCreators ? sourceItem.getCreators() : [];
			const authors = creators
				.map((/** @type {any} */ c) => c.lastName || c.name || '')
				.filter((/** @type {string} */ s) => s.length > 0)
				.join(', ');
			const dateField = (sourceItem.getField ? sourceItem.getField('date') : '') || '';
			const yearMatch = dateField.match(/\b(\d{4})\b/);
			result.push({
				parentItem: parentItem ?? attachment,
				attachmentItem: attachment,
				authors,
				year: yearMatch ? yearMatch[1] : '',
				title: sourceItem.getField ? (sourceItem.getField('title') || '') : '',
				zoteroID: (parentItem ?? attachment).key,
				isLinked: false,
				isParseError: true,
			});
		}
		// Rewrite file dropping any keys whose items were deleted
		if (validKeys.length !== keys.length) {
			try {
				// @ts-ignore
				await IOUtils.writeUTF8(filePath, JSON.stringify(validKeys));
			} catch (_) {}
		}
		return result;
	}

	/**
	 * @param {number} zoteroLibraryID
	 * @returns {string}
	 */
	_downloadFailedFilePath(zoteroLibraryID) {
		// @ts-ignore
		return PathUtils.join(Zotero.DataDirectory.dir, 'zotero-rag', `download-failed-${zoteroLibraryID}.json`);
	}

	/**
	 * Merge new server-reported download-failure attachment keys into the
	 * persistent per-library store. Unlike parse errors, these may be fixable
	 * client-side — the server failed to fetch the file from Zotero's cloud
	 * storage, but the local Zotero client may already have it, or the Fix
	 * Unavailable tool's search/download strategies may recover it.
	 * @param {string} backendLibraryId - Backend library ID
	 * @param {string[]} newKeys - Attachment keys the server could not download
	 * @returns {Promise<number>} Number of keys newly added (not already stored,
	 *   and not already indexed according to the backend)
	 */
	async storeDownloadFailedItems(backendLibraryId, newKeys) {
		if (!newKeys || newKeys.length === 0) return 0;
		const zoteroLibraryID = this._resolveZoteroLibraryID(backendLibraryId);
		if (!zoteroLibraryID) return 0;
		const filePath = this._downloadFailedFilePath(zoteroLibraryID);
		/** @type {string[]} */
		let existing = [];
		try {
			// @ts-ignore
			const text = await IOUtils.readUTF8(filePath);
			existing = JSON.parse(text);
		} catch (_) {}
		let added = [...new Set(newKeys.filter(k => !existing.includes(k)))];
		// The server's list can be stale (a scan that started before a client
		// uploaded the file writes its old list back), and the Fix Unavailable
		// dialog prunes indexed keys from this store, so without this check those
		// keys come back as "new" on every start and inflate the unavailable count.
		if (added.length > 0) {
			const { indexed } = await this._checkIndexedKeys(backendLibraryId, added);
			added = added.filter(k => !indexed.has(k));
		}
		if (added.length === 0) return 0;
		const merged = [...existing, ...added];
		try {
			// @ts-ignore
			const dir = PathUtils.join(Zotero.DataDirectory.dir, 'zotero-rag');
			// @ts-ignore
			await IOUtils.makeDirectory(dir, { createAncestors: true, ignoreExisting: true });
			// @ts-ignore
			await IOUtils.writeUTF8(filePath, JSON.stringify(merged));
		} catch (e) {
			this.log(`[storeDownloadFailedItems] Failed to write download-failed file: ${e}`);
		}
		return added.length;
	}

	/**
	 * Remove attachment keys from the persistent download-failure store once
	 * they've been successfully fixed (downloaded via sync, or copied from
	 * another library) — without this, storeDownloadFailedItems's merge is
	 * one-directional and a fixed entry would keep reappearing (with its
	 * status reset) on every subsequent Fix Unavailable refresh/reopen, since
	 * unlike the local fileExists() tier, this store isn't derived live.
	 * @param {string} backendLibraryId - Backend library ID
	 * @param {string[]} keysToRemove - Attachment keys that are now available
	 * @returns {Promise<void>}
	 */
	async removeDownloadFailedItems(backendLibraryId, keysToRemove) {
		if (!keysToRemove || keysToRemove.length === 0) return;
		const zoteroLibraryID = this._resolveZoteroLibraryID(backendLibraryId);
		if (!zoteroLibraryID) return;
		const filePath = this._downloadFailedFilePath(zoteroLibraryID);
		/** @type {string[]} */
		let existing = [];
		try {
			// @ts-ignore
			const text = await IOUtils.readUTF8(filePath);
			existing = JSON.parse(text);
		} catch (_) {
			return;
		}
		const toRemove = new Set(keysToRemove);
		const remaining = existing.filter(k => !toRemove.has(k));
		if (remaining.length === existing.length) return;
		try {
			// @ts-ignore
			await IOUtils.writeUTF8(filePath, JSON.stringify(remaining));
		} catch (e) {
			this.log(`[removeDownloadFailedItems] Failed to write download-failed file: ${e}`);
		}
	}

	/**
	 * @param {number} zoteroLibraryID
	 * @returns {string}
	 */
	_tooLargeFilePath(zoteroLibraryID) {
		// @ts-ignore
		return PathUtils.join(Zotero.DataDirectory.dir, 'zotero-rag', `too-large-${zoteroLibraryID}.json`);
	}

	/**
	 * Merge new server-refused "too large to process" attachment entries into the
	 * persistent per-library store. Unlike download failures or skipped_timeout,
	 * there is no automatic fix for these — the file itself needs to be made
	 * smaller (a lower-resolution scan, splitting a combined PDF, etc.) by the
	 * user — so this store has no corresponding removeTooLargeItems: nothing in
	 * the dialog ever "fixes" one on the user's behalf to warrant pruning it.
	 * @param {string} backendLibraryId - Backend library ID
	 * @param {Array<{key: string, detail: string}>} newEntries - Attachment keys the
	 *   server refused, with a human-readable reason (e.g. "329 MB, which exceeds
	 *   the 200 MB limit...")
	 * @returns {Promise<number>} Number of keys newly added (not already stored)
	 */
	async storeTooLargeItems(backendLibraryId, newEntries) {
		if (!newEntries || newEntries.length === 0) return 0;
		const zoteroLibraryID = this._resolveZoteroLibraryID(backendLibraryId);
		if (!zoteroLibraryID) return 0;
		const filePath = this._tooLargeFilePath(zoteroLibraryID);
		/** @type {Array<{key: string, detail: string}>} */
		let existing = [];
		try {
			// @ts-ignore
			const text = await IOUtils.readUTF8(filePath);
			existing = JSON.parse(text);
		} catch (_) {}
		const existingKeys = new Set(existing.map(e => e.key));
		let added = 0;
		for (const entry of newEntries) {
			if (!existingKeys.has(entry.key)) {
				existing.push(entry);
				added++;
			}
		}
		try {
			// @ts-ignore
			const dir = PathUtils.join(Zotero.DataDirectory.dir, 'zotero-rag');
			// @ts-ignore
			await IOUtils.makeDirectory(dir, { createAncestors: true, ignoreExisting: true });
			// @ts-ignore
			await IOUtils.writeUTF8(filePath, JSON.stringify(existing));
		} catch (e) {
			this.log(`[storeTooLargeItems] Failed to write too-large file: ${e}`);
		}
		return added;
	}

	/**
	 * Load stored "too large to process" attachment entries and resolve them to
	 * UnavailableAttachmentInfo objects. Silently drops keys where the Zotero
	 * item no longer exists.
	 * @param {number} libraryID - Zotero internal library ID
	 * @param {boolean} [indexSnapshotsEnabled] - Whether Snapshot-titled attachments
	 *   should be included (default false, matching getIndexSnapshotsEnabled()'s
	 *   safe default). When false, Snapshot-titled attachments are silently
	 *   excluded and pruned from the store, the same as a deleted item.
	 * @returns {Promise<Array<UnavailableAttachmentInfo>>}
	 */
	async _getTooLargeAttachments(libraryID, indexSnapshotsEnabled = false) {
		const filePath = this._tooLargeFilePath(libraryID);
		/** @type {Array<{key: string, detail: string}>} */
		let entries = [];
		try {
			// @ts-ignore
			const text = await IOUtils.readUTF8(filePath);
			entries = JSON.parse(text);
		} catch (_) {
			return [];
		}
		/** @type {Array<UnavailableAttachmentInfo>} */
		const result = [];
		/** @type {Array<{key: string, detail: string}>} */
		const validEntries = [];
		for (const entry of entries) {
			// @ts-ignore
			const attachment = await Zotero.Items.getByLibraryAndKeyAsync(libraryID, entry.key);
			if (!attachment || attachment.deleted) continue;
			if (!indexSnapshotsEnabled && (attachment.getField ? attachment.getField('title') : '') === 'Snapshot') continue;
			validEntries.push(entry);
			const parentItem = attachment.parentItemID
				// @ts-ignore
				? await Zotero.Items.getAsync(attachment.parentItemID)
				: null;
			const sourceItem = parentItem ?? attachment;
			const creators = sourceItem.getCreators ? sourceItem.getCreators() : [];
			const authors = creators
				.map((/** @type {any} */ c) => c.lastName || c.name || '')
				.filter((/** @type {string} */ s) => s.length > 0)
				.join(', ');
			const dateField = (sourceItem.getField ? sourceItem.getField('date') : '') || '';
			const yearMatch = dateField.match(/\b(\d{4})\b/);
			result.push({
				parentItem: parentItem ?? attachment,
				attachmentItem: attachment,
				authors,
				year: yearMatch ? yearMatch[1] : '',
				title: sourceItem.getField ? (sourceItem.getField('title') || '') : '',
				zoteroID: (parentItem ?? attachment).key,
				isLinked: false,
				tooLarge: true,
				tooLargeDetail: entry.detail || '',
			});
		}
		if (validEntries.length !== entries.length) {
			try {
				// @ts-ignore
				await IOUtils.writeUTF8(filePath, JSON.stringify(validEntries));
			} catch (_) {}
		}
		return result;
	}

	/**
	 * Load the backend's live rag-failed records for a library (GET
	 * /api/indexed-tags/failed) and resolve them to UnavailableAttachmentInfo
	 * objects. Unlike the other _get*Attachments fetchers, there is no local
	 * cache file: the backend is the sole source of truth for which
	 * attachments it currently refuses to process, so this always asks live
	 * rather than risking a stale local copy of a state the user may have
	 * just cleared by removing the rag-failed tag.
	 *
	 * Never throws (same contract as getQueuedStatusMap): a network/HTTP/parse
	 * failure yields an empty array rather than propagating, since this is an
	 * opt-in display enhancement, not a required step. Silently drops records
	 * whose Zotero item no longer exists locally.
	 * @param {number} libraryID - Zotero internal library ID
	 * @param {boolean} [indexSnapshotsEnabled] - Whether Snapshot-titled attachments
	 *   should be included (default false, matching getIndexSnapshotsEnabled()'s safe default).
	 * @returns {Promise<Array<UnavailableAttachmentInfo>>}
	 */
	async _getQuarantinedAttachments(libraryID, indexSnapshotsEnabled = false) {
		/** @type {Array<{attachment_key: string, item_key: string, reason: string, detail: string}>} */
		let records = [];
		try {
			const backendLibraryId = this.getBackendLibraryId(libraryID);
			const response = await fetch(
				`${this.backendURL}/api/indexed-tags/failed?library_id=${encodeURIComponent(backendLibraryId)}`,
				{ headers: this.getAuthHeaders() },
			);
			if (!response.ok) return [];
			const data = /** @type {{items?: Array<any>}} */ (await response.json());
			records = data.items || [];
		} catch (e) {
			this.log(`[ZoteroRAG] _getQuarantinedAttachments failed: ${e instanceof Error ? e.message : String(e)}`);
			return [];
		}
		/** @type {Array<UnavailableAttachmentInfo>} */
		const result = [];
		for (const record of records) {
			// @ts-ignore
			const attachment = await Zotero.Items.getByLibraryAndKeyAsync(libraryID, record.attachment_key);
			if (!attachment || attachment.deleted) continue;
			if (!indexSnapshotsEnabled && (attachment.getField ? attachment.getField('title') : '') === 'Snapshot') continue;
			const parentItem = attachment.parentItemID
				// @ts-ignore
				? await Zotero.Items.getAsync(attachment.parentItemID)
				: null;
			const sourceItem = parentItem ?? attachment;
			const creators = sourceItem.getCreators ? sourceItem.getCreators() : [];
			const authors = creators
				.map((/** @type {any} */ c) => c.lastName || c.name || '')
				.filter((/** @type {string} */ s) => s.length > 0)
				.join(', ');
			const dateField = (sourceItem.getField ? sourceItem.getField('date') : '') || '';
			const yearMatch = dateField.match(/\b(\d{4})\b/);
			result.push({
				parentItem: parentItem ?? attachment,
				attachmentItem: attachment,
				authors,
				year: yearMatch ? yearMatch[1] : '',
				title: sourceItem.getField ? (sourceItem.getField('title') || '') : '',
				zoteroID: (parentItem ?? attachment).key,
				isLinked: false,
				quarantined: true,
				quarantineReason: record.reason || '',
				quarantineDetail: record.detail || '',
			});
		}
		return result;
	}

	/**
	 * Explain, in concrete terms, why the server's own download attempt for an
	 * attachment failed — using only cheap, synchronous local Zotero state
	 * (no network calls), so it's safe to compute for every row while
	 * populating the Fix Unavailable table.
	 * @param {*} attachment - Zotero attachment item
	 * @param {boolean} isLinked - Whether the attachment is a linked file on the local filesystem
	 *   (LINK_MODE_LINKED_FILE; bare-URL attachments are filtered out before this is called)
	 * @param {number} libraryID - Zotero internal library ID
	 * @returns {{downloadFailureReason: string, downloadFailureDetail: string}}
	 */
	_describeDownloadFailureReason(attachment, isLinked, libraryID) {
		if (isLinked) {
			return {
				downloadFailureReason: 'Linked file — not in Zotero storage',
				downloadFailureDetail: 'This attachment is a linked file on your filesystem rather than '
					+ 'a file stored in Zotero, so there is nothing in Zotero storage for the server to '
					+ 'download. If the path is broken, fix it in Zotero; otherwise use Search & Fix.',
			};
		}
		// @ts-ignore - Zotero.Sync.Storage.Local exists at runtime
		const mode = Zotero.Sync.Storage.Local.getModeForLibrary(libraryID);
		if (mode === 'webdav') {
			return {
				downloadFailureReason: 'On WebDAV storage',
				downloadFailureDetail: 'This library stores attachment files on your own WebDAV '
					+ 'server, which the backend has no access to (only your local Zotero client '
					+ 'has those credentials). Click Search & Fix to download it here and index it '
					+ 'directly from this computer.',
			};
		}
		// @ts-ignore - SYNC_STATE_TO_UPLOAD exists at runtime
		if (attachment.attachmentSyncState === Zotero.Sync.Storage.Local.SYNC_STATE_TO_UPLOAD) {
			return {
				downloadFailureReason: 'Not yet uploaded to Zotero storage',
				downloadFailureDetail: 'No device has uploaded this file to Zotero’s cloud '
					+ 'storage yet, so the server has nothing to fetch. Click Search & Fix to index '
					+ 'it directly from this computer.',
			};
		}
		return {
			downloadFailureReason: 'Download failed on server',
			downloadFailureDetail: 'The server could not download this file from Zotero storage '
				+ '(it may have been temporarily unavailable, or removed due to a storage-quota '
				+ 'issue). Click Search & Fix to retry.',
		};
	}

	/**
	 * Load server-reported download-failure attachment keys and resolve them to
	 * UnavailableAttachmentInfo objects. Deliberately does NOT set isParseError
	 * or skipReason (see the typedef) — these items must fall into the Fix
	 * Unavailable dialog's "imported"/"linked" retry buckets, not the
	 * "not indexable" one parse errors and server-skips use.
	 * Silently drops keys where the Zotero item no longer exists.
	 * @param {number} libraryID - Zotero internal library ID
	 * @param {boolean} [indexSnapshotsEnabled] - Whether Snapshot-titled attachments
	 *   should be included (default false, matching getIndexSnapshotsEnabled()'s
	 *   safe default). When false, Snapshot-titled attachments are silently
	 *   excluded and pruned from the store, the same as a deleted item.
	 * @returns {Promise<Array<UnavailableAttachmentInfo>>}
	 */
	async _getDownloadFailedAttachments(libraryID, indexSnapshotsEnabled = false) {
		const filePath = this._downloadFailedFilePath(libraryID);
		/** @type {string[]} */
		let keys = [];
		try {
			// @ts-ignore
			const text = await IOUtils.readUTF8(filePath);
			keys = JSON.parse(text);
		} catch (_) {
			return [];
		}
		/** @type {Array<UnavailableAttachmentInfo>} */
		const result = [];
		/** @type {string[]} */
		const validKeys = [];
		for (const key of keys) {
			// @ts-ignore
			const attachment = await Zotero.Items.getByLibraryAndKeyAsync(libraryID, key);
			if (!attachment || attachment.deleted) continue;
			// A bare web link (LINK_MODE_LINKED_URL) has no filesystem path at all —
			// there's no "path to fix" and nothing for Search & Fix to search for or
			// download, so it doesn't belong in this dialog's list at all. Deliberately
			// excluded from validKeys too (not just from result below) so the stored
			// download-failed file prunes it on next write, the same as a deleted item.
			// @ts-ignore - Zotero.Attachments is a global at runtime
			if (attachment.attachmentLinkMode === Zotero.Attachments.LINK_MODE_LINKED_URL) continue;
			if (!indexSnapshotsEnabled && (attachment.getField ? attachment.getField('title') : '') === 'Snapshot') continue;
			validKeys.push(key);
			const parentItem = attachment.parentItemID
				// @ts-ignore
				? await Zotero.Items.getAsync(attachment.parentItemID)
				: null;
			const sourceItem = parentItem ?? attachment;
			const creators = sourceItem.getCreators ? sourceItem.getCreators() : [];
			const authors = creators
				.map((/** @type {any} */ c) => c.lastName || c.name || '')
				.filter((/** @type {string} */ s) => s.length > 0)
				.join(', ');
			const dateField = (sourceItem.getField ? sourceItem.getField('date') : '') || '';
			const yearMatch = dateField.match(/\b(\d{4})\b/);
			// Not isImportedAttachment() — covers LINK_MODE_LINKED_FILE (the only
			// linkMode that can reach this point now that LINK_MODE_LINKED_URL is
			// excluded above). Zotero's own fileExists() throws when called on a
			// link attachment, so this flag must stay true for it so
			// fix-unavailable.js never routes it into the copy-based repair
			// strategies that end by calling fileExists() on it.
			const isLinked = !attachment.isImportedAttachment();
			result.push({
				parentItem: parentItem ?? attachment,
				attachmentItem: attachment,
				authors,
				year: yearMatch ? yearMatch[1] : '',
				title: sourceItem.getField ? (sourceItem.getField('title') || '') : '',
				zoteroID: (parentItem ?? attachment).key,
				isLinked,
				serverDownloadFailed: true,
				...this._describeDownloadFailureReason(attachment, isLinked, libraryID),
			});
		}
		if (validKeys.length !== keys.length) {
			try {
				// @ts-ignore
				await IOUtils.writeUTF8(filePath, JSON.stringify(validKeys));
			} catch (_) {}
		}
		return result;
	}

	/**
	 * Return full detail records for all unavailable attachments in a library.
	 * @param {number} libraryID - Zotero internal library ID
	 * @param {{includeDownloadFailed?: boolean, includePermanentFailures?: boolean, onProgress?: (phase: string, done: number, total: number) => void}} [opts] -
	 *   includeDownloadFailed: also include attachments the server merely couldn't download
	 *   during indexing (see _getDownloadFailedAttachments) — off by default since these aren't
	 *   actually broken (just not yet downloaded/uploaded), only sometimes worth fixing
	 *   client-side. Driven by the Fix Unavailable dialog's "Include missing attachments"
	 *   checkbox. includePermanentFailures: also include attachments the backend has
	 *   permanently refused and tagged rag-failed (see _getQuarantinedAttachments) — off by
	 *   default since there is nothing to fix here either, only something to understand and
	 *   possibly clear. Driven by the dialog's "Include permanent failures" checkbox.
	 *   onProgress: reports the slow phases (local file scan, backend index check) so the
	 *   dialog can show activity instead of leaving the user waiting.
	 * @returns {Promise<Array<UnavailableAttachmentInfo>>}
	 */
	async _getUnavailableAttachments(libraryID, { includeDownloadFailed = false, includePermanentFailures = false, onProgress } = {}) {
		const indexSnapshotsEnabled = await this.getIndexSnapshotsEnabled();
		const sql = `
			SELECT ia.itemID FROM itemAttachments ia
			JOIN items i ON i.itemID = ia.itemID
			WHERE i.libraryID = ?
			AND ia.linkMode IN (0, 1, 2)
			AND ia.itemID NOT IN (SELECT itemID FROM deletedItems)
			AND (ia.parentItemID IS NULL OR ia.parentItemID NOT IN (SELECT itemID FROM deletedItems))
		`;
		const ids = /** @type {number[]} */ (await Zotero.DB.columnQueryAsync(sql, [libraryID]));
		// Not an early-return on empty: a library with zero stored/imported
		// attachments can still have parse-error / skipped-server / download-failed
		// entries appended below, which must not be silently dropped.
		const attachments = /** @type {any[]} */ (ids && ids.length > 0 ? await Zotero.Items.getAsync(ids) : []);
		/** @type {Array<UnavailableAttachmentInfo>} */
		const result = [];
		let scanned = 0;
		for (const attachment of attachments) {
			if (onProgress && scanned % 25 === 0) onProgress('Checking local files', scanned, attachments.length);
			scanned++;
			let exists = false;
			try {
				exists = await attachment.fileExists();
			} catch (_) {
				// fileExists() throws for paths it can't parse (e.g. Windows UNC on Mac)
				exists = false;
			}
			if (exists) continue;
			if (!indexSnapshotsEnabled && (attachment.getField ? attachment.getField('title') : '') === 'Snapshot') continue;
			if (!attachment.parentItemID) continue;
			const parentItem = /** @type {any} */ (await Zotero.Items.getAsync(attachment.parentItemID));
			if (!parentItem) continue;
			const creators = parentItem.getCreators();
			// getCreators() returns {creatorTypeID, firstName, lastName, name, fieldMode}
			// — no creatorType string, so filter by all creators (not just 'author')
			const authors = creators
				.map((/** @type {any} */ c) => c.lastName || c.name || '')
				.filter(/** @type {(s: string) => boolean} */ (s) => s.length > 0)
				.join(', ');
			const dateField = parentItem.getField('date') || '';
			const yearMatch = dateField.match(/\b(\d{4})\b/);
			result.push({
				parentItem,
				attachmentItem: attachment,
				authors,
				year: yearMatch ? yearMatch[1] : '',
				title: parentItem.getField('title') || '',
				zoteroID: parentItem.key,
				isLinked: (attachment.attachmentLinkMode ?? 0) === 2,
			});
		}
		// Append parse-error items (file present but unreadable), deduplicating by attachment key
		const missingKeys = new Set(result.map(r => r.attachmentItem.key));
		const parseErrorItems = await this._getParseErrorAttachments(libraryID, indexSnapshotsEnabled);
		for (const item of parseErrorItems) {
			if (!missingKeys.has(item.attachmentItem.key)) {
				missingKeys.add(item.attachmentItem.key);
				result.push(item);
			}
		}
		// Append server-skipped items (skipped_empty / skipped_timeout), deduplicating by key
		const skippedServerItems = await this._getSkippedServerAttachments(libraryID, indexSnapshotsEnabled);
		for (const item of skippedServerItems) {
			if (!missingKeys.has(item.attachmentItem.key)) {
				missingKeys.add(item.attachmentItem.key);
				result.push(item);
			}
		}
		// Append server-refused "too large" items, deduplicating by key — always
		// shown (not opt-in like download failures), since this is a definitive
		// server verdict the user needs to act on, not just a not-yet-downloaded file.
		const tooLargeItems = await this._getTooLargeAttachments(libraryID, indexSnapshotsEnabled);
		for (const item of tooLargeItems) {
			if (!missingKeys.has(item.attachmentItem.key)) {
				missingKeys.add(item.attachmentItem.key);
				result.push(item);
			}
		}
		// Append server-reported download failures, deduplicating by key — a file
		// missing locally may already be in `result` from the SQL-based tier above.
		// Opt-in only (see includeDownloadFailed doc above): these aren't broken
		// attachments, just ones the server's own fetch never managed to reach.
		if (includeDownloadFailed) {
			const downloadFailedItems = await this._getDownloadFailedAttachments(libraryID, indexSnapshotsEnabled);
			for (const item of downloadFailedItems) {
				if (!missingKeys.has(item.attachmentItem.key)) {
					missingKeys.add(item.attachmentItem.key);
					result.push(item);
				}
			}
		}
		// Every tier above is derived from local state on *this* computer (file
		// presence, or failure lists cached from earlier runs), none of which knows
		// whether the attachment has since been indexed from somewhere else — e.g.
		// via Search & Fix on another PC, which uploads the file directly. Ask the
		// backend and drop whatever already has chunks; quarantined rows (appended
		// below) are already the backend's own live verdict.
		const stillUnindexed = await this._dropBackendIndexed(libraryID, result,
			onProgress ? (done, total) => onProgress('Checking index status on server', done, total) : undefined);
		result.splice(0, result.length, ...stillUnindexed);
		missingKeys.clear();
		for (const r of result) missingKeys.add(r.attachmentItem.key);
		// Append backend-quarantined ("rag-failed") attachments, deduplicating by
		// key. Opt-in only (see includePermanentFailures doc above).
		if (includePermanentFailures) {
			const quarantinedItems = await this._getQuarantinedAttachments(libraryID, indexSnapshotsEnabled);
			for (const item of quarantinedItems) {
				if (!missingKeys.has(item.attachmentItem.key)) {
					missingKeys.add(item.attachmentItem.key);
					result.push(item);
				}
			}
		}
		return result;
	}

	/**
	 * Ask the backend which of these attachments have chunks right now
	 * (POST /api/indexed-tags/check), in batches. Never throws: a batch the
	 * server cannot answer (HTTP error, timeout) is retried once, then its keys
	 * are reported in `unverified` with the failure text.
	 * @param {string} backendLibraryId - Backend library ID ('' when unknown: every key is unverified)
	 * @param {string[]} keys - Attachment keys to check (deduplicated by the caller)
	 * @param {(done: number, total: number) => void} [onProgress] - called after each batch
	 * @returns {Promise<{indexed: Set<string>, unverified: Map<string, string>}>}
	 */
	async _checkIndexedKeys(backendLibraryId, keys, onProgress) {
		const BATCH = 200;
		/** @type {Set<string>} */
		const indexed = new Set();
		/** @type {Map<string, string>} */
		const unverified = new Map();
		for (let i = 0; i < keys.length; i += BATCH) {
			const batch = keys.slice(i, i + BATCH);
			let failure = backendLibraryId ? '' : 'library not known to the backend';
			for (let attempt = 0; backendLibraryId && attempt < 2; attempt++) {
				try {
					const response = await fetch(`${this.backendURL}/api/indexed-tags/check`, {
						method: 'POST',
						headers: this.getAuthHeaders({ 'Content-Type': 'application/json' }),
						body: JSON.stringify({ library_id: backendLibraryId, attachment_keys: batch }),
					});
					if (!response.ok) {
						failure = `HTTP ${response.status}`;
						continue;
					}
					const data = /** @type {{indexed?: string[]}} */ (await response.json());
					for (const k of data.indexed || []) indexed.add(k);
					failure = '';
					break;
				} catch (e) {
					failure = e instanceof Error ? e.message : String(e);
				}
			}
			if (failure) {
				this.log(`[ZoteroRAG] indexed check failed for ${batch.length} attachment(s): ${failure}`);
				for (const k of batch) unverified.set(k, failure);
			}
			if (onProgress) onProgress(Math.min(i + BATCH, keys.length), keys.length);
		}
		return { indexed, unverified };
	}

	/**
	 * Drop rows whose attachment the backend already has chunks for
	 * (POST /api/indexed-tags/check), and prune those keys from the local
	 * download-failed / skipped-server stores so they don't come back on the
	 * next refresh. Those stores and the local fileExists() scan are per-computer,
	 * so on a second PC they list attachments that were long since indexed from
	 * the first one (or that the server's metadata still reports as a stale
	 * download failure).
	 *
	 * Never throws. A batch the server cannot answer (HTTP error, timeout) is
	 * retried once; if it still fails its rows are kept — showing a stale row beats
	 * hiding a genuinely broken one — and marked `serverIndexState = 'unknown'` with
	 * the failure in `serverIndexDetail`, so the dialog can say the check failed
	 * instead of silently presenting unverified rows as unindexed. Rows the server
	 * answered for and does not have are marked `serverIndexState = 'unindexed'`.
	 * @param {number} libraryID - Zotero internal library ID
	 * @param {Array<UnavailableAttachmentInfo>} rows
	 * @param {(done: number, total: number) => void} [onProgress] - called after each batch
	 * @returns {Promise<Array<UnavailableAttachmentInfo>>}
	 */
	async _dropBackendIndexed(libraryID, rows, onProgress) {
		if (rows.length === 0) return rows;
		const keys = [...new Set(rows.map(r => r.attachmentItem.key))];
		let backendLibraryId = '';
		try {
			backendLibraryId = this.getBackendLibraryId(libraryID);
		} catch (e) {
			this.log(`[ZoteroRAG] _dropBackendIndexed: no backend library id: ${e instanceof Error ? e.message : String(e)}`);
		}
		const { indexed, unverified } = await this._checkIndexedKeys(backendLibraryId, keys, onProgress);
		if (indexed.size > 0) {
			const indexedKeys = [...indexed];
			await this.removeDownloadFailedItems(backendLibraryId, indexedKeys);
			await this.removeSkippedServerItems(backendLibraryId, indexedKeys);
		}
		for (const r of rows) {
			const failure = unverified.get(r.attachmentItem.key);
			if (failure) {
				r.serverIndexState = 'unknown';
				r.serverIndexDetail = failure;
			} else if (!indexed.has(r.attachmentItem.key)) {
				r.serverIndexState = 'unindexed';
			}
		}
		return rows.filter(r => !indexed.has(r.attachmentItem.key));
	}

	/**
	 * Try to download an attachment via Zotero's sync runner (WebDAV or Zotero Storage).
	 * @param {*} attachmentItem
	 * @returns {Promise<{downloaded: boolean, reason?: string}>}
	 */
	async _tryDownloadAttachment(attachmentItem) {
		// @ts-ignore - Zotero.Sync.Storage.Local exists at runtime
		if (!Zotero.Sync.Storage.Local.getEnabledForLibrary(attachmentItem.libraryID)) {
			return { downloaded: false, reason: 'sync-disabled' };
		}
		try {
			// @ts-ignore - Zotero.Sync.Runner exists at runtime
			await Zotero.Sync.Runner.downloadFile(attachmentItem);
			if (await attachmentItem.fileExists()) {
				return { downloaded: true };
			}
			return { downloaded: false, reason: 'still-missing' };
		} catch (e) {
			return { downloaded: false, reason: e instanceof Error ? e.message : String(e) };
		}
	}

	/**
	 * Upload an attachment's existing local file straight to the backend for
	 * indexing — the same client-initiated upload RemoteIndexer uses for a
	 * normal "Index this library" run, just for one attachment. Used to
	 * complete the fix for a serverDownloadFailed row once its file is known
	 * to exist locally (via retryDownloadFailedAttachment, or after Phase 2's
	 * other-library search recovers it some other way): downloading alone
	 * never indexes it, since the server's own fetch is what failed in the
	 * first place, so nothing indexes it unless this pushes the bytes itself.
	 * @param {*} attachmentItem - Zotero attachment item
	 * @param {*} parentItem - Zotero parent item (or the attachment itself if standalone)
	 * @param {number} libraryID - Zotero internal library ID
	 * @param {{includeDiagnostics?: boolean, defer?: boolean}} [opts] - see retryTimeoutSkippedAttachment
	 * @returns {Promise<{fixed: boolean, queued?: boolean, eta?: string|null, queueBlockReason?: string|null, error?: string, backendDiag?: any, pluginDiag?: any}>}
	 */
	async _uploadDownloadFailedAttachment(attachmentItem, parentItem, libraryID, { includeDiagnostics = false, defer = false } = {}) {
		try {
			const library = Zotero.Libraries.get(libraryID);
			const libraryType = library ? library.libraryType : 'user';
			const backendLibraryId = this.getBackendLibraryId(libraryID);

			const att = {
				item_key: parentItem ? parentItem.key : attachmentItem.key,
				attachment_key: attachmentItem.key,
				mime_type: attachmentItem.attachmentContentType || 'application/pdf',
				item_version: parentItem ? (parentItem.version || 0) : (attachmentItem.version || 0),
				attachment_version: attachmentItem.version || 0,
				zoteroItem: attachmentItem,
				parentItem,
				filePath: null,
			};

			const result = await RemoteIndexer._uploadAttachment({
				att,
				libraryId: backendLibraryId,
				libraryType,
				backendURL: this.backendURL,
				userId: this.getCurrentZoteroUserId ? this.getCurrentZoteroUserId() : null,
				getAuthHeaders: (extra) => this.getAuthHeaders(extra),
				log: (msg) => this.log(msg),
				includeDiagnostics,
				defer,
			});
			const diag = includeDiagnostics ? { backendDiag: result.diagnostics ?? null, pluginDiag: result.pluginDiag ?? null } : {};

			if (result.queued) {
				return { fixed: false, queued: true, eta: result.eta ?? null, queueBlockReason: result.queueBlockReason ?? null, ...diag };
			}
			if (result.parseError) {
				return { fixed: false, error: result.errorDetail || 'File downloaded but cannot be parsed (binary data)', ...diag };
			}
			if (result.skippedEmpty) {
				return { fixed: false, error: result.errorDetail || 'File downloaded but no text could be extracted', ...diag };
			}
			if (result.skippedTimeout) {
				return { fixed: false, error: result.errorDetail || 'File downloaded but text extraction timed out', ...diag };
			}
			return { fixed: true, ...diag };
		} catch (e) {
			const msg = e instanceof Error ? e.message : String(e);
			return { fixed: false, error: msg, ...errorDiag(e, includeDiagnostics) };
		}
	}

	/**
	 * Force immediate indexing of an attachment already sitting in the
	 * backend's deferred-upload cache. No search, no download — the bytes
	 * are already server-side; this is what "Fix & Index Selected Now"
	 * calls for a row whose status is already 'queued'.
	 * @param {*} attachmentItem - Zotero attachment item
	 * @param {*} parentItem - Zotero parent item (or the attachment itself if standalone)
	 * @param {number} libraryID - Zotero internal library ID
	 * @param {{includeDiagnostics?: boolean}} [opts]
	 * @returns {Promise<{fixed: boolean, error?: string, backendDiag?: any, pluginDiag?: any}>}
	 */
	async processQueuedAttachmentNow(attachmentItem, parentItem, libraryID, { includeDiagnostics = false } = {}) {
		try {
			const backendLibraryId = this.getBackendLibraryId(libraryID);
			// Pass the item's CURRENT version, not whatever was cached when the
			// upload was originally deferred — an arbitrary amount of time may
			// have passed since then (the row can sit "queued" indefinitely
			// until the user forces it), during which the item may have been
			// edited. Storing a stale version would make the vector store think
			// the item is indexed "as of" an old version, so the next full
			// autoindex scan would treat it as changed again, re-attempt the
			// server-side download that failed in the first place, and silently
			// resurface this row as "download-failed" even though it was just
			// successfully fixed.
			const result = await RemoteIndexer._processQueuedNow({
				libraryId: backendLibraryId,
				attachmentKey: attachmentItem.key,
				backendURL: this.backendURL,
				getAuthHeaders: (extra) => this.getAuthHeaders(extra),
				log: (msg) => this.log(msg),
				includeDiagnostics,
				itemVersion: parentItem ? (parentItem.version || 0) : (attachmentItem.version || 0),
				attachmentVersion: attachmentItem.version || 0,
			});
			const diag = includeDiagnostics ? { backendDiag: result.diagnostics ?? null, pluginDiag: result.pluginDiag ?? null } : {};
			if (result.parseError) {
				return { fixed: false, error: result.errorDetail || 'File cannot be parsed (binary data)', ...diag };
			}
			if (result.skippedEmpty) {
				return { fixed: false, error: result.errorDetail || 'No text could be extracted', ...diag };
			}
			if (result.skippedTimeout) {
				return { fixed: false, error: result.errorDetail || 'Text extraction timed out', ...diag };
			}
			return { fixed: true, ...diag };
		} catch (e) {
			const msg = e instanceof Error ? e.message : String(e);
			return { fixed: false, error: msg, ...errorDiag(e, includeDiagnostics) };
		}
	}

	/**
	 * Fully resolve a serverDownloadFailed attachment: download it to this client
	 * (the step the server itself can never do for e.g. WebDAV-stored files, since
	 * WebDAV credentials never leave the local Zotero client), then upload it via
	 * _uploadDownloadFailedAttachment.
	 * @param {*} attachmentItem - Zotero attachment item
	 * @param {*} parentItem - Zotero parent item (or the attachment itself if standalone)
	 * @param {number} libraryID - Zotero internal library ID
	 * @param {{includeDiagnostics?: boolean, defer?: boolean}} [opts] - see retryTimeoutSkippedAttachment
	 * @returns {Promise<{fixed: boolean, stillMissing: boolean, queued?: boolean, eta?: string|null, queueBlockReason?: string|null, error?: string, backendDiag?: any, pluginDiag?: any}>}
	 */
	async retryDownloadFailedAttachment(attachmentItem, parentItem, libraryID, opts = {}) {
		const downloadResult = await this._tryDownloadAttachment(attachmentItem);
		if (!downloadResult.downloaded) {
			return { fixed: false, stillMissing: true, error: downloadResult.reason };
		}
		const uploadResult = await this._uploadDownloadFailedAttachment(attachmentItem, parentItem, libraryID, opts);
		return { ...uploadResult, stillMissing: false };
	}

	/**
	 * Search all libraries / online sources for the missing attachment file and fix it.
	 * Strategies attempted in order:
	 *   1. MD5 hash match across all libraries (Zotero File Storage only)
	 *   2. Filename match across all libraries
	 *   3. owl:sameAs relation — copy from a linked item in another library
	 *   4. Direct URL download — re-fetch the attachment's stored URL
	 *   5. Zotero resolver — DOI / OA lookup via Find-Available-File pipeline
	 * @param {*} attachmentItem
	 * @param {((name: string, data?: any) => void)|null} [trace] - Optional observer that receives
	 *   one call per strategy with what was tried and what came back (used by the Fix Unavailable
	 *   debug download). Purely observational: errors thrown by it are swallowed and it never
	 *   changes control flow.
	 * @returns {Promise<{found: boolean, via: string, error?: string}>}
	 */
	async _searchAndFixUnavailableAttachment(attachmentItem, trace = null) {
		/** @type {(name: string, data?: any) => void} */
		const note = (name, data) => { if (!trace) return; try { trace(name, data); } catch (_) {} };
		const key = attachmentItem.key;
		const parentItem = attachmentItem.parentItemID
			? /** @type {any} */ (await Zotero.Items.getAsync(attachmentItem.parentItemID))
			: null;

		// Strategy 1: MD5 storageHash (Zotero File Storage only)
		const hash = attachmentItem.attachmentSyncedHash;
		if (hash) {
			this.log(`[fix] ${key}: trying MD5 hash ${hash}`);
			const ids = await Zotero.DB.columnQueryAsync(
				`SELECT itemID FROM itemAttachments WHERE storageHash = ? AND itemID != ?`,
				[hash, attachmentItem.id]
			);
			this.log(`[fix] ${key}: MD5 candidates: ${ids ? ids.length : 0}`);
			const result = await this._tryCopyFromCandidates(ids, attachmentItem, 'md5');
			note('md5', { attempted: true, hash, candidates: ids ? ids.length : 0, result });
			if (result) { this.log(`[fix] ${key}: fixed via md5`); return result; }
		} else {
			this.log(`[fix] ${key}: no storageHash, skipping MD5`);
			note('md5', { attempted: false, reason: 'no storageHash' });
		}

		// Strategy 2: filename match across all libraries
		const filename = attachmentItem.attachmentFilename;
		if (filename) {
			this.log(`[fix] ${key}: trying filename match "${filename}"`);
			const ids = await Zotero.DB.columnQueryAsync(
				`SELECT itemID FROM itemAttachments WHERE path = ? AND itemID != ?`,
				[`storage:${filename}`, attachmentItem.id]
			);
			this.log(`[fix] ${key}: filename candidates: ${ids ? ids.length : 0}`);
			const result = await this._tryCopyFromCandidates(ids, attachmentItem, 'filename');
			note('filename', { attempted: true, filename, candidates: ids ? ids.length : 0, result });
			if (result) { this.log(`[fix] ${key}: fixed via filename`); return result; }
		} else {
			note('filename', { attempted: false, reason: 'no attachmentFilename' });
		}

		// Strategy 3: owl:sameAs relation
		if (parentItem) {
			this.log(`[fix] ${key}: trying owl:sameAs relations`);
			const result = await this._tryFixViaRelations(attachmentItem, parentItem);
			note('owl_sameAs', { attempted: true, result });
			if (result) { this.log(`[fix] ${key}: fixed via owl:sameAs`); return result; }
		} else {
			note('owl_sameAs', { attempted: false, reason: 'no parent item' });
		}

		// Strategy 4: Direct URL re-download
		const url = attachmentItem.getField('url');
		this.log(`[fix] ${key}: trying direct URL download (url=${url || 'none'})`);
		const result4 = await this._tryFixViaDirectURL(attachmentItem);
		/** @type {string|null} */
		let urlHost = null;
		try { urlHost = url ? new URL(url).host : null; } catch (_) {}
		note('direct_url', { attempted: !!url, url_host: urlHost, result: result4 });
		if (result4) { this.log(`[fix] ${key}: fixed via direct URL`); return result4; }

		// Strategy 5: Zotero resolver (DOI / OA lookup)
		if (parentItem) {
			const doi = parentItem.getField('DOI') || parentItem.getExtraField('DOI');
			this.log(`[fix] ${key}: trying Zotero resolver (DOI=${doi || 'none'})`);
			const result = await this._tryFixViaResolver(attachmentItem, parentItem);
			note('resolver', { attempted: true, doi: doi || null, result });
			if (result) { this.log(`[fix] ${key}: fixed via resolver`); return result; }
		} else {
			note('resolver', { attempted: false, reason: 'no parent item' });
		}

		this.log(`[fix] ${key}: all strategies exhausted — not found`);
		return { found: false, via: 'not-found' };
	}

	/**
	 * Strategy 3: copy from a linked item (owl:sameAs) in any library.
	 * @param {*} attachmentItem
	 * @param {*} parentItem
	 * @returns {Promise<{found: boolean, via: string, error?: string}|null>}
	 */
	async _tryFixViaRelations(attachmentItem, parentItem) {
		try {
			// @ts-ignore
			const predicate = Zotero.Relations.linkedObjectPredicate; // 'owl:sameAs'
			const uris = parentItem.getRelationsByPredicate(predicate);
			for (const uri of uris) {
				// @ts-ignore
				const relatedItem = await Zotero.URI.getURIItem(uri);
				if (!relatedItem || relatedItem.deleted) continue;
				for (const attID of relatedItem.getAttachments()) {
					const att = /** @type {any} */ (Zotero.Items.get(attID));
					if (!att) continue;
					if (att.attachmentContentType !== attachmentItem.attachmentContentType) continue;
					if (!(await att.fileExists())) continue;
					const sourcePath = await att.getFilePathAsync();
					if (!sourcePath) continue;
					try {
						await this._copyAttachmentFile(attachmentItem, sourcePath);
						return { found: true, via: 'owl:sameAs' };
					} catch (e) {
						return { found: true, via: 'owl:sameAs', error: e instanceof Error ? e.message : String(e) };
					}
				}
			}
		} catch (e) {
			this.log(`_tryFixViaRelations error: ${e}`);
		}
		return null;
	}

	/**
	 * Strategy 4: Re-download from the attachment's stored URL via Zotero.HTTP.request.
	 * @param {*} attachmentItem
	 * @returns {Promise<{found: boolean, via: string, error?: string}|null>}
	 */
	async _tryFixViaDirectURL(attachmentItem) {
		const url = attachmentItem.getField('url');
		if (!url) return null;
		this.log(`[fix] ${attachmentItem.key}: downloading from URL: ${url}`);
		try {
			// @ts-ignore - Zotero.HTTP exists at runtime
			const req = await Zotero.HTTP.request('GET', url, { responseType: 'blob' });
			if (!req || req.status !== 200 || !req.response) return null;
			// Write blob to a temp file
			// @ts-ignore - Zotero.getTempDirectory() exists at runtime
			const tmpDir = /** @type {any} */ (Zotero.getTempDirectory()).path;
			// @ts-ignore
			const tmpPath = PathUtils.join(tmpDir, `zotero-rag-dl-${Date.now()}`);
			const buf = await req.response.arrayBuffer();
			// @ts-ignore
			await IOUtils.write(tmpPath, new Uint8Array(buf));
			try {
				await this._copyAttachmentFile(attachmentItem, tmpPath);
				return { found: true, via: 'url' };
			} catch (e) {
				return { found: true, via: 'url', error: e instanceof Error ? e.message : String(e) };
			} finally {
				// @ts-ignore
				await IOUtils.remove(tmpPath).catch(() => {});
			}
		} catch (e) {
			this.log(`_tryFixViaDirectURL error: ${e}`);
			return null;
		}
	}

	/**
	 * Strategy 5: Use Zotero's Find-Available-File resolver (DOI/OA/URL lookup).
	 * Bypasses canFindFileForItem() so it works even when the attachment item already exists.
	 * Only applicable when the attachment type is one the resolver can provide (PDF/EPUB).
	 * @param {*} attachmentItem
	 * @param {*} parentItem
	 * @returns {Promise<{found: boolean, via: string, error?: string}|null>}
	 */
	async _tryFixViaResolver(attachmentItem, parentItem) {
		try {
			const expectedMime = attachmentItem.attachmentContentType || '';
			// @ts-ignore
			const supportedTypes = Zotero.Attachments.FIND_AVAILABLE_FILE_TYPES || ['application/pdf', 'application/epub+zip'];
			if (!supportedTypes.includes(expectedMime)) {
				this.log(`[fix] ${attachmentItem.key}: resolver: skipping — content type "${expectedMime}" not supported by resolver`);
				return null;
			}
			// @ts-ignore
			const resolvers = Zotero.Attachments.getFileResolvers(parentItem);
			if (!resolvers || resolvers.length === 0) {
				this.log(`[fix] ${attachmentItem.key}: resolver: no resolvers available`);
				return null;
			}
			this.log(`[fix] ${attachmentItem.key}: resolver: ${resolvers.length} resolver(s) found`);
			// @ts-ignore
			const tmpDir = (await Zotero.Attachments.createTemporaryStorageDirectory()).path;
			// @ts-ignore
			const tmpPath = PathUtils.join(tmpDir, 'file.tmp');
			try {
				// @ts-ignore
				const dl = await Zotero.Attachments.downloadFirstAvailableFile(resolvers, tmpPath, {});
				if (!dl || !dl.url) return null;
				if (dl.mimeType && dl.mimeType !== expectedMime) {
					this.log(`[fix] ${attachmentItem.key}: resolver: skipping — downloaded type "${dl.mimeType}" does not match expected "${expectedMime}"`);
					return null;
				}
				try {
					await this._copyAttachmentFile(attachmentItem, tmpPath);
					return { found: true, via: 'resolver' };
				} catch (e) {
					return { found: true, via: 'resolver', error: e instanceof Error ? e.message : String(e) };
				}
			} finally {
				// @ts-ignore
				await IOUtils.remove(tmpDir, { recursive: true }).catch(() => {});
			}
		} catch (e) {
			this.log(`_tryFixViaResolver error: ${e}`);
			return null;
		}
	}

	/**
	 * Try each candidate attachment ID; copy the first one that has a local file.
	 * @param {number[]|null} ids
	 * @param {*} attachmentItem
	 * @param {string} via
	 * @returns {Promise<{found: boolean, via: string, sourcePath?: string, error?: string}|null>}
	 */
	async _tryCopyFromCandidates(ids, attachmentItem, via) {
		if (!ids || ids.length === 0) return null;
		for (const id of ids) {
			const candidate = /** @type {any} */ (Zotero.Items.get(id));
			if (!candidate) continue;
			if (!(await candidate.fileExists())) continue;
			const sourcePath = await candidate.getFilePathAsync();
			if (!sourcePath) continue;
			try {
				await this._copyAttachmentFile(attachmentItem, sourcePath);
				return { found: true, via, sourcePath };
			} catch (e) {
				return { found: true, via, sourcePath, error: e instanceof Error ? e.message : String(e) };
			}
		}
		return null;
	}

	/**
	 * Copy a file into the Zotero storage directory for a missing attachment.
	 * @param {*} attachmentItem - The attachment item whose file is missing
	 * @param {string} sourcePath - Full path of the source file to copy
	 * @returns {Promise<void>}
	 */
	async _copyAttachmentFile(attachmentItem, sourcePath) {
		// @ts-ignore - Zotero.Attachments exists at runtime
		const storageDir = Zotero.Attachments.getStorageDirectory(attachmentItem);
		// @ts-ignore - IOUtils is a global in Firefox/Zotero
		await IOUtils.makeDirectory(storageDir.path, { createAncestors: true, ignoreExisting: true });
		const filename = attachmentItem.attachmentFilename
			// @ts-ignore - PathUtils is a global in Firefox/Zotero
			|| PathUtils.filename(sourcePath);
		// @ts-ignore
		const destPath = PathUtils.join(storageDir.path, filename);
		// @ts-ignore
		await IOUtils.copy(sourcePath, destPath);
		if (!(await attachmentItem.fileExists())) {
			throw new Error('File was copied but attachment still reports missing');
		}
	}

	// ─────────────────────────────────────────────────────────────────────────

	/**
	 * Escape HTML special characters.
	 * @param {string} text - Text to escape
	 * @returns {string} Escaped text
	 */
	escapeHTML(text) {
		/** @type {Record<string, string>} */
		const map = {
			'&': '&amp;',
			'<': '&lt;',
			'>': '&gt;',
			'"': '&quot;',
			"'": '&#039;'
		};
		return text.replace(/[&<>"']/g, m => map[m]);
	}
}

// Assign singleton instance to the global variable declared in bootstrap.js.
// Consumers (bootstrap.js, dialog.js) continue to use ZoteroRAG unchanged.
ZoteroRAG = new ZoteroRAGPlugin();
