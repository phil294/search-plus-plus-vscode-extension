// The VCS (git) history index: commit messages, deleted file paths, lines that were removed by a commit
// (or added in a stash), and code that only exists on unmerged branches. Lives in its own db file next to
// the main index: it's built from git rather than the working tree, takes long to build, and must
// survive "Rebuild Index".
let path = require('path')
const { existsSync, mkdirSync, rmSync, statSync } = require('fs')
const { log_debug, log_info } = require('./log')
const { line_preview, plain_match_index } = require('./util')
const { Db, trigram_query, upgrade_fts_detail_none, build_path_filter, line_score, rank_files, MAX_QUERY_LEN, MAX_FTS_TOKENS } = require('./indexer')

const db_file_name = 'index6-vcs-history.db' // version bump when indexed content changes (history can't be patched up)
const old_db_file_names = ['index5-vcs-history.db']
const KIND_COMMIT = 0
const KIND_STASH = 1
// a line/file that exists on an unmerged branch (or on the default branch but not in the checkout)
const KIND_BRANCH = 2
// pseudo-branch ref: default-branch code the current checkout doesn't contain
const DEFAULT_NOT_IN_CHECKOUT = '@default-not-in-checkout'
// Line numbers of the message in the rendered commit document (see render_commit_document): 6 header lines.
const COMMIT_DOC_MESSAGE_LINE = 7

/** Fast 53-bit string hash (cyrb53), used to dedupe history lines without indexing their full text. */
function hash53(/** @type string */ str) {
	let h1 = 0xdeadbeef
	let h2 = 0x41c6ce57
	for (let i = 0; i < str.length; i++) {
		let ch = str.charCodeAt(i)
		h1 = Math.imul(h1 ^ ch, 2654435761)
		h2 = Math.imul(h2 ^ ch, 1597334677)
	}
	h1 = Math.imul(h1 ^ h1 >>> 16, 2246822507) ^ Math.imul(h2 ^ h2 >>> 13, 3266489909)
	h2 = Math.imul(h2 ^ h2 >>> 16, 2246822507) ^ Math.imul(h1 ^ h1 >>> 13, 3266489909)
	return 4294967296 * (2097151 & h2) + (h1 >>> 0)
}

/** Message lines as shown in the commit document; their index + COMMIT_DOC_MESSAGE_LINE is the line number. */
function message_lines(/** @type string */ subject, /** @type string */ body) {
	return body.trim() ? [subject, '', ...body.trimEnd().split('\n')] : [subject]
}

/**
 * @typedef {object} VcsInfo where a history hit comes from (the host turns this into an openable uri)
 * @property {string} git_dir
 * @property {string} hash
 * @property {number} date unix seconds
 * @property {number} kind KIND_COMMIT, KIND_STASH or KIND_BRANCH
 * @property {string} rel repo-relative path
 * @property {string} [ref] branch ref (KIND_BRANCH) or `stash@{N}` (KIND_STASH)
 * @property {string} [subject] stash subject, e.g. `On main: wip` (KIND_STASH)
 */

class VcsHistory {
	constructor(/** @type string */ storage_path, /** @type {{readonly?:boolean}} */ { readonly = false } = {}) {
		let dir = path.join(storage_path, 'index')
		if (! readonly && ! existsSync(dir))
			mkdirSync(dir, { recursive: true })
		if (! readonly)
			for (let name of old_db_file_names)
				for (let suffix of ['', '-wal', '-shm'])
					rmSync(path.join(dir, name + suffix), { force: true })
		this.db_path = path.join(dir, db_file_name)
		this.db = new Db(this.db_path, { readonly })
		if (readonly)
			this.db.exec('pragma cache_size = -65536; pragma mmap_size = 1073741824; pragma temp_store = memory;')
		else
			this.init_db()
		this._search_path_ok = /** @type {((p:string)=>boolean)|null} */ (null)
		this.db.register_function('path_ok', (/** @type any */ p) => this._search_path_ok && ! this._search_path_ok(String(p)) ? 0 : 1)
		/** @type {Map<string, number>} */
		this._path_ids = new Map()
		/** @type {{key:string, at:number, sql:{repo:string, commit:string}|null}|null} */
		this._repo_filter_cache = null
	}

	/** Opens the history db read-only, or returns null while it doesn't exist yet. */
	static open_readonly(/** @type string */ storage_path) {
		if (! existsSync(path.join(storage_path, 'index', db_file_name)))
			return null
		return new VcsHistory(storage_path, { readonly: true })
	}

