let vscode = require('vscode')
let { debounce, sleep, extract_required_literals, line_preview, plain_match_index, block_regex } = require('./util')
const { makeRe } = require('micromatch')
const { stat } = require('fs/promises')
const { log_debug, log_info, log_error, log_warn, set_verbose } = require('./log')
const { IndexerClient } = require('./indexer-client')
const { EXT_ID, word_split_regex } = require('./global')
const { find_files, find_indexed_paths, ripgrep_search_lines } = require('./find-files')
const { show_file_picker, show_recently_modified, mark_file_list_stale, prefetch_default_order } = require('./file-picker')
const { load_icon_mapping, icon_file_name } = require('./file-icons')
const { RecencyStore } = require('./recency')
const { readFileSync } = require('fs')

/** @typedef {import('./indexer').IndexDoc} IndexDoc */
/** @typedef {import('./indexer').FileMeta} FileMeta */
/** @typedef {{query:string, include?:string, exclude?:string, case_sensitive?:boolean, regex?:boolean, file_scope?:boolean}} SearchParams */

/** Scans the in-memory text of open editors the on-disk index can't cover — untitled buffers, files with
 * unsaved changes, and files opened from outside the workspace — so search results include them like the
 * built-in search. Returns results shaped like search_lines; each carries `uri` so the webview can reopen
 * untitled/out-of-workspace docs. */
function scan_open_documents(/** @type string */ query, /** @type {{regex:boolean, file_scope:boolean, case_sensitive:boolean, roots:string[], limit:number}} */ { regex, file_scope, case_sensitive, roots, limit }) {
	let q = query.trim()
	if (! q)
		return []
	let tokens = (case_sensitive ? q : q.toLowerCase()).split(/\s+/).filter(Boolean)
	let re = null
	if (regex)
		try {
			re = new RegExp(q, case_sensitive ? '' : 'i')
		} catch {
			return []
		}
	let block_re = ! regex && query.includes('\n') ? block_regex(query, case_sensitive) : null
	let in_workspace = (/** @type string */ p) => roots.some(r => p === r || p.startsWith(r + '/'))
	let results = []
	let total = 0
	for (let doc of vscode.workspace.textDocuments) {
		if (total >= limit)
			break
		let scheme = doc.uri.scheme
		if (scheme !== 'file' && scheme !== 'untitled')
			continue
		// The index already covers saved, in-workspace files; keep only what it can't see.
		if (scheme === 'file' && ! doc.isDirty && in_workspace(doc.uri.path))
			continue
		let lines = doc.getText().split(/\r?\n/)
		if (file_scope) {
			let whole = case_sensitive ? doc.getText() : doc.getText().toLowerCase()
			if (! tokens.every(t => whole.includes(t)))
				continue
		}
		let matches = []
		if (block_re) {
			let text = doc.getText()
			block_re.lastIndex = 0
			let m
			while (total < limit && (m = block_re.exec(text)) !== null) {
				let pos = doc.positionAt(m.index)
				matches.push({ line_number: pos.line + 1, line_text: line_preview(doc.lineAt(pos.line).text, pos.character) })
				total++
			}
		} else
			for (let i = 0; i < lines.length && total < limit; i++) {
				let line = lines[i] || ''
				let hay = case_sensitive ? line : line.toLowerCase()
				let hit = re ? re.test(line) : file_scope ? tokens.some(t => hay.includes(t)) : tokens.every(t => hay.includes(t))
				if (! hit)
					continue
				matches.push({ line_number: i + 1, line_text: line_preview(line, re ? re.exec(line)?.index ?? -1 : plain_match_index(line, tokens, case_sensitive)) })
				total++
			}
		if (matches.length)
			results.push({ path: doc.uri.path, uri: doc.uri.toString(), matches })
	}
	return results
}

/** All matches of `search` in `doc` (like the built-in search highlights), plus the match to select on
 * `target_line` (-1 = none). Plain queries only highlight lines that match as a whole (ALL terms, or ANY
 * with file scope), so stray single terms elsewhere don't light up. */
