// Git actions around the read-only history documents: current-line blame annotations, commit/branch commands
// (details / native multi-file diff / GitLens) and the clickable file list of commit documents.
let vscode = require('vscode')
const { execFile } = require('child_process')
const { VCS_SCHEME, short_hash, commit_uri } = require('./vcs-ui')
const { log_debug } = require('./log')

// the git binary VS Code's git extension resolved (`git.path` setting, Windows installs not on PATH)
let git_path = 'git'
const set_git_path = (/** @type {string|undefined} */ p) => { git_path = p || 'git' }
const git_bin = () => git_path

const git_text = (/** @type string */ git_dir, /** @type string[] */ args, cwd = '') => new Promise((resolve, reject) =>
	execFile(git_path, ['--git-dir', git_dir, '-c', 'core.quotePath=false', ...args], { maxBuffer: 512 * 1024 * 1024, encoding: 'utf8', cwd: cwd || undefined },
		(err, out, stderr) => err ? reject(Object.assign(err, { stderr: String(stderr) })) : resolve(String(out))))

// commits that vanished from git (rewritten history, gc'd stashes) are expected; anything else, e.g. a broken git config, isn't
const expected_git_error_re = /bad object|bad revision|unknown revision|does not exist|exists on disk, but not in|invalid object|not a valid object|ambiguous argument/i
let git_error_shown = false
/** Shows an unexpected git failure to the user, once per session. @returns whether it was shown just now */
function report_git_error(/** @type any */ e) {
	let msg = String(e?.stderr || e?.message || e).trim()
	log_debug('git history: git failed', msg)
	if (git_error_shown || e?.stderr == null || expected_git_error_re.test(msg))
		return false
	git_error_shown = true
	vscode.window.showErrorMessage(`Search++: git failed: ${msg.split('\n').find(l => l.trim()) || msg}`)
	return true
}

function relative_time(/** @type number */ unix_s) {
	let s = Math.max(0, Date.now() / 1000 - unix_s)
	for (let [unit, secs] of /** @type {[string, number][]} */ ([['year', 31536000], ['month', 2592000], ['week', 604800], ['day', 86400], ['hour', 3600], ['minute', 60]]))
		if (s >= secs) {
			let n = Math.floor(s / secs)
			return `${n} ${unit}${n === 1 ? '' : 's'} ago`
		}
	return 'just now'
}

/** `rel` as of `rev`, or the empty document when `rev` is null (the missing side of an added/deleted file).
 * `worktree`: the repo's working directory (fs path), where git runs for this document. */
function file_at_uri(/** @type string */ git_dir, /** @type {string|null} */ rev, /** @type string */ rel, /** @type string */ worktree) {
	return vscode.Uri.from({ scheme: VCS_SCHEME, path: '/' + rel, query: JSON.stringify(rev ? { g: git_dir, r: rev, p: rel, w: worktree } : { g: git_dir, e: 1, p: rel }) })
}

/** @typedef {{status:string, old:string|null, new:string|null, add:number|null, del:number|null}} ChangedFile */
/** @type {Map<string, Promise<{parent:string|null, files:ChangedFile[]}>>} */
let changes_cache = new Map()

/** Files a commit (or stash: vs. its first parent) changed; exact renames as such. Root commits diff against nothing. */
function commit_changes(/** @type string */ git_dir, /** @type string */ hash) {
	let key = git_dir + '\0' + hash
	let cached = changes_cache.get(key)
	if (cached)
		return cached
	if (changes_cache.size > 200)
		changes_cache.clear()
	let p = (async () => {
		let parent = null
		try {
			parent = (await git_text(git_dir, ['rev-parse', '--verify', '-q', hash + '^1'])).trim() || null
		} catch {} // root commit
		let range = parent ? [parent, hash] : ['--root', hash]
		let [status_out, num_out] = await Promise.all([
			git_text(git_dir, ['diff-tree', '-r', '--no-commit-id', '-M100%', '--name-status', ...range]),
			git_text(git_dir, ['diff-tree', '-r', '--no-commit-id', '--no-renames', '--numstat', ...range]),
		])
		/** @type {Map<string, {add:number|null, del:number|null}>} */
		let counts = new Map()
		for (let l of num_out.split('\n')) {
			let [add = '', del = '', ...rest] = l.split('\t')
			if (rest.length)
				counts.set(rest.join('\t'), { add: add === '-' ? null : Number(add), del: del === '-' ? null : Number(del) })
		}
		/** @type {ChangedFile[]} */
		let files = []
		for (let l of status_out.split('\n')) {
			let [st = '', a = '', b] = l.split('\t')
			if (! st || ! a)
				continue
			let status = st.charAt(0)
			let old = status === 'A' ? null : a
			let new_ = status === 'D' ? null : b ?? a
			let c = status === 'R' ? { add: 0, del: 0 } : counts.get(a) || { add: null, del: null }
			files.push({ status, old, new: new_, ...c })
		}
		return { parent, files }
	})()
	p.catch(() => changes_cache.delete(key))
	changes_cache.set(key, p)
	return p
}