	init_db() {
		this.db.exec(`
			pragma page_size = 8192;
			pragma auto_vacuum = incremental;
			pragma journal_mode = wal;
			pragma synchronous = normal;
			pragma temp_store = memory;
			pragma cache_size = -65536;
			pragma mmap_size = 1073741824;
			create table if not exists repo(id integer primary key, git_dir text not null unique, root text not null, tips text);
			create table if not exists vcs_commit(id integer primary key, repo_id integer not null, hash text not null, kind integer not null, author text, email text, date integer, subject text, body text, ref text, diffed integer not null default 0, covered_by integer, unique(repo_id, hash));
			create index if not exists idx_vcs_commit_todo on vcs_commit(repo_id, diffed, kind, date);
			-- clones of one project (e.g. a submodule checked out in several repos) share commit hashes; each is diffed once
			create index if not exists idx_vcs_commit_hash on vcs_commit(hash);
			create virtual table if not exists vcs_commit_fts using fts5(subject, body, content='vcs_commit', content_rowid='id', tokenize='trigram');
			create trigger if not exists vcs_commit_ai after insert on vcs_commit begin
				insert into vcs_commit_fts(rowid, subject, body) values (new.id, new.subject, new.body);
			end;
			create trigger if not exists vcs_commit_ad after delete on vcs_commit begin
				insert into vcs_commit_fts(vcs_commit_fts, rowid, subject, body) values ('delete', old.id, old.subject, old.body);
			end;
			create table if not exists vcs_path(id integer primary key, repo_id integer not null, path text not null, unique(repo_id, path));
			create table if not exists vcs_deleted_path(path_id integer primary key, commit_id integer not null);
			create table if not exists vcs_line(id integer primary key, h integer not null unique, path_id integer not null, line_no integer not null, commit_id integer not null, stash integer not null, text text not null);
			create index if not exists idx_vcs_line_stash on vcs_line(commit_id) where stash = 1;
			create virtual table if not exists vcs_line_fts using fts5(text, content='', tokenize='trigram', contentless_delete=1, detail=none);
			create trigger if not exists vcs_line_ai after insert on vcs_line begin
				insert into vcs_line_fts(rowid, text) values (new.id, new.text);
			end;
			create trigger if not exists vcs_line_ad after delete on vcs_line begin
				delete from vcs_line_fts where rowid = old.id;
			end;
			-- unmerged branches: each line stored once (h = path + text), membership says which branches have it
			create table if not exists vcs_branch(id integer primary key, repo_id integer not null, ref text not null, label text, tip text, base text, date integer, hidden integer not null default 0, unique(repo_id, ref));
			create table if not exists vcs_bline(id integer primary key, h integer not null unique, path_id integer not null, text text not null);
			create table if not exists vcs_bline_member(branch_id integer not null, line_id integer not null, line_no integer not null, primary key(branch_id, line_id)) without rowid;
			create index if not exists idx_vcs_bline_member_line on vcs_bline_member(line_id);
			create table if not exists vcs_branch_path(branch_id integer not null, path_id integer not null, primary key(branch_id, path_id)) without rowid;
			create virtual table if not exists vcs_bline_fts using fts5(text, content='', tokenize='trigram', contentless_delete=1, detail=none);
			create trigger if not exists vcs_bline_ai after insert on vcs_bline begin
				insert into vcs_bline_fts(rowid, text) values (new.id, new.text);
			end;
			create trigger if not exists vcs_bline_ad after delete on vcs_bline begin
				delete from vcs_bline_fts where rowid = old.id;
			end;
		`)
		// one-time repair: paths with spaces were stored with the trailing tab git puts in diff headers
		if (Number(this.db.get('pragma user_version').user_version) < 1) {
			this.db.run("update or ignore vcs_path set path = rtrim(path, char(9)) where path like '%' || char(9)")
			this.db.run('pragma user_version = 1')
		}
	}

	/** Converts the line indexes of a history db from before detail=none, from the stored line texts (no git runs).
	 * @returns whether it ran to completion */
	async upgrade(/** @type {(progress:number, took_ms:number)=>Promise<boolean|void>} */ on_batch) {
		let t = Date.now()
		let lines = await upgrade_fts_detail_none(this.db, 'vcs_line_fts', 'vcs_line', on_batch)
		let blines = await upgrade_fts_detail_none(this.db, 'vcs_bline_fts', 'vcs_bline', on_batch)
		if (lines || blines)
			log_info(`vcs history: index upgrade done in ${((Date.now() - t) / 1000).toFixed(1)}s`)
		return lines || blines
	}

