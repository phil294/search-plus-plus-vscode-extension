// Runs in its own worker_thread: builds the VCS (git) history index in the background. Deliberately
// "nice": git runs at the lowest CPU/IO priority, each batch is followed by a sleep several times its
// own duration, and the host pauses it entirely while the main index is syncing. All progress is
// committed per batch, so an interrupted run (VS Code closed) resumes where it left off.
const { parentPort, workerData } = require('worker_threads')
const { spawn } = require('child_process')
const os = require('os')
const { existsSync } = require('fs')
const { VcsHistory, KIND_COMMIT, KIND_STASH, DEFAULT_NOT_IN_CHECKOUT } = require('./vcs-history')
const { set_verbose, log_debug, log_info, log_error } = require('./log')
const { content_excluded_name_re } = require('./util')

if (! parentPort)
	throw new Error('vcs-worker.js must be run as a worker_thread')

set_verbose(workerData.verbose)
const history = new VcsHistory(workerData.storage_path)

// Fixed limits, not the user's index settings: history can't be re-indexed when those change.
const commits_per_batch = 50
const sleep_factor = 0.5 // sleep half each batch's duration -> ~2/3 of one core; git itself runs at idle CPU/IO priority
// a suspended machine/VM mid-batch makes `took` huge; uncapped, the worker then sleeps for hours after resuming
const max_sleep_ms = 5000
const throttle = (/** @type number */ took_ms) => sleep(Math.min(took_ms * sleep_factor, max_sleep_ms))
const min_line_length = 3 // the trigram index can't match shorter lines
const max_line_length = 1000
const flush_lines = 20000 // bound memory on huge (e.g. mass-deletion) commits
// exact renames only: unchanged moved files aren't "removed" (their content lives on at the new path); cheap even for huge commits
const renames_arg = '-M100%'
// Bulk deletions of whole (non-ignored) folders (vendored libs, upgrades, asset trees): in navi's history, ~50
// commits deleting files make up 98% of all removed lines (~7 GB indexed). Their deleted-file content is skipped,
// paths kept. Single big files are always kept, however large. Disabled for now: all deleted content is indexed.
const bulk_deletion = { enabled: false, lines: 5000, files: 200 }

// set by the host via RPC while the loops below run
const state = { paused: false, cancelled: false }
// set by the host on each sync: the git binary VS Code's git extension uses
let git_bin = 'git'
/** @type {import('child_process').ChildProcess|null} */
let active_child = null

const sleep = (/** @type number */ ms) => new Promise(r => setTimeout(r, ms))
async function wait_while_paused() {
	while (state.paused && ! state.cancelled)
		await sleep(1000)
}

/** Spawns git at the lowest priority. Resolves with stdout chunks delivered to `on_data`. With `cwd` (a
 * worktree), git runs there instead of on the shared git dir, e.g. so HEAD is that worktree's HEAD. */
function run_git(/** @type string */ git_dir, /** @type string[] */ args, { stdin = '', on_data = (/** @type string */ _s) => {}, cwd = '', ok_codes = [0] } = {}) {
	return new Promise((resolve, reject) => {
		let started = Date.now()
		let child = spawn(git_bin, [...cwd ? [] : ['--git-dir', git_dir], '-c', 'core.quotePath=false', ...args], { stdio: ['pipe', 'pipe', 'pipe'], cwd: cwd || undefined })
		active_child = child
		if (child.pid) {
			try {
				os.setPriority(child.pid, os.constants.priority.PRIORITY_LOW)
			} catch {}
			if (process.platform === 'linux')
				spawn('ionice', ['-c3', '-p', String(child.pid)], { stdio: 'ignore' }).on('error', () => {})
		}
		let stderr = ''
		child.stdout.setEncoding('utf8')
		child.stdout.on('data', on_data)
		child.stderr.on('data', d => { stderr += d })
		child.on('error', reject)
		child.on('close', code => {
			active_child = null
			log_debug(`vcs history: git ${args.join(' ').slice(0, 200)} -> exit ${code}${code && ok_codes.includes(code) ? ' (ok)' : ''} in ${Date.now() - started}ms`)
			if (ok_codes.includes(code ?? -1) || state.cancelled)
				resolve(undefined)
			else
				reject(new Error(`git ${args[0]} exited with ${code}: ${stderr.slice(0, 500)}`))
		})
		child.stdin.on('error', () => {}) // git may exit before consuming all stdin
		child.stdin.end(stdin)
	})
}

