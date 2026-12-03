const KIND_LABEL = {
	primary: 'Primary（解決）', judge: 'Judge（判定）', repair: 'Repair（修正）', draft: 'Draft（初稿）',
	critic: 'Critic（批評）', revision: 'Revision（改訂）', follow_up: 'Follow-up',
};
const PATTERN_LABEL = {
	single: 'Single — 1 モデルが単独で解く',
	cascade: 'Cascade — Primary → Judge →（必要なら）Repair',
	critique: 'Critique — Draft → Critic → Revision',
};
const STATUS_LABEL = {
	routing: 'ルーティング中', running: '実行中', committing: '確定中', completed: '完了', succeeded: '成功',
	failed: '失敗', cancelled: '中止', planned: '予定', skipped: 'スキップ', unconfirmed: '状態未確認',
};

let snap = null;
const $ = id => document.getElementById(id);

function el(tag, cls, text) {
	const e = document.createElement(tag);
	if (cls) e.className = cls;
	if (text !== undefined && text !== null) e.textContent = text;
	return e;
}

function fmtMs(ms) {
	if (ms == null || Number.isNaN(ms)) return '—';
	return ms < 1000 ? `${Math.round(ms)}ms` : `${(ms / 1000).toFixed(1)}s`;
}
function fmtNum(n) { return n == null ? '—' : Number(n).toLocaleString('ja-JP'); }
function fmtTime(iso) { return iso ? new Date(iso).toLocaleTimeString('ja-JP') : '—'; }
function elapsed(slot) {
	if (slot.durationMs != null) return slot.durationMs;
	return slot.startedAt ? Date.now() - Date.parse(slot.startedAt) : null;
}

function phaseCard(slot) {
	const p = el('div', `phase ${slot.status}`);
	const k = el('div', 'kind');
	k.append(el('span', '', KIND_LABEL[slot.kind] ?? slot.kind), el('span', '', STATUS_LABEL[slot.status] ?? slot.status));
	p.append(k, el('div', 'model', slot.model ?? '（モデル未確定）'));
	const bits = [];
	if (slot.scope === 'review') bits.push('read-only');
	if (slot.conditional) bits.push('条件付き');
	if (slot.reasoningEffort) bits.push(`effort: ${slot.reasoningEffort}`);
	if (slot.startedAt) {
		const t = el('span', 'elapsed');
		t.dataset.phase = slot.phaseId ?? '';
		t.dataset.start = slot.startedAt;
		t.dataset.running = slot.status === 'running' ? '1' : '';
		t.textContent = fmtMs(elapsed(slot));
		bits.push(t);
	}
	if (slot.activity) {
		if (slot.activity.toolsStarted) bits.push(`tools ${slot.activity.toolsDone}/${slot.activity.toolsStarted}`);
		if (slot.activity.outputBytes) bits.push(`out ${fmtNum(slot.activity.outputBytes)}B`);
	}
	if (slot.usage) bits.push(`in ${fmtNum(slot.usage.inputTokens)} / out ${fmtNum(slot.usage.outputTokens)} tok`);
	if (slot.hasVerdict) bits.push('判定あり');
	if (slot.error) bits.push(`error: ${slot.error}`);
	const info = el('div', 'info');
	bits.forEach((b, i) => { if (i) info.append(' · '); info.append(b); });
	p.append(info);
	return p;
}

function flow(turn) {
	const f = el('div', 'flow');
	const groups = [];
	for (const slot of turn.slots) {
		const last = groups.at(-1);
		if (slot.kind === 'critic' && last?.[0].kind === 'critic') last.push(slot);
		else groups.push([slot]);
	}
	groups.forEach((group, i) => {
		if (i) f.append(el('span', 'arrow', '→'));
		if (group.length === 1) f.append(phaseCard(group[0]));
		else {
			const parallel = el('div', 'phase-group');
			parallel.append(el('span', 'group-label', '並列 Critic'));
			for (const slot of group) parallel.append(phaseCard(slot));
			f.append(parallel);
		}
	});
	return f;
}

function turnHead(turn) {
	const h = el('div', 'turn-head');
	h.append(el('span', 'pattern', (turn.pattern ?? 'routing').toUpperCase()));
	h.append(el('span', `chip ${turn.status}`, STATUS_LABEL[turn.status] ?? turn.status));
	if (turn.degradedReason) h.append(el('span', 'chip degraded', `degraded: ${turn.degradedReason}`));
	if (turn.syntheticModel) h.append(el('span', 'chip', turn.syntheticModel));
	if (turn.agentId) h.append(el('span', 'chip', `sub-agent ${turn.agentId.slice(0, 8)}`));
	return h;
}