	size_bytes() {
		let size = 0
		for (let suffix of ['', '-wal'])
			try {
				size += statSync(this.db_path + suffix).size
			} catch {}
		return size
	}

	checkpoint() {
		this.db.get('pragma wal_checkpoint(TRUNCATE)')
		this.db.exec('pragma incremental_vacuum(50000)')
	}

	// ---- writes (vcs worker only) ----

	upsert_repo(/** @type string */ git_dir, /** @type string */ root) {
		this.db.run('insert into repo(git_dir, root) values (?, ?) on conflict(git_dir) do update set root = excluded.root', [git_dir, root])
		let row = this.db.get('select id, tips from repo where git_dir = ?', [git_dir])
		return { id: Number(row.id), tips: row.tips ? String(row.tips).split(' ') : [] }
	}

	set_tips(/** @type number */ repo_id, /** @type string[] */ tips) {
		this.db.run('update repo set tips = ? where id = ?', [tips.join(' '), repo_id])
	}

	/** @param {{hash:string, kind:number, author:string, email:string, date:number, subject:string, body:string, ref?:string}[]} commits */
	insert_commits(/** @type number */ repo_id, commits) {
		let stmt = this.db._db.prepare('insert or ignore into vcs_commit(repo_id, hash, kind, author, email, date, subject, body, ref) values (?, ?, ?, ?, ?, ?, ?, ?, ?)')
		this.db._db.transaction(() => {
			for (let c of commits)
				stmt.run(repo_id, c.hash, c.kind, c.author, c.email, c.date, c.subject, c.body, c.ref || null)
		})()
	}

	/** Newest commits whose diffs aren't indexed yet. */
	todo_commits(/** @type number */ repo_id, /** @type number */ limit) {
		return this.db.all('select id, hash from vcs_commit where repo_id = ? and diffed = 0 and kind = ? order by date desc limit ?', [repo_id, KIND_COMMIT, limit])
			.map(r => ({ id: Number(r.id), hash: String(r.hash) }))
	}

	/** Marks commits another clone already diffed as done (`covered_by` its row, no data stored twice).
	 * @returns the commits that still need diffing */
	skip_covered_commits(/** @type number */ repo_id, /** @type {{id:number, hash:string}[]} */ todo) {
		let find = this.db._db.prepare('select id from vcs_commit where hash = ? and repo_id != ? and kind = ? and diffed = 1 and covered_by is null limit 1')
		let mark = this.db._db.prepare('update vcs_commit set diffed = 1, covered_by = ? where id = ?')
		/** @type {{id:number, hash:string}[]} */
		let remaining = []
		this.db._db.transaction(() => {
			for (let c of todo) {
				let other = /** @type {{id:number}|undefined} */ (find.get(c.hash, repo_id, KIND_COMMIT))
				if (other)
					mark.run(other.id, c.id)
				else
					remaining.push(c)
			}
		})()
		return remaining
	}

	/** @returns {{id:number, git_dir:string, root:string}[]} */
	repos() {
		return this.db.all('select id, git_dir, root from repo').map(r => ({ id: Number(r.id), git_dir: String(r.git_dir), root: String(r.root) }))
	}

	/** Drops everything of a repo (e.g. its git dir is gone). Commits it diffed on behalf of other clones are
	 * handed back to them for re-diffing. */
	remove_repo(/** @type number */ repo_id) {
		let paths = 'select id from vcs_path where repo_id = ?'
		this.db._db.transaction(() => {
			this.db.run('update vcs_commit set diffed = 0, covered_by = null where covered_by in (select id from vcs_commit where repo_id = ?)', [repo_id])
			this.db.run(`delete from vcs_line where path_id in (${paths})`, [repo_id])
			this.db.run(`delete from vcs_deleted_path where path_id in (${paths})`, [repo_id])
			this.remove_branches(this.branches(repo_id).map(b => b.id))
			this.db.run('delete from vcs_commit where repo_id = ?', [repo_id])
			this.db.run('delete from vcs_path where repo_id = ?', [repo_id])
			this.db.run('delete from repo where id = ?', [repo_id])
		})()
		this.remove_orphan_branch_lines()
		this._path_ids = new Map()
	}