async function git_output(/** @type string */ git_dir, /** @type string[] */ args, cwd = '') {
	let out = ''
	await run_git(git_dir, args, { on_data: s => { out += s }, cwd })
	return out
}

/** Calls on_line for each complete line of a streamed git output. */
function line_splitter(/** @type {(line:string)=>void} */ on_line) {
	let buf = ''
	return {
		data: (/** @type string */ s) => {
			buf += s
			let nl
			while ((nl = buf.indexOf('\n')) !== -1) {
				on_line(buf.slice(0, nl))
				buf = buf.slice(nl + 1)
			}
		},
		end: () => {
			if (buf)
				on_line(buf)
			buf = ''
		},
	}
}

/** `cwd \0 path` -> gitignored in that checkout; reset every sync pass since .gitignore files change */
let ignore_cache = new Map()

/** Paths touched by `git <args>` (a diff, or a log whose commits are headed `@@C<hash>`), and per commit
 * the deleted ones. Cheap: --name-status needs no content diff. */
async function list_changes(/** @type string */ git_dir, /** @type string[] */ args, stdin = '') {
	/** @type {Set<string>} */
	let paths = new Set()
	/** @type {Map<string, string[]>} */
	let deleted = new Map()
	let hash = ''
	let split = line_splitter(l => {
		if (l.startsWith('@@C'))
			hash = l.slice(3)
		else if (l.charAt(1) === '\t') {
			let p = l.slice(2)
			paths.add(p)
			if (l.charAt(0) === 'D') {
				let list = deleted.get(hash)
				if (list)
					list.push(p)
				else
					deleted.set(hash, [p])
			}
		}
	})
	await run_git(git_dir, [...args, '--name-status', '--no-renames'], { stdin, on_data: split.data })
	split.end()
	return { paths, deleted }
}

/** Which of these paths are ignored by the checkout at `cwd`'s .gitignore files. The main index doesn't
 * content-index those either; without this, one "delete vendor/" commit can make up 99% of the history index. */
async function ignored_paths(/** @type string */ git_dir, /** @type string */ cwd, /** @type {Set<string>} */ paths) {
	/** @type {Set<string>} */
	let ignored = new Set()
	if (! cwd)
		return ignored
	let unknown = []
	for (let p of paths) {
		let known = ignore_cache.get(cwd + '\0' + p)
		if (known)
			ignored.add(p)
		else if (known === undefined)
			unknown.push(p)
	}
	if (! unknown.length || state.cancelled)
		return ignored
	let out = ''
	// --no-index: match the patterns like ripgrep does, even for (force-added) tracked files. Exit 1 = none ignored
	await run_git(git_dir, ['check-ignore', '--no-index', '--stdin', '-z'], { cwd, stdin: unknown.join('\0') + '\0', on_data: s => { out += s }, ok_codes: [0, 1] })
	let hits = new Set(out.split('\0'))
	for (let p of unknown) {
		ignore_cache.set(cwd + '\0' + p, hits.has(p))
		if (hits.has(p))
			ignored.add(p)
	}
	return ignored
}

const message_format = '%H%x1f%an%x1f%ae%x1f%at%x1f%s%x1f%b%x1e'
function parse_messages(/** @type string */ out, /** @type number */ kind) {
	return out.split('\x1e').map(r => r.replace(/^\n/, '')).filter(Boolean).map(r => {
		let [hash = '', author = '', email = '', date = '0', subject = '', body = '', ref = ''] = r.split('\x1f')
		return { hash, kind, author, email, date: Number(date), subject, body: body.trimEnd(), ref }
	}).filter(c => /^[0-9a-f]{40,}$/.test(c.hash))
}

/**
 * Parses `-U0` unified diffs. In 'removed' mode it collects lines a commit deleted (with their line
 * number in the parent revision) and deleted files; in 'added' mode (stashes) the lines that were added.
 * A line that is removed and re-added in the same file of the same commit (up to formatting, see move_key) is a
 * move/reformat, not history.
 */