function meta(turn) {
	const m = el('div', 'meta');
	const add = (label, value) => {
		if (value == null || value === '') return;
		const s = el('span');
		s.append(`${label}: `, el('b', '', value));
		m.append(s);
	};
	add('開始', fmtTime(turn.startedAt));
	add('policy', turn.policy);
	add('rule', turn.ruleId);
	add('routing', turn.routingLatencyMs != null ? fmtMs(turn.routingLatencyMs) : null);
	add('最終採用', turn.finalSourceModel);
	add('次ターン推奨', turn.models.followUp);
	add('fallback', turn.models.fallback);
	add('error', turn.error);
	if (turn.reviewSkippedReason) add('review skipped', turn.reviewSkippedReason);
	if (turn.totals) {
		add('所要', fmtMs(turn.totals.durationMs));
		add('requests', fmtNum(turn.totals.requestCount));
		add('tokens in/out', `${fmtNum(turn.totals.inputTokens)} / ${fmtNum(turn.totals.outputTokens)}`);
		add('cached', fmtNum(turn.totals.cachedTokens));
	}
	return m;
}

function currentCard(turn) {
	const c = el('div', 'card active');
	c.append(turnHead(turn));
	const desc = PATTERN_LABEL[turn.pattern];
	if (desc) c.append(el('div', 'hint', desc));
	if (turn.hint) c.append(el('div', 'hint', turn.hint));
	if (turn.slots.length) c.append(flow(turn));
	else c.append(el('div', 'hint', turn.pattern ? 'フェーズ計画は通知されていません。' : 'ルートとモデルを決定しています…'));
	c.append(meta(turn));
	return c;
}

function historyItem(turn) {
	const d = el('details', 'card');
	const s = document.createElement('summary');
	s.append(el('span', 'pattern', (turn.pattern ?? '?').toUpperCase()), el('span', `chip ${turn.status}`, STATUS_LABEL[turn.status] ?? turn.status));
	s.append(el('span', 'muted', fmtTime(turn.startedAt)));
	const models = [...new Set(turn.slots.filter(x => x.status !== 'skipped' && x.status !== 'planned').map(x => x.model).filter(Boolean))];
	s.append(el('span', 'models', models.join(' → ') || turn.finalSourceModel || ''));
	d.append(s);
	if (turn.hint) d.append(el('div', 'hint', turn.hint));
	if (turn.slots.length) d.append(flow(turn));
	d.append(meta(turn));
	return d;
}

const openKeys = new Set();

function render() {
	if (!snap) return;
	const warning = $('history-warning');
	warning.hidden = snap.historyStatus !== 'unavailable';
	warning.textContent = warning.hidden ? '' : '過去の履歴を取得できませんでした。新しいイベントの表示は続行します。';
	const now = $('now');
	now.replaceChildren();
	if (snap.activeTurns.length) {
		for (const turn of snap.activeTurns) now.append(currentCard(turn));
	}
	else {
		const last = snap.turns.at(-1);
		const e = el('div', 'empty', snap.turns.length
			? `実行中の Fusion ターンはありません。最後のターン: ${last.pattern ?? '?'} / ${last.finalSourceModel ?? '—'}`
			: 'Fusion ターンはまだありません。モデルに Fusion（Auto → Fusion）を選んで話しかけると、ここにルートとモデルが表示されます。');
		if (snap.sessionModel) e.append(el('div', 'muted', `現在のセッションモデル: ${snap.sessionModel}`));
		now.append(e);
	}
	const hist = $('history');
	hist.querySelectorAll('details[open]').forEach(d => openKeys.add(d.dataset.id));
	hist.querySelectorAll('details:not([open])').forEach(d => openKeys.delete(d.dataset.id));
	hist.replaceChildren();
	const activeIds = new Set(snap.activeTurns.map(t => t.fusionId));
	const done = snap.turns.filter(t => !activeIds.has(t.fusionId)).reverse();
	$('hist-count').textContent = done.length ? `(${done.length})` : '';
	if (!done.length) hist.append(el('div', 'empty', '履歴はありません。'));
	for (const t of done) {
		const item = historyItem(t);
		item.dataset.id = t.fusionId;
		if (openKeys.has(t.fusionId)) item.open = true;
		hist.append(item);
	}
}

setInterval(() => {
	for (const e of document.querySelectorAll('.elapsed[data-running="1"]')) {
		e.textContent = fmtMs(Date.now() - Date.parse(e.dataset.start));
	}
}, 250);

function connect() {
	const conn = $('conn');
	const es = new EventSource('/api/stream');
	es.onopen = () => { conn.textContent = 'ライブ接続中'; conn.className = 'conn live'; };
	es.onmessage = ev => { snap = JSON.parse(ev.data); render(); };
	es.onerror = () => { conn.textContent = '再接続中…'; conn.className = 'conn down'; };
}
connect();