	counts() {
		let r = this.db.get('select count(*) as total, sum(diffed) as done from vcs_commit where kind = ?', [KIND_COMMIT])
		return { total: Number(r.total || 0), done: Number(r.done || 0) }
	}

	stashes(/** @type number */ repo_id) {
		return this.db.all('select id, hash from vcs_commit where repo_id = ? and kind = ?', [repo_id, KIND_STASH]).map(r => ({ id: Number(r.id), hash: String(r.hash) }))
	}

	/** Stash indices shift with every push/drop, so the stored `stash@{N}` refs are refreshed on each sync. */
	set_stash_refs(/** @type number */ repo_id, /** @type {{hash:string, ref:string}[]} */ stashes) {
		let stmt = this.db._db.prepare('update vcs_commit set ref = ? where repo_id = ? and hash = ? and kind = ? and ref is not ?')
		this.db._db.transaction(() => {
			for (let s of stashes)
				stmt.run(s.ref, repo_id, s.hash, KIND_STASH, s.ref)
		})()
	}

	/** Stashes are the one thing that's not append-only: a popped/dropped stash disappears entirely. */
	remove_stashes(/** @type number[] */ ids) {
		if (! ids.length)
			return
		let q = ids.map(() => '?').join(',')
		this.db._db.transaction(() => {
			this.db.run(`delete from vcs_line where stash = 1 and commit_id in (${q})`, ids)
			this.db.run(`delete from vcs_commit where id in (${q})`, ids)
		})()
	}

	path_id(/** @type number */ repo_id, /** @type string */ rel) {
		let key = repo_id + '\0' + rel
		let id = this._path_ids.get(key)
		if (id == null) {
			this.db.run('insert or ignore into vcs_path(repo_id, path) values (?, ?)', [repo_id, rel])
			id = Number(this.db.get('select id from vcs_path where repo_id = ? and path = ?', [repo_id, rel]).id)
			this._path_ids.set(key, id)
		}
		return id
	}

	/**
	 * One atomic batch: its lines, deleted paths and the "diffed" marks, so an interrupted run resumes cleanly.
	 * Commits arrive newest first, so `insert or ignore` keeps the most recent deletion of a line / path.
	 * @param {{repo_id:number, lines:{rel:string, line_no:number, commit_id:number, text:string, stash:boolean}[], deleted:{rel:string, commit_id:number}[], done_commit_ids:number[]}} batch
	 */
	write_batch({ repo_id, lines, deleted, done_commit_ids }) {
		let ins_line = this.db._db.prepare('insert or ignore into vcs_line(h, path_id, line_no, commit_id, stash, text) values (?, ?, ?, ?, ?, ?)')
		let ins_deleted = this.db._db.prepare('insert or ignore into vcs_deleted_path(path_id, commit_id) values (?, ?)')
		let mark = this.db._db.prepare('update vcs_commit set diffed = 1 where id = ?')
		this.db._db.transaction(() => {
			for (let l of lines) {
				let pid = this.path_id(repo_id, l.rel)
				// stash lines get their own dedupe namespace so dropping a stash never removes a commit's line
				ins_line.run(hash53((l.stash ? 's' : 'c') + pid + '\0' + l.text), pid, l.line_no, l.commit_id, l.stash ? 1 : 0, l.text)
			}
			for (let d of deleted)
				ins_deleted.run(this.path_id(repo_id, d.rel), d.commit_id)
			for (let id of done_commit_ids)
				mark.run(id)
		})()
	}

	// ---- unmerged branches (vcs worker only). Not append-only: a merged or deleted branch drops out. ----

	/** @returns {{id:number, ref:string, tip:string|null, base:string|null}[]} */
	branches(/** @type number */ repo_id) {
		return this.db.all('select id, ref, tip, base from vcs_branch where repo_id = ?', [repo_id]).map(r => ({ id: Number(r.id), ref: String(r.ref), tip: r.tip == null ? null : String(r.tip), base: r.base == null ? null : String(r.base) }))
	}

	remove_branches(/** @type number[] */ ids) {
		if (! ids.length)
			return
		let q = ids.map(() => '?').join(',')
		this.db._db.transaction(() => {
			this.db.run(`delete from vcs_bline_member where branch_id in (${q})`, ids)
			this.db.run(`delete from vcs_branch_path where branch_id in (${q})`, ids)
			this.db.run(`delete from vcs_branch where id in (${q})`, ids)
		})()
	}