const changes_summary = (/** @type {ChangedFile[]} */ files) => {
	let add = files.reduce((n, f) => n + (f.add || 0), 0)
	let del = files.reduce((n, f) => n + (f.del || 0), 0)
	return `${files.length} file${files.length === 1 ? '' : 's'} changed, +${add} -${del} (Ctrl+click a file to open its diff)`
}
/** Indent of the file lines; the path starts at FILE_PATH_COL */
const FILE_PATH_COL = 5
const changed_file_line = (/** @type {ChangedFile} */ f) =>
	`  ${f.status}  ${f.status === 'R' ? `${f.old} -> ${f.new}` : f.new ?? f.old}${f.add == null ? '' : `  (+${f.add} -${f.del})`}`

/** The changed-files section of a commit document. */
async function render_changed_files(/** @type string */ git_dir, /** @type string */ hash) {
	let { files } = await commit_changes(git_dir, hash)
	return [changes_summary(files), ...files.map(changed_file_line)].join('\n')
}

/** @typedef {{g:string, h:string}} CommitRef */
const escape_md = (/** @type string */ s) => s.replace(/[\\`*_[\]<>&$]/g, '\\$&')
const command_uri = (/** @type string */ command, /** @type any */ arg) => `command:${command}?${encodeURIComponent(JSON.stringify([arg]))}`
const gitlens_available = () => !! vscode.extensions.getExtension('eamodio.gitlens')
const commit_commands = ['search++.openCommitDetails', 'search++.openCommitChanges', 'search++.openCommitInGitLens', 'search++.copyCommitHash']

/** Markdown links to the commit actions (used in hovers). */
function commit_links(/** @type CommitRef */ ref) {
	return [
		`[$(git-commit) Commit details](${command_uri('search++.openCommitDetails', ref)})`,
		`[$(diff-multiple) Open changes](${command_uri('search++.openCommitChanges', ref)})`,
		...gitlens_available() ? [`[$(link-external) Open in GitLens](${command_uri('search++.openCommitInGitLens', ref)})`] : [],
		`[$(copy) Copy hash](${command_uri('search++.copyCommitHash', ref)})`,
	].join(' &nbsp;·&nbsp; ')
}

/** @typedef {{author:string, mail:string, time:number, summary:string}} BlameCommit */
/** @typedef {{lines:(string|undefined)[], commits:Map<string, BlameCommit>}} Blame */

/** `git blame --porcelain` of a history revision: the commit of each line plus each commit's metadata. Runs in the
 * worktree like a CLI blame would, since git resolves relative config paths (e.g. `blame.ignoreRevsFile`) there. */
async function blame(/** @type string */ git_dir, /** @type string */ rev, /** @type string */ rel, worktree = '') {
	let out = await git_text(git_dir, ['blame', '--porcelain', rev, '--', rel], worktree)
	/** @type {Blame} */
	let result = { lines: [], commits: new Map() }
	/** @type {BlameCommit|undefined} */
	let cur
	for (let l of out.split('\n')) {
		if (l.startsWith('\t'))
			continue
		let m = /^([0-9a-f]{40,64}) \d+ (\d+)/.exec(l)
		if (m) {
			let sha = m[1] || ''
			result.lines[Number(m[2]) - 1] = sha
			cur = result.commits.get(sha)
			if (! cur) {
				cur = { author: '', mail: '', time: 0, summary: '' }
				result.commits.set(sha, cur)
			}
			continue
		}
		if (! cur)
			continue
		let sp = l.indexOf(' ')
		let key = l.slice(0, sp)
		let val = l.slice(sp + 1)
		if (key === 'author')
			cur.author = val
		else if (key === 'author-mail')
			cur.mail = val.replace(/^<|>$/g, '')
		else if (key === 'author-time')
			cur.time = Number(val)
		else if (key === 'summary')
			cur.summary = val
	}
	return result
}

/** @param {vscode.ExtensionContext} context @param {{commit_info:(git_dir:string, hash:string)=>Promise<any>}} deps */
function register_vcs_actions(context, { commit_info }) {
	/** @type {Map<string, Promise<{subject:string, body:string, author:string, mail:string, time:number}>>} */
	let message_cache = new Map()
	let commit_meta = (/** @type string */ git_dir, /** @type string */ hash) => {
		let key = git_dir + '\0' + hash
		let p = message_cache.get(key)
		if (! p) {
			if (message_cache.size > 500)
				message_cache.clear()
			p = git_text(git_dir, ['log', '-1', '--no-color', '--format=%an%x1f%ae%x1f%at%x1f%s%x1f%B', hash]).then(out => {
				let [author = '', mail = '', time = '0', subject = '', body = ''] = out.split('\x1f')
				return { author, mail, time: Number(time), subject, body: body.trim() }
			})
			message_cache.set(key, p)
		}
		return p
	}
	let repo_path = async (/** @type {CommitRef & {root?:string}} */ ref) => {
		if (ref.root)
			return vscode.Uri.from({ scheme: 'file', path: ref.root }).fsPath
		let info = await commit_info(ref.g, ref.h).catch(() => null)
		return info?.root ? vscode.Uri.from({ scheme: 'file', path: String(info.root) }).fsPath : ref.g.replace(/\/\.git$/, '')
	}

	let open_commit_details = async (/** @type CommitRef */ ref) => {
		let subject = (await commit_info(ref.g, ref.h).catch(() => null))?.lines?.[0]
			?? (await commit_meta(ref.g, ref.h).catch(() => null))?.subject ?? ''
		await vscode.window.showTextDocument(commit_uri(ref.g, ref.h, subject), { preview: true })
	}
	let open_commit_changes = async (/** @type CommitRef */ ref) => {
		let [{ parent, files }, meta, root] = await Promise.all([commit_changes(ref.g, ref.h), commit_meta(ref.g, ref.h).catch(() => null), repo_path(ref)])
		let resources = files.map(f => [
			vscode.Uri.file(root + '/' + (f.new ?? f.old)),
			file_at_uri(ref.g, f.old && parent, f.old ?? f.new ?? '', root),
			file_at_uri(ref.g, f.new ? ref.h : null, f.new ?? f.old ?? '', root),
		])
		await vscode.commands.executeCommand('vscode.changes', `${short_hash(ref.h)} ${meta?.subject ?? ''}`.trim(), resources)
	}
	let open_file_change = async (/** @type {CommitRef & {i:number}} */ ref) => {
		let [{ parent, files }, root] = await Promise.all([commit_changes(ref.g, ref.h), repo_path(ref)])
		let f = files[ref.i]
		if (! f)
			return
		let name = f.new ?? f.old ?? ''
		await vscode.commands.executeCommand('vscode.diff', file_at_uri(ref.g, f.old && parent, f.old ?? name, root), file_at_uri(ref.g, f.new ? ref.h : null, name, root),
			`${name.slice(name.lastIndexOf('/') + 1)} (${short_hash(ref.h)})`)
	}
	let open_in_gitlens = async (/** @type {CommitRef & {root?:string}} */ ref) =>
		vscode.commands.executeCommand('gitlens.showQuickCommitDetails', { sha: ref.h, repoPath: await repo_path(ref) })
	let open_branch_in_gitlens = async (/** @type {{branch:string, root:string}} */ ref) =>
		vscode.commands.executeCommand('gitlens.showQuickBranchHistory', { branch: ref.branch, repoPath: vscode.Uri.from({ scheme: 'file', path: ref.root }).fsPath })

	let guard = (/** @type {(arg:any)=>Promise<any>} */ fn) => (/** @type any */ arg) => fn(arg).catch((/** @type any */ e) => {
		if (! report_git_error(e)) // user-triggered: always say why it failed
			vscode.window.showWarningMessage('Search++: ' + String(e?.stderr || e?.message || e).trim())
	})
	context.subscriptions.push(
		vscode.commands.registerCommand('search++.openCommitDetails', guard(open_commit_details)),
		vscode.commands.registerCommand('search++.openCommitChanges', guard(open_commit_changes)),
		vscode.commands.registerCommand('search++.openFileChange', guard(open_file_change)),
		vscode.commands.registerCommand('search++.openCommitInGitLens', guard(open_in_gitlens)),
		vscode.commands.registerCommand('search++.openBranchInGitLens', guard(open_branch_in_gitlens)),
		vscode.commands.registerCommand('search++.copyCommitHash', guard(async (/** @type CommitRef */ ref) => {
			await vscode.env.clipboard.writeText(ref.h)
			vscode.window.setStatusBarMessage(`Copied ${short_hash(ref.h)}`, 2000)
		})),
	)

	// ---- commit documents: actions on top, Ctrl+click a changed file to open its diff ----
	let commit_query = (/** @type vscode.TextDocument */ doc) => {
		if (doc.uri.scheme !== VCS_SCHEME)
			return null
		let q = JSON.parse(doc.uri.query)
		return q.c ? { g: String(q.g), h: String(q.c) } : null
	}
	context.subscriptions.push(vscode.languages.registerCodeLensProvider({ scheme: VCS_SCHEME }, {
		provideCodeLenses(doc) {
			let ref = commit_query(doc)
			if (! ref)
				return []
			let top = new vscode.Range(0, 0, 0, 0)
			return [
				new vscode.CodeLens(top, { title: '$(diff-multiple) Open all changes', command: 'search++.openCommitChanges', arguments: [ref] }),
				...gitlens_available() ? [new vscode.CodeLens(top, { title: '$(link-external) Open in GitLens', command: 'search++.openCommitInGitLens', arguments: [ref] })] : [],
				new vscode.CodeLens(top, { title: '$(copy) Copy hash', command: 'search++.copyCommitHash', arguments: [ref] }),
			]
		},
	}))
	context.subscriptions.push(vscode.languages.registerDocumentLinkProvider({ scheme: VCS_SCHEME }, {
		async provideDocumentLinks(doc) {
			let ref = commit_query(doc)
			if (! ref)
				return []
			let { files } = await commit_changes(ref.g, ref.h).catch(() => ({ files: /** @type {ChangedFile[]} */ ([]) }))
			let summary = changes_summary(files)
			let start = -1
			for (let i = 0; i < doc.lineCount && start === -1; i++)
				if (doc.lineAt(i).text === summary)
					start = i + 1
			if (start === -1)
				return []
			return files.slice(0, doc.lineCount - start).map((_, i) => {
				let text = doc.lineAt(start + i).text
				let end = text.indexOf('  (', FILE_PATH_COL)
				let link = new vscode.DocumentLink(new vscode.Range(start + i, FILE_PATH_COL, start + i, end === -1 ? text.length : end),
					vscode.Uri.parse(command_uri('search++.openFileChange', { ...ref, i })))
				link.tooltip = 'Open the diff of this file'
				return link
			})
		},
	}))

	// ---- revision documents: blame of the cursor line, shown at its end like GitLens; hovering it shows the commit ----
	let blame_decoration = vscode.window.createTextEditorDecorationType({
		after: { margin: '0 0 0 3em', color: new vscode.ThemeColor('git.blame.editorDecorationForeground'), fontStyle: 'italic' },
		rangeBehavior: vscode.DecorationRangeBehavior.ClosedOpen,
	})
	context.subscriptions.push(blame_decoration)

	/** @type {Map<string, Promise<Blame|null>>} */
	let blame_cache = new Map()
	let revision_query = (/** @type vscode.TextDocument */ doc) => {
		if (doc.uri.scheme !== VCS_SCHEME)
			return null
		let q = JSON.parse(doc.uri.query)
		return q.r && q.p ? { g: String(q.g), r: String(q.r), p: String(q.p), w: q.w ? String(q.w) : '' } : null
	}
	let doc_blame = (/** @type {{g:string, r:string, p:string, w:string}} */ q) => {
		let key = q.g + '\0' + q.r + '\0' + q.p
		let p = blame_cache.get(key)
		if (! p) {
			if (blame_cache.size > 100)
				blame_cache.clear()
			let t = Date.now()
			p = blame(q.g, q.r, q.p, q.w).then(b => {
				log_debug(`git history: blame ${q.r}:${q.p} in ${Date.now() - t}ms`)
				return b
			}, e => {
				report_git_error(e)
				blame_cache.delete(key) // retried next time, e.g. after the user fixed their git config
				return null
			})
			blame_cache.set(key, p)
		}
		return p
	}

	let hover_for = async (/** @type string */ git_dir, /** @type string */ sha, /** @type string */ heading) => {
		let meta = await commit_meta(git_dir, sha).catch(e => {
			report_git_error(e)
			return null
		})
		let md = new vscode.MarkdownString('', true)
		md.isTrusted = { enabledCommands: commit_commands }
		if (heading)
			md.appendMarkdown(heading + '\n\n')
		if (meta) {
			md.appendMarkdown(`**${escape_md(meta.author)}** &lt;${escape_md(meta.mail)}&gt;, ${new Date(meta.time * 1000).toLocaleString()} (${relative_time(meta.time)})\n\n`)
			md.appendCodeblock(meta.body || meta.subject, 'text')
		}
		md.appendMarkdown(`\`${sha}\`\n\n` + commit_links({ g: git_dir, h: sha }))
		return md
	}

	let blame_tokens = new WeakMap()
	let update_blame = async (/** @type vscode.TextEditor */ editor) => {
		let q = revision_query(editor.document)
		if (! q)
			return
		let token = {}
		blame_tokens.set(editor, token)
		let line = editor.selection.active.line
		let b = await doc_blame(q)
		let sha = b?.lines[line]
		let c = sha ? b?.commits.get(sha) : undefined
		if (blame_tokens.get(editor) !== token || line >= editor.document.lineCount)
			return
		if (! c) {
			editor.setDecorations(blame_decoration, [])
			return
		}
		let end = editor.document.lineAt(line).range.end
		editor.setDecorations(blame_decoration, [{
			range: new vscode.Range(end, end),
			renderOptions: { after: { contentText: `${c.summary}, ${c.author} (${relative_time(c.time)})` } },
		}])
	}
	// the annotation is injected text at the line end: hovering it asks for a hover at that position
	context.subscriptions.push(vscode.languages.registerHoverProvider({ scheme: VCS_SCHEME }, {
		async provideHover(doc, pos) {
			let q = revision_query(doc)
			if (! q || pos.character < doc.lineAt(pos.line).range.end.character || vscode.window.activeTextEditor?.selection.active.line !== pos.line)
				return null
			let sha = (await doc_blame(q))?.lines[pos.line]
			return sha ? new vscode.Hover(await hover_for(q.g, sha, '')) : null
		},
	}))

	/** @type {NodeJS.Timeout|undefined} */
	let selection_timer
	context.subscriptions.push(
		vscode.window.onDidChangeTextEditorSelection(e => {
			if (e.textEditor.document.uri.scheme !== VCS_SCHEME)
				return
			clearTimeout(selection_timer)
			selection_timer = setTimeout(() => { update_blame(e.textEditor) }, 80)
		}),
		vscode.window.onDidChangeVisibleTextEditors(editors => {
			for (let editor of editors)
				if (editor.document.uri.scheme === VCS_SCHEME)
					update_blame(editor)
		}),
	)
	for (let editor of vscode.window.visibleTextEditors)
		if (editor.document.uri.scheme === VCS_SCHEME)
			update_blame(editor)
}

module.exports = { register_vcs_actions, render_changed_files, gitlens_available, report_git_error, git_text, git_bin, set_git_path }