function compute_highlights(/** @type {vscode.TextDocument} */ doc, /** @type {SearchParams|null} */ search, /** @type number */ target_line) {
	/** @type {vscode.Range[]} */
	let ranges = []
	/** @type {vscode.Range|null} */
	let selection = null
	let q = (search?.query || '').trim()
	let case_sensitive = !! search?.case_sensitive
	if (! q)
		return { ranges, selection }
	if (! search?.regex && q.includes('\n')) {
		let full = doc.getText()
		let block_re = block_regex(search?.query || '', case_sensitive)
		let m
		while ((m = block_re.exec(full)) !== null && m[0].length) {
			let range = new vscode.Range(doc.positionAt(m.index), doc.positionAt(m.index + m[0].length))
			ranges.push(range)
			if (! selection && range.start.line === target_line)
				selection = range
		}
	} else if (search?.regex) {
		let re = null
		try {
			re = new RegExp(q, case_sensitive ? 'g' : 'gi')
		} catch {
			return { ranges, selection } // invalid regex: no highlight
		}
		let full = doc.getText()
		let m
		while ((m = re.exec(full)) !== null) {
			if (m.index === re.lastIndex)
				re.lastIndex++ // don't loop forever on a zero-width match
			if (! m[0].length)
				continue
			let range = new vscode.Range(doc.positionAt(m.index), doc.positionAt(m.index + m[0].length))
			ranges.push(range)
			if (! selection && range.start.line === target_line)
				selection = range
			if (ranges.length > 100000)
				break
		}
	} else {
		let terms = q.split(/\s+/).filter(Boolean).map(t => case_sensitive ? t : t.toLowerCase())
		// Prefer the whole query as one run (terms in order, optional whitespace between); fall back to per-term.
		let seq_re = new RegExp(terms.map(t => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('\\s*'), case_sensitive ? 'g' : 'gi')
		for (let ln = 0; ln < doc.lineCount; ln++) {
			let text = doc.lineAt(ln).text
			let hay = case_sensitive ? text : text.toLowerCase()
			if (! (search?.file_scope ? terms.some(t => hay.includes(t)) : terms.every(t => hay.includes(t))))
				continue
			let seq = [...text.matchAll(seq_re)]
			/** @type {vscode.Range[]} */
			let line_ranges = []
			if (seq.length)
				line_ranges = seq.map(m => new vscode.Range(ln, m.index, ln, m.index + m[0].length))
			else
				for (let term of terms)
					for (let idx = hay.indexOf(term); idx !== -1; idx = hay.indexOf(term, idx + term.length))
						line_ranges.push(new vscode.Range(ln, idx, ln, idx + term.length))
			if (ln === target_line && line_ranges.length)
				// the sequential match, else the leftmost term
				selection = seq.length ? line_ranges[0] || null : line_ranges.reduce((a, b) => b.start.character < a.start.character ? b : a)
			ranges.push(...line_ranges)
		}
	}
	return { ranges, selection }
}

// Shortest word prefix we run word-autocomplete for. Below this, a `prefix*` index scan matches a huge
// slice of the vocabulary (slow, blocks the single worker thread) while being barely useful.
const min_completion_prefix_length = 3

process.on('unhandledRejection', (/** @type any */ err) => {
	// Process-global: VS Code runs all extensions in one host, so this also catches rejections from
	// other extensions (e.g. the built-in Git extension's IsInSubmodule errors). Those never touch our
	// worker-thread indexing, so only surface rejections whose stack points at our own code.
	if (typeof err?.stack !== 'string' || ! err.stack.includes(__dirname))
		return log_debug('ignoring unrelated unhandledRejection', err?.gitErrorCode || err?.message || err)
	log_error('unhandledRejection-handler', err)
	log_error(err.message || JSON.stringify(err))
})

module.exports.activate = async (/** @type vscode.ExtensionContext */context) => {
	log_debug('extension activate')
	load_icon_mapping(context.extensionUri)
	if (! vscode.workspace.workspaceFolders || ! context.storageUri) {
		log_debug('no folder opened, aborting')
		// No workspace present. Once the user switches, all extension
		// will be restarted automatically, so we can simply abort here TODO: verify
		return
	}

	let initial_verbose = !! vscode.workspace.getConfiguration().get('search++.verboseLogging')
	set_verbose(initial_verbose)

	// Index-shaping settings read on the host and forwarded to the worker (at spawn + on change).
	let get_index_params = () => {
		let cfg = vscode.workspace.getConfiguration()
		return {
			max_index_size: Number(cfg.get('search++.maxIndexSizeMb') ?? 20) * 1024 * 1024,
			max_avg_line_length: Number(cfg.get('search++.maxAverageLineLength') ?? 300),
		}
	}

	let indexer_client = new IndexerClient(context, {
		storage_path: context.storageUri.fsPath,
		verbose: initial_verbose,
		index_params: get_index_params(),
		on_progress: (/** @type number? */ p) => on_index_queue_progress(p),
	})
	context.subscriptions.push({ dispose: () => indexer_client.dispose() })

	let recency = new RecencyStore(context.globalState)
	let remember_open = (/** @type vscode.TextEditor | undefined */ editor) => {
		if (editor?.document.uri.scheme === 'file')
			recency.touch(editor.document.uri.path)
	}
	remember_open(vscode.window.activeTextEditor)
	context.subscriptions.push(vscode.window.onDidChangeActiveTextEditor(remember_open))

	let update_verbose = () => {
		let verbose = !! vscode.workspace.getConfiguration().get('search++.verboseLogging')
		set_verbose(verbose)
		indexer_client.set_verbose(verbose).catch((/** @type any */ e) => log_error('set_verbose failed', e))
	}

	// order matters: right overwrites left. search.exclude wins over files.watcherExclude so a file
	// explicitly un-excluded there (e.g. `**/vendor/**: false`) is still indexed even if the watcher
	// ignores it; search++.watcherExclude stays the final override.
	const exclude_config_keys = ['files.watcherExclude', 'files.exclude', 'search.exclude', 'search++.watcherExclude']

	/** gitignored patterns are not part of this. Result is cached (rebuilt from config on every call is
	 * wasteful when the file watcher calls this per event during a branch-switch storm); invalidated
	 * whenever an exclude-related setting changes. */
	/** @type {string[]|null} */
	let exclude_patterns_cache = null
	let get_exclude_patterns = () => {
		if (exclude_patterns_cache)
			return exclude_patterns_cache
		/** @type {Record<string,boolean>} */
		let default_excludes = {
			// default values for search, files and files watcher exclude, not present in the queried config objs below (TODO: or are they?)
			'**/.DS_Store': true, '**/.git': true, '**/.git/objects/**': true, '**/.git/subtree-cache/**': true, '**/.hg': true, '**/.hg/store/**': true, '**/.svn': true, '**/*.code-search': true, '**/bower_components': true, '**/CVS': true, '**/node_modules': true, '**/node_modules/*/**': true, '**/Thumbs.db': true,
			// custom stuff which we'll never care for
			'**/.git/**': true,
		}
		exclude_patterns_cache = [...new Set(Object.entries(
			[default_excludes]
				.concat(
					// settings in the wrong format are silently ignored by Object.assign below
					exclude_config_keys.map(c => vscode.workspace.getConfiguration().get(c) || {}))
				.reduce((all, c) => Object.assign(all, c), {}))
			.filter(c => c[1])
			.map(c => c[0]))]
		return exclude_patterns_cache
	}
	// Precompiled exclude matcher for the per-event watcher hot path. `micromatch.isMatch(p, globs)` is
	// ~50x slower than testing prebuilt RegExps (it re-derives matchers each call), which is what made
	// the watcher storm block the host for seconds. Rebuilt lazily whenever the pattern cache is cleared.
	/** @type {RegExp[]|null} */
	let exclude_regexps_cache = null
	let is_path_excluded = (/** @type string */ p) => {
		if (! exclude_regexps_cache)
			exclude_regexps_cache = get_exclude_patterns().map(g => makeRe(g)).filter((/** @type {RegExp|false} */ re) => !! re)
		return exclude_regexps_cache.some(re => re.test(p))
	}

	let uri_to_file_meta = async (/** @type vscode.Uri */ uri, /** @type boolean */ index_content = true) => {
		let file_stat = await stat(uri.fsPath)
		// TODO: eslint comment not required?
		return /** @type FileMeta */ ({ // eslint-disable-line no-extra-parens
			path: uri.path,
			size: file_stat.size,
			mtime: Math.round(file_stat.mtimeMs / 1000),
			index_content,
		})
	}

	const gitignore_filenames = ['.gitignore', '.rignore', '.ignore']

	// Paths that are gitignored: shown in the file picker but recorded name-only, so the incremental
	// watcher never content-indexes them. Both refreshed on every full scan, and extended lazily on the
	// watcher path when previously-unseen files show up.
	/** @type {Set<string>} */
	let indexed_paths = new Set()
	/** @type {Set<string>} */
	let name_only_paths = new Set()

	let on_index_queue_progress = (/** @type number? */ p) =>
		status_bar_item_command.text = p == null ? '' : `$(search-fuzzy) 3/3 Indexing ${Math.round(p * 100)}%`

	let is_scanning = false
	let indexing_in_flight = false // true while a sync_files drain runs in the worker
	let rescan_after_indexing = false
	let scan = async () => {
		if (is_scanning)
			return log_warn('duplicate scan')
		// A fresh scan means the in-flight pass is indexing a now-stale file set (e.g. another branch
		// switch). Cancel it instead of waiting it out: progress is committed per sub-batch so nothing is
		// lost, and the follow-up sync re-diffs and skips whatever already landed. The cancelled sync's
		// .finally re-triggers this scan. (Without it, a 10-min index of a branch you already left would
		// have to finish before the correct scan could even start.)
		if (indexing_in_flight) {
			rescan_after_indexing = true
			indexer_client.cancel_indexing().catch((/** @type any */ e) => log_error('cancel_indexing failed', e))
			return log_debug('cancelling in-flight indexing to rescan')
		}
		is_scanning = true
		let start = Date.now()
		log_debug('scanning...')
		status_bar_item_command.text = '$(search-fuzzy) 1/3 Listing'
		let exclude_patterns = get_exclude_patterns()
		log_debug('exclude_patterns', exclude_patterns)
		let new_files
		try {
			new_files = await find_files({ excludes: exclude_patterns })
		} catch (e) {
			is_scanning = false
			status_bar_item_command.text = ''
			return log_error('Scanning (ripgrep) failed: ' + (e.message || e))
		}
		log_debug('stat files...')
		name_only_paths = new Set(new_files.filter(f => ! f.index_content).map(f => f.uri.path))
		indexed_paths = new Set(new_files.filter(f => f.index_content).map(f => f.uri.path))
		// Stat in bounded chunks with periodic yields, so the extension-HOST event loop stays responsive
		// (file watcher, other extensions) instead of being starved while ~250k stat completions drain
		// back-to-back. libuv only runs a few stats at once regardless, so capping in-flight work costs no
		// throughput. Time-based yield mirrors the indexer's disk-yield.
		/** @type {FileMeta[]} */
		let new_file_metas = []
		const stat_chunk_size = 1000
		let last_stat_pause = Date.now()
		let last_stat_progress = Date.now()
		status_bar_item_command.text = '$(search-fuzzy) 2/3 Scanning 0%'
		for (let i = 0; i < new_files.length; i += stat_chunk_size) {
			let metas = await Promise.all(new_files.slice(i, i + stat_chunk_size)
				.map(f => uri_to_file_meta(f.uri, f.index_content).catch(() => null))) // file may vanish between listing and stat
			for (let m of metas)
				if (m)
					new_file_metas.push(m)
			if (Date.now() - last_stat_progress > 250) {
				let frac = (i + stat_chunk_size) / new_files.length
				status_bar_item_command.text = `$(search-fuzzy) 2/3 Scanning ${Math.min(100, Math.round(frac * 100))}%`
				last_stat_progress = Date.now()
			}
			if (Date.now() - last_stat_pause > 90) {
				await sleep(5)
				last_stat_pause = Date.now()
			}
		}

		status_bar_item_command.text = ''
		log_debug(`scanning took ${(Date.now() - start) / 1000} seconds`)
		is_scanning = false
		// The worker owns the index: it diffs the new file set against what's stored, (re)indexes
		// changed files and removes files that no longer exist.
		indexing_in_flight = true
		indexer_client.sync_files(/** @type {FileMeta[]} */ (new_file_metas)) // eslint-disable-line no-extra-parens
			.then(() => prefetch_default_order(indexer_client)) // warm the picker's empty-query order so Ctrl+P is instant
			.catch((/** @type any */ e) => log_error('sync_files failed', e))
			.finally(() => {
				indexing_in_flight = false
				if (rescan_after_indexing) {
					rescan_after_indexing = false
					scan_debounced()
				}
			})
	}
	let scan_debounced = () => debounce(scan, 2500)

	setTimeout(scan, 10)

	vscode.workspace.onDidChangeWorkspaceFolders(scan_debounced)

	let watcher = vscode.workspace.createFileSystemWatcher('**')
	// Diagnostic: indexing runs in a worker thread, so a frozen status bar/log means the extension-HOST
	// event loop is blocked, not the indexer. This heartbeat logs late ticks and attributes how many
	// `**`-watcher events (and how much isMatch/get_exclude_patterns time) landed in that window.
	let watcher_events = 0
	let file_changed_ms = 0
	let last_beat = Date.now()
	let heartbeat = setInterval(() => {
		let now = Date.now()
		let lag = now - last_beat - 1000
		last_beat = now
		if (lag > 1000)
			log_info(`host event-loop blocked ~${(lag / 1000).toFixed(1)}s | watcher_events=${watcher_events} isMatch=${file_changed_ms}ms in window`)
		watcher_events = 0
		file_changed_ms = 0
	}, 1000)
	context.subscriptions.push({ dispose: () => clearInterval(heartbeat) })
	/** @type {Map<string, vscode.Uri>} */
	let pending_changed = new Map()
	let flush_changed = async () => {
		let uris = [...pending_changed.values()]
		pending_changed.clear()
		if (! uris.length)
			return
		// Classify any paths not seen by the last scan (e.g. freshly created files) with a single
		// gitignore-honoured ripgrep listing, so gitignored files are never content-indexed.
		let unknown = uris.filter(u => ! indexed_paths.has(u.path) && ! name_only_paths.has(u.path))
		if (unknown.length)
			try {
				let indexed_now = await find_indexed_paths({ excludes: get_exclude_patterns() })
				for (let u of unknown)
					(indexed_now.has(u.path) ? indexed_paths : name_only_paths).add(u.path)
			} catch (e) {
				log_error('classifying changed files failed', e)
			}
		let metas = (await Promise.all(uris.map(u =>
			uri_to_file_meta(u, ! name_only_paths.has(u.path)).catch(() => null)))) // file may vanish between event and stat
			.filter((/** @type {FileMeta?} */ m) => !! m)
		if (metas.length)
			indexer_client.index_files(/** @type {FileMeta[]} */ (metas)) // eslint-disable-line no-extra-parens
				.then(() => rerun_search_live())
				.catch((/** @type any */ e) => log_error('index_files failed', e))
		if (metas.length)
			mark_file_list_stale(indexer_client) // mtimes/new files reorder the picker's empty-query list
	}
	/** @type {Set<string>} */
	let pending_deleted = new Set()
	// Batch deletes into one debounced delete_paths RPC (mirrors flush_changed). A branch switch or
	// dependency install deletes hundreds of files at once; one RPC per file floods the worker's queue.
	let flush_deleted = () => {
		let paths = [...pending_deleted]
		pending_deleted.clear()
		if (! paths.length)
			return
		indexer_client.delete_paths(paths)
			.then(() => rerun_search_live())
			.catch((/** @type any */ e) => log_error('delete_paths failed', e))
		mark_file_list_stale(indexer_client) // removed files must drop out of the picker's empty-query list
	}
	let file_changed = async (/** @type vscode.Uri */ uri) => {
		if (uri.fsPath.endsWith('/FETCH_HEAD'))
			return false
		watcher_events++
		log_debug('file changed', uri.fsPath)
		if (gitignore_filenames.some(i => uri.path.endsWith('/' + i)))
			return scan_debounced()
		// files.watcherExclude files should actually never arrive here, but for the other three settings,
		// an additional filtering here is required:
		let t = Date.now()
		let excluded = is_path_excluded(uri.path)
		file_changed_ms += Date.now() - t
		if (excluded) { // TODO test
			log_debug('but is excluded')
			return false
		}
		pending_deleted.delete(uri.path) // a (re)index supersedes a pending delete of the same path
		pending_changed.set(uri.path, uri)
		debounce(flush_changed, 1000)
	}
	watcher.onDidChange(file_changed)
	watcher.onDidCreate(file_changed)
	watcher.onDidDelete((uri) => {
		log_debug('delete doc onDidDelete', uri.path)
		indexed_paths.delete(uri.path)
		name_only_paths.delete(uri.path)
		pending_changed.delete(uri.path) // a delete supersedes a pending (re)index of the same path
		pending_deleted.add(uri.path)
		debounce(flush_deleted, 1000)
		if (gitignore_filenames.some(i => uri.path.endsWith('/' + i)))
			scan_debounced()
	})

	vscode.workspace.onDidChangeConfiguration((event) => {
		if (event.affectsConfiguration('search++.verboseLogging'))
			update_verbose()
		if (event.affectsConfiguration('search++.maxIndexSizeMb') ||
			event.affectsConfiguration('search++.maxAverageLineLength'))
			// applied to newly added/changed files only; existing files keep their current state until a
			// manual rebuild (wiping a huge index on every tweak would be far too expensive).
			indexer_client.set_index_params(get_index_params())
				.catch((/** @type any */ e) => log_error('set_index_params failed', e))
		if (exclude_config_keys.some(f => event.affectsConfiguration(f)) ||
			event.affectsConfiguration('search.useIgnoreFiles') ||
			event.affectsConfiguration('search.useGlobalIgnoreFiles') ||
			event.affectsConfiguration('search++.useIgnoreFiles') ||
			event.affectsConfiguration('search++.useGlobalIgnoreFiles')) {
			exclude_patterns_cache = null // config changed: rebuild the cached exclude globs on next use
			exclude_regexps_cache = null
			return scan_debounced()
		}
	})

	/** @type {vscode.WebviewView | null} */
	let webview = null
	/** @type {SearchParams|null} */
	let last_search = null
	// Bumped on every new search/clear so a slow phase-2 (line scan) from a superseded query can't
	// overwrite the results of the query the user is now looking at.
	let search_gen = 0
	// The AbortController of the current ripgrep fallback (regex with no prefilterable literal), so a
	// superseded or cleared search can kill the still-running rg process instead of leaking it.
	/** @type {AbortController|null} */
	let active_rg_abort = null
	// Highlight for every occurrence of the query in an opened file, mirroring the built-in search.
	let match_highlight_decoration = vscode.window.createTextEditorDecorationType({
		backgroundColor: new vscode.ThemeColor('editor.findMatchHighlightBackground'),
		overviewRulerColor: new vscode.ThemeColor('editor.findMatchHighlightBackground'),
		overviewRulerLane: vscode.OverviewRulerLane.Center,
	})
	context.subscriptions.push(match_highlight_decoration)
	// While the Search++ view is visible, every visible editor shows the current query's matches (updated
	// as you type, switch editors or edit); hiding the view or clearing the query removes them.
	let highlight_visible_editors = () => {
		let active = !! webview?.visible && !! last_search?.query?.trim()
		for (let editor of vscode.window.visibleTextEditors)
			editor.setDecorations(match_highlight_decoration, active ? compute_highlights(editor.document, last_search, -1).ranges : [])
	}
	/** @type {NodeJS.Timeout|undefined} */
	let highlight_edit_timer
	context.subscriptions.push(
		vscode.window.onDidChangeVisibleTextEditors(highlight_visible_editors),
		vscode.workspace.onDidChangeTextDocument(e => {
			if (! vscode.window.visibleTextEditors.some(ed => ed.document === e.document))
				return
			clearTimeout(highlight_edit_timer)
			highlight_edit_timer = setTimeout(highlight_visible_editors, 300)
		}),
	)
	// Runs the current search and posts the outcome. `type` is 'results' for a fresh search (webview
	// replaces its list) or 'results_live' for an in-place update after the index changed. The line index
	// resolves matches (file + line number + preview) in a single DB query with no file reads, so the
	// whole result set is posted at once — no streaming, no placeholder skeleton, no layout shift.
	let run_search = async (/** @type {SearchParams} */ params, /** @type {'results'|'results_live'} */ type) => {
		let folders = vscode.workspace.workspaceFolders || []
		let workspace_folders = folders.map(folder => ({ name: folder.name, path: folder.uri.path }))
		let include = parse_patterns(params.include)
		let exclude = parse_patterns(params.exclude)
		let case_sensitive = !! params.case_sensitive
		let gen = ++search_gen
		// A new search supersedes any in-flight rg fallback; stop it so it isn't left scanning.
		if (active_rg_abort) {
			active_rg_abort.abort()
			active_rg_abort = null
		}
		/** @type {{results:{path:string, matches:{line_number:number, line_text:string}[]}[], has_more:boolean}} */
		let found
		if (params.regex) {
			try {
				new RegExp(params.query, case_sensitive ? '' : 'i') // eslint-disable-line no-new
			} catch (e) {
				if (gen !== search_gen)
					return
				// invalid regex: clear results and tell the webview so it can flag the input
				return webview?.webview.postMessage({ type, phase: 'lines', query: params.query, has_more: false, results: [], workspace_folders, regex_error: String((/** @type any */ (e))?.message || e) }) // eslint-disable-line no-extra-parens
			}
			let literals = extract_required_literals(params.query)
			if (literals.length)
				found = await indexer_client.search_lines_regex(params.query, case_sensitive, literals, 1000, { include, exclude, roots: folders.map(f => f.uri.path) })
			else {
				active_rg_abort = new AbortController()
				found = await ripgrep_search_lines({
					pattern: params.query, case_sensitive, include, exclude, exclude_globs: get_exclude_patterns(), limit: 1000, signal: active_rg_abort.signal,
					// Stream matches as rg finds them (a scan over an unignored tree can take a while), so the
					// user sees results immediately like the built-in search instead of waiting for the whole run.
					on_partial: (results, has_more) => {
						if (gen !== search_gen)
							return
						webview?.webview.postMessage({ type, phase: 'partial', query: params.query, has_more, workspace_folders, results: results.map(r => ({ ...r, icon: icon_file_name(r.path) })) })
					},
				})
			}
		} else if (params.query.includes('\n'))
			found = await indexer_client.search_block(params.query, 1000, { include, exclude, roots: folders.map(f => f.uri.path), case_sensitive })
		else if (params.file_scope)
			found = await indexer_client.search_lines_in_files(params.query, { include, exclude, roots: folders.map(f => f.uri.path), case_sensitive })
		else
			found = await indexer_client.search_lines(params.query, 1000, { include, exclude, roots: folders.map(f => f.uri.path), case_sensitive })
		if (gen !== search_gen)
			return
		// Fold in open editors the index can't see (untitled / unsaved / out-of-workspace), like built-in
		// search. Fresh in-memory content replaces a stale indexed dupe (dirty files); new docs are appended.
		let open_docs = scan_open_documents(params.query, { regex: !! params.regex, file_scope: !! params.file_scope && ! params.regex, case_sensitive, roots: folders.map(f => f.uri.path), limit: 1000 })
		let merged = found.results
		if (open_docs.length) {
			let by_path = new Map(found.results.map(r => [r.path, r]))
			for (let d of open_docs)
				by_path.set(d.path, d)
			merged = [...by_path.values()]
		}
		webview?.webview.postMessage({
			type,
			phase: 'lines',
			query: params.query,
			has_more: found.has_more,
			results: merged.map(r => ({ ...r, icon: icon_file_name(r.path) })),
			workspace_folders,
		})
	}
	// Latest-wins single-flight for searches. better-sqlite3 runs each query synchronously on the reader
	// worker, so firing a search per keystroke queues slow (cold-index) queries the user has already typed
	// past, each of which must finish before the next starts. Keep at most one search in flight plus one
	// pending (always the newest); intermediate queries are dropped before they ever reach the worker.
	let search_in_flight = false
	/** @type {{params:SearchParams, type:'results'|'results_live'}|null} */
	let pending_search = null
	let dispatch_search = (/** @type {SearchParams} */ params, /** @type {'results'|'results_live'} */ type) => {
		if (search_in_flight) {
			pending_search = { params, type } // supersede any earlier pending search; only the newest matters
			return
		}
		search_in_flight = true
		run_search(params, type).catch((/** @type any */ e) => log_error('search failed', e)).finally(() => {
			search_in_flight = false
			if (pending_search) {
				let next = pending_search
				pending_search = null
				dispatch_search(next.params, next.type)
			}
		})
	}
	// After the index changes, refresh the visible results in place (only when the panel is visible and
	// there is an active query) so stale matches disappear without the user re-searching.
	let rerun_search_live = () => {
		if (webview?.visible && last_search?.query?.trim())
			dispatch_search(last_search, 'results_live')
	}
	context.subscriptions.push(vscode.window.registerWebviewViewProvider(EXT_ID, {
		resolveWebviewView(/** @type {vscode.WebviewView} */ webview_view) {
			webview = webview_view
			webview_view.onDidChangeVisibility(highlight_visible_editors)
			webview_view.webview.options = {
				enableScripts: true,
				localResourceRoots: [
					context.extensionUri,
					vscode.Uri.joinPath(context.extensionUri, 'dist', 'webview'),
				],
			}
			webview_view.webview.html = readFileSync(context.asAbsolutePath('./src/webview.html'), 'utf-8')
				.replace('<base href="{BASE_URL}" />', `<base href="${webview.webview.asWebviewUri(vscode.Uri.joinPath(context.extensionUri, '/'))}" />`)

			webview_view.webview.onDidReceiveMessage(async (message) => {
				if (message.type === 'search') {
					last_search = { query: message.query, include: message.include, exclude: message.exclude, case_sensitive: !! message.case_sensitive, regex: !! message.regex, file_scope: !! message.file_scope }
					highlight_visible_editors()
					if (! message.query?.trim()) {
						search_gen++ // cancel any in-flight phase-2 from a previous query
						pending_search = null // drop any queued search; we're clearing
						if (active_rg_abort) {
							active_rg_abort.abort()
							active_rg_abort = null
						}
						return webview?.webview.postMessage({ type: 'results', phase: 'lines', query: message.query || '', results: [], has_more: false, workspace_folders: [] })
					}
					dispatch_search(last_search, 'results')
				} else if (message.type === 'has_results')
					vscode.commands.executeCommand('setContext', 'search++.hasResults', !! message.value)
				else if (message.type === 'log')
					log_debug('[webview]', ...message.args || [])
				else if (message.type === 'open_file') {
					let uri = message.uri ? vscode.Uri.parse(message.uri) : vscode.Uri.file(message.path)
					let editor = await vscode.window.showTextDocument(uri)
					if (! message.line_number)
						return
					let line = message.line_number - 1
					let { ranges, selection: target } = compute_highlights(editor.document, last_search, line)
					editor.setDecorations(match_highlight_decoration, ranges)
					let selection = target
						? new vscode.Selection(target.start, target.end)
						: new vscode.Selection(line, 0, line, 0)
					editor.selection = selection
					editor.revealRange(new vscode.Range(selection.start, selection.end), vscode.TextEditorRevealType.InCenter)
				}
			})
		},
	}, { webviewOptions: { retainContextWhenHidden: true } }))

	let status_bar_item_command = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left)
	// status_bar_item_command.command = START_CMD
	context.subscriptions.push(status_bar_item_command)
	status_bar_item_command.tooltip = 'Search++ extension'
	status_bar_item_command.show()

	// this pattern always shows the results but with a lower specificity than language-based providers,
	// so they tend to show up lower than others. however with partial matches (while typing), there is a
	// much higher chance of showing up at the top which is not ideal. This might be unavoidable because
	// this very extension provides just *so many* results regardless of what you type.
	// Tried several other patterns / args, this is the best I could come up with.
	context.subscriptions.push(vscode.languages.registerCompletionItemProvider({ pattern: '**' }, {
		async provideCompletionItems(doc, pos, token) {
			let word = (doc.getText(doc.getWordRangeAtPosition(pos)).match(word_split_regex) || [])[0]
			log_debug('provideCompletionItems', word)
			// VS Code fires this on every keystroke from the first letter; a 1-2 char prefix matches a huge
			// slice of the index (slow) and is rarely useful, and the single worker thread would be blocked
			// for that whole query, stalling every other request. Only answer once enough has been typed.
			if (! word || word.length < min_completion_prefix_length)
				return
			let dict = await indexer_client.autocomplete_word(word, 2000) // TODO configurable
			if (token.isCancellationRequested) // the user typed on; VS Code has moved to a newer request
				return
			log_debug(`${dict.length} results`)
			return dict.map((d) => {
				let item = new vscode.CompletionItem(String(d), vscode.CompletionItemKind.Text)
				item.detail = 'Search++'
				// item.sortText = 'zzz' + String(i).padStart(5, '0')
				item.filterText = String(d)
				return item
			})
		},
		async resolveCompletionItem(item) {
			let word = typeof item.label === 'string' ? item.label : item.label.label
			let limit = 250
			let paths = await indexer_client.find_paths_by_word(word, limit) // TODO configurable
			if (paths.length > 0) {
				item.detail = `Search++ (found in ${paths.length} file${paths.length === 1 ? '' : 's'}${paths.length === limit ? ' (or more)' : ''})`

				let workspace_folders = vscode.workspace.workspaceFolders || []
				let relative_paths = paths.map(path => {
					// find the workspace folder this file belongs to
					let workspace_folder = null
					let longest_match = 0
					for (const folder of workspace_folders)
						if (path.startsWith(folder.uri.path + '/') && folder.uri.path.length > longest_match) {
							workspace_folder = folder
							longest_match = folder.uri.path.length
						}

					if (! workspace_folder)
						// fallback to absolute path
						return path

					let relative_path = path.substring(workspace_folder.uri.path.length + 1)
					let parts = relative_path.split('/')
					let filename = parts.pop()
					let dir_path = parts.join('/')

					return dir_path ? `${filename} • ${workspace_folder.name}/${dir_path}` : `${filename} • ${workspace_folder.name}`
				})

				item.documentation = new vscode.MarkdownString(`Found in:\n\`\`\`\n${relative_paths.join('\n')}\n\`\`\``)
			}
			return item
		},
	}))
	let skip_definition_lookup = new Set()
	// The ** matcher is very greedy and it seems to not be possible to lower its specificity, even with long delays,
	// so VSCode would always wait for us and merge our often useless results with the precise results of advanced
	// lsp providers. Therefore this definition lookup has a sub-lookup for the very same doc/pos inside (does VSCode
	// cache this? or does this slow things down a lot?) to see if there are other providers present, and if so,
	// skips providing any results. This seems to be the only way to be an actual fallback definition provider (?).
	// https://stackoverflow.com/q/79807244/
	context.subscriptions.push(vscode.languages.registerDefinitionProvider({ pattern: '**' }, {
		async provideDefinition(doc, pos) {
			let word = (doc.getText(doc.getWordRangeAtPosition(pos)).match(word_split_regex) || [])[0]
			if (! word) // || word.length < min_word_length)
				return
			let definition_hash = doc.uri.toString() + ':' + pos.line + ':' + pos.character
			if (skip_definition_lookup.has(definition_hash))
				// avoid infinite loop
				return void skip_definition_lookup.delete(definition_hash)
			skip_definition_lookup.add(definition_hash)
			let has_other_providers = await vscode.commands.executeCommand('vscode.executeDefinitionProvider', doc.uri, pos)
			if (/** @type {any} */ (has_other_providers)?.length) // eslint-disable-line no-extra-parens
				return
			log_debug('provideDefinition', word)
			let results = await indexer_client.find_definition_lines(word, 250)
			return results.results.map(result => {
				let uri = vscode.Uri.file(result.path)
				return result.matches.map(({ line_number }) =>
					new vscode.Location(uri, new vscode.Position(line_number - 1, 0)),
				)
			}).flat()
		},
	}))

	context.subscriptions.push(
		vscode.commands.registerCommand('search++.search', async () => {
			// like the built-in search, seed with the selection (read before focus moves to the view)
			let editor = vscode.window.activeTextEditor
			let selection = editor && ! editor.selection.isEmpty
				? editor.document.getText(editor.selection).replace(/\r\n/g, '\n').slice(0, 1000)
				: ''
			// reveal & focus the Search++ view, then focus its input box
			await vscode.commands.executeCommand('search++.focus').then(undefined, () => {})
			webview?.webview.postMessage({ type: 'focus_search', query: selection.trim() ? selection : undefined })
		}),
		vscode.commands.registerCommand('search++.filePicker', () =>
			show_file_picker(indexer_client, { mode: 'file', recency, extension_uri: context.extensionUri })),
		vscode.commands.registerCommand('search++.goToTextInFile', () =>
			show_file_picker(indexer_client, { mode: 'text_in_file', recency, extension_uri: context.extensionUri })),
		vscode.commands.registerCommand('search++.goToTextInWorkspace', () =>
			show_file_picker(indexer_client, { mode: 'text_in_workspace', recency, extension_uri: context.extensionUri })),
		vscode.commands.registerCommand('search++.openRecentlyModifiedFile', () =>
			show_recently_modified(indexer_client, { include_ignored: false, extension_uri: context.extensionUri })),
		vscode.commands.registerCommand('search++.openRecentlyModifiedFileWithIgnored', () =>
			show_recently_modified(indexer_client, { include_ignored: true, extension_uri: context.extensionUri })),
		vscode.commands.registerCommand('search++.focusNextResult', () =>
			webview?.webview.postMessage({ type: 'nav', direction: 'next' })),
		vscode.commands.registerCommand('search++.focusPreviousResult', () =>
			webview?.webview.postMessage({ type: 'nav', direction: 'prev' })),
		vscode.commands.registerCommand('search++.rebuildIndex', async () => {
			await indexer_client.clear_index()
			vscode.window.showInformationMessage('Search++: rebuilding the index…')
			scan()
		}),
	)

	update_verbose()

	// public api of this extension:
	return { scan, file_changed, context }
}

/** Splits a comma-separated "files to include/exclude" input into individual glob tokens. */
function parse_patterns(/** @type {string|undefined} */ input) {
	return (input || '').split(',').map(s => s.trim()).filter(Boolean)
}

module.exports.deactivate = () => log_debug('extension deactivate')
