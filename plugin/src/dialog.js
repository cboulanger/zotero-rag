// Dialog script for Zotero RAG query interface

// todo: can https://windingwind.github.io/zotero-plugin-toolkit/ be used?

// @ts-check

/// Import global types from scripts 
/// <reference path='./zotero-rag.js' />
/// <reference path='./remote_indexer.js' />
/// <reference path='./rate-limit-widget.js' />

/**
 * @typedef {Object} ModelStatusEntry
 * @property {string} model - Model identifier
 * @property {number} demand - Current demand level (0 = free, 1-2 = moderate, 3+ = busy)
 * @property {string} status - Server-reported status string
 */

/**
 * @typedef {{ models: ModelStatusEntry[] }} ModelsStatusApiResponse
 */

/**
 * @typedef {Object} LibraryIndexMetadata
 * @property {string} library_id - Library ID
 * @property {string} library_type - Library type (user/group)
 * @property {string} library_name - Library name
 * @property {number} last_indexed_version - Last indexed Zotero version
 * @property {string} last_indexed_at - ISO timestamp of last indexing
 * @property {number} total_items_indexed - Total items indexed
 * @property {number} total_chunks - Total chunks in vector store
 * @property {string} indexing_mode - Last indexing mode (full/incremental)
 * @property {boolean} force_reindex - Whether hard reset is pending
 * @property {number} last_full_scan_items_failed - Items that failed per-item
 *   processing (dead download link, extraction error) in the last completed
 *   full scan — the server's authoritative floor of currently un-indexable
 *   items; incremental syncs never update it.
 * @property {Array<{item_key: string, attachment_key: string}>} [last_scan_failed_downloads] -
 *   Up to 100 attachments that failed to download from Zotero the last time this
 *   library was indexed, by any path (full scan, incremental sync, or the
 *   oversized-item reindex script). Unlike a parse error, these may be fixable
 *   client-side (see mergeDownloadFailures).
 * @property {Array<{item_key: string, attachment_key: string, detail?: string}>} [last_scan_skipped_too_large] -
 *   Up to 100 attachments refused outright for exceeding the server's configured
 *   size limit, by any path (full scan, incremental sync, or the deferred
 *   pending-upload queue). Unlike last_scan_failed_downloads, there is nothing
 *   to automatically retry — the file itself needs to be made smaller by the
 *   user (see mergeTooLargeSkips).
 */

/**
 * Dialog controller for Zotero RAG query interface.
 */