/** @typedef {{old_path:string|null, new_path:string|null, in_hunk:boolean, skip:boolean, old_no:number, new_no:number, picked:{line_no:number, text:string}[], other:Set<string>}} FileState */
/** @returns {FileState} */
const new_file_state = () => ({ old_path: null, new_path: null, in_hunk: false, skip: false, old_no: 0, new_no: 0, picked: [], other: new Set() })

/** Lines equal by this key count as moved/reformatted (re-indent, quote style, semicolons, trailing commas). */
const move_key = (/** @type string */ text) => text.replace(/[\s'"`;,]/g, '')

/** Path of a `--- a/<path>` / `+++ b/<path>` line; git appends a tab to names containing spaces. */
const header_path = (/** @type string */ line) => line.slice(6).replace(/\t$/, '')

class DiffCollector {
	constructor(/** @type {'removed'|'added'} */ mode, /** @type {Set<string>} gitignored paths, skipped entirely */ ignored, /** @type {Set<number>} commits deleting > bulk_deletion.files files */ bulk_candidates = new Set()) {
		this.mode = mode
		this.ignored = ignored
		this.bulk_candidates = bulk_candidates
		/** @type {{rel:string, line_no:number, commit_id:number, text:string, stash:boolean}[]} */
		this.lines = []
		/** @type {{rel:string, commit_id:number}[]} */
		this.deleted = []
		/** @type {string[]} files the diff adds ('added' mode) */
		this.added_paths = []
		this.commit_id = 0
		/** @type {{rel:string, line_no:number, commit_id:number, text:string, stash:boolean}[]} a bulk candidate's deleted-file lines, held back until they're known to stay within bulk_deletion.lines */
		this.deleted_file_lines = []
		this.bulk_candidate = false
		this.bulk_deletion = false
		this.file = new_file_state()
	}

	_flush_file() {
		let f = this.file
		let rel = this.mode === 'removed' ? f.old_path : f.new_path
		let file_deleted = this.mode === 'removed' && ! f.new_path
		if (rel && ! f.skip && ! (file_deleted && this.bulk_deletion) && ! this.ignored.has(rel) && ! content_excluded_name_re.test('/' + rel)) {
			let target = file_deleted && this.bulk_candidate ? this.deleted_file_lines : this.lines
			for (let p of f.picked)
				if (! f.other.has(move_key(p.text)))
					target.push({ rel, line_no: p.line_no, commit_id: this.commit_id, text: p.text, stash: this.mode === 'added' })
			if (this.deleted_file_lines.length > bulk_deletion.lines) {
				this.bulk_deletion = true
				this.deleted_file_lines = []
			}
		}
		this.file = new_file_state()
	}

	_flush_commit() {
		this._flush_file()
		if (this.bulk_deletion)
			log_debug(`vcs history: skipping the deleted-file content of bulk commit #${this.commit_id} (> ${bulk_deletion.files} files, > ${bulk_deletion.lines} lines)`)
		for (let l of this.deleted_file_lines)
			this.lines.push(l)
		this.deleted_file_lines = []
		this.bulk_deletion = false
	}

	start_commit(/** @type number */ commit_id) {
		this._flush_commit()
		this.commit_id = commit_id
		this.bulk_candidate = this.bulk_candidates.has(commit_id)
	}

	line(/** @type string */ line) {
		if (line.startsWith('diff --git ')) {
			this._flush_file()
			return
		}
		let f = this.file
		if (! f.in_hunk)
			// exact renames (-M100%) have no content diff: the old name counts as deleted, the new one as added
			if (line.startsWith('rename from ') && this.mode === 'removed' && ! this.ignored.has(line.slice(12)))
				this.deleted.push({ rel: line.slice(12), commit_id: this.commit_id })
			else if (line.startsWith('rename to ') && this.mode === 'added' && ! this.ignored.has(line.slice(10)))
				this.added_paths.push(line.slice(10))
			else if (line.startsWith('--- '))
				f.old_path = line.startsWith('--- a/') ? header_path(line) : null
			else if (line.startsWith('+++ ')) {
				f.new_path = line.startsWith('+++ b/') ? header_path(line) : null
				if (this.mode === 'removed' && f.old_path && ! f.new_path && ! this.ignored.has(f.old_path))
					this.deleted.push({ rel: f.old_path, commit_id: this.commit_id })
				else if (this.mode === 'added' && f.new_path && ! f.old_path && ! this.ignored.has(f.new_path))
					this.added_paths.push(f.new_path)
			} else if (line.startsWith('Binary files '))
				f.skip = true

		if (line.startsWith('@@ ')) {
			let m = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line)
			if (m) {
				f.in_hunk = true
				f.old_no = Number(m[1])
				f.new_no = Number(m[2])
			}
			return
		}
		if (! f.in_hunk)
			return
		let sign = line.charAt(0)
		if (sign !== '-' && sign !== '+')
			return // '\ No newline at end of file'
		let text = line.slice(1)
		if (text.endsWith('\r'))
			text = text.slice(0, -1)
		let keep = text.length >= min_line_length && text.length <= max_line_length
		if (sign === (this.mode === 'removed' ? '-' : '+')) {
			if (keep)
				f.picked.push({ line_no: sign === '-' ? f.old_no : f.new_no, text })
		} else if (keep)
			f.other.add(move_key(text))
		if (sign === '-')
			f.old_no++
		else
			f.new_no++
	}

	finish() {
		this._flush_commit()
	}
}

/** Current ref tips (all refs except the stash, plus HEAD); unchanged tips mean no new commits. */
async function ref_tips(/** @type string */ git_dir) {
	let out = await git_output(git_dir, ['for-each-ref', '--format=%(objectname) %(refname)'])
	let tips = out.split('\n').filter(l => l && ! l.endsWith(' refs/stash')).map(l => l.split(' ')[0] || '')
	try {
		tips.push((await git_output(git_dir, ['rev-parse', 'HEAD'])).trim())
	} catch {} // unborn HEAD
	return [...new Set(tips.filter(Boolean))].sort()
}

async function sync_messages(/** @type {{id:number, tips:string[]}} */ repo, /** @type string */ git_dir) {
	let tips = await ref_tips(git_dir)
	if (tips.join(' ') === repo.tips.join(' '))
		return
	// only commits not reachable from the previously indexed tips (`--ignore-missing`: some may be gone)
	let args = ['log', '--exclude=refs/stash', '--all', '--no-merges', '--format=' + message_format]
	if (repo.tips.length)
		args.push('--ignore-missing', '--not', ...repo.tips)
	let out = await git_output(git_dir, args)
	let commits = parse_messages(out, KIND_COMMIT)
	history.insert_commits(repo.id, commits)
	history.set_tips(repo.id, tips)
	log_info(`vcs history: ${commits.length} new commit message(s) in ${git_dir}`)
}

async function sync_stashes(/** @type {{id:number}} */ repo, /** @type string */ git_dir, /** @type string */ cwd) {
	let out = ''
	try {
		out = await git_output(git_dir, ['log', '-g', '--format=%H%x1f%an%x1f%ae%x1f%at%x1f%s%x1f%b%x1f%gd%x1e', 'refs/stash', '--'])
	} catch {} // no stash ref
	let current = parse_messages(out, KIND_STASH)
	let current_hashes = new Set(current.map(s => s.hash))
	let stored = history.stashes(repo.id)
	let stored_hashes = new Set(stored.map(s => s.hash))
	history.remove_stashes(stored.filter(s => ! current_hashes.has(s.hash)).map(s => s.id))
	history.set_stash_refs(repo.id, current.map(s => ({ hash: s.hash, ref: s.ref })))
	let added = current.filter(s => ! stored_hashes.has(s.hash))
	if (! added.length)
		return
	history.insert_commits(repo.id, added)
	let ids = new Map(history.stashes(repo.id).map(s => [s.hash, s.id]))
	for (let s of added) {
		let id = ids.get(s.hash)
		if (! id || state.cancelled)
			continue
		let range = [s.hash + '^1', s.hash]
		let collector = new DiffCollector('added', await ignored_paths(git_dir, cwd, (await list_changes(git_dir, ['diff', ...range])).paths))
		collector.start_commit(id)
		let split = line_splitter(l => collector.line(l))
		await run_git(git_dir, ['diff', '-U0', renames_arg, '--no-color', '--no-ext-diff', ...range], { on_data: split.data })
		split.end()
		collector.finish()
		history.write_batch({ repo_id: repo.id, lines: collector.lines, deleted: [], done_commit_ids: [] })
		log_debug(`vcs history: stash ${s.ref} (${s.subject}): ${collector.lines.length} lines`)
	}
	log_info(`vcs history: ${added.length} new stash(es), ${stored.length - (current.length - added.length)} removed`)
}

async function index_diffs(/** @type {{id:number}} */ repo, /** @type string */ git_dir, /** @type string */ cwd) {
	while (! state.cancelled) {
		await wait_while_paused()
		if (state.cancelled)
			return
		if (new_repo_waiting()) {
			log_debug('vcs history: interrupting commit diffs for newly discovered repositories')
			return
		}
		let todo = history.todo_commits(repo.id, commits_per_batch)
		if (! todo.length)
			return
		let t = Date.now()
		let batch_size = todo.length
		todo = history.skip_covered_commits(repo.id, todo)
		if (! todo.length) {
			progress.done = history.counts().done
			log_debug(`vcs history: ${batch_size} commits already diffed in another clone (${progress.done}/${progress.total})`)
			post_progress()
			continue
		}
		let id_by_hash = new Map(todo.map(c => [c.hash, c.id]))
		let stdin = todo.map(c => c.hash).join('\n') + '\n'
		let changes = await list_changes(git_dir, ['log', '--no-walk=unsorted', '--stdin', '--format=@@C%H'], stdin)
		let ignored = await ignored_paths(git_dir, cwd, changes.paths)
		let bulk_candidates = new Set()
		for (let [hash, paths] of bulk_deletion.enabled ? changes.deleted : [])
			if (paths.filter(p => ! ignored.has(p) && ! content_excluded_name_re.test('/' + p)).length > bulk_deletion.files)
				bulk_candidates.add(id_by_hash.get(hash) || 0)
		let collector = new DiffCollector('removed', ignored, bulk_candidates)
		let line_count = 0
		let split = line_splitter(l => {
			if (l.startsWith('@@C')) {
				collector.start_commit(id_by_hash.get(l.slice(3)) || 0)
				return
			}
			collector.line(l)
			if (collector.lines.length >= flush_lines) {
				line_count += collector.lines.length
				history.write_batch({ repo_id: repo.id, lines: collector.lines, deleted: [], done_commit_ids: [] })
				collector.lines = []
			}
		})
		await run_git(git_dir, ['log', '--no-walk=unsorted', '--stdin', '-p', '-U0', renames_arg, '--no-color', '--no-ext-diff', '--format=@@C%H'],
			{ stdin, on_data: split.data })
		if (state.cancelled)
			return
		split.end()
		collector.finish()
		history.write_batch({ repo_id: repo.id, lines: collector.lines, deleted: collector.deleted, done_commit_ids: todo.map(c => c.id) })
		let took = Date.now() - t
		progress.done = history.counts().done
		log_debug(`vcs history: diffed ${todo.length} commits (${batch_size - todo.length} already diffed in another clone; ${progress.done}/${progress.total}) in ${took}ms: ${line_count + collector.lines.length} removed lines, ${collector.deleted.length} deleted files, ${ignored.size} gitignored paths, ${bulk_candidates.size} bulk deletion candidate(s)`)
		post_progress()
		await throttle(took)
	}
}

const short_ref = (/** @type string */ ref) => ref.replace(/^refs\/(heads|remotes)\//, '')

/** The repo's default branch: origin/HEAD's target, else main/master (local or origin). */
async function default_branch(/** @type string */ git_dir) {
	try {
		let target = (await git_output(git_dir, ['symbolic-ref', '-q', 'refs/remotes/origin/HEAD'])).trim()
		if (target)
			return target
	} catch {}
	for (let ref of ['refs/heads/main', 'refs/heads/master', 'refs/remotes/origin/main', 'refs/remotes/origin/master'])
		try {
			await git_output(git_dir, ['rev-parse', '--verify', '-q', ref])
			return ref
		} catch {}
	return null
}

/** Which unmerged branches are new or moved (to index) and which got merged/deleted (to drop). */
async function plan_branches(/** @type {{id:number}} */ repo, /** @type string */ git_dir) {
	let default_ref = await default_branch(git_dir)
	if (! default_ref)
		return null
	let default_tip = (await git_output(git_dir, ['rev-parse', default_ref])).trim()
	let out = await git_output(git_dir, ['for-each-ref', '--no-merged=' + default_tip, '--format=%(objectname) %(committerdate:unix) %(refname)', 'refs/heads', 'refs/remotes'])
	let unmerged = out.split('\n').filter(Boolean).map(l => {
		let [tip = '', date = '0', ...ref] = l.split(' ')
		return { tip, date: Number(date), ref: ref.join(' ') }
	}).filter(b => b.ref !== default_ref && ! b.ref.endsWith('/HEAD'))
	let stored = history.branches(repo.id).filter(b => b.ref !== DEFAULT_NOT_IN_CHECKOUT)
	let current = new Set(unmerged.map(b => b.ref))
	let stored_tips = new Map(stored.map(b => [b.ref, b.tip]))
	let todo = unmerged.filter(b => stored_tips.get(b.ref) !== b.tip)
	let remove_ids = stored.filter(b => ! current.has(b.ref)).map(b => b.id)
	log_debug(`vcs history: ${git_dir}: default branch ${default_ref}, ${unmerged.length} unmerged branches, ${todo.length} new/moved, ${remove_ids.length} merged/deleted`)
	return { default_ref, default_tip, todo, remove_ids }
}

/** Stores the lines (and files) a branch has over `base`; the tip is recorded last, so an interrupted
 * run redoes the branch. */
async function index_branch(/** @type {{id:number}} */ repo, /** @type string */ git_dir, /** @type string */ cwd, /** @type {{ref:string, tip:string, date:number}} */ b, /** @type string */ base, /** @type string */ label) {
	let started = Date.now()
	let collector = new DiffCollector('added', await ignored_paths(git_dir, cwd, (await list_changes(git_dir, ['diff', base, b.tip])).paths))
	let id = history.start_branch(repo.id, b.ref, label)
	let line_count = 0
	let split = line_splitter(l => {
		collector.line(l)
		if (collector.lines.length >= flush_lines) {
			line_count += collector.lines.length
			history.add_branch_content(repo.id, id, collector.lines, [])
			collector.lines = []
		}
	})
	await run_git(git_dir, ['diff', '-U0', renames_arg, '--no-color', '--no-ext-diff', base, b.tip], { on_data: split.data })
	if (state.cancelled)
		return
	split.end()
	collector.finish()
	history.add_branch_content(repo.id, id, collector.lines, collector.added_paths)
	history.finish_branch(id, b.tip, base, b.date)
	log_debug(`vcs history: branch ${label}: ${line_count + collector.lines.length} lines, ${collector.added_paths.length} new files in ${Date.now() - started}ms`)
}

async function is_ancestor(/** @type string */ git_dir, /** @type string */ a, /** @type string */ b) {
	try {
		await git_output(git_dir, ['merge-base', '--is-ancestor', a, b])
		return true
	} catch {
		return false
	}
}

/** Checkout-relative part, cheap so it can run on every checkout: hide branches the checkout already
 * contains, and index the default-branch code the checkout is missing (if it's behind/diverged).
 * @returns {Promise<boolean>} whether branch content changed */
async function sync_checkout(/** @type {{id:number}} */ repo, /** @type string */ git_dir, /** @type string */ cwd, /** @type {{default_ref:string, default_tip:string}} */ plan) {
	let head = (await git_output(git_dir, ['rev-parse', 'HEAD'], cwd)).trim()
	let merged = await git_output(git_dir, ['for-each-ref', '--merged=' + head, '--format=%(refname)', 'refs/heads', 'refs/remotes'])
	let merged_refs = merged.split('\n').filter(Boolean)
	history.set_hidden_branches(repo.id, merged_refs)
	let stored = history.branches(repo.id).find(b => b.ref === DEFAULT_NOT_IN_CHECKOUT)
	let contains_default = await is_ancestor(git_dir, plan.default_tip, head)
	log_debug(`vcs history: checkout ${cwd} at ${head.slice(0, 7)}: ${merged_refs.length} refs contained (hidden), ${contains_default ? 'contains' : 'is missing code of'} ${short_ref(plan.default_ref)}`)
	if (contains_default) {
		if (! stored)
			return false
		history.remove_branches([stored.id])
		return true
	}
	let base = (await git_output(git_dir, ['merge-base', head, plan.default_tip])).trim()
	if (stored?.tip === plan.default_tip && stored.base === base)
		return false
	let date = Number((await git_output(git_dir, ['log', '-1', '--format=%ct', plan.default_tip])).trim())
	await index_branch(repo, git_dir, cwd, { ref: DEFAULT_NOT_IN_CHECKOUT, tip: plan.default_tip, date }, base, short_ref(plan.default_ref))
	return true
}

const STEPS = 3
const format_s = (/** @type number */ ms) => (ms / 1000).toFixed(1) + 's'
let progress = { step: 0, phase: '', repo: '', done: 0, total: 0, started_at: 0, started_done: 0 }
function set_step(/** @type number */ step, /** @type string */ phase, /** @type number */ total, done = 0) {
	progress = { step, phase, repo: progress.repo, done, total, started_at: Date.now(), started_done: done }
}
function post_progress(active = true) {
	let commits = history.counts()
	parentPort?.postMessage({ type: 'vcs_progress', active, ...progress, steps: STEPS, commits_done: commits.done, commits_total: commits.total, db_size: history.size_bytes() })
}

let running = false
/** @type {{git_dir:string, root:string, cwd:string}[]|null} */
let rerun_repos = null
/** git dirs of the running sync pass */
let active_git_dirs = new Set()
// Repos show up one by one at startup; one not in the running pass shouldn't wait for hours of step 3.
const new_repo_waiting = () => !! rerun_repos?.some(r => ! active_git_dirs.has(r.git_dir))
// the one-time conversion of an older history db (VcsHistory.upgrade) ran in this worker
let upgraded = false

/** Brings the history index up to date for these repos (one entry per git dir). Steps: 1/3 commit
 * messages + stashes, 2/3 unmerged branches + the checkout comparison, 3/3 commit diffs. */
async function sync(/** @type {{git_dir:string, root:string, cwd:string}[]} */ repos) {
	if (running) {
		rerun_repos = repos // coalesce: the running pass re-syncs once it's done
		return
	}
	running = true
	state.cancelled = false
	try {
		do {
			let list = rerun_repos || repos
			rerun_repos = null
			active_git_dirs = new Set(list.map(r => r.git_dir))
			ignore_cache = new Map()
			log_debug(`vcs history: sync of ${list.length} repo(s): ${list.map(r => r.git_dir).join(', ')}`)
			if (! upgraded) {
				await history.upgrade(async (_p, took) => {
					await throttle(took)
					await wait_while_paused()
					return ! state.cancelled
				})
				if (state.cancelled)
					return
				upgraded = true
			}
			// Only repos whose git dir is gone are dropped: VS Code reports repos gradually, so one missing from
			// this list may just not be discovered yet (and queries only show repos inside the workspace anyway).
			for (let r of history.repos())
				if (! existsSync(r.git_dir)) {
					log_info(`vcs history: ${r.git_dir} no longer exists, removing its history`)
					history.remove_repo(r.id)
				}
			/** @type {{repo:{id:number, tips:string[]}, git_dir:string, root:string, cwd:string}[]} */
			let prepared = []
			set_step(1, 'Reading commit messages and stashes', list.length)
			for (let r of list) {
				if (state.cancelled)
					return
				await wait_while_paused()
				let repo = history.upsert_repo(r.git_dir, r.root)
				progress.repo = r.root
				post_progress()
				try {
					await sync_messages(repo, r.git_dir)
					await sync_stashes(repo, r.git_dir, r.cwd)
					prepared.push({ repo, git_dir: r.git_dir, root: r.root, cwd: r.cwd })
				} catch (e) {
					log_error('vcs history: reading ' + r.git_dir + ' failed', String(e))
				}
				progress.done++
			}

			let plans = []
			for (let p of prepared)
				try {
					plans.push({ p, plan: await plan_branches(p.repo, p.git_dir) })
				} catch (e) {
					log_error('vcs history: listing branches of ' + p.git_dir + ' failed', String(e))
				}
			let branch_todo = plans.reduce((n, { plan }) => n + (plan?.todo.length || 0), 0)
			let commits = history.counts()
			parentPort?.postMessage({ type: 'vcs_start', remaining: commits.total - commits.done, remaining_branches: branch_todo, total: commits.total })

			set_step(2, 'Indexing unmerged branches', branch_todo + plans.length)
			let branches_changed = false
			for (let { p, plan } of plans) {
				if (! plan)
					continue
				progress.repo = p.root
				history.remove_branches(plan.remove_ids)
				branches_changed ||= plan.remove_ids.length > 0
				for (let b of plan.todo) {
					if (state.cancelled)
						return
					await wait_while_paused()
					let t = Date.now()
					progress.phase = 'Indexing unmerged branch ' + short_ref(b.ref)
					post_progress()
					try {
						let base = (await git_output(p.git_dir, ['merge-base', plan.default_tip, b.tip])).trim()
						await index_branch(p.repo, p.git_dir, p.cwd, b, base, short_ref(b.ref))
						branches_changed = true
					} catch (e) {
						log_debug('vcs history: skipping branch ' + b.ref, String(e)) // e.g. unrelated history
					}
					progress.done++
					await throttle(Date.now() - t)
				}
				if (state.cancelled)
					return
				progress.phase = `Comparing your checkout with ${short_ref(plan.default_ref)}`
				post_progress()
				try {
					branches_changed = await sync_checkout(p.repo, p.git_dir, p.cwd, plan) || branches_changed
				} catch (e) {
					log_error('vcs history: checkout comparison failed for ' + p.git_dir, String(e))
				}
				progress.done++
			}
			if (branches_changed)
				history.remove_orphan_branch_lines()
			if (branch_todo)
				log_info(`vcs history: step 2/3: ${branch_todo} unmerged branch(es) indexed in ${format_s(Date.now() - progress.started_at)}`)

			commits = history.counts()
			set_step(3, 'Indexing commit diffs', commits.total, commits.done)
			for (let p of prepared) {
				if (state.cancelled || new_repo_waiting())
					break
				progress.repo = p.root
				try {
					await index_diffs(p.repo, p.git_dir, p.cwd)
				} catch (e) {
					log_error('vcs history: indexing ' + p.git_dir + ' failed', String(e))
				}
			}
			if (progress.done > progress.started_done)
				log_info(`vcs history: step 3/3: ${progress.done - progress.started_done} commit(s) diffed in ${format_s(Date.now() - progress.started_at)}, db ${(history.size_bytes() / 1048576).toFixed(1)} MiB`)
			history.checkpoint()
		} while (rerun_repos && ! state.cancelled)
	} finally {
		running = false
		post_progress(false)
		log_debug('vcs history: sync done')
	}
}

/** @type {Record<string, (...args:any[])=>any>} */
const methods = {
	sync: (/** @type {{git_dir:string, root:string, cwd:string}[]} */ repos, /** @type string */ git_path) => {
		git_bin = git_path || 'git'
		sync(repos).catch(e => log_error('vcs history sync failed', String(e)))
	},
	set_paused: (/** @type boolean */ v) => {
		if (v !== state.paused)
			log_debug(`vcs history: ${v ? 'paused (workspace index is updating)' : 'resumed'}`)
		state.paused = v
	},
	cancel: () => {
		state.cancelled = true
		active_child?.kill()
	},
	set_verbose: (/** @type boolean */ v) => { set_verbose(v) },
}

parentPort.on('message', async (msg) => {
	if (! msg || msg.type !== 'rpc')
		return
	try {
		let fn = methods[msg.method]
		if (! fn)
			throw new Error('unknown vcs worker method: ' + msg.method)
		parentPort?.postMessage({ type: 'rpc-reply', id: msg.id, result: await fn(...msg.args || []) })
	} catch (e) {
		parentPort?.postMessage({ type: 'rpc-reply', id: msg.id, error: String(e?.stack || e) })
	}
})

process.on('unhandledRejection', (/** @type any */ err) => {
	log_error('vcs worker unhandledRejection', err && (err.stack || err.message || err))
})

parentPort.postMessage({ type: 'ready', role: 'vcs' })