	/** Begins (re)indexing a branch: clears its old content; the tip is only set by finish_branch, so an
	 * interrupted run is redone next time. */
	start_branch(/** @type number */ repo_id, /** @type string */ ref, /** @type string */ label) {
		this.db.run('insert into vcs_branch(repo_id, ref, label) values (?, ?, ?) on conflict(repo_id, ref) do update set tip = null, label = excluded.label', [repo_id, ref, label])
		let id = Number(this.db.get('select id from vcs_branch where repo_id = ? and ref = ?', [repo_id, ref]).id)
		this.db._db.transaction(() => {
			this.db.run('delete from vcs_bline_member where branch_id = ?', [id])
			this.db.run('delete from vcs_branch_path where branch_id = ?', [id])
		})()
		return id
	}

	/** @param {{rel:string, line_no:number, text:string}[]} lines @param {string[]} added_paths */
	add_branch_content(/** @type number */ repo_id, /** @type number */ branch_id, lines, added_paths) {
		let ins_line = this.db._db.prepare('insert or ignore into vcs_bline(h, path_id, text) values (?, ?, ?)')
		let line_id = this.db._db.prepare('select id from vcs_bline where h = ?')
		let ins_member = this.db._db.prepare('insert or ignore into vcs_bline_member(branch_id, line_id, line_no) values (?, ?, ?)')
		let ins_path = this.db._db.prepare('insert or ignore into vcs_branch_path(branch_id, path_id) values (?, ?)')
		this.db._db.transaction(() => {
			for (let l of lines) {
				let pid = this.path_id(repo_id, l.rel)
				let h = hash53(pid + '\0' + l.text)
				ins_line.run(h, pid, l.text)
				ins_member.run(branch_id, /** @type {any} */ (line_id.get(h)).id, l.line_no)
			}
			for (let rel of added_paths)
				ins_path.run(branch_id, this.path_id(repo_id, rel))
		})()
	}

	finish_branch(/** @type number */ branch_id, /** @type string */ tip, /** @type string */ base, /** @type number */ date) {
		this.db.run('update vcs_branch set tip = ?, base = ?, date = ? where id = ?', [tip, base, date, branch_id])
	}

	/** Drops branch lines no branch references anymore (after branches were replaced/removed). */
	remove_orphan_branch_lines() {
		this.db.run('delete from vcs_bline where not exists (select 1 from vcs_bline_member m where m.line_id = vcs_bline.id)')
	}

	/** Branches the current checkout already contains are hidden at query time (no re-indexing on checkout). */
	set_hidden_branches(/** @type number */ repo_id, /** @type string[] */ hidden_refs) {
		let hidden = new Set(hidden_refs)
		let upd = this.db._db.prepare('update vcs_branch set hidden = ? where id = ?')
		this.db._db.transaction(() => {
			for (let b of this.branches(repo_id))
				upd.run(hidden.has(b.ref) ? 1 : 0, b.id)
		})()
	}

	// ---- reads (reader worker) ----

	/** SQL conditions limiting results to repos inside (or containing) a workspace folder, so repos that left the
	 * workspace don't show up: `repo` for per-repo data (branches, messages), `commit` for per-commit data, which
	 * also lets through commits another (e.g. outside) clone diffed on an in-workspace clone's behalf.
	 * Empty strings when unrestricted; null when no repo qualifies. */
	_repo_filter(/** @type {string[]|undefined} */ roots) {
		if (! roots?.length)
			return { repo: '', commit: '' }
		let key = roots.join('\n')
		if (this._repo_filter_cache?.key === key && Date.now() - this._repo_filter_cache.at < 30000)
			return this._repo_filter_cache.sql
		let within = (/** @type string */ p, /** @type string */ dir) => p === dir || p.startsWith(dir + '/')
		let ids = this.repos().filter(r => roots.some(root => within(r.root, root) || within(root, r.root))).map(r => r.id).join(',')
		let sql = ids
			? {
				repo: ` and r.id in (${ids})`,
				commit: ` and (r.id in (${ids}) or c.id in (select covered_by from vcs_commit where repo_id in (${ids}) and covered_by is not null))`,
			}
			: null
		this._repo_filter_cache = { key, at: Date.now(), sql }
		return sql
	}

	/** @typedef {{path:string, line_no:number, text:string, hash:string, date:number, kind:number, git_dir:string, rel:string, ref?:string, subject?:string}} HistoryRow */