var ZoteroRAGDialog = {
	/** @type {ZoteroRAGPlugin|null} */
	plugin: null,

	/** @type {Set<string>} */
	selectedLibraries: new Set(),

	/** @type {QuotaExhaustedDetail|null} The used-up quota whose stand-ins are on offer */
	_standinOffer: null,

	/** @type {{question: string, libraryIds: Array<string>, options: QueryOptions, followUp: boolean}|null} The question to send again after a stand-in is chosen */
	_standinRetry: null,

	/** @type {ActiveStandin|null} The stand-in GET /api/config last reported */
	activeStandin: null,

	/** @type {Map<string, EventSource>} */

	/** @type {Map<string, LibraryIndexMetadata|null>} */
	libraryMetadata: new Map(),

	/** @type {boolean} */
	isOperationInProgress: false,

	/** True while the initial backend connectivity check is in flight. */
	isConnecting: false,

	/** @type {{embedding?: {status: string, detail?: string}|null, llm?: {status: string, detail?: string}|null, rerank?: {status: string, detail?: string}|null}|null} Last GET /api/config/health */
	endpointHealth: null,

	/** @type {{model_type: string, provider: any, model_name?: string, pool_size?: number}|null} sides.rerank of GET /api/config/providers; null when the preset does not re-rank */
	rerankInfo: null,
	/** @type {any} Pending health re-check timer */
	_healthTimer: null,
	_healthClosed: false,
	/** Whether a warm-up was already requested for the current cold spell. */
	_warmupSent: false,


	/** Whether the active embedding service supports rate limits (remote model). */
	rateLimitAvailable: false,

	/** @type {UsageMeter[]|null} */
	rateLimitMeters: null,

	/** Paid providers of the active preset (`paid_providers` of GET /api/config). @type {PaidProvider[]} */
	paidProviders: [],

	/** Usage of paid providers since this dialog opened (queries, follow-ups and indexing), at list prices. @type {UsageCost[]} */
	sessionCosts: [],

	/**
	 * Reads the user's Billing settings (`extensions.zotero-rag.<name>`); replaced in tests.
	 * @param {string} name
	 * @returns {any}
	 */
	getBillingPref(name) {
		return ZoteroRAGRateLimitWidget.zoteroPref(name);
	},

	/** @type {AbortController|null} */
	abortController: null,

	/**
	 * Turns in the current result-state conversation, in chronological order.
	 * Empty until the first submit completes; the window only ever returns
	 * to a fresh input state by being closed and reopened (a new document
	 * each time), so there's no separate "reset" for this.
	 * @type {Array<{question: string, result: QueryResult}>}
	 */
	turns: [],

	/** @type {number|null} Zotero note ID once "Save as Note" has been clicked; null until then. */
	noteID: null,

	/** @type {Array<string>} Backend library IDs used for the current conversation. */
	libraryIds: [],

	/**
	 * The minScore/topK/llmModel/enableRouting settings from the first turn's
	 * submit(), reused by every submitFollowUp() so a follow-up silently keeps
	 * the same model/settings rather than falling back to the backend's
	 * default. Null until the first submit() succeeds.
	 * @type {QueryOptions|null}
	 */
	queryOptions: null,

	/** @type {boolean} Guards switchToResultState() against double-attaching its click listener if ever called more than once. */
	_resultStateActive: false,

	/**
	 * Cache of attachment Zotero key → local file path for attachments that have
	 * been downloaded in this dialog session.  Zotero's getFilePathAsync() can
	 * return null even after a successful download if the item's in-memory state
	 * is stale; we resolve the path immediately after download and store it here.
	 * @type {Map<string, string>}
	 */
	downloadedAttachmentPaths: new Map(),

	/**
	 * Path to the JSON file storing permanently-failed download keys.
	 * @returns {string}
	 */
	get _failedDownloadsPath() {
		// @ts-ignore - PathUtils is a global in Firefox/Zotero
		return PathUtils.join(Zotero.DataDirectory.dir, 'zotero-rag', 'failed-downloads.json');
	},

	/**
	 * Return the set of attachment keys that have permanently failed to download
	 * (i.e. the file does not exist on Zotero's sync server).
	 * @returns {Promise<Set<string>>}
	 */
	async _getFailedDownloadKeys() {
		try {
			// @ts-ignore - IOUtils is a global in Firefox/Zotero
			const text = await IOUtils.readUTF8(this._failedDownloadsPath);
			return new Set(JSON.parse(text));
		} catch (_) {
			return new Set();
		}
	},

	/**
	 * Persist an attachment key as permanently failed so it is skipped in future sessions.
	 * @param {string} key
	 * @returns {Promise<void>}
	 */
	async _markDownloadFailed(key) {
		const keys = await this._getFailedDownloadKeys();
		keys.add(key);
		const dir = PathUtils.join(Zotero.DataDirectory.dir, 'zotero-rag');
		// @ts-ignore - IOUtils/PathUtils are globals in Firefox/Zotero
		try { await IOUtils.makeDirectory(dir, { createAncestors: true }); } catch (_) {}
		// @ts-ignore
		await IOUtils.writeUTF8(this._failedDownloadsPath, JSON.stringify([...keys]));
	},

	/**
	 * Total number of indexable attachments per library, populated when a library
	 * is (re)selected.  Used to detect partial indexing by comparing against
	 * metadata.total_items_indexed.
	 * @type {Map<string, number>}
	 */
	libraryIndexableCount: new Map(),

	/**
	 * Number of attachments per library that are permanently unavailable (no local
	 * file could be obtained even after a download attempt).  Persisted in prefs
	 * and loaded when a library is selected.  Subtracted from totalIndexable so
	 * that a library is considered fully indexed even when some items have no file.
	 * @type {Map<string, number>}
	 */
	libraryUnavailableCount: new Map(),

	/**
	 * Number of attachments per library whose local file is confirmed missing
	 * (fileExists() === false).  Updated from the indexer's noFile count and from
	 * live scans triggered by zotero-rag.js.  Used ONLY to decide whether to show
	 * the fix-attachments dialog link — not for effective-total calculations.
	 * @type {Map<string, number>}
	 */
	libraryMissingFilesCount: new Map(),

	/**
	 * Zotero library version recorded at the end of the last completed indexing run.
	 * When this equals the current library version, there is nothing new to index —
	 * the library is treated as fully synced regardless of the backend item count.
	 * Persisted in prefs so it survives dialog restarts.
	 * @type {Map<string, number>}
	 */
	librarySyncedVersion: new Map(),

	/**
	 * Get the current Zotero sync version for a RAG library ID.
	 * Returns null when the library cannot be resolved (e.g. group not found).
	 * @param {string} libraryId - RAG library ID ("u39226" for user, numeric string for groups)
	 * @returns {number|null}
	 */
	_getZoteroLibraryVersion(libraryId) {
		if (!this.plugin) return null;
		const library = this.plugin.getLibraries().find(l => l.id === libraryId);
		if (!library) return null;
		let zoteroLibraryID;
		if (library.type === 'group') {
			// @ts-ignore - Zotero.Groups is available in Zotero plugin context
			zoteroLibraryID = Zotero.Groups.get(parseInt(libraryId, 10))?.libraryID;
		} else {
			// @ts-ignore
			zoteroLibraryID = Zotero.Libraries.userLibraryID;
		}
		if (!zoteroLibraryID) return null;
		// @ts-ignore
		return Zotero.Libraries.get(zoteroLibraryID)?.libraryVersion ?? null;
	},

	/**
	 * Initialize the dialog.
	 * @returns {void}
	 */
	init() {
		// Get plugin reference passed from main window
		// @ts-ignore - window.arguments is available in XUL/Firefox extension context
		if (window.arguments && window.arguments[0]) {
			// @ts-ignore
			this.plugin = window.arguments[0].plugin;
			this.plugin._dialogInstance = this;
			window.addEventListener('unload', () => {
				this._healthClosed = true;
				clearTimeout(this._healthTimer);
				if (this.plugin._dialogInstance === this) {
					this.plugin._dialogInstance = null;
				}
			});
		} else {
			console.error('No plugin reference passed to dialog');
			return;
		}

		// Set up event listeners
		const submitButton = document.getElementById('submit-button');
		if (submitButton) {
			submitButton.addEventListener('click', () => {
				this.submit();
			});
		}

		const cancelButton = document.getElementById('cancel-button');
		if (cancelButton) {
			cancelButton.addEventListener('click', () => {
				this.handleCancel();
			});
		}

		const autoindexStatusButton = document.getElementById('autoindex-status-button');
		if (autoindexStatusButton) {
			autoindexStatusButton.addEventListener('click', () => {
				if (this.plugin) this.plugin.openAutoindexStatusDialog(window);
			});
		}

		const resultSubmitButton = document.getElementById('result-submit-button');
		if (resultSubmitButton) {
			resultSubmitButton.addEventListener('click', () => {
				this.submitFollowUp();
			});
		}

		const saveNoteButton = document.getElementById('save-note-button');
		if (saveNoteButton) {
			saveNoteButton.addEventListener('click', () => {
				this.saveAsNote();
			});
		}

		const exportDebugButton = document.getElementById('export-debug-button');
		if (exportDebugButton) {
			exportDebugButton.addEventListener('click', () => {
				this.exportDebugInfo();
			});
		}

		const resultCloseButton = document.getElementById('result-close-button');
		if (resultCloseButton) {
			resultCloseButton.addEventListener('click', () => {
				window.close();
			});
		}

		// Check if dev-mode is enabled and show force reindex checkbox if so
		this.initDevModeFeatures();

		// Show plugin version
		const versionEl = document.getElementById('plugin-version');
		if (versionEl && this.plugin && this.plugin.version) {
			versionEl.textContent = `v${this.plugin.version}`;
		}

		// Set up similarity threshold slider
		const similaritySlider = document.getElementById('similarity-threshold');
		const similarityValue = document.getElementById('similarity-value');
		if (similaritySlider && similarityValue) {
			similaritySlider.addEventListener('input', (e) => {
				const value = /** @type {HTMLInputElement} */ (e.target).value;
				similarityValue.textContent = parseFloat(value).toFixed(1);
			});
		}

		// Set up sources-count slider
		const sourcesSlider = document.getElementById('sources-count');
		const sourcesValue = document.getElementById('sources-count-value');
		if (sourcesSlider && sourcesValue) {
			sourcesSlider.addEventListener('input', (e) => {
				sourcesValue.textContent = /** @type {HTMLInputElement} */ (e.target).value;
			});
		}

		// Restore disable-routing checkbox from prefs
		const disableRoutingCheckbox = /** @type {HTMLInputElement|null} */ (document.getElementById('disable-routing'));
		if (disableRoutingCheckbox) {
			try {
				// @ts-ignore - Zotero.Prefs is available in Zotero plugin context
				disableRoutingCheckbox.checked = !!Zotero.Prefs.get('extensions.zotero-rag.disableRouting', true);
			} catch (_) {}
		}

		// Restore disable-reranking checkbox from prefs (shown once the preset is known to re-rank)
		const disableRerankingCheckbox = /** @type {HTMLInputElement|null} */ (document.getElementById('disable-reranking'));
		if (disableRerankingCheckbox) {
			try {
				// @ts-ignore - Zotero.Prefs is available in Zotero plugin context
				disableRerankingCheckbox.checked = !!Zotero.Prefs.get('extensions.zotero-rag.disableReranking', true);
			} catch (_) {}
			disableRerankingCheckbox.addEventListener('change', () => this.updateRerankNotice());
		}
		const standinDismiss = document.getElementById('standin-offer-dismiss');
		if (standinDismiss) standinDismiss.addEventListener('click', () => this.hideStandinOffer());
		const resultStandinDismiss = document.getElementById('result-standin-offer-dismiss');
		if (resultStandinDismiss) resultStandinDismiss.addEventListener('click', () => this.hideStandinOffer());
		const standinEnd = document.getElementById('standin-end-button');
		if (standinEnd) standinEnd.addEventListener('click', () => this.endStandinNow());

		const rerankStartButton = document.getElementById('rerank-start-button');
		if (rerankStartButton) rerankStartButton.addEventListener('click', () => this.startRerankEndpoint());

		// Restore include-trace checkbox from prefs
		const includeTraceCheckbox = /** @type {HTMLInputElement|null} */ (document.getElementById('include-trace'));
		if (includeTraceCheckbox) {
			try {
				// @ts-ignore - Zotero.Prefs is available in Zotero plugin context
				includeTraceCheckbox.checked = !!Zotero.Prefs.get('extensions.zotero-rag.includeTrace', true);
			} catch (_) {}
		}

		// Show connecting state, check backend, then populate
		this.connectAndInit();
	},

	/**
	 * Show "Connecting to RAG server..." immediately, verify backend availability,
	 * then populate the dialog. Keeps submit disabled until the check resolves.
	 * @returns {Promise<void>}
	 */
	async connectAndInit() {
		this.isConnecting = true;
		this.showProgress('Connecting to RAG server...');
		this.updateSubmitButtonState();

		try {
			if (this.plugin) await this.plugin.checkBackendVersion();
		} catch (e) {
			const msg = e instanceof Error ? e.message : String(e);
			this.showStatus(
				`Cannot connect to RAG server: ${msg}. Please start the server and reopen this dialog.`,
				'error'
			);
			return;
		}

		this.isConnecting = false;
		this.hideProgress();
		this.loadPresetConfig();
		this.checkPipelineOnOpen();
		this.plugin.observePresetChanged(window, 'query-dialog', () => { this.refreshAfterPresetChange(); });
		this.refreshAutoindexButton();
		this.populateLibraries();
	},

	/**
	 * Initialize dev-mode features (force full reindex checkbox).
	 * @returns {void}
	 */
	initDevModeFeatures() {
		try {
			// @ts-ignore - Zotero.Prefs is available in Zotero plugin context
			const isDevMode = Zotero.Prefs.get('extensions.zotero-plugin.dev-mode', false);

			if (isDevMode) {
				const forceReindexContainer = document.getElementById('force-reindex-container');
				if (forceReindexContainer) {
					forceReindexContainer.style.display = 'flex';
				}
			}
		} catch (error) {
			// Silently fail if pref is not available
			console.warn('Could not check dev-mode pref:', error);
		}
	},

	/**
	 * Load preset configuration from backend and set default similarity threshold.
	 * @returns {Promise<void>}
	 */
	async loadPresetConfig() {
		if (!this.plugin) return;

		try {
			const response = await fetch(`${this.plugin.backendURL}/api/config`, {
				headers: this.plugin.getAuthHeaders()
			});
			if (response.status === 401) {
				this.showStatus(
					'Authentication required: please set the API key in Zotero RAG preferences (Tools → Zotero RAG → Preferences).',
					'error'
				);
				return;
			}
			if (response.ok) {
				const config = /** @type {{default_min_score?: number, default_top_k?: number, embedding_model_type?: string, preset_name?: string, llm_models?: string[], standin?: ActiveStandin|null, paid_providers?: PaidProvider[]}} */ (await response.json());
				this.renderActiveStandin(config.standin || null);
				// A stand-in that ended on the server (expired) means the user's own keys are needed again.
				this.plugin.syncStandinState(config.standin).catch(() => {});
				const defaultMinScore = config.default_min_score || 0.3;

				// Update slider and display
				const similaritySlider = /** @type {HTMLInputElement|null} */ (
					document.getElementById('similarity-threshold')
				);
				const similarityValue = document.getElementById('similarity-value');

				if (similaritySlider && similarityValue) {
					similaritySlider.value = defaultMinScore.toString();
					similarityValue.textContent = defaultMinScore.toFixed(1);
				}

				// Update sources-count slider from preset default_top_k
				const defaultTopK = config.default_top_k || 10;
				const sourcesSlider = /** @type {HTMLInputElement|null} */ (
					document.getElementById('sources-count')
				);
				const sourcesValue = document.getElementById('sources-count-value');
				if (sourcesSlider && sourcesValue) {
					sourcesSlider.value = defaultTopK.toString();
					sourcesValue.textContent = defaultTopK.toString();
				}

				// Populate LLM model selector and restore persisted choice
				const llmModels = Array.isArray(config.llm_models) ? config.llm_models : [];
				const modelGroup = document.getElementById('llm-model-group');
				const modelSelect = /** @type {HTMLSelectElement|null} */ (document.getElementById('llm-model-select'));
				if (modelSelect) {
					modelSelect.innerHTML = '';
					llmModels.forEach(m => {
						const opt = document.createElement('option');
						opt.value = m;
						opt.textContent = m;
						modelSelect.appendChild(opt);
					});
					// Restore previously selected model from prefs
					try {
						// @ts-ignore - Zotero.Prefs is available in Zotero plugin context
						const savedModel = Zotero.Prefs.get('extensions.zotero-rag.llmModel', true) || '';
						if (savedModel && llmModels.includes(savedModel)) {
							modelSelect.value = savedModel;
						}
					} catch (_) {}
				}
				if (modelGroup) {
					modelGroup.style.display = llmModels.length > 1 ? '' : 'none';
				}

				// Fetch and display per-model demand indicators (best-effort, non-blocking)
				if (llmModels.length > 1 && modelSelect) {
					this._fetchModelStatus(modelSelect).catch(() => {});
				}

				this.rateLimitAvailable = config.embedding_model_type === 'remote';
				this.paidProviders = Array.isArray(config.paid_providers) ? config.paid_providers : [];
				this.updateRateLimitDisplay();
				this.plugin.log(`Loaded preset '${config.preset_name}' with min_score=${defaultMinScore}, top_k=${defaultTopK}, llm_models=${llmModels.join(', ')}`);
				if (this.rateLimitAvailable) {
					this.fetchRateLimitMeters();
				}
			}
		} catch (error) {
			// Silently fail and use hardcoded default (0.3)
			const errorMessage = error instanceof Error ? error.message : String(error);
			this.plugin.log(`Could not load preset config: ${errorMessage}`);
		}
	},

	/**
	 * Fetch per-model demand metrics and annotate the model selector options.
	 * Demand suffixes: 0 → "(free)", 1-2 → "(~busy)", 3+ → "(busy)".
	 * Silently no-ops if the endpoint returns an empty list or fails.
	 * @param {HTMLSelectElement} modelSelect
	 */
	async _fetchModelStatus(modelSelect) {
		if (!this.plugin) return;
		const response = await fetch(`${this.plugin.backendURL}/api/models/status`, {
			headers: this.plugin.getAuthHeaders()
		});
		if (!response.ok) return;
		const data = /** @type {ModelsStatusApiResponse} */ (/** @type {unknown} */ (await response.json()));
		if (!Array.isArray(data.models) || data.models.length === 0) return;
		const GREEN  = '\uD83D\uDFE2'; // U+1F7E2 green circle
		const YELLOW = '\uD83D\uDFE1'; // U+1F7E1 yellow circle
		const RED    = '\uD83D\uDD34'; // U+1F534 red circle
		for (const entry of data.models) {
			const opt = /** @type {HTMLOptionElement|null} */ (
				modelSelect.querySelector(`option[value="${CSS.escape(entry.model)}"]`)
			);
			if (!opt) continue;
			const dot = entry.demand === 0 ? GREEN : entry.demand <= 2 ? YELLOW : RED;
			opt.textContent = dot + ' ' + entry.model;
		}
	},

	/**
	 * Fetch indexing metadata for a library.
	 * @param {string} libraryId - Library ID
	 * @returns {Promise<LibraryIndexMetadata|null>}
	 */
	async fetchLibraryMetadata(libraryId) {
		if (!this.plugin) return null;

		try {
			const response = await fetch(`${this.plugin.backendURL}/api/libraries/${libraryId}/index-status`, {
				headers: this.plugin.getAuthHeaders()
			});
			if (response.status === 404) {
				// Library not indexed yet
				return null;
			}
			if (response.status === 401) {
				throw new Error('Authentication required: please set the API key in Zotero RAG preferences (Tools → Zotero RAG → Preferences).');
			}
			if (!response.ok) {
				const ct = response.headers.get('content-type') || '';
				const body = /** @type {{detail?: string}} */ (ct.includes('application/json')
					? await response.json().catch(() => ({}))
					: { detail: (await response.text().catch(() => '')).slice(0, 300) });
				throw new Error(`GET /api/libraries/${libraryId}/index-status: HTTP ${response.status}${body.detail ? ` — ${body.detail}` : ''}`);
			}
			return /** @type {LibraryIndexMetadata} */ (/** @type {unknown} */ (await response.json()));
		} catch (error) {
			const errorMessage = error instanceof Error ? error.message : String(error);
			this.plugin.log(`Error fetching metadata for library ${libraryId}: ${errorMessage}`);
			this.showStatus(errorMessage, 'error');
			return null;
		}
	},

	/**
	 * Populate the library selection list.
	 * @returns {Promise<void>}
	 */
	async populateLibraries() {
		if (!this.plugin) {
			return;
		}

		const allLibraries = this.plugin.getLibraries();
		const currentLibrary = this.plugin.getCurrentLibrary();
		const listContainer = document.getElementById('library-list');

		if (!listContainer) {
			return;
		}

		// Filter by the visibility preference (null = show all)
		const visibleIds = this.plugin.getVisibleLibraryIds();
		let libraries = visibleIds ? allLibraries.filter(l => visibleIds.has(l.id)) : allLibraries;

		// Always show the currently active library, pre-selected, even if hidden by the preference
		if (currentLibrary && visibleIds && !visibleIds.has(currentLibrary)) {
			const activeLib = allLibraries.find(l => l.id === currentLibrary);
			if (activeLib) libraries = [activeLib, ...libraries];
		}

		// Build UI without metadata — metadata is loaded asynchronously below
		for (let library of libraries) {
			const isChecked = library.id === currentLibrary;
			const { label: checkboxLabel, checkbox, nameSpan } = this.plugin.createLibraryCheckboxRow(
				document, library, isChecked,
				(libId, checked) => {
					if (checked) {
						this.selectedLibraries.add(libId);
					} else {
						this.selectedLibraries.delete(libId);
					}
					this.updateSubmitButtonState();
				}
			);

			if (isChecked) {
				this.selectedLibraries.add(library.id);
			}

			// Status icon (hidden by CSS for now)
			const statusIcon = document.createElement('span');
			statusIcon.className = 'library-status-icon';
			statusIcon.id = `status-icon-${library.id}`;
			statusIcon.textContent = ''; // Filled in once metadata loads

			// Metadata info (initially empty, will be populated on selection)
			const metaSpan = document.createElement('span');
			metaSpan.className = 'library-meta';
			metaSpan.id = `meta-${library.id}`;
			metaSpan.textContent = '';
			metaSpan.style.display = 'none'; // Hide until metadata is loaded

			// Re-index button (shown only when the library has been indexed before)
			const reindexBtn = document.createElement('button');
			reindexBtn.className = 'library-reindex-btn';
			reindexBtn.id = `reindex-btn-${library.id}`;
			reindexBtn.textContent = '\u267B'; // ♻ Recycling symbol
			reindexBtn.title = 'Re-index this library (keeps existing index, re-processes all items)';
			reindexBtn.style.cssText = 'display:none;background:none;border:none;outline:none;box-shadow:none;-moz-appearance:none;appearance:none;padding:0 3px;margin-left:4px;cursor:pointer;color:#888;font-size:13px;opacity:0.6;vertical-align:middle;';
			reindexBtn.addEventListener('click', (e) => {
				e.stopPropagation();
				e.preventDefault();
				this.reindexLibrary(library.id, library.name);
			});

			// Append in display order: checkbox, status icon, name, meta, reindex button
			checkboxLabel.appendChild(checkbox);
			checkboxLabel.appendChild(statusIcon);
			checkboxLabel.appendChild(nameSpan);
			checkboxLabel.appendChild(metaSpan);
			checkboxLabel.appendChild(reindexBtn);
			listContainer.appendChild(checkboxLabel);
		}

		// Mark libraries that are auto-indexed on the server with a clock icon
		// (fire-and-forget — resolves against the server-side auto-index registry)
		this.plugin.decorateAutoIndexedLibraries(document, listContainer);

		// Scroll the first selected library into view
		const firstChecked = listContainer.querySelector('input[type="checkbox"]:checked');
		if (firstChecked) {
			firstChecked.closest('label')?.scrollIntoView({ block: 'nearest' });
		}

		// Load metadata and indexable counts for all libraries in parallel
		const indexSnapshotsEnabled = await this.plugin.getIndexSnapshotsEnabled();
		for (const lib of libraries) {
			const libId = lib.id;
			const libType = lib.type;
			// @ts-ignore - Zotero.Prefs is available in Zotero plugin context
			const unavail = parseInt(Zotero.Prefs.get(`extensions.zotero-rag.unavailableItems.${libId}`, true) || '0') || 0;
			// @ts-ignore
			const missing = parseInt(Zotero.Prefs.get(`extensions.zotero-rag.missingFiles.${libId}`, true) || '0') || 0;
			// @ts-ignore
			const syncedVer = parseInt(Zotero.Prefs.get(`extensions.zotero-rag.syncedVersion.${libId}`, true) || '0') || 0;
			this.librarySyncedVersion.set(libId, syncedVer);
			// @ts-ignore - RemoteIndexer is a global in Zotero plugin context
			RemoteIndexer.countIndexableAttachments(libId, libType, indexSnapshotsEnabled)
				.then(count => {
					this.libraryIndexableCount.set(libId, count);
					this.libraryUnavailableCount.set(libId, unavail);
					this.libraryMissingFilesCount.set(libId, missing);
					this.updateLibraryStatusIcon(libId, this.libraryMetadata.get(libId) ?? null);
					this.updateSubmitButtonState();
				})
				.catch(() => {});
			this.fetchAndUpdateLibraryMetadata(libId);
		}
	},

	/**
	 * Merge a freshly-fetched library's server-reported download failures into
	 * the local Fix Unavailable store, and bump the displayed "N unavailable"
	 * count by however many were actually new. Unlike parse errors, these may
	 * be fixable client-side — but nothing else ever surfaces them, since the
	 * server only ever reports them via index-status.
	 * @param {string} libraryId - Library ID
	 * @param {LibraryIndexMetadata|null} metadata - Freshly-fetched library metadata
	 * @returns {Promise<void>}
	 */
	async mergeDownloadFailures(libraryId, metadata) {
		if (!metadata || !metadata.last_scan_failed_downloads || metadata.last_scan_failed_downloads.length === 0) {
			return;
		}
		const keys = metadata.last_scan_failed_downloads.map(f => f.attachment_key);
		const added = await this.plugin.storeDownloadFailedItems(libraryId, keys);
		// Additive heuristic: a download-failed attachment may already be counted by the tier-1 local-scan
		// baseline if also missing locally, so this can transiently over-count; cosmetic and self-corrects on next full scan.
		if (added > 0) {
			const newTotal = (this.libraryMissingFilesCount.get(libraryId) || 0) + added;
			this.onUnavailableCountUpdated(libraryId, newTotal);
		}
	},

	/**
	 * Merge a freshly-fetched library's server-refused "too large" attachments
	 * into the local Fix Unavailable store, and bump the displayed "N unavailable"
	 * count by however many were actually new. Unlike download failures, there is
	 * no automatic fix for these — nothing else ever surfaces them either, since
	 * the server only ever reports them via index-status.
	 * @param {string} libraryId - Library ID
	 * @param {LibraryIndexMetadata|null} metadata - Freshly-fetched library metadata
	 * @returns {Promise<void>}
	 */
	async mergeTooLargeSkips(libraryId, metadata) {
		if (!metadata || !metadata.last_scan_skipped_too_large || metadata.last_scan_skipped_too_large.length === 0) {
			return;
		}
		const entries = metadata.last_scan_skipped_too_large.map(f => ({ key: f.attachment_key, detail: f.detail || '' }));
		const added = await this.plugin.storeTooLargeItems(libraryId, entries);
		if (added > 0) {
			const newTotal = (this.libraryMissingFilesCount.get(libraryId) || 0) + added;
			this.onUnavailableCountUpdated(libraryId, newTotal);
		}
	},

	/**
	 * Fetch metadata for a single library and update UI.
	 * @param {string} libraryId - Library ID
	 * @returns {Promise<void>}
	 */
	async fetchAndUpdateLibraryMetadata(libraryId) {
		try {
			const metaSpan = document.getElementById(`meta-${libraryId}`);
			if (metaSpan) {
				metaSpan.textContent = 'loading...';
				metaSpan.style.display = 'inline';
				metaSpan.style.fontStyle = 'italic';
				metaSpan.style.color = '#999';
			}

			const metadata = await this.fetchLibraryMetadata(libraryId);
			this.libraryMetadata.set(libraryId, metadata);

			if (this.plugin) {
				await this.mergeDownloadFailures(libraryId, metadata);
				await this.mergeTooLargeSkips(libraryId, metadata);
			}

			// Update the UI
			this.updateLibraryStatusIcon(libraryId, metadata);
		} catch (error) {
			const metaSpan = document.getElementById(`meta-${libraryId}`);
			if (metaSpan) {
				metaSpan.textContent = 'error loading';
				metaSpan.style.color = '#cc0000';
			}
		}

		// Re-evaluate button state after metadata arrives
		this.updateSubmitButtonState();
	},

	/**
	 * Return true when at least one selected library needs (re-)indexing — either never
	 * indexed or only partially indexed (indexed count < indexable count).
	 * In this mode the question box is hidden and the button says "Index".
	 * @returns {boolean}
	 */
	isIndexOnlyMode() {
		if (this.selectedLibraries.size === 0) return false;
		for (const id of this.selectedLibraries) {
			// If metadata hasn't loaded yet, skip (optimistic — avoids flicker)
			if (!this.libraryMetadata.has(id)) continue;
			const metadata = this.libraryMetadata.get(id);
			if (metadata == null) return true; // never indexed — needs indexing
			// If the Zotero library version hasn't changed since the last completed
			// indexing run, there is nothing new to index — treat as fully synced.
			const currentVersion = this._getZoteroLibraryVersion(id);
			const syncedVersion = this.librarySyncedVersion.get(id) || 0;
			if (currentVersion !== null && syncedVersion >= currentVersion) continue;
			// Fall back to count comparison when no version tracking is available yet.
			const effectiveTotal = this.getEffectiveTotal(id, metadata);
			if (effectiveTotal !== undefined && metadata.total_items_indexed < effectiveTotal) return true;
			if (effectiveTotal === undefined && metadata.total_items_indexed === 0) return true;
		}
		return false;
	},

	/**
	 * Whether the "Use re-ranking" switch in the Configure preset dialog is on (default on).
	 * @returns {boolean}
	 */
	rerankPrefEnabled() {
		try {
			// @ts-ignore - Zotero.Prefs is available in Zotero plugin context
			return Zotero.Prefs.get('extensions.zotero-rag.enableReranking', true) !== false;
		} catch (_) {
			return true;
		}
	},

	/**
	 * Whether this query asks the backend to re-rank (pure apart from the pref read):
	 * on unless switched off in the Configure preset dialog or with the dialog's checkbox.
	 * @param {boolean} dialogDisabled - state of the "Disable re-ranking" checkbox
	 * @returns {boolean}
	 */
	rerankEnabledForQuery(dialogDisabled) {
		if (!this.rerankPrefEnabled()) return false;
		return !(this.rerankInfo && dialogDisabled);
	},

	/**
	 * Fetch whether the preset has a re-ranking step (GET /api/config/providers) and
	 * show the dialog's "Disable re-ranking" option only then. Failures leave it hidden.
	 * @returns {Promise<void>}
	 */
	async loadRerankInfo() {
		if (!this.plugin) return;
		try {
			const response = await fetch(`${this.plugin.backendURL}/api/config/providers`, {
				headers: this.plugin.getAuthHeaders(),
			});
			const body = response.ok ? await response.json() : null;
			this.rerankInfo = body && body.sides && body.sides.rerank ? body.sides.rerank : null;
		} catch (_) {
			this.rerankInfo = null;
		}
		const row = document.getElementById('disable-reranking-row');
		const checkbox = /** @type {HTMLInputElement|null} */ (document.getElementById('disable-reranking'));
		if (row) row.style.display = this.rerankInfo ? 'flex' : 'none';
		if (checkbox && this.rerankInfo && !this.rerankPrefEnabled()) {
			checkbox.checked = true;
			checkbox.disabled = true;
			checkbox.title = 'Re-ranking is switched off in the Re-ranking tab of the Configure preset dialog.';
		}
		this.updateRerankNotice();
	},

	/**
	 * What to tell the user about a re-ranking endpoint that is not running (pure).
	 * Re-ranking never blocks a question: the query then runs without it.
	 * @param {{model_type: string, provider: {supports_provisioning: boolean, operable_by_caller: boolean}|null}|null|undefined} info - sides.rerank of GET /api/config/providers
	 * @param {{status: string, detail?: string}|null|undefined} health - rerank of GET /api/config/health
	 * @param {boolean} enabled - whether the user wants re-ranking
	 * @returns {{message: string, canStart: boolean}|null} null when there is nothing to say
	 */
	describeRerankNotice(info, health, enabled) {
		if (!info || !enabled || !health) return null;
		const canStart = !!info.provider && info.provider.supports_provisioning && info.provider.operable_by_caller;
		if (health.status === 'cold') {
			return { message: 'The re-ranking endpoint is starting; it is used once it is up.', canStart: false };
		}
		if (health.status === 'paused' || health.status === 'unreachable') {
			const detail = health.detail ? ` (${health.detail})` : '';
			return {
				message: `Re-ranking is skipped: its endpoint is not running${detail}.` +
					(canStart ? '' : ' It can be set up in the Zotero RAG preferences.'),
				canStart,
			};
		}
		return null;
	},

	/** Paint the re-ranking notice from the last providers and health responses. */
	updateRerankNotice() {
		const notice = document.getElementById('rerank-notice');
		if (!notice) return;
		const checkbox = /** @type {HTMLInputElement|null} */ (document.getElementById('disable-reranking'));
		const enabled = this.rerankEnabledForQuery(checkbox ? checkbox.checked : false);
		const health = this.endpointHealth ? this.endpointHealth.rerank : null;
		const view = this.describeRerankNotice(this.rerankInfo, health, enabled);
		const text = document.getElementById('rerank-notice-text');
		const button = document.getElementById('rerank-start-button');
		notice.style.display = view ? 'flex' : 'none';
		if (text) text.textContent = view ? view.message : '';
		if (button) button.hidden = !(view && view.canStart);
	},

	/**
	 * Ask the backend to start the caller's re-ranking endpoint (POST /api/config/provision),
	 * with the caller's own key from Preferences; health polling shows when it is up.
	 * @returns {Promise<void>}
	 */
	async startRerankEndpoint() {
		if (!this.plugin) return;
		const text = document.getElementById('rerank-notice-text');
		const button = /** @type {HTMLButtonElement|null} */ (document.getElementById('rerank-start-button'));
		if (button) button.disabled = true;
		if (text) text.textContent = 'Starting the re-ranking endpoint...';
		try {
			const response = await fetch(`${this.plugin.backendURL}/api/config/provision`, {
				method: 'POST',
				headers: this.plugin.getAuthHeaders({ 'Content-Type': 'application/json' }),
				body: JSON.stringify({ sides: ['rerank'] }),
			});
			if (!response.ok) {
				const data = await response.json().catch(() => ({}));
				if (text) text.textContent = `Could not start re-ranking: ${data.detail || `HTTP ${response.status}`}`;
				return;
			}
			if (text) text.textContent = 'Starting the re-ranking endpoint; this can take a few minutes.';
			setTimeout(() => this.refreshEndpointHealth(), 5000);
		} catch (e) {
			if (text) text.textContent = `Could not start re-ranking: ${e}`;
		} finally {
			if (button) button.disabled = false;
		}
	},

	/**
	 * What keeps the current action from running because a remote endpoint it needs is
	 * not ready (pure). Indexing needs the embedding side; a question needs both.
	 * @param {{embedding?: {status: string, detail?: string}|null, llm?: {status: string, detail?: string}|null}|null|undefined} health - GET /api/config/health
	 * @param {boolean} indexOnly - Whether the action is indexing (no answering model needed)
	 * @returns {{message: string, retryMs: number}|null} null when nothing blocks
	 */
	describeEndpointBlock(health, indexOnly) {
		if (!health) return null;
		/** @type {Array<['embedding'|'llm', string]>} */
		const sides = [['embedding', 'embedding'], ['llm', 'answering']];
		const needed = indexOnly ? sides.slice(0, 1) : sides;
		// A paused or unreachable endpoint will not start by itself, so it is reported before a cold one.
		for (const [side, name] of needed) {
			const h = health[side];
			if (h && h.status === 'paused') {
				return { message: `The ${name} model endpoint is paused. Resume it in the Zotero RAG preferences.`, retryMs: 15000 };
			}
			if (h && h.status === 'unreachable') {
				return { message: `The ${name} model is not available${h.detail ? `: ${h.detail}` : ''}`, retryMs: 15000 };
			}
		}
		const cold = needed.filter(([side]) => health[side] && health[side].status === 'cold').map(([, name]) => name);
		if (cold.length) {
			return { message: `Starting the ${cold.join(' and ')} model${cold.length > 1 ? 's' : ''} - this can take a minute or two...`, retryMs: 5000 };
		}
		return null;
	},

	/**
	 * The pipeline sides the user has to act on before asking (pure): a paused or not running
	 * embedding or answering endpoint, and the re-ranking one when the query would use it.
	 * A starting (cold) or busy endpoint needs no action; a side without health is fine.
	 * @param {{embedding?: {status: string, detail?: string}|null, llm?: {status: string, detail?: string}|null, rerank?: {status: string, detail?: string}|null}|null|undefined} health - GET /api/config/health
	 * @param {boolean} rerankWanted - whether the preset re-ranks and re-ranking is switched on
	 * @returns {{lines: string[], rerankOnly: boolean}} one line per side; no lines when all are usable
	 */
	describePipelineProblems(health, rerankWanted) {
		/** @type {string[]} */
		const lines = [];
		/** @type {string[]} */
		const sides = [];
		if (!health) return { lines, rerankOnly: false };
		/** @type {Array<['embedding'|'rerank'|'llm', string]>} */
		const order = [['embedding', 'embedding'], ['rerank', 're-ranking'], ['llm', 'answering']];
		for (const [side, name] of order) {
			if (side === 'rerank' && !rerankWanted) continue;
			const h = health[side];
			if (!h) continue;
			if (h.status === 'paused') {
				lines.push(`The ${name} endpoint is paused.`);
				sides.push(side);
			} else if (h.status === 'unreachable') {
				lines.push(`The ${name} endpoint is not running${h.detail ? ` (${h.detail})` : ''}.`);
				sides.push(side);
			}
		}
		return { lines, rerankOnly: sides.length === 1 && sides[0] === 'rerank' };
	},

	/**
	 * When the dialog opens: load the preset's re-ranking info and the endpoint health, and
	 * if a side of the pipeline needs the user (paused, or not running), say so and open the
	 * Configure preset dialog, where it can be started or its account logged in to. When the
	 * server has stand-ins on offer for a used-up quota, offer those instead, even when the
	 * health shows no problem.
	 * @returns {Promise<boolean>} True when a problem keeps questions from being answered
	 */
	async checkPipelineOnOpen() {
		// The offer is asked for whatever the health says: a provider without a status check
		// reports no health, yet its quota can be used up.
		const [, , offer] = await Promise.all([
			this.loadRerankInfo(),
			this.refreshEndpointHealth(),
			this.plugin ? this.plugin.fetchStandinOffer().catch(() => null) : Promise.resolve(null),
		]);
		if (!this.plugin || this._healthClosed) return false;
		const checkbox = /** @type {HTMLInputElement|null} */ (document.getElementById('disable-reranking'));
		const rerankWanted = !!this.rerankInfo && this.rerankEnabledForQuery(checkbox ? checkbox.checked : false);
		const { lines, rerankOnly } = this.describePipelineProblems(this.endpointHealth, rerankWanted);
		// A used-up quota: offer the stand-ins here, where the user meets it, instead of
		// sending them to the Configure preset dialog. Nothing to send again yet.
		if (offer && Array.isArray(offer.standins) && offer.standins.length) {
			// A query submitted before this check finished may already show the offer with
			// the question as its retry; replacing it would drop that retry.
			if (!this._standinRetry) this.showStandinOffer(offer, null);
			return lines.length ? !rerankOnly : true;
		}
		if (!lines.length) return false;
		const [it, is] = lines.length > 1 ? ['them', 'they are'] : ['it', 'it is'];
		const consequence = rerankOnly
			? 'Questions are answered without re-ranking until it is up.'
			: `Questions cannot be answered until ${is} up.`;
		// @ts-ignore - Services is available in Zotero plugin context
		Services.prompt.alert(window, 'Zotero RAG', [
			...lines, consequence, '',
			`The Configure preset dialog opens next, so you can start ${it} or log in.`,
		].join('\n'));
		this.plugin.openPresetDialog(window);
		return !rerankOnly;
	},

	/**
	 * The structured detail of a used-up quota, or null for any other error. Checked by
	 * shape, not `instanceof`: the error is created in the main window's scope.
	 * @param {unknown} error
	 * @returns {QuotaExhaustedDetail|null}
	 */
	quotaDetailOf(error) {
		const e = /** @type {any} */ (error);
		return e && e.name === 'QuotaExhaustedError' && e.detail && e.detail.code === 'quota_exhausted'
			? /** @type {QuotaExhaustedDetail} */ (e.detail) : null;
	},

	/**
	 * The message of an error thrown in another window's scope (where `instanceof Error` fails).
	 * @param {unknown} error
	 * @returns {string}
	 */
	errorText(error) {
		const e = /** @type {any} */ (error);
		return e && typeof e.message === 'string' ? e.message : String(error);
	},

	/**
	 * Local wall-clock time of a date as HH:MM.
	 * @param {Date} date
	 * @returns {string}
	 */
	formatClock(date) {
		return `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`;
	},

	/**
	 * What the offer of stand-ins says, and which it offers. Pure.
	 * @param {QuotaExhaustedDetail} detail - The 503 detail of POST /api/query
	 * @param {Date} now
	 * @param {(keyName: string) => boolean} [hasKey] - Whether the user has this personal key stored;
	 *   a `key:<NAME>` need is dropped when they do, since the plugin sends it after the switch
	 * @returns {{text: string, choices: StandinChoice[]}} `choices` in the server's order
	 */
	describeStandinOffer(detail, now, hasKey = () => false) {
		const until = new Date(detail.available_at);
		const minutes = Math.max(0, Math.round((until.getTime() - now.getTime()) / 60000));
		const h = Math.floor(minutes / 60);
		const m = minutes % 60;
		const wait = h && m ? `${h} h ${m} min` : h ? `${h} h` : `${m} min`;
		// The server's message names the provider and side ("<Provider>'s embedding quota is
		// used up until 23:00 UTC."); keep its wording and give the time in the user's own zone.
		const cut = (detail.message || '').indexOf(' until ');
		const head = cut > 0
			? detail.message.slice(0, cut)
			: `${String(detail.provider || '').toUpperCase()}'s ${detail.side} quota is used up`;
		const text = `${head} until ${this.formatClock(until)} (in ${wait}).`;
		const choices = (detail.standins || []).map((c) => ({
			preset: c.preset, label: c.label, cost: c.cost,
			needs: (c.needs || []).filter((n) => !(n.startsWith('key:') && hasKey(n.slice(4)))),
		}));
		return { text, choices };
	},

	/**
	 * What a stand-in needs before it can answer, in a few words.
	 * @param {string[]} needs - `login:<provider>`, `key:<KEY_NAME>`
	 * @returns {string}
	 */
	describeStandinNeeds(needs) {
		if (!needs.length) return 'ready';
		const parts = needs.map((n) => {
			const [kind, what] = [n.slice(0, n.indexOf(':')), n.slice(n.indexOf(':') + 1)];
			if (kind === 'login') return `${what.toUpperCase()} login`;
			return what;
		});
		return `needs ${parts.join(', ')}`;
	},

	/**
	 * Whether the user has stored this personal API key in the plugin.
	 * @param {string} keyName
	 * @returns {boolean}
	 */
	hasStoredKey(keyName) {
		try {
			// @ts-ignore - Zotero.Prefs is available in Zotero plugin context
			return !!Zotero.Prefs.get(`extensions.zotero-rag.serviceApiKey.${keyName}`, true);
		} catch (_) {
			return false;
		}
	},

	/**
	 * Offer the stand-ins of a used-up quota in place of the plain error.
	 * @param {QuotaExhaustedDetail} detail
	 * @param {string|null} question - The question to send again once a stand-in is chosen;
	 *   null when offered as the dialog opens (nothing to send again)
	 * @param {Array<string>} [libraryIds]
	 * @param {QueryOptions} [options]
	 * @param {boolean} [followUp] - A follow-up in the result view (sent again as a follow-up)
	 * @returns {void}
	 */
	showStandinOffer(detail, question, libraryIds = [], options = /** @type {QueryOptions} */ ({}), followUp = false) {
		this._standinOffer = detail;
		this._standinRetry = question === null ? null : { question, libraryIds, options, followUp };
		const { text, choices } = this.describeStandinOffer(detail, new Date(), (k) => this.hasStoredKey(k));
		const id = this._standinOfferId();
		const box = document.getElementById(id);
		const textEl = document.getElementById(`${id}-text`);
		const list = document.getElementById(`${id}-list`);
		if (!box || !textEl || !list) {
			this.showStatus(`Error: ${text}`, 'error');
			return;
		}
		textEl.textContent = `${text} Use a stand-in until then?`;
		/** @type {HTMLButtonElement[]} */
		const buttons = [];
		const rows = choices.map((choice) => {
			const row = document.createElement('div');
			row.className = 'standin-choice';
			const label = document.createElement('span');
			label.textContent = `${choice.preset} (${choice.cost}): ${choice.label}; ${this.describeStandinNeeds(choice.needs)}`;
			const use = /** @type {HTMLButtonElement} */ (document.createElement('button'));
			use.type = 'button';
			use.textContent = 'Use';
			use.addEventListener('click', async () => {
				buttons.forEach((b) => { b.disabled = true; });
				await this.useStandinAndRetry(choice.preset);
				buttons.forEach((b) => { b.disabled = false; });
			});
			buttons.push(use);
			row.append(label, use);
			return row;
		});
		list.replaceChildren(...rows);
		box.style.display = '';
	},

	/**
	 * The offer's element id in the current view (input or result).
	 * @returns {string}
	 */
	_standinOfferId() {
		return this._resultStateActive ? 'result-standin-offer' : 'standin-offer';
	},

	/**
	 * Hide the offer of stand-ins (Not now, or a new question) in both views.
	 * @returns {void}
	 */
	hideStandinOffer() {
		for (const id of ['standin-offer', 'result-standin-offer']) {
			const box = document.getElementById(id);
			if (box) box.style.display = 'none';
		}
	},

	/**
	 * Use a stand-in: store it, let the user log in to, start or enter a key for it where
	 * needed, and send the question again only when nothing blocks it (without the model
	 * choice: the old preset's model may not exist in the stand-in). Otherwise the question
	 * stays in its input and the user submits it again once the stand-in is ready. A refusal
	 * (e.g. the quota is no longer used up) is shown, not resent.
	 * @param {string} presetName
	 * @returns {Promise<void>}
	 */
	async useStandinAndRetry(presetName) {
		if (!this.plugin) return;
		const retry = this._standinRetry;
		const offer = this._standinOffer;
		const choice = offer ? (offer.standins || []).find((c) => c.preset === presetName) : undefined;
		// Nothing to do first (keys it needs are stored): start its endpoints with the switch.
		const ready = !!choice && choice.needs.every((n) => n.startsWith('key:') && this.hasStoredKey(n.slice(4)));
		try {
			await this.plugin.useStandin(presetName, offer ? offer.provider : null, ready);
		} catch (error) {
			this.showStatus(this.errorText(error), 'error');
			return;
		}
		this._standinRetry = null;
		this.hideStandinOffer();
		// The old preset's model may not exist in the stand-in: follow-ups use its default too.
		if (this.queryOptions) {
			const { llmModel: _old, ...rest } = this.queryOptions;
			this.queryOptions = rest;
		}
		const missingKey = !!choice && choice.needs.some((n) => n.startsWith('key:') && !this.hasStoredKey(n.slice(4)));
		const pipelineBlocked = await this.checkPipelineOnOpen();
		if (missingKey) this.plugin.openPresetDialog(window); // asks for the key
		await this.loadPresetConfig();
		if (!retry) return;
		if (pipelineBlocked || missingKey) {
			this.showStatus(`Submit again once ${presetName} is ready.`, 'error');
			return;
		}
		if (retry.followUp) {
			await this.submitFollowUp(); // the question is still in #followup-input
			return;
		}
		const { llmModel: _model, ...options } = retry.options;
		await this.sendQuestion(retry.question, retry.libraryIds, options);
	},

	/**
	 * Show or hide the line naming the active stand-in.
	 * @param {ActiveStandin|null} standin
	 * @returns {void}
	 */
	renderActiveStandin(standin) {
		this.activeStandin = standin;
		if (!this.plugin) return;
		this.plugin.renderStandinLine(document.getElementById('standin-line'), document.getElementById('standin-line-text'), standin);
	},

	/**
	 * The answering model to send with a question, or undefined to let the server pick.
	 * While a stand-in answers nothing is sent (its models are not the user's own and
	 * would be rejected once it ends); a stand-in whose time has passed is ended first.
	 * @returns {Promise<string|undefined>}
	 */
	async currentLlmModel() {
		const standin = this.activeStandin;
		if (standin && standin.until && Date.parse(standin.until) <= Date.now()) {
			this.renderActiveStandin(null);
			try { await this.loadPresetConfig(); } catch (_) {}
		}
		if (this.activeStandin) return undefined;
		const modelSelect = /** @type {HTMLSelectElement|null} */ (document.getElementById('llm-model-select'));
		const llmModel = (modelSelect && modelSelect.options.length > 1) ? modelSelect.value : undefined;
		this.rememberModelChoice(llmModel);
		return llmModel;
	},

	/**
	 * Save the chosen answering model as the user's own choice, except while a stand-in
	 * answers: its models may not exist in the user's own preset once it ends.
	 * @param {string|undefined} llmModel
	 * @returns {void}
	 */
	rememberModelChoice(llmModel) {
		if (!llmModel || this.activeStandin) return;
		try {
			// @ts-ignore - Zotero.Prefs is available in Zotero plugin context
			Zotero.Prefs.set('extensions.zotero-rag.llmModel', llmModel, true);
		} catch (_) {}
	},

	/**
	 * End the active stand-in now (End now), so the user's own preset and keys apply again.
	 * @returns {Promise<void>}
	 */
	async endStandinNow() {
		if (!this.plugin) return;
		try {
			await this.plugin.endStandin();
		} catch (error) {
			this.showStatus(this.errorText(error), 'error');
			return;
		}
		await this.refreshAfterPresetChange();
	},

	/**
	 * Check the remote endpoints and keep the footer status and Submit/Index button in step
	 * with them; polls until they are ready. The first time an endpoint is found cold, asks
	 * the backend to wake it, so it is up by the time the user has typed the question.
	 * @returns {Promise<void>}
	 */
	async refreshEndpointHealth() {
		if (!this.plugin || this._healthClosed) return;
		clearTimeout(this._healthTimer);
		try {
			const response = await fetch(`${this.plugin.backendURL}/api/config/health`, {
				headers: this.plugin.getAuthHeaders(),
			});
			this.endpointHealth = response.ok ? await response.json() : null;
		} catch (_) {
			this.endpointHealth = null; // an unreachable backend is reported elsewhere
		}
		this.updateRerankNotice();
		const anyCold = !!this.endpointHealth && ['embedding', 'llm'].some((s) => this.endpointHealth[s]?.status === 'cold');
		if (anyCold && !this._warmupSent) {
			this._warmupSent = true;
			fetch(`${this.plugin.backendURL}/api/config/warmup`, {
				method: 'POST',
				headers: this.plugin.getAuthHeaders(),
			}).catch(() => {});
		}
		if (!anyCold) this._warmupSent = false; // a later cold start is woken again
		this.updateSubmitButtonState();
		// Poll while either side is not ready, whichever action is selected: the user may switch.
		const pending = this.describeEndpointBlock(this.endpointHealth, false);
		const checkbox = /** @type {HTMLInputElement|null} */ (document.getElementById('disable-reranking'));
		const rerankWanted = !!this.rerankInfo && this.rerankEnabledForQuery(checkbox ? checkbox.checked : false);
		const delay = this.healthPollDelay(this.endpointHealth, pending, rerankWanted);
		if (delay && !this._healthClosed) {
			this._healthTimer = setTimeout(() => this.refreshEndpointHealth(), delay);
		}
	},

	/**
	 * How long until the endpoints are checked again, 0 for not at all (pure). A blocking side
	 * sets the pace; a wanted re-ranker that is not ready does not block, but is watched so
	 * the notice follows it (sooner while it starts), e.g. when it is started elsewhere.
	 * @param {{rerank?: {status: string}|null}|null|undefined} health
	 * @param {{retryMs: number}|null|undefined} pending - describeEndpointBlock's result
	 * @param {boolean} rerankWanted
	 * @returns {number}
	 */
	healthPollDelay(health, pending, rerankWanted) {
		if (pending) return pending.retryMs;
		const rerank = health ? health.rerank : null;
		if (!rerankWanted || !rerank || rerank.status === 'ready') return 0;
		return rerank.status === 'cold' ? 10000 : 20000;
	},

	/**
	 * Another window changed the preset or its endpoints (a stand-in, a start, a login):
	 * follow it now instead of at the next check.
	 * @returns {Promise<void>}
	 */
	async refreshAfterPresetChange() {
		if (!this.plugin || this._healthClosed) return;
		await Promise.all([this.loadPresetConfig(), this.loadRerankInfo(), this.refreshEndpointHealth()]);
	},

	/**
	 * Show the endpoint status left of the buttons and report whether it blocks the action.
	 * @returns {boolean} True when the action must stay disabled
	 */
	applyEndpointBlock() {
		const el = document.getElementById('endpoint-status');
		const block = this.describeEndpointBlock(this.endpointHealth, this.isIndexOnlyMode());
		if (el) {
			el.textContent = block ? block.message : '';
		}
		return !!block;
	},

	/**
	 * Sync submit button label and question input state to current selection.
	 * - All selected libraries unindexed → button = "Index", question disabled
	 * - Otherwise                         → button = "Submit", question enabled
	 * @returns {void}
	 */
	updateSubmitButtonState() {
		const submitButton = /** @type {HTMLButtonElement|null} */ (
			document.getElementById('submit-button')
		);
		const questionInput = /** @type {HTMLTextAreaElement|null} */ (
			document.getElementById('question-input')
		);
		const questionLabel = document.querySelector('label[for="question-input"]');

		if (!submitButton) return;

		if (this.isConnecting) {
			submitButton.disabled = true;
			return;
		}

		// While an operation (indexing or query) is running, the operation itself
		// controls the button via setSubmitEnabled() — don't interfere.
		if (this.isOperationInProgress) {
			return;
		}

		if (this.selectedLibraries.size === 0) {
			submitButton.disabled = true;
			submitButton.textContent = 'Submit';
			if (questionInput) {
				questionInput.disabled = false;
				questionInput.style.opacity = '';
				questionInput.placeholder = 'Enter your question here...';
			}
			if (questionLabel) /** @type {HTMLElement} */ (questionLabel).style.opacity = '';
		} else if (this.isIndexOnlyMode()) {
			submitButton.disabled = false;
			submitButton.textContent = 'Index';
			if (questionInput) {
				questionInput.disabled = true;
				questionInput.style.opacity = '0.4';
				questionInput.placeholder = 'Index the library first, then ask a question.';
			}
			if (questionLabel) /** @type {HTMLElement} */ (questionLabel).style.opacity = '0.4';
		} else {
			submitButton.disabled = false;
			submitButton.textContent = 'Submit';
			if (questionInput) {
				questionInput.disabled = false;
				questionInput.style.opacity = '';
				questionInput.placeholder = 'Enter your question here...';
			}
			if (questionLabel) /** @type {HTMLElement} */ (questionLabel).style.opacity = '';
		}
		if (this.applyEndpointBlock()) submitButton.disabled = true;
		this.updateRateLimitDisplay();
	},

	/**
	 * Update the rate limit progress bars.
	 * Visible only when the Index button is shown and rate limit data is available.
	 * @returns {void}
	 */
	/** @returns {Promise<void>} */
	async fetchRateLimitMeters() {
		if (!this.plugin) return;
		const meters = await ZoteroRAGRateLimitWidget.fetch(this.plugin);
		if (meters) {
			this.rateLimitMeters = meters;
			this.updateRateLimitDisplay();
		}
	},

	updateRateLimitDisplay() {
		const widget = ZoteroRAGRateLimitWidget;
		/** @param {string} name */
		const getPref = (name) => this.getBillingPref(name);
		if (widget.showsCosts(this.paidProviders, getPref)) {
			// A service billed per token or second: the session's estimated costs take the widget's place.
			const costs = widget.priceCosts(this.sessionCosts || [], getPref);
			widget.renderCosts(document, costs, { visible: true });
			widget.renderCosts(document, costs, { visible: true, prefix: 'result-' });
			return;
		}
		const hasQuota = this.rateLimitAvailable && !!(this.rateLimitMeters && this.rateLimitMeters.length);
		widget.render(document, this.rateLimitMeters, { visible: hasQuota && (this.isIndexOnlyMode() || this.isOperationInProgress) });
		widget.render(document, this.rateLimitMeters, { visible: hasQuota, prefix: 'result-' });
	},

	/**
	 * Add the estimated costs of one request (a query or an indexed document) to the session's totals.
	 * @param {UsageCost[]|null|undefined} costs
	 * @returns {void}
	 */
	addSessionCosts(costs) {
		if (!costs || !costs.length) return;
		this.sessionCosts = ZoteroRAGRateLimitWidget.addCosts(this.sessionCosts || [], costs);
		this.updateRateLimitDisplay();
	},

	/**
	 * Effective total indexable count for a library: the raw indexable count
	 * minus items known to be permanently un-indexable.
	 *
	 * Two signals can identify those items, but they aren't the same thing:
	 * libraryUnavailableCount is a client-local heuristic (can Zotero open this
	 * file on disk?), predating server-side failure tracking. metadata's
	 * last_full_scan_items_failed is the backend's own record of what it
	 * actually tried and couldn't index (dead download link, extraction
	 * error) — the server downloads straight from Zotero's cloud storage via
	 * its own API call, independent of the client's local file state, and its
	 * full-scan crawl attempts every candidate, so a nonzero server count is
	 * authoritative and takes precedence: it can't be a false positive, and if
	 * it under-counts relative to a stale client-local value, the client one
	 * is likely reporting on files that don't actually block server-side
	 * indexing anyway. The client-local heuristic is only a fallback when the
	 * server reports zero — which covers both "genuinely nothing failed" and
	 * "this library's metadata predates last_full_scan_items_failed" (an old
	 * full scan's stored payload defaults the field to 0 via Pydantic), so a
	 * library that hasn't been rescanned since this field was introduced
	 * doesn't silently lose a real client-detected gap.
	 * @param {string} libraryId - Library ID
	 * @param {LibraryIndexMetadata|null} metadata - Library metadata
	 * @returns {number|undefined} Effective total, or undefined if the indexable count hasn't loaded yet.
	 */
	getEffectiveTotal(libraryId, metadata) {
		const totalIndexable = this.libraryIndexableCount.get(libraryId);
		if (totalIndexable === undefined) return undefined;
		// A nonzero server count wins outright, even if stale (no full scan since a
		// newer client-detected failure appeared) — self-heals at the next full scan,
		// same direction of imprecision as last_full_scan_items_failed's own staleness
		// window (see its docstring in backend/models/library.py).
		const serverFailed = metadata ? (metadata.last_full_scan_items_failed || 0) : 0;
		const unavailable = serverFailed > 0 ? serverFailed : (this.libraryUnavailableCount.get(libraryId) || 0);
		return totalIndexable - unavailable;
	},

	/**
	 * Update the status icon for a library after metadata is fetched.
	 * @param {string} libraryId - Library ID
	 * @param {LibraryIndexMetadata|null} metadata - Library metadata
	 * @returns {void}
	 */
	updateLibraryStatusIcon(libraryId, metadata) {
		const statusIcon = document.getElementById(`status-icon-${libraryId}`);
		const metaSpan = document.getElementById(`meta-${libraryId}`);

		const effectiveTotal = this.getEffectiveTotal(libraryId, metadata);
		const indexed = metadata ? metadata.total_items_indexed : 0;
		// Cap displayed count at effectiveTotal when the backend has indexed more entries than
		// countIndexableAttachments reports (e.g. a parent item with multiple attachments is
		// counted once here but creates one backend entry per attachment).
		const displayIndexed = effectiveTotal !== undefined && indexed > effectiveTotal ? effectiveTotal : indexed;
		const missingFiles = this.libraryMissingFilesCount.get(libraryId) || 0;

		// "count gap" — available items not yet reflected in backend count (may be permanent
		// when caused by counting drift, or temporary when the library needs another run).
		const isCountGap = metadata !== null
			&& effectiveTotal !== undefined
			&& indexed < effectiveTotal;

		// Warning icon only when there is a count gap (available items not yet indexed).
		// Unavailable items are shown via the clickable link but don't affect the status icon.
		const isPartial = isCountGap;

		if (statusIcon) {
			if (!metadata) {
				statusIcon.textContent = '\u2205'; // Empty set — never indexed
				statusIcon.style.color = '#999';
			} else if (isPartial) {
				statusIcon.textContent = '\u26A0'; // Warning triangle — count gap or unavailable items
				statusIcon.style.color = '#e07800';
			} else {
				statusIcon.textContent = '\u2713'; // Checkmark — fully indexed, no unavailable items
				statusIcon.style.color = '#008000';
			}
		}

		if (metaSpan) {
			metaSpan.style.display = 'inline';
			let mainText = '';
			if (!metadata) {
				metaSpan.style.fontStyle = 'italic';
				metaSpan.style.color = '#999';
				mainText = this.libraryIndexableCount.get(libraryId) === 0 ? 'no indexable attachments' : 'not indexed';
			} else if (isCountGap) {
				// Show count and "incomplete" label — available items not yet in the index.
				const lastIndexed = new Date(metadata.last_indexed_at);
				const timeAgo = this.formatTimeAgo(lastIndexed);
				const total = effectiveTotal !== undefined ? `/${effectiveTotal}` : '';
				metaSpan.style.fontStyle = 'italic';
				metaSpan.style.color = '#e07800';
				mainText = `${timeAgo} · ${indexed}${total} items (incomplete)`;
			} else {
				// All available items indexed; unavailable items (if any) shown via link below.
				const lastIndexed = new Date(metadata.last_indexed_at);
				const timeAgo = this.formatTimeAgo(lastIndexed);
				const total = effectiveTotal !== undefined ? `/${effectiveTotal}` : '';
				metaSpan.style.fontStyle = 'normal';
				metaSpan.style.color = '#666';
				mainText = `${timeAgo} · ${displayIndexed}${total} items`;
			}

			// Build the span content: plain text + optional clickable missing-files link
			metaSpan.textContent = mainText;
			if (missingFiles > 0 && this.plugin) {
				const plugin = this.plugin;
				const link = document.createElement('a');
				link.textContent = ` · ${missingFiles} unavailable`;
				link.href = '#';
				link.style.cssText = 'color:#cc0000;text-decoration:underline;cursor:pointer;';
				link.title = 'Click to find and fix missing attachment files';
				link.addEventListener('click', (e) => {
					e.preventDefault();
					const mainWin = /** @type {any} */ (window.opener || window);
					plugin.openFixUnavailableDialog(mainWin, libraryId);
				});
				metaSpan.appendChild(link);
			}
		}

		// Show the re-index button whenever there are (or may be) indexable attachments.
		// When not yet indexed, it acts as a forced index that bypasses the client cache.
		const reindexBtn = document.getElementById(`reindex-btn-${libraryId}`);
		if (reindexBtn) {
			const totalIndexable = this.libraryIndexableCount.get(libraryId);
			reindexBtn.style.display = (totalIndexable === undefined || totalIndexable > 0) ? 'inline' : 'none';
			reindexBtn.title = metadata
				? 'Re-index this library (keeps existing index, re-processes all items)'
				: 'Force index this library (bypasses local cache, re-checks all items with backend)';
		}
	},

	/**
	 * Show a live progress text inside a library's list row.
	 * Pass null to restore the normal metadata display.
	 * @param {string} libraryId
	 * @param {string|null} progressText
	 */
	updateLibraryProgressText(libraryId, progressText) {
		const metaSpan = document.getElementById(`meta-${libraryId}`);
		const statusIcon = document.getElementById(`status-icon-${libraryId}`);
		if (!metaSpan) return;
		if (progressText === null) {
			// Restore normal metadata display
			this.updateLibraryStatusIcon(libraryId, this.libraryMetadata.get(libraryId) ?? null);
			return;
		}
		metaSpan.style.display = 'inline';
		metaSpan.textContent = progressText;
		metaSpan.style.fontStyle = 'italic';
		metaSpan.style.color = '#0066cc';
		if (statusIcon) {
			statusIcon.textContent = '\u23F3'; // hourglass
			statusIcon.style.color = '#0066cc';
		}
	},

	/**
	 * Get library name by ID.
	 * @param {string} libraryId - Library ID
	 * @returns {string} Library name or ID if not found
	 */
	getLibraryName(libraryId) {
		if (!this.plugin) return libraryId;

		const libraries = this.plugin.getLibraries();
		const library = libraries.find(lib => lib.id === libraryId);
		return library ? library.name : libraryId;
	},

	/**
	 * Re-index a library after user confirmation.
	 * Keeps the existing vector store index; resets the unavailable-item count and
	 * runs a full indexing pass so every item (including previously skipped ones) is
	 * retried.  Any items that still can't be indexed are recorded as unavailable.
	 * @param {string} libraryId
	 * @param {string} [libraryName]
	 * @returns {Promise<void>}
	 */
	async reindexLibrary(libraryId, libraryName = '') {
		if (!this.plugin) return;
		if (this.isOperationInProgress) {
			this.showStatus('An operation is already in progress. Please wait or cancel it first.', 'error');
			return;
		}
		const name = libraryName || this.getLibraryName(libraryId);
		const confirmed = window.confirm(
			`Re-index "${name}"?\n\nThis will re-process all items and update the index. The existing index is kept — nothing will be deleted.`
		);
		if (!confirmed) return;

		// Reset the unavailable count so the fresh run starts clean.
		// Keep existing metadata so the status row shows the previous state during indexing
		// instead of flashing "not indexed" when updateLibraryProgressText restores display.
		this.libraryUnavailableCount.set(libraryId, 0);
		// @ts-ignore - Zotero.Prefs is available in Zotero plugin context
		Zotero.Prefs.set(`extensions.zotero-rag.unavailableItems.${libraryId}`, 0, true);

		this.setSubmitEnabled(false);
		this.setCancelMode('abort');
		this.showProgress('Re-indexing...', `Starting re-index of "${name}"...`);

		try {
			await this.checkAndMonitorIndexing([libraryId], 'reindex');

			if (!this.isOperationInProgress) return;

			this.updateProgress(100, 'Re-indexing complete', `"${name}" has been re-indexed.`);

			// Metadata was already refreshed inside checkAndMonitorIndexing.
			// The noFile-based unavailable count was already persisted there — no phantom-gap override needed.
			setTimeout(() => this.hideProgress(), 1500);
		} catch (error) {
			if (!this.isOperationInProgress) return;
			const errorMessage = error instanceof Error ? error.message : String(error);
			this.showStatus(`Error re-indexing "${name}": ${errorMessage}`, 'error');
		} finally {
			this.setCancelMode('close');
			this.setSubmitEnabled(true);
		}
	},

	/**
	 * Submit the query (or trigger indexing when all selected libraries are unindexed).
	 * @returns {Promise<void>}
	 */
	async submit() {
		if (!this.plugin) return;

		if (this.selectedLibraries.size === 0) {
			this.showStatus('Please select at least one library.', 'error');
			return;
		}

		// Index-only mode: all selected libraries have never been indexed
		const indexOnly = this.isIndexOnlyMode();
		if (indexOnly) {
			await this.submitIndexOnly();
			return;
		}

		const questionInput = /** @type {HTMLTextAreaElement|null} */ (
			document.getElementById('question-input')
		);
		if (!questionInput) return;

		const question = questionInput.value.trim();

		// Get indexing mode from force reindex checkbox (dev mode only)
		const forceReindexCheckbox = /** @type {HTMLInputElement|null} */ (
			document.getElementById('force-full-reindex')
		);
		const indexingMode = (forceReindexCheckbox && forceReindexCheckbox.checked) ? 'full' : 'auto';

		// Get similarity threshold
		const similaritySlider = /** @type {HTMLInputElement|null} */ (
			document.getElementById('similarity-threshold')
		);
		const minScore = similaritySlider ? parseFloat(similaritySlider.value) : 0.3;

		// Get sources-to-consider count (top_k)
		const sourcesSlider = /** @type {HTMLInputElement|null} */ (
			document.getElementById('sources-count')
		);
		const topK = sourcesSlider ? parseInt(sourcesSlider.value, 10) : 10;

		const llmModel = await this.currentLlmModel();

		// Get disable-routing checkbox and persist it
		const disableRoutingCheckbox = /** @type {HTMLInputElement|null} */ (document.getElementById('disable-routing'));
		const enableRouting = disableRoutingCheckbox ? !disableRoutingCheckbox.checked : true;
		try {
			// @ts-ignore - Zotero.Prefs is available in Zotero plugin context
			Zotero.Prefs.set('extensions.zotero-rag.disableRouting', !enableRouting, true);
		} catch (_) {}

		// Get disable-reranking checkbox and persist it (only while the preset re-ranks)
		const disableRerankingCheckbox = /** @type {HTMLInputElement|null} */ (document.getElementById('disable-reranking'));
		if (disableRerankingCheckbox && this.rerankInfo && this.rerankPrefEnabled()) {
			try {
				// @ts-ignore - Zotero.Prefs is available in Zotero plugin context
				Zotero.Prefs.set('extensions.zotero-rag.disableReranking', disableRerankingCheckbox.checked, true);
			} catch (_) {}
		}
		const enableReranking = this.rerankEnabledForQuery(disableRerankingCheckbox ? disableRerankingCheckbox.checked : false);

		// Get include-trace checkbox and persist it
		const includeTraceCheckbox = /** @type {HTMLInputElement|null} */ (document.getElementById('include-trace'));
		const includeTrace = includeTraceCheckbox ? includeTraceCheckbox.checked : false;
		try {
			// @ts-ignore - Zotero.Prefs is available in Zotero plugin context
			Zotero.Prefs.set('extensions.zotero-rag.includeTrace', includeTrace, true);
		} catch (_) {}

		// Validate input
		if (!question) {
			// @ts-ignore - Services is a Zotero/Firefox global
			Services.prompt.alert(window, 'Zotero RAG', 'Please enter a question.');
			return;
		}

		// Clear previous status messages
		this.clearStatusMessages();

		// Disable submit button and cancel button during operation
		this.setSubmitEnabled(false);
		this.setCancelMode('abort');
		// Collapse advanced options so the progress widget is visible
		const advancedDetails = /** @type {HTMLDetailsElement|null} */ (document.querySelector('.advanced-options'));
		if (advancedDetails) advancedDetails.open = false;
		this.showProgress('Processing request...', 'Submitting query...');
		this.hideStandinOffer();

		/** @type {QueryOptions} */
		const queryOptions = { minScore, topK, llmModel, enableRouting, enableReranking, includeTrace };

		try {
			const libraryIds = Array.from(this.selectedLibraries);

			// Skip attachment scan when all selected libraries are already fully indexed
			// and the user hasn't forced a full re-index.  Uses the same version-aware
			// logic as isIndexOnlyMode(): a library whose syncedVersion matches the current
			// Zotero library version is considered up-to-date even if the backend item
			// count doesn't perfectly match (permanent counting drift is acceptable).
			const allFullyIndexed = indexingMode !== 'full' && !this.isIndexOnlyMode();

			if (!allFullyIndexed) {
				// Warn user about missing attachments before committing to indexing
				if (!this.checkMissingFilesBeforeIndexing(libraryIds)) {
					this.setSubmitEnabled(true);
					this.setCancelMode('close');
					this.hideProgress();
					return;
				}
				await this.checkAndMonitorIndexing(libraryIds, indexingMode);
			}

			// If cancelled mid-indexing, bail — abortOperation() already cleaned up.
			if (!this.isOperationInProgress) return;

			await this.answerQuestion(question, libraryIds, queryOptions);
		} catch (error) {
			// If cancelled, abortOperation() already cleaned up the UI — don't double-apply.
			if (!this.isOperationInProgress) return;
			await this.handleQueryError(error, question, Array.from(this.selectedLibraries), queryOptions);
		}
	},

	/**
	 * Run the first question of a conversation and switch to the result view.
	 * @param {string} question
	 * @param {Array<string>} libraryIds
	 * @param {QueryOptions} options
	 * @returns {Promise<void>}
	 */
	async answerQuestion(question, libraryIds, options) {
		this.updateProgress(0, 'Processing query', 'Sending query to backend...');
		const result = await this.runQuery(question, libraryIds, options,
			(pct, label, message) => this.updateProgress(pct, label, message));

		this.libraryIds = libraryIds;
		this.turns = [{ question, result }];
		// includeTrace deliberately excluded: a debug trace is only ever read from
		// this.turns[0].result.trace (see updateExportButtonVisibility()/exportDebugInfo()),
		// so forwarding it on every follow-up would just waste backend computation.
		const { includeTrace: _trace, ...followUpOptions } = options;
		this.queryOptions = followUpOptions;

		this.updateProgress(100, 'Complete', 'Rendering result...');
		this.switchToResultState();
		this.renderResultContent();
		this.updateExportButtonVisibility();
	},

	/**
	 * Show why the first question failed and reset the buttons. A used-up quota offers
	 * stand-in presets instead of the plain error.
	 * @param {unknown} error
	 * @param {string} question
	 * @param {Array<string>} libraryIds
	 * @param {QueryOptions} options
	 * @returns {Promise<void>}
	 */
	async handleQueryError(error, question, libraryIds, options) {
		const quota = this.quotaDetailOf(error);
		if (quota && Array.isArray(quota.standins) && quota.standins.length) {
			this.showStandinOffer(quota, question, libraryIds, options);
			this.setSubmitEnabled(true);
			this.setCancelMode('close');
			this.hideProgress();
			return;
		}

		const errorMessage = error instanceof Error ? error.message : String(error);
		this.showStatus(`Error: ${errorMessage}`, 'error');

		// If the backend reports that a library has no indexed data, the vector
		// store is out of sync (e.g. indexing ran but extracted 0 chunks).
		// Clear the stale metadata so the UI reverts to "Index" mode.
		if (errorMessage.includes('None of the specified libraries have been indexed')) {
			this.showStatus('Index data is missing or corrupt — clearing cached index state...', 'error');
			await this.clearLibraryIndexState(libraryIds);
		}
		this.setSubmitEnabled(true);
		this.setCancelMode('close');
		this.hideProgress();
	},

	/**
	 * Send a question again from the input view (after a stand-in was chosen).
	 * @param {string} question
	 * @param {Array<string>} libraryIds
	 * @param {QueryOptions} options
	 * @returns {Promise<void>}
	 */
	async sendQuestion(question, libraryIds, options) {
		this.clearStatusMessages();
		this.setSubmitEnabled(false);
		this.setCancelMode('abort');
		this.showProgress('Processing request...', 'Submitting query...');
		try {
			await this.answerQuestion(question, libraryIds, options);
		} catch (error) {
			if (!this.isOperationInProgress) return;
			await this.handleQueryError(error, question, libraryIds, options);
		}
	},

	/**
	 * Clear index state for a list of libraries in the vector store and refresh
	 * the UI so they show as unindexed.
	 * @param {string[]} libraryIds
	 * @returns {Promise<void>}
	 */
	async clearLibraryIndexState(libraryIds) {
		if (!this.plugin) return;
		const { backendURL } = this.plugin;

		for (const id of libraryIds) {
			try {
				const url = `${backendURL}/api/libraries/${encodeURIComponent(id)}/index`;
				const resp = await fetch(url, {
					method: 'DELETE',
					headers: this.plugin.getAuthHeaders(),
				});
				await resp.text();
			} catch (e) {
				this.plugin.log(`clearLibraryIndexState: DELETE threw: ${e}`);
			}
			// Remove from local cache so fetchAndUpdateLibraryMetadata re-fetches
			this.libraryMetadata.delete(id);
			await this.fetchAndUpdateLibraryMetadata(id);
		}
	},

	/**
	 * Check if any of the given libraries have missing attachment files and, if so,
	 * warn the user and offer to open the Fix Unavailable Attachments tool.
	 * Returns true to proceed with indexing, false to abort.
	 * @param {string[]} libraryIds
	 * @returns {boolean}
	 */
	checkMissingFilesBeforeIndexing(libraryIds) {
		const totalMissing = libraryIds.reduce(
			(sum, id) => sum + (this.libraryMissingFilesCount.get(id) || 0),
			0
		);
		if (totalMissing === 0) return true;

		const msg =
			`${totalMissing} attachment file${totalMissing === 1 ? ' is' : 's are'} unavailable in the selected ` +
			`${libraryIds.length === 1 ? 'library' : 'libraries'}.\n\n` +
			`Indexing will skip these files. It is recommended to fix the missing attachments first.\n\n` +
			`Open the "Fix Unavailable Attachments" tool now?`;

		// @ts-ignore - Services is a Zotero/Firefox global
		const result = Services.prompt.confirmEx(
			/** @type {any} */ (window),
			'Missing Attachments Detected',
			msg,
			// Buttons: 0=Open Fix Tool, 1=Index Anyway, 2=Cancel
			(Services.prompt.BUTTON_POS_0 * Services.prompt.BUTTON_TITLE_IS_STRING) +
			(Services.prompt.BUTTON_POS_1 * Services.prompt.BUTTON_TITLE_IS_STRING) +
			(Services.prompt.BUTTON_POS_2 * Services.prompt.BUTTON_TITLE_IS_STRING),
			'Open Fix Tool',
			'Index Anyway',
			'Cancel',
			null,
			/** @type {any} */ ({ value: false })
		);

		if (result === 0) {
			// Open Fix Unavailable Attachments dialog; abort indexing so user can fix first
			const mainWin = Services.wm.getMostRecentWindow('navigator:browser');
			if (this.plugin && mainWin) {
				this.plugin.openFixUnavailableDialog(/** @type {any} */ (mainWin));
			}
			return false;
		}
		if (result === 2) {
			return false; // User cancelled
		}
		return true; // result === 1: Index Anyway
	},

	/**
	 * Fetch `GET /api/autoindex/status`. Resolves null on any network/HTTP/parse
	 * error so callers can fail open.
	 * @returns {Promise<{enabled?: boolean, running?: boolean, keys_registered?: number, scheduler?: {active?: boolean}}|null>}
	 */
	async fetchAutoindexStatus() {
		try {
			if (!this.plugin || !this.plugin.backendURL) return null;
			const response = await fetch(`${this.plugin.backendURL}/api/autoindex/status`, {
				headers: this.plugin.getAuthHeaders(),
			});
			if (!response.ok) return null;
			return await response.json();
		} catch (e) {
			return null;
		}
	},

	/**
	 * Check whether a server-side auto-indexing run is currently active.
	 * Fails open (returns false) on any network/parse error — a backend
	 * hiccup should not block the user's own client-side indexing.
	 * @returns {Promise<boolean>}
	 */
	async isServerIndexingRunning() {
		const data = await this.fetchAutoindexStatus();
		return !!data && data.running === true;
	},

	/**
	 * Show the footer "Indexing status" button iff server-side auto-indexing is
	 * configured: enabled and (scheduler active or keys registered). Hidden on
	 * any fetch error or when no backend URL is set.
	 * @returns {Promise<void>}
	 */
	async refreshAutoindexButton() {
		const button = document.getElementById('autoindex-status-button');
		if (!button) return;
		const data = await this.fetchAutoindexStatus();
		const visible = !!data && data.enabled === true
			&& ((data.scheduler && data.scheduler.active === true) || (data.keys_registered || 0) > 0);
		button.style.display = visible ? '' : 'none';
	},

	/**
	 * Index-only submit: triggered when at least one selected library is unindexed.
	 * Indexes all unindexed/partial libraries, then refreshes metadata and switches to Submit mode.
	 * @returns {Promise<void>}
	 */
	async submitIndexOnly() {
		if (!this.plugin) return;

		if (this.plugin.backendURL && await this.isServerIndexingRunning()) {
			this.plugin.openAutoindexStatusDialog(window);
			return;
		}

		// Only index libraries that actually need it (unindexed or partially indexed)
		const libraryIds = Array.from(this.selectedLibraries).filter(id => {
			if (!this.libraryMetadata.has(id)) return false;
			const metadata = this.libraryMetadata.get(id);
			if (metadata == null) return true;
			const effectiveTotal = this.getEffectiveTotal(id, metadata);
			if (effectiveTotal !== undefined) return metadata.total_items_indexed < effectiveTotal;
			return metadata.total_items_indexed === 0;
		});

		// Warn user about missing attachments before committing to indexing
		if (!this.checkMissingFilesBeforeIndexing(libraryIds)) return;

		this.clearStatusMessages();
		this.setSubmitEnabled(false);
		this.setCancelMode('abort');
		this.showProgress('Indexing...', 'Starting index...');

		try {
			await this.checkAndMonitorIndexing(libraryIds, 'auto');

			// If cancelled mid-indexing, checkAndMonitorIndexing already cleaned up the
			// local metadata state; abortOperation() already fixed the UI — bail out.
			if (!this.isOperationInProgress) return;

			this.updateProgress(100, 'Indexing complete', 'Libraries are ready to query.');

			// Metadata was already refreshed per-library inside checkAndMonitorIndexing.
			// The noFile-based unavailable count was already persisted there — no phantom-gap override needed.

			// updateSubmitButtonState() is called inside fetchAndUpdateLibraryMetadata,
			// so by now the button will read "Submit" and the question box is re-enabled.
			this.hideProgress();
			this.setCancelMode('close');
		} catch (error) {
			// If the error is due to cancellation, abortOperation() already cleaned up.
			if (!this.isOperationInProgress) return;
			const errorMessage = error instanceof Error ? error.message : String(error);
			this.showStatus(`Error: ${errorMessage}`, 'error');
			this.setCancelMode('close');
			this.hideProgress();
		}

		this.setSubmitEnabled(true);
	},

	/**
	 * Download missing attachments for items in a library.
	 * @param {string} libraryId - Library ID
	 * @param {string} libraryType - Library type ('user' or 'group')
	 * @param {string} [libraryName] - Human-readable library name for progress display
	 * @returns {Promise<void>}
	 */
	async downloadMissingAttachments(libraryId, libraryType, libraryName = '') {
		if (!this.plugin) return;

		const zoteroLibraryID = libraryType === 'group'
			? Zotero.Groups.get(parseInt(libraryId, 10))?.libraryID
			: parseInt(libraryId, 10);

		if (!zoteroLibraryID) {
			throw new Error(`Library ${libraryId} not found`);
		}

		// Check if sync storage is enabled for this library
		if (!Zotero.Sync.Storage.Local.getEnabledForLibrary(zoteroLibraryID)) {
			this.plugin.log(`Sync storage not enabled for library ${libraryId}, skipping attachment download`);
			return;
		}

		// Get all items in the library (excluding Trash — matches the backend, which
		// never indexes trashed items either).
		const search = new Zotero.Search();
		(/** @type {any} */ (search)).libraryID = zoteroLibraryID;
		search.addCondition('deleted', 'false');
		const itemIDs = await search.search();

		if (itemIDs.length === 0) {
			return;
		}

		const items = await Zotero.Items.getAsync(itemIDs);

		// Collect all attachments that need downloading.
		// Only include indexable MIME types stored in Zotero (not URL-only links).
		const INDEXABLE_TYPES = new Set([
			'application/pdf',
			'text/html',
			'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
			'application/epub+zip',
		]);
		// Zotero link modes that store a file (imported_file=0, imported_url=1)
		const STORED_LINK_MODES = new Set([0, 1]);

		/** @type {Array<ZoteroItem>} */
		const attachmentsToDownload = [];
		const failedKeys = await this._getFailedDownloadKeys();

		for (let item of items) {
			/** @type {Array<ZoteroItem>} */
			let attachments = [];
			if (item.isAttachment()) {
				attachments.push(item);
			} else if (item.isRegularItem()) {
				// @ts-ignore - loadDataType exists on Zotero items at runtime
				await item.loadDataType('childItems');
				attachments = Zotero.Items.get(item.getAttachments());
			} else {
				continue;
			}

			for (let attachment of attachments) {
				// Skip non-indexable types and URL-only attachments (no file to download)
				const mimeType = attachment.attachmentContentType || '';
				if (!INDEXABLE_TYPES.has(mimeType)) continue;
				if (!STORED_LINK_MODES.has(/** @type {any} */ (attachment).attachmentLinkMode)) continue;
				// Skip attachments that have permanently failed to download in a prior session
				if (failedKeys.has(attachment.key)) continue;

				const path = await attachment.getFilePathAsync();
				if (!path) {
					attachmentsToDownload.push(attachment);
				}
			}
		}

		if (attachmentsToDownload.length === 0) {
			this.plugin.log(`No missing attachments found for library ${libraryId}`);
			return;
		}

		this.plugin.log(`Found ${attachmentsToDownload.length} missing attachments for library ${libraryId}`);

		// Download attachments with progress updates
		let current = 0;
		const total = attachmentsToDownload.length;

		for (let attachment of attachmentsToDownload) {
			// Check if operation was cancelled
			if (!this.isOperationInProgress) {
				throw new Error('Download cancelled by user');
			}

			current++;
			const percentage = (current / total) * 100;
			const label = libraryName || libraryId;
			this.updateProgress(percentage, 'Downloading attachments', `${label}: ${current}/${total}`);
			this.updateLibraryProgressText(libraryId, `Downloading ${current}/${total}...`);

			try {
				await Zotero.Sync.Runner.downloadFile(attachment);
				// Cache the path right after download while the in-memory object is fresh.
				// getFilePathAsync() may return null later for stale item objects even
				// though the file is on disk.
				const downloadedPath = await attachment.getFilePathAsync();
				if (downloadedPath) {
					this.downloadedAttachmentPaths.set(attachment.key, downloadedPath);
				}
			} catch (error) {
				// Log error but continue with other attachments.
				// Persist the key so this attachment is never retried — the file is not
				// available on Zotero's sync server (e.g. linked file, never uploaded).
				const errorMessage = error instanceof Error ? error.message : String(error);
				this.plugin.log(`Error downloading attachment ${attachment.key}: ${errorMessage}`);
				await this._markDownloadFailed(attachment.key);
			}
		}

		this.plugin.log(`Completed downloading ${total} attachments for library ${libraryId}`);
		this.updateLibraryProgressText(libraryId, null); // restore normal display
	},

	/**
	 * Resolve a backend-format library ID (e.g. "u123" or a numeric group ID
	 * string) to the native Zotero integer libraryID needed by
	 * `Zotero.Search()`. Delegates to the plugin's own resolver, which
	 * correctly handles the "u{userId}" personal-library format.
	 * @param {string} libraryId
	 * @returns {number|null}
	 */
	resolveZoteroLibraryID(libraryId) {
		if (!this.plugin) return null;
		return this.plugin._resolveZoteroLibraryID(libraryId);
	},

	/**
	 * Convert the current turns into the `conversation_history` shape the
	 * backend expects (see backend/models/conversation.py's ChatTurn).
	 * @returns {Array<Object>}
	 */
	buildConversationHistory() {
		return this.turns.map(({ question, result }) => ({
			question,
			answer: result.status === 'needs_clarification' ? result.clarification_message : result.answer,
			agents_used: result.agents_used || [],
			source_refs: result.source_refs || [],
			query_plan: result.query_plan || null,
		}));
	},

	/**
	 * Submit a question to the backend, transparently handling the two-phase
	 * "needs_client_evidence" mentions protocol (gathers local full-text
	 * evidence and resubmits once, echoing back query_plan so the backend
	 * skips re-running the routing LLM call). Shared by submit() (the first
	 * turn) and submitFollowUp() (every later turn) so the protocol lives in
	 * one place.
	 * @param {string} question
	 * @param {Array<string>} libraryIds
	 * @param {QueryOptions} options
	 * @param {(percentage: number, label: string, message?: string) => void} [onProgress] - Optional UI progress callback for the mentions round trip
	 * @returns {Promise<QueryResult>}
	 */
	async runQuery(question, libraryIds, options, onProgress) {
		let result = await this.plugin.submitQuery(question, libraryIds, options);
		if (result.costs && result.costs.length) this.addSessionCosts(result.costs);

		if (result.status === 'needs_client_evidence') {
			if (onProgress) onProgress(25, 'Searching local library', 'Scanning full text for citations...');
			const zoteroLibraryIDs = /** @type {Array<number>} */ (
				libraryIds
					.map((/** @type {string} */ id) => this.resolveZoteroLibraryID(id))
					.filter((/** @type {number|null} */ id) => id !== null)
			);
			const evidence = await MentionSearch.findMentionEvidence(result.citation_targets, zoteroLibraryIDs);

			if (onProgress) onProgress(40, 'Resubmitting query', 'Sending citation evidence to backend...');
			result = await this.plugin.submitQuery(question, libraryIds, {
				...options,
				clientEvidence: evidence,
				queryPlan: result.query_plan,
			});
			if (result.costs && result.costs.length) this.addSessionCosts(result.costs);

			if (result.status === 'needs_client_evidence') {
				throw new Error('Backend requested citation evidence a second time — this should not happen.');
			}
		}

		return result;
	},

	/**
	 * Re-render the full conversation transcript from `this.turns` into
	 * `#result-content`. Called after the first submit and after every
	 * follow-up — simpler and more robust than incrementally appending DOM
	 * nodes, since the QueryResult objects (not their rendered HTML) are the
	 * source of truth.
	 *
	 * Citation hrefs use the zotero:// scheme, which Gecko's innerHTML
	 * fragment sanitizer silently strips (unlike http(s):// hrefs, which
	 * survive) — confirmed live in the dialog window. Workaround: rename
	 * href to a data-* attribute before assignment (survives the sanitizer
	 * since it isn't a recognized link attribute), then restore it via
	 * setAttribute afterward (which bypasses the sanitizer entirely).
	 * @returns {void}
	 */
	renderResultContent() {
		const container = document.getElementById('result-content');
		if (!container || !this.plugin) return;
		const libraryMap = this.plugin.buildLibraryMap(this.libraryIds);
		let html = this.turns
			.map(({ question, result }, turnIdx) => {
				// Tag citation anchors with their turn so a click can resolve the right
				// source snippet even in a multi-turn transcript (see highlightCitation).
				return this.plugin
					.formatTurnHTML(question, result, libraryMap)
					.replace(/<a href="(zotero:\/\/[^"]*)"/g, `<a data-turn="${turnIdx}" href="$1"`);
			})
			.join('<hr/>');
		html = html.replace(/href="(zotero:\/\/[^"]*)"/g, 'data-zotero-href="$1"');
		container.innerHTML = html;
		container.querySelectorAll('a[data-zotero-href]').forEach((/** @type {Element} */ a) => {
			const href = a.getAttribute('data-zotero-href');
			if (href) a.setAttribute('href', href);
			a.removeAttribute('data-zotero-href');
		});
		// Reveal newly-appended turns (e.g. a follow-up answer) — a full
		// innerHTML replace does not preserve/update scroll position on its own.
		container.scrollTop = container.scrollHeight;
	},

	/**
	 * Show the Export Debug Info button iff the very first turn's result
	 * carries a trace — only the original question's advanced options can
	 * request one; follow-ups never expose that control.
	 * @returns {void}
	 */
	updateExportButtonVisibility() {
		const exportButton = /** @type {HTMLElement|null} */ (document.getElementById('export-debug-button'));
		if (!exportButton) return;
		const hasTrace = !!(this.turns[0] && this.turns[0].result.trace);
		exportButton.style.display = hasTrace ? '' : 'none';
	},

	/**
	 * Hide the input-state form and reveal the result-state view. One-way per
	 * dialog session — the window only returns to a fresh input state by
	 * being closed and reopened (ZoteroRAG.openQueryDialog() always creates a
	 * new window/document when none is already open). Idempotent — a second
	 * call is a no-op, since the DOM toggle and listener attachment should
	 * only ever happen once per session.
	 * @returns {void}
	 */
	switchToResultState() {
		if (this._resultStateActive) return;
		this._resultStateActive = true;

		const inputContent = /** @type {HTMLElement|null} */ (document.getElementById('input-content'));
		const inputButtons = /** @type {HTMLElement|null} */ (document.getElementById('input-buttons'));
		const resultSection = document.getElementById('result-section');
		if (inputContent) inputContent.style.display = 'none';
		if (inputButtons) inputButtons.style.display = 'none';
		if (resultSection) resultSection.classList.add('visible');

		// zotero:// links are a real registered Gecko protocol handler (not
		// specific to the note editor), but this is a privileged dialog window
		// rather than the note editor's own document — handle the click
		// explicitly rather than relying on default navigation.
		const resultContent = document.getElementById('result-content');
		if (resultContent) {
			resultContent.addEventListener('click', (/** @type {MouseEvent} */ event) => {
				const target = /** @type {HTMLElement} */ (event.target);
				const anchor = /** @type {HTMLAnchorElement|null} */ (
					target.closest ? target.closest('a[href^="zotero://"]') : null
				);
				if (!anchor) return;
				event.preventDefault();
				this.openZoteroLink(anchor.href);
				// Jump-and-highlight: the PDF opens at the cited page, then the cited
				// passage is highlighted in that reader. Fire-and-forget — a failure
				// here must never break navigation.
				this.highlightCitation(anchor);
			});
		}
	},

	/**
	 * Open a zotero://select/... or zotero://open-pdf/... URI in-process.
	 *
	 * Deliberately NOT Zotero.launchURL() — for a non-http(s) scheme that
	 * unconditionally hands the URI to the OS's external-protocol-handler
	 * service (nsIExternalProtocolService), asking the OS to find and
	 * relaunch a registered "zotero:" handler. Since Zotero is already the
	 * process running this very code, that round-trip is circular: it pops a
	 * native "Allow this site to open the zotero link with Zotero?"
	 * confirmation, and "Open Link" is a no-op because the OS handoff isn't
	 * reliably wired up (especially for a scaffold-launched dev build).
	 *
	 * Instead this mirrors ZoteroPane.loadURI()'s own in-process dispatch:
	 * fetch the already-registered "zotero" protocol handler and invoke its
	 * extension directly (select/open-pdf are both `noContent` extensions,
	 * so this never triggers content navigation).
	 * @param {string} href - A zotero:// URI
	 * @returns {void}
	 */
	openZoteroLink(href) {
		try {
			// @ts-ignore - Services/Zotero are globals in this context
			const nsIURI = Services.io.newURI(href, null, null);
			// @ts-ignore
			const handler = Services.io.getProtocolHandler('zotero').wrappedJSObject;
			const extension = handler.getExtension(nsIURI);
			if (extension && extension.noContent) {
				extension.doAction(nsIURI);
			} else {
				// @ts-ignore - Zotero is a global in this context
				Zotero.launchURL(href);
			}
		} catch (error) {
			// @ts-ignore - Zotero is a global in this context
			Zotero.logError(error);
		}
	},

	/**
	 * Highlight the passage behind a clicked citation inside the PDF reader.
	 *
	 * The jump alone (zotero://open-pdf?...?page=N) lands on the right page but
	 * leaves the reader to the user. This paints a transient highlight on the
	 * passage so the eye lands on it directly.
	 *
	 * Transient by design: nothing is written to Zotero. Each click replaces the
	 * previous highlight, and each reader keeps its own last highlight, so a PDF
	 * you go back to still shows where you last clicked in it.
	 *
	 * The text highlighted is the source's `snippet` (the representative chunk
	 * text, always English) rather than the answer text: the answer may be in
	 * another language, so it cannot be matched against the PDF.
	 * @param {HTMLAnchorElement} anchor - The clicked citation anchor
	 * @returns {Promise<void>}
	 */
	async highlightCitation(anchor) {
		try {
			// @ts-ignore - Zotero is a global in this context
			if (!Zotero.Reader) {
				this.highlightLog('Zotero.Reader unavailable');
				return;
			}
			const turnRaw = parseInt(anchor.getAttribute('data-turn') || '', 10);
			const sourceRaw = parseInt(anchor.getAttribute('data-source') || '', 10);
			const turn = Number.isNaN(turnRaw) ? this.turns[this.turns.length - 1] : this.turns[turnRaw];
			const sources = (turn && turn.result && turn.result.sources) || [];
			let source = Number.isNaN(sourceRaw) ? null : sources[sourceRaw - 1];
			if (!source) {
				// data-source can be stripped by the dialog's HTML sanitizer on some
				// versions. Fall back to the tooltip (the source's text_anchor), then
				// to "the only source on this page".
				const title = anchor.getAttribute('title') || '';
				if (title) {
					source = sources.find((s) => s && s.text_anchor === title) || null;
				}
				if (!source) {
					const pageMatch = /[?&]page=(\d+)/.exec(anchor.getAttribute('href') || '');
					const samePage = sources.filter((s) => s && pageMatch
						&& String(s.page_number) === pageMatch[1]);
					if (samePage.length === 1) source = samePage[0];
				}
			}
			if (!source) {
				this.highlightLog(`no source for anchor (data-source=${anchor.getAttribute('data-source')}, turns=${this.turns.length})`);
				return;
			}
			const snippet = source.snippet;
			if (!snippet) {
				this.highlightLog('source has no snippet (backend not patched?)');
				return;
			}
			// The anchor's own page is authoritative: `[S1:2]` carries it, while the
			// backend's page_number is sometimes the string "None".
			const pageMatch = /[?&]page=(\d+)/.exec(anchor.getAttribute('href') || '');
			const page = pageMatch ? parseInt(pageMatch[1], 10) : null;

			const reader = await this.waitForActiveReader();
			if (!reader) {
				this.highlightLog('reader tab not found within 3s');
				return;
			}
			const lead = this.citationLeadText(anchor);
			await this.applyReaderHighlight(reader, snippet, page, lead);
		} catch (error) {
			// @ts-ignore - Zotero is a global in this context
			Zotero.logError(error);
		}
	},

	/**
	 * The text the answer put immediately before a citation. Models quote the source
	 * right before linking it ("…states: “…” (Seim et al., 2024, p. 2)"), so the last
	 * quoted span there is the sentence the user clicked on.
	 * @param {HTMLAnchorElement} anchor - Clicked citation link
	 * @returns {string} The quoted sentence, or '' when the anchor has none
	 */
	citationLeadText(anchor) {
		try {
			const parent = anchor.parentNode;
			if (!parent || !anchor.ownerDocument) return '';
			const range = anchor.ownerDocument.createRange();
			range.setStartBefore(parent.firstChild || anchor);
			range.setEndBefore(anchor);
			const before = range.toString().replace(/\s+/g, ' ').trim();
			const quotes = [...before.matchAll(/[\u201c"]([^\u201d"]{40,600})[\u201d"]/g)];
			if (quotes.length) return quotes[quotes.length - 1][1].trim();
			const sentences = before.split(/(?<=[.!?])\s+/);
			const last = (sentences[sentences.length - 1] || '').trim();
			return last.split(' ').length >= 8 ? last : '';
		} catch (error) {
			return '';
		}
	},

	/**
	 * Wait for the reader tab opened by the just-dispatched zotero:// URI.
	 * @returns {Promise<any|null>} The reader instance, or null after ~3s
	 */
	async waitForActiveReader() {
		// @ts-ignore - Zotero is a global in this context
		const mainWin = Zotero.getMainWindow();
		for (let i = 0; i < 30; i++) {
			const tabID = mainWin && mainWin.Zotero_Tabs && mainWin.Zotero_Tabs.selectedID;
			// @ts-ignore - Zotero is a global in this context
			const reader = tabID ? Zotero.Reader.getByTabID(tabID) : null;
			if (reader) {
				if (reader._initPromise) await reader._initPromise;
				return reader;
			}
			await new Promise((resolve) => setTimeout(resolve, 100));
		}
		return null;
	},

	/**
	 * Drive pdf.js's own find controller with the snippet, longest match first.
	 * The controller already handles whitespace, hyphenated line breaks and
	 * diacritics, and its highlight is transient — exactly what is wanted here.
	 * @param {any} reader - Zotero reader instance
	 * @param {string} snippet - Passage text from the backend
	 * @returns {Promise<boolean>} Whether any match was highlighted
	 */
	/**
	 * The window of a Zotero reader tab, however it is exposed.
	 * @param {any} reader - Zotero reader instance
	 * @returns {any} The reader's window, or null
	 */
	/**
	 * Strip Xray wrappers: `PDFViewerApplication` is an expando on a content
	 * window, and expandos are invisible through Xrays.
	 * @param {any} win - A window
	 * @returns {any} The unwrapped window, or null
	 */
	unwrapWindow(win) {
		if (!win) return null;
		try {
			return win.wrappedJSObject || win;
		} catch (error) {
			return win;
		}
	},

	/**
	 * The window that actually hosts pdf.js. Zotero renders the viewer inside a
	 * nested iframe of `reader.html` (`pdf/web/viewer.html`), so `reader._iframeWindow`
	 * is the reader shell — searching it finds no pages. Try the known internals
	 * first, then discover the nested frame.
	 * @param {any} reader - Zotero reader instance
	 * @returns {any} The viewer window, or null
	 */
	readerWindow(reader) {
		if (!reader) return null;
		const primary = reader._internalReader && reader._internalReader._primaryView;
		const candidates = [primary && primary._iframeWindow, reader._iframeWindow]
			.map((win) => this.unwrapWindow(win))
			.filter(Boolean);
		for (const win of candidates) {
			if (win.PDFViewerApplication && win.document
				&& win.document.querySelector('.page[data-page-number]')) {
				return win;
			}
		}
		for (const win of candidates) {
			if (!win.document || !win.document.querySelectorAll) continue;
			for (const frame of win.document.querySelectorAll('iframe')) {
				const inner = this.unwrapWindow(frame.contentWindow);
				if (inner && inner.PDFViewerApplication) return inner;
			}
		}
		return null;
	},

	/**
	 * Debug trace for the highlight path; visible in Help > Debug Output Logging.
	 * @param {string} message
	 * @returns {void}
	 */
	highlightLog(message) {
		if (this.plugin && this.plugin.log) this.plugin.log(`[highlight] ${message}`);
		// @ts-ignore - Zotero is a global in this context
		if (typeof Zotero !== 'undefined' && Zotero.debug) Zotero.debug(`[zotero-rag highlight] ${message}`);
	},

	/**
	 * Reduce text to what actually distinguishes it inside a PDF: lowercase letters
	 * and digits. Whitespace, punctuation and hyphens are dropped because the same
	 * passage is spelled differently by the extractor and by the viewer
	 * ("alterna-tive" vs "alternative", "RNA s" vs "RNAs"). Accents are folded so
	 * both sides agree.
	 * @param {string} text - Any text
	 * @returns {string} Normalized text
	 */
	normalizeForMatch(text) {
		let out = '';
		for (const ch of String(text || '')) {
			const folded = ch.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
			for (const c of folded) {
				if (/[a-z0-9]/.test(c)) out += c;
			}
		}
		return out;
	},

	/**
	 * Normalize a list of strings while remembering where every kept character came
	 * from, so a match can be turned back into a DOM position.
	 * @param {string[]} texts - One entry per text node, in document order
	 * @returns {{haystack: string, map: Array<[number, number]>}} Normalized text and
	 *   `map[i] = [index into texts, character offset in that text]`
	 */
	buildNormalizedIndex(texts) {
		let haystack = '';
		const map = [];
		texts.forEach((text, nodeIndex) => {
			const raw = String(text || '');
			for (let i = 0; i < raw.length; i++) {
				const folded = raw[i].normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
				for (const c of folded) {
					if (/[a-z0-9]/.test(c)) {
						haystack += c;
						map.push([nodeIndex, i]);
					}
				}
			}
		});
		return { haystack, map };
	},

	/**
	 * Candidate needles for a snippet, longest first: the whole passage, then its
	 * sentences, then shrinking word windows. The whole passage can miss when the
	 * viewer interleaves something the extractor did not (a running header, a folio),
	 * and the shorter probes still land on the same passage.
	 * @param {string} snippet - Passage text from the backend
	 * @returns {string[]} Normalized probes, longest first
	 */
	/**
	 * Candidate needles for one passage, most specific first: the sentence the answer
	 * quoted for this citation, then the passage's sentences (longest first), then a
	 * short word window. The whole passage is never a probe: it spans headings and
	 * figure captions, and matching it paints far more than the cited sentence.
	 * @param {string} snippet - Passage text from the backend
	 * @param {string} [lead] - Sentence the answer used to introduce the citation
	 * @returns {string[]} Normalized probes, most specific first
	 */
	matchProbes(snippet, lead = '') {
		const probes = [];
		const push = (text) => {
			const normalized = this.normalizeForMatch(text);
			if (normalized.length >= 40 && !probes.includes(normalized)) probes.push(normalized);
		};
		push(lead);
		const text = String(snippet || '').replace(/\s+/g, ' ').trim();
		text.split(/(?<=[.!?])\s+/)
			.filter((sentence) => sentence.split(' ').length >= 6)
			.sort((a, b) => b.length - a.length)
			.forEach(push);
		const words = text.split(' ');
		if (words.length > 30) push(words.slice(0, 30).join(' '));
		return probes;
	},

	/**
	 * Highlight the passage a citation points at: find the cited page, match the
	 * backend's snippet against that page's own text layer, and paint it. The
	 * highlight is a plain DOM span, so the next click removes it and nothing is
	 * ever written to the library.
	 * @param {any} reader - Zotero reader instance
	 * @param {string} snippet - Passage text from the backend
	 * @param {number|null} page - 1-based PDF page to try first
	 * @returns {Promise<boolean>} Whether something was highlighted
	 */
	async applyReaderHighlight(reader, snippet, page = null, lead = '') {
		const probes = this.matchProbes(snippet, lead);
		if (!probes.length) {
			this.highlightLog(`snippet too short to match (${String(snippet || '').length} chars)`);
			return false;
		}
		// The viewer iframe and the cited page both appear asynchronously.
		let win = null;
		let pageEl = null;
		for (let attempt = 0; attempt < 60; attempt++) {
			win = win || this.readerWindow(reader);
			pageEl = win && page ? win.document.querySelector(`.page[data-page-number="${page}"]`) : null;
			if (pageEl && pageEl.querySelector('.textLayer span')) break;
			await new Promise((resolve) => setTimeout(resolve, 150));
		}
		if (!win) {
			this.highlightLog('viewer window not found (pdf.js iframe missing?)');
			return false;
		}
		const doc = win.document;
		if (!pageEl) {
			this.highlightLog(`page ${page} not found among ${doc.querySelectorAll('.page[data-page-number]').length} pages`);
		}
		this.clearReaderHighlights(doc);
		const pages = [];
		if (pageEl) pages.push(pageEl);
		doc.querySelectorAll('.page[data-page-number]').forEach((el) => {
			if (el !== pageEl) pages.push(el);
		});
		for (const el of pages) {
			const range = this.findRangeInPage(el, probes);
			if (range) {
				this.wrapRange(range);
				this.highlightLog(`highlighted on page ${el.getAttribute('data-page-number')}`
					+ ` (${range.toString().replace(/\s+/g, ' ').trim().length} chars)`);
				return true;
			}
		}
		this.highlightLog(`no match in ${pages.length} page(s); first probe: ${probes[0].slice(0, 60)}`);
		return false;
	},

	/**
	 * Locate the first probe that occurs in one page's text layer.
	 * @param {Element} pageEl - A `.page` element of the viewer
	 * @param {string[]} probes - Normalized needles, longest first
	 * @returns {Range|null} Range covering the match
	 */
	findRangeInPage(pageEl, probes) {
		const doc = pageEl.ownerDocument;
		const walker = doc.createTreeWalker(pageEl, 4 /* NodeFilter.SHOW_TEXT */);
		const nodes = [];
		let node;
		while ((node = walker.nextNode())) {
			if (node.parentElement && node.parentElement.closest('.zr-citation-highlight')) continue;
			nodes.push(node);
		}
		if (!nodes.length) return null;
		const { haystack, map } = this.buildNormalizedIndex(nodes.map((n) => n.textContent));
		for (const probe of probes) {
			const at = haystack.indexOf(probe);
			if (at < 0) continue;
			const [startIndex, startOffset] = map[at];
			const [endIndex, endOffset] = map[at + probe.length - 1];
			const range = doc.createRange();
			range.setStart(nodes[startIndex], startOffset);
			range.setEnd(nodes[endIndex], endOffset + 1);
			return range;
		}
		return null;
	},

	/**
	 * Wrap the text nodes covered by a range in highlight spans.
	 * @param {Range} range - Range to paint
	 * @returns {void}
	 */
	wrapRange(range) {
		const doc = range.startContainer.ownerDocument;
		const startContainer = range.startContainer;
		const endContainer = range.endContainer;
		const nodes = [];
		if (startContainer === endContainer && startContainer.nodeType === 3) {
			nodes.push(startContainer);
		} else {
			const walker = doc.createTreeWalker(range.commonAncestorContainer, 4);
			let node;
			while ((node = walker.nextNode())) {
				try {
					if (range.intersectsNode(node)) nodes.push(node);
				} catch (error) {
					// Detached node; nothing to paint.
				}
			}
		}
		for (const node of nodes) {
			const start = node === startContainer ? range.startOffset : 0;
			const end = node === endContainer ? range.endOffset : node.textContent.length;
			if (end <= start) continue;
			const part = doc.createRange();
			part.setStart(node, start);
			part.setEnd(node, end);
			const span = doc.createElement('span');
			span.className = 'zr-citation-highlight';
			// position:static overrides the text layer's absolutely positioned spans;
			// pdf.js paints the glyphs transparently from the canvas, so only the
			// background of this span shows.
			// Solid saturated green with multiply: the glyphs live on the canvas
			// *behind* this span, so a plain opaque fill would hide them. Multiply
			// leaves black text black (black x green = black) and tints the white page.
			span.style.cssText = 'position:static;background:#5CB85C;mix-blend-mode:multiply;'
				+ 'border-radius:2px;box-shadow:0 0 0 1px rgba(27,94,32,0.5)';
			try {
				part.surroundContents(span);
			} catch (error) {
				// Range crossing an element boundary cannot be wrapped; leave that node.
			}
		}
	},

	/**
	 * Remove every highlight this plugin painted in a reader document.
	 * @param {Document} doc - The reader's document
	 * @returns {void}
	 */
	clearReaderHighlights(doc) {
		doc.querySelectorAll('.zr-citation-highlight').forEach((span) => {
			const parent = span.parentNode;
			while (span.firstChild) parent.insertBefore(span.firstChild, span);
			parent.removeChild(span);
			if (parent.normalize) parent.normalize();
		});
	},

	/**
	 * Submit a follow-up question in result state: run the query (reusing the
	 * two-phase mentions protocol via runQuery), append the turn, re-render,
	 * and — if a note has already been created via saveAsNote() — regenerate
	 * the note's content from the full turn history so the metadata footer
	 * stays trailing and its Agents list reflects every turn.
	 * @returns {Promise<void>}
	 */
	async submitFollowUp() {
		if (!this.plugin) return;
		const input = /** @type {HTMLTextAreaElement|null} */ (document.getElementById('followup-input'));
		if (!input) return;
		const question = input.value.trim();
		if (!question) return;
		this.clearStatusMessages();
		this.hideStandinOffer();

		const submitButton = /** @type {HTMLButtonElement|null} */ (document.getElementById('result-submit-button'));
		const loadingIndicator = document.getElementById('followup-loading');
		if (submitButton) submitButton.disabled = true;
		input.disabled = true;
		if (loadingIndicator) loadingIndicator.style.display = 'flex';

		try {
			const result = await this.runQuery(question, this.libraryIds, {
				...this.queryOptions,
				conversationHistory: this.buildConversationHistory(),
			});
			this.turns.push({ question, result });
			input.value = '';
			this.renderResultContent();

			if (this.noteID !== null) {
				const html = this.plugin.formatNoteHTML(this.turns, this.libraryIds);
				// @ts-ignore - Zotero is a global in this context
				const note = Zotero.Items.get(this.noteID);
				note.setNote(html);
				await note.saveTx();
			}
		} catch (error) {
			const quota = this.quotaDetailOf(error);
			if (quota && Array.isArray(quota.standins) && quota.standins.length) {
				this.showStandinOffer(quota, question, this.libraryIds, this.queryOptions, true);
			} else {
				this.showStatus(`Error: ${this.errorText(error)}`, 'error');
			}
		} finally {
			if (submitButton) submitButton.disabled = false;
			input.disabled = false;
			if (loadingIndicator) loadingIndicator.style.display = 'none';
		}
	},

	/**
	 * Create the Zotero note from every turn so far. First click only —
	 * subsequent follow-ups regenerate the note from the full turn history
	 * (see submitFollowUp()). Disables the button once done.
	 * @returns {Promise<void>}
	 */
	async saveAsNote() {
		if (!this.plugin || this.noteID !== null) return;
		this.clearStatusMessages();
		const saveButton = /** @type {HTMLButtonElement|null} */ (document.getElementById('save-note-button'));
		if (saveButton) saveButton.disabled = true;
		try {
			const note = await this.plugin.createResultNote(this.turns, this.libraryIds);
			this.noteID = note.id;
			if (saveButton) saveButton.textContent = 'Saved';
		} catch (error) {
			if (saveButton) saveButton.disabled = false;
			const msg = error instanceof Error ? error.message : String(error);
			this.showStatus(`Failed to save note: ${msg}`, 'error');
		}
	},

	/**
	 * Save the first turn's execution trace as formatted JSON via a native
	 * save-file dialog. Only meaningfully callable when the button is
	 * visible, which happens iff `this.turns[0].result.trace` is present
	 * (see updateExportButtonVisibility()).
	 * @returns {Promise<void>}
	 */
	async exportDebugInfo() {
		const trace = this.turns[0] && this.turns[0].result.trace;
		if (!trace) return;
		this.clearStatusMessages();

		try {
			// @ts-ignore - Cc/Ci are globals in this privileged context
			const fp = Cc['@mozilla.org/filepicker;1'].createInstance(Ci.nsIFilePicker);
			// @ts-ignore - window.browsingContext exists in this privileged Gecko window
			fp.init(window.browsingContext, 'Export Debug Info', Ci.nsIFilePicker.modeSave);
			fp.appendFilter('JSON files', '*.json');
			fp.defaultString = 'zotero-rag-debug-trace.json';

			const rv = await new Promise((resolve) => fp.open(resolve));
			if (rv !== Ci.nsIFilePicker.returnOK && rv !== Ci.nsIFilePicker.returnReplace) return;

			// @ts-ignore - IOUtils is a global in Firefox/Zotero
			await IOUtils.writeUTF8(fp.file.path, JSON.stringify(trace, null, 2));
		} catch (error) {
			const msg = error instanceof Error ? error.message : String(error);
			this.showStatus(`Failed to export debug info: ${msg}`, 'error');
		}
	},

	/**
	 * Check if libraries need indexing and monitor progress.
	 * @param {Array<string>} libraryIds - Library IDs to check
	 * @param {string} [mode='auto'] - Indexing mode: "auto" | "incremental" | "full" | "reindex"
	 * @returns {Promise<void>}
	 */
	async checkAndMonitorIndexing(libraryIds, mode = 'auto') {
		if (!this.plugin) return;

		const backendURL = this.plugin.backendURL;
		if (!backendURL) return;
		const plugin = this.plugin;

		// Register all libraries with the backend before indexing (skipped on localhost)
		if (!this.plugin.isLocalBackend()) {
			for (const libraryId of libraryIds) {
				const lib = this.plugin.getLibraries().find(l => l.id === libraryId);
				await this.plugin.registerLibrary(libraryId, lib ? lib.name : libraryId);
			}
		}

		/** @type {string[]} */
		const indexingErrors = [];

		for (let libraryId of libraryIds) {
			try {
				const libraries = this.plugin.getLibraries();
				const library = libraries.find(lib => lib.id === libraryId);
				const libraryName = library ? library.name : libraryId;
				const libraryType = library ? library.type : 'user';

				this.showStatus(`Indexing library ${libraryName}...`, 'info');

				// Fresh AbortController for this library so cancel kills in-flight requests
				this.abortController = new AbortController();
				const indexResult = await RemoteIndexer.indexLibrary({
					libraryId,
					libraryType,
					libraryName,
					backendURL,
					mode,
					userId: this.plugin.getCurrentZoteroUserId(),
					getAuthHeaders: (extra) => plugin.getAuthHeaders(extra),
					getIndexSnapshotsEnabled: () => plugin.getIndexSnapshotsEnabled(),
					log: (msg) => plugin.log(msg),
					onProgress: ({ percentage, message, current, total }) => {
						/** @type {Array<[(m: string) => boolean, string]>} */
						const PHASE_LABELS = [
							[m => m.startsWith('Scanning'),         'Scanning library'],
							[m => m.startsWith('Checking'),         'Checking indexing status'],
							[m => m.startsWith('Downloading'),      'Downloading'],
							[m => m.includes('(abstract)'),         'Indexing abstracts'],
							[m => m.startsWith('Updating metadata'),'Updating metadata'],
							[m => m.startsWith('Done'),             'Done'],
						];
						const phase = PHASE_LABELS.find(([test]) => test(message))?.[1] ?? 'Indexing documents';
						const label = total > 0 ? `${phase} (${current}/${total})` : phase;
						const detail = `${libraryName}: ${message}`;
						this.updateProgress(total === 0 ? null : percentage, label, detail);
						this.updateLibraryProgressText(
							libraryId,
							total > 0 ? `${current}/${total}` : null
						);
					},
					isCancelled: () => !this.isOperationInProgress,
					signal: this.abortController.signal,
					downloadedFilePaths: this.downloadedAttachmentPaths,
					downloadAttachment: async (zoteroItem) => {
						const key = zoteroItem.key;
						// Zotero.Sync.Runner.downloadFile only handles stored files (linkMode 0/1).
						// Linked files and URL attachments can't be fetched via sync.
						if (!zoteroItem.isStoredFileAttachment()) {
							return null;
						}
						if ((await this._getFailedDownloadKeys()).has(key)) {
							return null;
						}
						if (!Zotero.Sync.Storage.Local.getEnabledForLibrary(zoteroItem.libraryID)) {
							return null;
						}
						try {
							await Zotero.Sync.Runner.downloadFile(zoteroItem);
							const path = await zoteroItem.getFilePathAsync();
							if (path) this.downloadedAttachmentPaths.set(key, path);
							return path || null;
						} catch (error) {
							const msg = error instanceof Error ? error.message : String(error);
							plugin.log(`Error downloading attachment ${key}: ${msg}`);
							await this._markDownloadFailed(key);
							return null;
						}
					},
					onRateLimitUpdate: (meters) => {
						this.rateLimitMeters = meters;
						this.updateRateLimitDisplay();
					},
					onCostsIncurred: (costs) => this.addSessionCosts(costs),
				});
				this.abortController = null;
				this.updateLibraryProgressText(libraryId, null); // restore normal display

				// If the user cancelled while indexing was running, fetch the actual partial
				// state from the backend so the row shows "⚠ X/N items (incomplete)" rather
				// than "not indexed".  Backend data is kept intact for incremental resume.
				if (!this.isOperationInProgress) {
					this.libraryMetadata.delete(libraryId);
					await this.fetchAndUpdateLibraryMetadata(libraryId);
					return;
				}

				// Items that could not be indexed — used to lower effectiveTotal so the
				// library can be considered "complete" even when some items are unindexable.
				// Includes hard errors (e.g. context-length) so a reindex always yields a
				// submittable state regardless of unindexable content.
				const runUnindexable = indexResult.noFile
					+ (indexResult.skippedEmpty   || 0)
					+ (indexResult.skippedTimeout  || 0)
					+ (indexResult.parseErrors     || 0)
					+ (indexResult.errors          || 0);

				// missingFilesCount drives the "X unavailable" clickable link.  Errors are
				// excluded here because the Fix dialog has no entry for them — only items
				// stored in the fix JSON files (noFile, skipped-server, parse-error) appear.
				const runFixable = indexResult.noFile
					+ (indexResult.skippedEmpty   || 0)
					+ (indexResult.skippedTimeout  || 0)
					+ (indexResult.parseErrors     || 0);

				this.libraryMissingFilesCount.set(libraryId, runFixable);
				// @ts-ignore - Zotero.Prefs is available in Zotero plugin context
				Zotero.Prefs.set(`extensions.zotero-rag.missingFiles.${libraryId}`, runFixable, true);
				plugin.refreshUnavailableBadge();

				// unavailableCount drives effectiveTotal = totalIndexable - unavailableCount.
				// Accumulate across runs so previously-cached unindexable items (not re-submitted
				// in auto mode) are preserved.  For reindex runs, prevUnavail was reset to 0 at
				// the start of reindexLibrary(), so the result equals runUnindexable exactly.
				const prevUnavail = this.libraryUnavailableCount.get(libraryId) || 0;
				const newUnavail = prevUnavail + runUnindexable;
				if (newUnavail !== prevUnavail) {
					this.libraryUnavailableCount.set(libraryId, newUnavail);
					// @ts-ignore
					Zotero.Prefs.set(`extensions.zotero-rag.unavailableItems.${libraryId}`, newUnavail, true);
				}

				// Update rate limit display from headers returned by this indexing run
				if (indexResult.rateLimitMeters) {
					this.rateLimitMeters = indexResult.rateLimitMeters;
					this.updateRateLimitDisplay();
				}

				// Persist parse-error attachment keys so Fix Unavailable dialog can show them
				if (indexResult.parseErrorKeys && indexResult.parseErrorKeys.length > 0) {
					await this.plugin.storeParseErrorItems(libraryId, indexResult.parseErrorKeys);
					const n = indexResult.parseErrorKeys.length;
					const msg = `${n} attachment(s) in "${libraryName}" could not be parsed (binary data) — see Fix Unavailable`;
					this.plugin.log(`[RemoteIndexer] ${msg}`);
					this.showStatus(msg, 'error');
				}

				// Persist server-skipped attachments (no text / timeout) so Fix Unavailable can show them
				const skippedServerEntries = [
					...(indexResult.skippedEmptyKeys || []).map(key => ({ key, reason: /** @type {'skipped_empty'} */ ('skipped_empty') })),
					...(indexResult.skippedTimeoutKeys || []).map(key => ({ key, reason: /** @type {'skipped_timeout'} */ ('skipped_timeout') })),
				];
				if (skippedServerEntries.length > 0) {
					await this.plugin.storeSkippedServerItems(libraryId, skippedServerEntries);
				}
				if (indexResult.skippedEmpty > 0) {
					const msg = `${indexResult.skippedEmpty} attachment(s) in "${libraryName}" produced no text (unreadable PDF/HTML) — see Fix Unavailable`;
					this.plugin.log(`[RemoteIndexer] ${msg}`);
					this.showStatus(msg, 'info');
				}
				if (indexResult.skippedTimeout > 0) {
					const msg = `${indexResult.skippedTimeout} attachment(s) in "${libraryName}" timed out during text extraction — see Fix Unavailable`;
					this.plugin.log(`[RemoteIndexer] ${msg}`);
					this.showStatus(msg, 'info');
				}

				// Report missing-file count as informational — never fatal
				if (indexResult.noFile > 0) {
					const msg = `${indexResult.noFile} attachment(s) in ${libraryName} have no local file and were skipped`;
					this.plugin.log(`[RemoteIndexer] ${msg}`);
					this.showStatus(msg, 'info');
				}
				if (indexResult.errors > 0) {
					const detail = indexResult.firstError ? `: ${indexResult.firstError}` : '';
					const msg = `${indexResult.errors} attachment(s) failed to index in "${libraryName}"${detail}`;
					this.plugin.log(`[RemoteIndexer] ${msg}`);
					indexingErrors.push(msg);
				}

				// For reindex runs, reconcile the server-side item count before
				// refreshing the UI — the counter can be stale when items were already
				// indexed (all check-indexed results "up_to_date", 0 uploads).
				if (mode === 'reindex') {
					try {
						await fetch(`${backendURL}/api/libraries/${libraryId}/reconcile-count`, {
							method: 'POST',
							headers: plugin.getAuthHeaders(),
						});
					} catch (e) {
						plugin.log(`[Dialog] reconcile-count failed for ${libraryId}: ${e}`);
					}
				}

				// Record the current Zotero library version so future opens know the library
				// is fully synced — prevents "Index" mode from reappearing when the count
				// discrepancy is permanent (e.g. skipped/unindexable items).
				const currentLibVer = this._getZoteroLibraryVersion(libraryId);
				if (currentLibVer !== null) {
					this.librarySyncedVersion.set(libraryId, currentLibVer);
					// @ts-ignore
					Zotero.Prefs.set(`extensions.zotero-rag.syncedVersion.${libraryId}`, currentLibVer, true);
				}

				// Create an indexing report note in the library when there is something to report.
				const hasReport = indexResult.uploaded > 0
					|| indexResult.errors > 0
					|| (indexResult.parseErrors || 0) > 0
					|| indexResult.noFile > 0
					|| (indexResult.skippedEmpty || 0) > 0
					|| (indexResult.skippedTimeout || 0) > 0;
				if (hasReport) {
					try {
						await plugin.createIndexingReportNote(libraryId, libraryType, libraryName, indexResult);
					} catch (e) {
						plugin.log(`[dialog] Failed to create indexing report note: ${e instanceof Error ? e.message : e}`);
					}
				}

				// Refresh the library row from the backend so the label shows the accurate
				// timestamp and indexed count immediately after indexing finishes.
				this.libraryMetadata.delete(libraryId);
				await this.fetchAndUpdateLibraryMetadata(libraryId);

				// Refresh the local indexable count — abstract-only items may have been
				// discovered during this run that weren't counted at dialog open time.
				RemoteIndexer.countIndexableAttachments(libraryId, libraryType, await plugin.getIndexSnapshotsEnabled())
					.then(count => {
						this.libraryIndexableCount.set(libraryId, count);
						this.updateLibraryStatusIcon(libraryId, this.libraryMetadata.get(libraryId) ?? null);
						this.updateSubmitButtonState();
					})
					.catch(() => {});

			} catch (error) {
				const errorMessage = error instanceof Error ? error.message : String(error);
				this.plugin.log(`Error indexing library ${libraryId}: ${errorMessage}`);
				throw error;
			}
		}

		if (this.rateLimitAvailable) {
			this.fetchRateLimitMeters();
		}

		if (indexingErrors.length > 0) {
			throw new Error(indexingErrors.join('\n'));
		}
	},

	/**
	 * Monitor indexing progress via SSE.
	 * @param {string} libraryId - Library ID to monitor
	 * @returns {Promise<void>}
	 */
	/**
	 * Update progress bar with percentage and message.
	 * @param {number|null} percentage - Progress percentage (0-100), or null for indeterminate
	 * @param {string} label - Progress label
	 * @param {string|null} [message] - Optional detailed message
	 * @returns {void}
	 */
	updateProgress(percentage, label, message = null) {
		this.showProgress(label, message);
		const progressBar = /** @type {HTMLProgressElement|null} */ (
			document.getElementById('progress-bar')
		);
		if (progressBar) {
			if (percentage === null) {
				progressBar.removeAttribute('value'); // indeterminate
			} else {
				progressBar.value = percentage;
			}
		}
	},

	/**
	 * Show progress section with label and message.
	 * @param {string} label - Progress label
	 * @param {string|null} [message] - Optional detailed message
	 * @returns {void}
	 */
	showProgress(label, message = null) {
		const progressSection = document.getElementById('progress-section');
		const statusSection = document.getElementById('status-section');
		const labelElement = document.getElementById('progress-label');
		const messageElement = document.getElementById('progress-message');
		const spinnerElement = document.getElementById('progress-spinner');

		// Show progress, hide status
		if (progressSection) progressSection.style.display = '';
		if (statusSection) statusSection.style.display = 'none';

		if (labelElement) labelElement.textContent = label;
		if (messageElement) messageElement.textContent = message || '';
		if (spinnerElement) spinnerElement.style.display = message ? '' : 'none';
	},

	/**
	 * Hide progress section and reset to ready state.
	 * @returns {void}
	 */
	hideProgress() {
		const labelElement = document.getElementById('progress-label');
		const messageElement = document.getElementById('progress-message');
		const spinnerElement = document.getElementById('progress-spinner');
		const progressBar = /** @type {HTMLProgressElement|null} */ (
			document.getElementById('progress-bar')
		);

		// Reset to ready state
		if (labelElement) labelElement.textContent = 'Ready';
		if (messageElement) messageElement.textContent = '';
		if (spinnerElement) spinnerElement.style.display = 'none';
		if (progressBar) progressBar.value = 0;
	},

	/**
	 * Resolve the DOM ids of the currently-active status section/messages
	 * pair. Once switchToResultState() has run, #input-content (and the
	 * #status-section/#status-messages nested inside it) is hidden, so
	 * status from result-state actions (submitFollowUp, saveAsNote,
	 * exportDebugInfo) must be routed to the separate #result-status-section/
	 * #result-status-messages pair that lives inside #result-section instead.
	 * Shared by showStatus() and clearStatusMessages() so both route
	 * identically.
	 * @returns {{statusSectionId: string, statusMessagesId: string}}
	 */
	_getStatusElementIds() {
		const inResultState = !!this._resultStateActive;
		return {
			statusSectionId: inResultState ? 'result-status-section' : 'status-section',
			statusMessagesId: inResultState ? 'result-status-messages' : 'status-messages',
		};
	},

	/**
	 * Show status message.
	 * @param {string} message - Status message
	 * @param {'info'|'success'|'error'} [type] - Message type
	 * @returns {void}
	 */
	showStatus(message, type = 'info') {
		const inResultState = !!this._resultStateActive;
		const { statusSectionId, statusMessagesId } = this._getStatusElementIds();

		// Show status section (for errors), hide progress (input state only — the
		// result state has no progress widget to hide).
		if (type === 'error') {
			if (!inResultState) {
				const progressSection = document.getElementById('progress-section');
				if (progressSection) progressSection.style.display = 'none';
			}
			const statusSection = document.getElementById(statusSectionId);
			if (statusSection) statusSection.style.display = '';
		}

		const container = document.getElementById(statusMessagesId);
		if (!container) return;

		const messageDiv = document.createElement('div');

		messageDiv.className = `status-message ${type}`;
		messageDiv.textContent = message;

		container.appendChild(messageDiv);
		container.scrollTop = container.scrollHeight;
	},

	/**
	 * Clear all status messages from whichever status section/messages pair
	 * is currently active (see _getStatusElementIds()), so a stale error from
	 * a previous attempt never survives into a later, successful one.
	 * @returns {void}
	 */
	clearStatusMessages() {
		const inResultState = !!this._resultStateActive;
		const { statusSectionId, statusMessagesId } = this._getStatusElementIds();

		const container = document.getElementById(statusMessagesId);
		const statusSection = document.getElementById(statusSectionId);

		if (container) container.innerHTML = '';
		if (statusSection) statusSection.style.display = 'none';

		// The result state has no progress widget to reset.
		if (!inResultState) {
			const progressSection = document.getElementById('progress-section');
			if (progressSection) progressSection.style.display = '';
		}
	},

	/**
	 * Enable or disable the submit button.
	 * @param {boolean} enabled - Whether button should be enabled
	 * @returns {void}
	 */
	setSubmitEnabled(enabled) {
		const submitButton = /** @type {HTMLButtonElement|null} */ (
			document.getElementById('submit-button')
		);
		if (submitButton) {
			submitButton.disabled = !enabled || (enabled && this.applyEndpointBlock());
		}
	},

	/**
	 * Format timestamp as relative time.
	 * @param {Date} date - Date to format
	 * @returns {string} Relative time string
	 */
	/**
	 * Called by the plugin when a live scan finds a different unavailable count than the cached one.
	 * Updates the in-memory map, prefs, and re-renders the status icon for the affected library.
	 * @param {string} libraryId
	 * @param {number} count
	 */
	onUnavailableCountUpdated(libraryId, count) {
		// Live scan result: actual missing files. Used for fix-dialog link only.
		this.libraryMissingFilesCount.set(libraryId, count);
		// @ts-ignore
		Zotero.Prefs.set(`extensions.zotero-rag.missingFiles.${libraryId}`, count, true);
		this.updateLibraryStatusIcon(libraryId, this.libraryMetadata.get(libraryId) ?? null);
		// The toolbar badge in the main window reads the same pref; keep it in step.
		if (this.plugin && typeof this.plugin.refreshUnavailableBadge === 'function') {
			this.plugin.refreshUnavailableBadge();
		}
	},

	/** @param {Date} date */
	formatTimeAgo(date) {
		const seconds = Math.floor((new Date().getTime() - date.getTime()) / 1000);

		if (seconds < 60) return 'just now';
		if (seconds < 3600) return `${Math.floor(seconds / 60)} minutes ago`;
		if (seconds < 86400) return `${Math.floor(seconds / 3600)} hours ago`;
		return `${Math.floor(seconds / 86400)} days ago`;
	},

	/**
	 * Handle cancel button click.
	 * @returns {Promise<void>}
	 */
	async handleCancel() {
		if (this.isOperationInProgress) {
			// Abort operation in progress
			await this.abortOperation();
		} else {
			// Just close the dialog
			window.close();
		}
	},

	/**
	 * Abort the current operation.
	 * @returns {Promise<void>}
	 */
	async abortOperation() {
		if (!this.plugin) return;

		this.showStatus('Cancelling operation...', 'info');

		// Abort any ongoing fetch requests
		if (this.abortController) {
			this.abortController.abort();
			this.abortController = null;
		}

		// Reset UI state
		this.isOperationInProgress = false;
		this.setSubmitEnabled(true);
		this.setCancelMode('close');
		this.showStatus('Operation cancelled by user.', 'info');
		this.hideProgress();
	},

	/**
	 * Set cancel button mode.
	 * @param {'close'|'abort'} mode - Button mode
	 * @returns {void}
	 */
	setCancelMode(mode) {
		const cancelButton = /** @type {HTMLButtonElement|null} */ (
			document.getElementById('cancel-button')
		);
		if (!cancelButton) return;

		if (mode === 'abort') {
			cancelButton.textContent = 'Cancel';
			cancelButton.title = 'Cancel the current operation';
			this.isOperationInProgress = true;
			this.setLibrarySelectionEnabled(false);
		} else {
			cancelButton.textContent = 'Close';
			cancelButton.title = 'Close this dialog';
			this.isOperationInProgress = false;
			this.setLibrarySelectionEnabled(true);
		}
	},

	/**
	 * Enable or disable library checkboxes and the library list container.
	 * @param {boolean} enabled
	 * @returns {void}
	 */
	setLibrarySelectionEnabled(enabled) {
		const listContainer = document.getElementById('library-list');
		if (!listContainer) return;

		const labels = listContainer.querySelectorAll('label.library-checkbox');
		for (const labelNode of labels) {
			const label = /** @type {HTMLElement} */ (labelNode);
			const cb = /** @type {HTMLInputElement|null} */ (label.querySelector('input[type="checkbox"]'));
			if (cb) cb.disabled = !enabled;
			label.style.opacity = enabled ? '' : '0.6';
			label.style.pointerEvents = enabled ? '' : 'none';
		}
	}
};

// Initialize when DOM is ready
if (document.readyState === 'loading') {
	document.addEventListener('DOMContentLoaded', () => {
		ZoteroRAGDialog.init();
	});
} else {
	ZoteroRAGDialog.init();
}