	/** Lines removed by commits / added in stashes, plus lines only on (visible) unmerged branches.
	 * @returns {HistoryRow[]} */
	_history_rows(/** @type string */ fts_query, /** @type number */ limit, /** @type {(p:string)=>boolean} */ path_ok, /** @type boolean */ has_path_filter, /** @type {string[]|undefined} */ roots) {
		let repo_filter = this._repo_filter(roots)
		if (! repo_filter)
			return []
		let filter_sql = has_path_filter ? " and path_ok(r.root || '/' || p.path)" : ''
		let removed = `select r.root || '/' || p.path as path, l.line_no as line_no, l.text as text, c.hash as hash, c.date as date, c.kind as kind, r.git_dir as git_dir, p.path as rel,
				case when l.stash = 1 then c.ref end as ref, case when l.stash = 1 then c.subject end as subject
			from vcs_line_fts fts inner join vcs_line l on l.id = fts.rowid inner join vcs_path p on p.id = l.path_id
			inner join repo r on r.id = p.repo_id inner join vcs_commit c on c.id = l.commit_id
			where fts.vcs_line_fts match ?${filter_sql}${repo_filter.commit} limit ?`
		// a line on several branches is reported once, for the most recently updated branch. Picked per line by a
		// subquery: a `group by` over the joined branches would collect every candidate before the limit applies
		let branch = `select r.root || '/' || p.path as path, m.line_no as line_no, x.text as text, br.tip as hash, br.date as date, ${KIND_BRANCH} as kind, r.git_dir as git_dir, p.path as rel, coalesce(br.label, br.ref) as ref, null as subject
			from (
				select b.id as id, b.path_id as path_id, b.text as text, (select m2.branch_id from vcs_bline_member m2 inner join vcs_branch br2 on br2.id = m2.branch_id and br2.hidden = 0 and br2.tip is not null
					where m2.line_id = b.id order by br2.date desc limit 1) as branch_id
				from vcs_bline_fts fts inner join vcs_bline b on b.id = fts.rowid where fts.vcs_bline_fts match ?
			) x inner join vcs_path p on p.id = x.path_id inner join repo r on r.id = p.repo_id
			inner join vcs_branch br on br.id = x.branch_id inner join vcs_bline_member m on m.branch_id = x.branch_id and m.line_id = x.id
			where 1${filter_sql}${repo_filter.repo} limit ?`
		this._search_path_ok = path_ok
		try {
			return [...this.db.all(removed, [fts_query, limit]), ...this.db.all(branch, [fts_query, limit])]
		} finally {
			this._search_path_ok = null
		}
	}

	/** @param {HistoryRow} row @param {number} at @param {number} score */
	_line_match(row, at, score) {
		let text = String(row.text)
		return {
			line_number: Number(row.line_no),
			line_text: line_preview(text, at),
			score,
			vcs: /** @type {VcsInfo} */ ({ git_dir: String(row.git_dir), hash: String(row.hash), date: Number(row.date), kind: Number(row.kind), rel: String(row.rel), ref: row.ref ? String(row.ref) : undefined, subject: row.subject ? String(row.subject) : undefined }),
		}
	}

	/** History counterpart of Indexer.search_lines: lines removed by a commit, added in a stash, or only on an unmerged branch. */
	search_lines(/** @type {string} */ word, /** @type {number} */ limit, /** @type {{include?:string[], exclude?:string[], roots?:string[], case_sensitive?:boolean}} */ filter = {}) {
		let start = Date.now()
		word = String(word).slice(0, MAX_QUERY_LEN)
		let words = word.split(/\s+/).filter(Boolean)
		let fts_query = trigram_query(words.slice(0, MAX_FTS_TOKENS))
		if (! fts_query)
			return { results: [], has_more: false }
		let case_sensitive = !! filter.case_sensitive
		let words_match = case_sensitive ? words : words.map(w => w.toLowerCase())
		let line_re = new RegExp('^' + words.map(w => '(?=[^\\n]*' + w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + ')').join('') + '[^\\n]*$', case_sensitive ? '' : 'i')
		let seq_re = new RegExp(words.map(w => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('\\s*'), case_sensitive ? '' : 'i')
		let has_path_filter = !! (filter.include?.length || filter.exclude?.length)
		let path_ok = build_path_filter(filter)
		let rows = this._history_rows(fts_query, limit, path_ok, has_path_filter, filter.roots)
		// complete matches first, so the limit can't be used up by scattered hits (as in search_lines)
		if (words.length > 1) {
			let phrase_rows = this._history_rows(trigram_query([words.join(' ')]), limit, path_ok, has_path_filter, filter.roots)
			let seen = new Set(phrase_rows.map(r => r.path + '\n' + r.line_no + '\n' + r.hash))
			rows = [...phrase_rows, ...rows.filter(r => ! seen.has(r.path + '\n' + r.line_no + '\n' + r.hash))]
		}
		/** @type {Map<string, any[]>} */
		let by_path = new Map()
		for (let row of rows) {
			let text = String(row.text)
			if (! line_re.test(text))
				continue
			let arr = by_path.get(String(row.path)) || []
			by_path.set(String(row.path), arr)
			arr.push(this._line_match(row, plain_match_index(text, words_match, case_sensitive), line_score(text, words_match, seq_re, case_sensitive)))
		}
		let results = rank_files(by_path)
		log_debug(`history search_lines: ${Date.now() - start}ms, ${rows.length} rows -> ${results.length} files`)
		return { results, has_more: rows.length >= limit }
	}

	/** History counterpart of Indexer.search_lines_regex (literal FTS prefilter, then the real RegExp). */
	search_lines_regex(/** @type {string} */ pattern, /** @type {boolean} */ case_sensitive, /** @type {string[]} */ literals, /** @type {number} */ limit, /** @type {{include?:string[], exclude?:string[], roots?:string[]}} */ filter = {}) {
		if (! literals.length)
			return { results: [], has_more: false }
		let re
		try {
			re = new RegExp(pattern, case_sensitive ? '' : 'i')
		} catch {
			return { results: [], has_more: false }
		}
		let fts_query = trigram_query(literals.slice(0, MAX_FTS_TOKENS))
		if (! fts_query)
			return { results: [], has_more: false }
		let has_path_filter = !! (filter.include?.length || filter.exclude?.length)
		let rows = this._history_rows(fts_query, limit * 10, build_path_filter(filter), has_path_filter, filter.roots)
		/** @type {Map<string, any[]>} */
		let by_path = new Map()
		let total = 0
		for (let row of rows) {
			let m = re.exec(String(row.text))
			if (! m)
				continue
			let arr = by_path.get(String(row.path)) || []
			by_path.set(String(row.path), arr)
			arr.push(this._line_match(row, m.index, 0))
			if (++total >= limit)
				break
		}
		return { results: [...by_path.entries()].map(([path, matches]) => ({ path, matches })), has_more: total >= limit }
	}

	/**
	 * Commit (and stash) messages containing all terms (plain) or matching the pattern (regex), newest first.
	 * Each carries the matching message lines, numbered as in the rendered commit document. */
	search_commits(/** @type {string} */ query, /** @type {number} */ limit, /** @type {{case_sensitive?:boolean, regex?:boolean, literals?:string[], roots?:string[]}} */ { case_sensitive = false, regex = false, literals = [], roots } = {}) {
		let fts_query
		/** @type {(line:string)=>number} */
		let match_at
		/** @type {(msg:string)=>boolean} */
		let accept
		if (regex) {
			let re
			try {
				re = new RegExp(query, case_sensitive ? '' : 'i')
			} catch {
				return []
			}
			fts_query = trigram_query(literals.slice(0, MAX_FTS_TOKENS))
			let r = re
			match_at = line => r.exec(line)?.index ?? -1
			accept = msg => r.test(msg)
		} else {
			query = String(query).slice(0, MAX_QUERY_LEN)
			fts_query = trigram_query(query.split(/\s+/).filter(Boolean).slice(0, MAX_FTS_TOKENS))
			let terms = query.split(/\s+/).filter(Boolean).map(t => case_sensitive ? t : t.toLowerCase())
			let norm = (/** @type string */ s) => case_sensitive ? s : s.toLowerCase()
			match_at = line => terms.some(t => norm(line).includes(t)) ? plain_match_index(line, terms, case_sensitive) : -1
			accept = msg => terms.every(t => norm(msg).includes(t))
		}
		if (! fts_query)
			return []
		let repo_filter = this._repo_filter(roots)
		if (! repo_filter)
			return []
		let rows = this.db.all(`select c.hash as hash, c.kind as kind, c.author as author, c.date as date, c.subject as subject, c.body as body, c.ref as ref, r.git_dir as git_dir, r.root as root
			from vcs_commit_fts f inner join vcs_commit c on c.id = f.rowid inner join repo r on r.id = c.repo_id
			where vcs_commit_fts match ?${repo_filter.repo} order by c.date desc limit ?`, [fts_query, limit * 4])
		let out = []
		let seen = new Set() // the same commit in several clones
		for (let row of rows) {
			if (seen.has(row.hash))
				continue
			seen.add(row.hash)
			let lines = message_lines(String(row.subject || ''), String(row.body || ''))
			if (! accept(lines.join('\n')))
				continue
			let matches = []
			for (let i = 0; i < lines.length; i++) {
				let at = match_at(lines[i] || '')
				if (at !== -1)
					matches.push({ line_number: COMMIT_DOC_MESSAGE_LINE + i, line_text: line_preview(lines[i] || '', at) })
			}
			if (! matches.length) // e.g. terms spread over subject and body lines
				matches.push({ line_number: COMMIT_DOC_MESSAGE_LINE, line_text: lines[0] || '' })
			out.push({ hash: String(row.hash), kind: Number(row.kind), author: String(row.author || ''), date: Number(row.date), subject: lines[0] || '', ref: row.ref ? String(row.ref) : null, git_dir: String(row.git_dir), root: String(row.root), matches })
			if (out.length >= limit)
				break
		}
		return out
	}

	/** File paths from history matching every token as a subsequence (same prefilter as Indexer.find_paths_fuzzy):
	 * deleted files, and files that only exist on (visible) unmerged branches. */
	find_deleted_paths(/** @type string[] */ tokens, /** @type number */ limit, /** @type {string[]|undefined} */ roots = undefined) {
		if (! tokens.length)
			return []
		let repo_filter = this._repo_filter(roots)
		if (! repo_filter)
			return []
		let clauses = []
		/** @type {any[]} */
		let params = []
		for (let token of tokens) {
			let pattern = '%'
			for (let ch of token.toLowerCase())
				pattern += (ch === '%' || ch === '_' || ch === '\\' ? '\\' + ch : ch) + '%'
			clauses.push("(r.root || '/' || p.path) like ? escape '\\'")
			params.push(pattern)
		}
		params.push(limit)
		let where = clauses.join(' and ')
		let deleted = this.db.all(`select r.root || '/' || p.path as path, p.path as rel, c.hash as hash, c.date as date, r.git_dir as git_dir, null as ref
			from vcs_deleted_path d inner join vcs_path p on p.id = d.path_id inner join repo r on r.id = p.repo_id inner join vcs_commit c on c.id = d.commit_id
			where ${where}${repo_filter.commit} order by length(p.path) limit ?`, params)
		let on_branches = this.db.all(`select r.root || '/' || p.path as path, p.path as rel, br.tip as hash, max(br.date) as date, r.git_dir as git_dir, coalesce(br.label, br.ref) as ref
			from vcs_branch_path bp inner join vcs_path p on p.id = bp.path_id inner join repo r on r.id = p.repo_id
			inner join vcs_branch br on br.id = bp.branch_id and br.hidden = 0 and br.tip is not null
			where ${where}${repo_filter.repo} group by p.id order by length(p.path) limit ?`, params)
		return [...deleted, ...on_branches].map(r => ({
			path: String(r.path),
			vcs: /** @type {VcsInfo} */ ({ git_dir: String(r.git_dir), hash: String(r.hash), date: Number(r.date), kind: r.ref ? KIND_BRANCH : KIND_COMMIT, rel: String(r.rel), ref: r.ref ? String(r.ref) : undefined }),
		}))
	}

	/** Stored metadata of one commit (rendering a commit document, even if git no longer has it). */
	commit_info(/** @type string */ git_dir, /** @type string */ hash) {
		let row = this.db.get('select c.hash as hash, c.kind as kind, c.author as author, c.email as email, c.date as date, c.subject as subject, c.body as body, c.ref as ref, r.root as root from vcs_commit c inner join repo r on r.id = c.repo_id where r.git_dir = ? and c.hash = ?', [git_dir, hash])
		return row ? { ...row, lines: message_lines(String(row.subject || ''), String(row.body || '')) } : null
	}
}

module.exports = { VcsHistory, KIND_COMMIT, KIND_STASH, KIND_BRANCH, DEFAULT_NOT_IN_CHECKOUT, COMMIT_DOC_MESSAGE_LINE, message_lines }
